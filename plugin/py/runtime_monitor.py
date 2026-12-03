"""Local resource sampling and ComfyUI's native progress feed. No tensor imports."""
from collections import OrderedDict
import copy
import json
import math
import os
import sys
import threading
import time
from urllib.parse import urlencode
import urllib.request
import ws_client


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) else None


def _fraction(used, total):
    return max(0, min(100, used / total * 100)) if _number(used) is not None and _number(total) and total > 0 else None


def device_resource(device):
    total,free=_number(device.get('vram_total')),_number(device.get('vram_free'))
    reserved,torch_free=_number(device.get('torch_vram_total')),_number(device.get('torch_vram_free'))
    kind=str(device.get('type') or '')
    # ComfyUI's free value includes reusable torch cache. Add that cache back
    # for device usage; Intel XPU exposes allocator usage rather than global free.
    if kind in ('cpu','mps'):used=None;total=None;scope='shared'
    elif kind=='xpu':used=reserved;scope='comfy'
    else:used=max(0,min(total,total-free+(torch_free or 0))) if total and free is not None else None;scope='device'
    # free 单独带出去：档位判定看的是「还能用多少」，不是「用了多少」。
    # 页面里 used 把 torch 缓存算回去了（那一块理论上可回收），
    # 但真正决定能不能再解一张图的是驱动报的 vram_free。
    return {'name':str(device.get('name') or kind)[:200],'type':kind,'index':device.get('index'),
            'used':used,'total':total,'free':free,'percent':_fraction(used,total),'torchReserved':reserved,'scope':scope}


# === VAE 解码档位（2026-11-28） ===
# 出图时 U-Net 采样把显存吃满，VAE 解码是最后一步、也是最容易 OOM 的一步。
# 这里按「当前还能用多少显存」分三档，让前端在建图时选不同的解码节点：
#   full      (> 2048 MB)：VAEDecode，全速
#   tiled     (1024-2048 MB)：VAEDecodeTiled，256 瓦片，省约一半解码显存
#   emergency (<= 1024 MB)：DSHVAEDecodeCPU，整段甩给 CPU，慢但一定出得来
# 阈值是估算的（8 GB 卡 + anima 4 GB 权重），实测后再调。
VRAM_TIER_FULL_MB = 2048
VRAM_TIER_TILED_MB = 1024
_MB = 1024 * 1024


# === 运行环境探针（2026-11-28） ===
# 侧车允许跑在只带标准库的裸 Python 上，缺包时相关功能会按需报错。
# 这里一次性探清楚，让 /runtime/status 能直接回答「你现在跑在哪个解释器、
# 缺哪些包」，省得再去猜 —— 早先「进度一直连接中」就是猜了半天的结果。
_PROBE_MODULES = ('numpy', 'PIL', 'cv2', 'torch', 'onnxruntime')
_probe_cache = None


def deps_probe():
    """返回 {executable, python, missing, optional}；只探一次，之后走缓存。"""
    global _probe_cache
    if _probe_cache is not None:
        return _probe_cache
    import importlib.util
    missing = []
    for name in _PROBE_MODULES:
        try:
            if importlib.util.find_spec(name) is None:
                missing.append(name)
        except (ImportError, ValueError):
            missing.append(name)
    _probe_cache = {
        'executable': sys.executable,
        'python': '%d.%d.%d' % sys.version_info[:3],
        'missing': missing,
        'optional': list(_PROBE_MODULES),
    }
    return _probe_cache

def vram_tier(resources):
    """从 HostResources 的快照算 VAE 解码档位。没有显存数据时按 full 放行。

    只看独立显存的设备：cpu/mps 的 scope 是 shared（和系统内存共用），
    拿它的 free 来判档位没有意义，反而会在只有 CPU 机器上误判成 emergency。
    """
    devices = (resources or {}).get('devices') or []
    target = None
    for device in devices:
        if str(device.get('type') or '') == 'cuda' and device.get('scope') != 'shared':
            target = device
            break
    if target is None:
        for device in devices:
            if device.get('total') and device.get('scope') != 'shared':
                target = device
                break
    if target is None or target.get('free') is None:
        return {'tier': 'full', 'freeMB': None, 'totalMB': None, 'reason': 'no-vram-data'}
    free_mb = target['free'] / _MB
    total_mb = (target.get('total') or 0) / _MB
    if free_mb > VRAM_TIER_FULL_MB:
        tier = 'full'
    elif free_mb > VRAM_TIER_TILED_MB:
        tier = 'tiled'
    else:
        tier = 'emergency'
    return {'tier': tier, 'freeMB': round(free_mb), 'totalMB': round(total_mb), 'reason': ''}


class ProgressStore:
    def __init__(self, on_change=lambda:None):
        self.lock=threading.RLock();self.jobs=OrderedDict();self.current={};self.queue_current=None
        self.on_change=on_change

    def _job(self, pid):
        if not isinstance(pid,str) or not 0<len(pid)<160:return None
        row=self.jobs.setdefault(pid,{'promptId':pid,'state':'queued','node':None,'value':None,'max':None,
                                     'finished':set(),'nodes':{},'labels':{},'total':0,'startedSeen':False,'updatedAt':time.time()*1000})
        self.jobs.move_to_end(pid)
        while len(self.jobs)>64:self.jobs.popitem(last=False)
        return row

    def register(self,pid,graph):
        with self.lock:
            row=self._job(pid)
            if row is None:return
            if not isinstance(graph,dict):return
            graph={str(k):v for k,v in list(graph.items())[:4096] if isinstance(v,dict)}
            roots=[k for k,v in graph.items() if v.get('class_type') in ('PreviewImage','SaveImage','DSHPostStage')]
            required=set()
            pending=list(roots)
            while pending:
                key=pending.pop()
                if key in required or key not in graph:continue
                required.add(key)
                inputs=graph[key].get('inputs')
                for value in (inputs if isinstance(inputs,dict) else {}).values():
                    if isinstance(value,list) and len(value)==2 and isinstance(value[0],str):pending.append(value[0])
            if not required:required=set(graph)
            row['labels']={k:{'type':str(v.get('class_type') or '')[:120],
                              'label':str((v.get('_meta') if isinstance(v.get('_meta'),dict) else {}).get('title') or v.get('class_type') or k)[:160]} for k,v in graph.items() if k in required}
            row['total']=len(required)
        self.on_change()

    def ingest(self,event,channel='primary'):
        if not isinstance(event,dict) or not isinstance(event.get('data'),dict):return
        kind,data=event.get('type'),event['data']
        if kind not in ('execution_start','execution_cached','executing','progress','progress_state','executed','execution_success','execution_error','execution_interrupted'):return
        with self.lock:
            pid=data.get('prompt_id') or self.current.get(channel) or self.queue_current
            row=self._job(pid)
            if row is None:return
            # Terminal state is authoritative even if another websocket delivers
            # a late progress/executing event for the same prompt.
            if row['state'] in ('finished','error','cancelled'):return
            if kind=='execution_start':
                row.update(state='running',node=None,value=None,max=None,finished=set(),nodes={},startedSeen=True)
                self.current[channel]=pid
            elif kind=='execution_cached':
                row['finished'].update(str(n) for n in (data.get('nodes') or [])[:4096])
            elif kind=='executing':
                node=str(data['node']) if data.get('node') is not None else None
                if row['node'] and row['node']!=node and not row['nodes']:row['finished'].add(row['node'])
                if node!=row['node']:row.update(value=None,max=None)
                row['node']=node;row['state']='running';self.current[channel]=pid
                if node is None:row.update(state='finishing',value=None,max=None)
            elif kind=='progress':
                value,maximum=_number(data.get('value')),_number(data.get('max'))
                if value is not None and maximum and maximum>0:
                    node=str(data.get('node') or row['node'] or '') or None
                    row.update(state='running',node=node,value=max(0,min(value,maximum)),max=maximum)
            elif kind=='progress_state':
                nodes=data.get('nodes')
                if not isinstance(nodes,dict):return
                running=[];states={}
                for key,state in list(nodes.items())[:4096]:
                    if not isinstance(state,dict):continue
                    node=str(key);status=state.get('state')
                    value,maximum=_number(state.get('value')),_number(state.get('max'))
                    states[node]={'state':status,'value':value,'max':maximum}
                    if status=='finished':row['finished'].add(node)
                    if status=='running':running.append((node,value,maximum))
                row['nodes']=states
                if running:
                    candidate=next((v for v in running if v[0]==row['node']),None) or next((v for v in running if v[2] and v[2]>1),running[-1])
                    node,value,maximum=candidate
                    row.update(state='running',node=node,value=max(0,min(value,maximum)) if value is not None and maximum and maximum>1 else None,max=maximum if maximum and maximum>1 else None)
                elif row['node'] in row['finished']:
                    row.update(value=None,max=None)
            elif kind in ('execution_success','execution_error','execution_interrupted'):
                row.update(state={'execution_success':'finished','execution_error':'error','execution_interrupted':'cancelled'}[kind],value=None,max=None)
                if kind=='execution_success':row['finished'].update(row['labels'])
                if self.current.get(channel)==pid:self.current.pop(channel,None)
            # "executed" denotes UI output and is not a reliable whole-node count.
            row['updatedAt']=time.time()*1000
        self.on_change()

    def snapshot(self):
        with self.lock:
            result=[]
            for row in list(self.jobs.values())[-40:]:
                labels=row['labels'];finished=row['finished']
                completed=len(finished.intersection(labels)) if labels else len(finished)
                total=row['total'] or 0
                fraction=row['value']/row['max'] if row['max'] and row['value'] is not None else 0
                overall=min(.99,(completed+fraction)/total) if total and (row['startedSeen'] or row['nodes']) else None
                if row['state']=='finished':overall=1
                meta=labels.get(row['node'],{})
                result.append({'promptId':row['promptId'],'state':row['state'],'nodeId':row['node'],
                               'nodeLabel':meta.get('label') or row['node'] or '', 'nodeType':meta.get('type') or '',
                               'value':row['value'],'max':row['max'],'completedNodes':min(completed,total) if total else completed,
                               'totalNodes':total,'overall':overall,'updatedAt':row['updatedAt']})
            return result


class HostResources:
    def __init__(self):
        self.previous=None;self.primed=False

    def sample(self):
        cpu={'percent':None};memory={'used':None,'total':None,'percent':None}
        try:
            if os.name=='nt':
                import ctypes
                from ctypes import wintypes
                idle,kernel,user=wintypes.FILETIME(),wintypes.FILETIME(),wintypes.FILETIME()
                if ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle),ctypes.byref(kernel),ctypes.byref(user)):
                    integer=lambda v:(v.dwHighDateTime<<32)|v.dwLowDateTime
                    current=(integer(idle),integer(kernel)+integer(user))
                    if self.previous:
                        delta=current[1]-self.previous[1]
                        if delta>0:cpu['percent']=max(0,min(100,(1-(current[0]-self.previous[0])/delta)*100))
                    self.previous=current
                class Memory(ctypes.Structure):
                    _fields_=[('length',wintypes.DWORD),('load',wintypes.DWORD)]+[(k,ctypes.c_ulonglong) for k in ('total','available','pageTotal','pageAvailable','virtualTotal','virtualAvailable','extended')]
                mem=Memory();mem.length=ctypes.sizeof(mem)
                if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(mem)):
                    memory={'used':mem.total-mem.available,'total':mem.total,'percent':_fraction(mem.total-mem.available,mem.total)}
            elif os.path.isfile('/proc/stat'):
                with open('/proc/stat') as stream:values=[int(v) for v in stream.readline().split()[1:9]]
                current=(sum(values),values[3]+values[4])
                if self.previous and current[0]>self.previous[0]:cpu['percent']=(1-(current[1]-self.previous[1])/(current[0]-self.previous[0]))*100
                self.previous=current
                with open('/proc/meminfo') as stream:info={parts[0].rstrip(':'):int(parts[1])*1024 for line in stream if len(parts:=line.split())>=2}
                total=info.get('MemTotal');available=info.get('MemAvailable')
                if total is not None and available is not None:memory={'used':total-available,'total':total,'percent':_fraction(total-available,total)}
        except (OSError,ValueError,AttributeError,TypeError):pass
        return {'cpu':cpu,'memory':memory,'devices':[],'sampledAt':time.time()*1000}


class RuntimeMonitor:
    def __init__(self,port,instance_id,legacy_client='dsh-comfyui-console'):
        self.port=int(port);self.instance_id=instance_id;self.legacy_client=legacy_client
        self.client_id=legacy_client+'-'+(instance_id or str(os.getpid()))
        self.condition=threading.Condition();self.stop_event=threading.Event();self.legacy_needed=threading.Event()
        self.primary_ready=threading.Event();self.started=False;self.revision=0
        self.resources=HostResources();self.data={'resources':{},'comfyOnline':False,'queueRunning':0,'queuePending':0}
        self.connections={'primary':False,'legacy':False};self.transport_error=''
        self.progress=ProgressStore(self.changed)

    def changed(self):
        with self.condition:self.revision+=1;self.condition.notify_all()

    def start(self):
        with self.condition:
            if self.started:return
            self.started=True
            for target,args in ((self._sample_loop,()),(self._socket_loop,('primary',self.client_id)),(self._socket_loop,('legacy',self.legacy_client))):
                threading.Thread(target=target,args=args,daemon=True).start()

    def _get(self,path):
        with urllib.request.urlopen('http://127.0.0.1:%d%s'%(self.port,path),timeout=2.5) as response:
            return json.loads(response.read(8*1024*1024))

    def _sample_loop(self):
        while not self.stop_event.is_set():
            resources=self.resources.sample();online=False;running=[];pending=[]
            try:
                stats=self._get('/system_stats');online=True
                resources['devices']=[device_resource(device) for device in stats.get('devices',[])[:8] if isinstance(device,dict)]
                queue=self._get('/queue');running=queue.get('queue_running') or [];pending=queue.get('queue_pending') or []
                with self.progress.lock:self.progress.queue_current=running[0][1] if running and len(running[0])>1 else None
                # Recover labels for already-running tasks from the former browser
                # client without publishing prompts or stealing a native UI client.
                for entry in running:
                    if len(entry)>3 and isinstance(entry[3],dict) and entry[3].get('client_id') in (self.legacy_client,self.client_id):
                        with self.progress.lock:known=bool(self.progress.jobs.get(entry[1],{}).get('labels'))
                        if not known:self.progress.register(entry[1],entry[2])
                legacy=any(len(row)>3 and isinstance(row[3],dict) and row[3].get('client_id')==self.legacy_client for row in running)
                if legacy:self.legacy_needed.set()
                else:self.legacy_needed.clear()
            except (OSError,ValueError,TypeError,IndexError):
                self.legacy_needed.clear()
            with self.condition:self.data={'resources':resources,'comfyOnline':online,'queueRunning':len(running),'queuePending':len(pending)}
            self.changed();self.stop_event.wait(2)

    def _socket_loop(self,channel,client_id):
        # 标准库 WebSocket（py/ws_client.py）：侧车可能跑在裸 Python 上，
        # 那里既没有 websocket-client 也没有 aiohttp，早先的进度条因此永远连不上。
        while not self.stop_event.is_set():
            if channel=='legacy' and not self.legacy_needed.wait(.5):continue
            ws=None
            try:
                ws=ws_client.connect('127.0.0.1',self.port,
                                     '/ws?'+urlencode({'clientId':client_id}),
                                     origin='http://127.0.0.1:%d'%self.port,timeout=5)
                self._connected(channel,True)
                with self.condition:self.transport_error=''
                while not self.stop_event.is_set() and (channel!='legacy' or self.legacy_needed.is_set()):
                    message=ws.recv(timeout=2)
                    if message is None:continue
                    self._message(message,channel)
            except ws_client.WebSocketClosed:
                with self.condition:self.transport_error='ComfyUI 进度连接已断开，正在重连'
                self.stop_event.wait(2)
            except Exception:
                with self.condition:self.transport_error='正在重新连接 ComfyUI 进度服务'
                self.stop_event.wait(2)
            finally:
                if ws is not None:
                    try:ws.close()
                    except Exception:pass
                self._connected(channel,False)

    def _message(self,message,channel):
        if len(message)>2*1024*1024:return
        try:self.progress.ingest(json.loads(message),channel)
        except (ValueError,TypeError,KeyError,OverflowError):pass

    def _connected(self,channel,connected):
        with self.condition:self.connections[channel]=connected
        if channel=='primary':
            if connected:self.primary_ready.set()
            else:self.primary_ready.clear()
        self.changed()

    def snapshot(self):
        self.start()
        with self.condition:
            data=copy.deepcopy(self.data);revision=self.revision
            data.update(version=1,instanceId=self.instance_id,clientId=self.client_id,revision=revision,
                        progressConnected=any(self.connections.values()),progressMessage='' if any(self.connections.values()) else self.transport_error,
                        serverTime=time.time()*1000)
        data['jobs']=self.progress.snapshot()
        # 显存档位跟快照一起走：前端建图时直接读，不用再发一次请求。
        data['vramTier']=vram_tier(data.get('resources'))
        # 探针跟快照一起走，前端可直接显示「缺哪些包」。
        data['deps']=deps_probe()
        return data

    def wait(self,revision,timeout=10):
        with self.condition:self.condition.wait_for(lambda:self.revision!=revision or self.stop_event.is_set(),timeout)

    def close(self):self.stop_event.set();self.changed()
