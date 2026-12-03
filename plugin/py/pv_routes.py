# -*- coding: utf-8 -*-
"""pv_routes.py —— 从预览版（dsh-comfyui-console-preview）expander.py 机械切出来的新功能路由。

生成物：tools/port_preview_routes.mjs。不要手改结构；要改语义请改本文件里的实现体。

expander.py 的接法（在路由链末尾）：
    import pv_routes as PV
    if PV.handle_get(self, p): return
    if PV.handle_post(self, p, body, n): return
"""

import importlib.util
import json
import os
import subprocess
import sys
import time
import urllib.parse

from pv_support import (_bound_port, _data_root, _prompt_translator, _reference_documents,
                        _references, _runtime_events, _runtime_monitor, PY_DIR)


# ---------------------------------------------------------------- 宿主全局补齐
# 2026-11-28：本文件是从预览版 expander.py 机械切出来的，切的时候把宿主模块的
# 几个全局名（CFG / HERE / _translation / load_routes / _http_json / pick_model /
# _post_services / COMFY）一起留在了原处。这些名字在函数体里被引用，模块求值不报错，
# 只有真的调到那条路由才抛 NameError，然后被 except 兜成 400/503 —— 面板上只看到
# 「功能没反应」，看不到是名字没定义。
#
# 一律用函数内延迟 import：这几个模块（sidecar_aline / sidecar_routes / sidecar_util /
# sidecar_state）加载期有较重副作用，放在模块顶层会拖慢启动、也容易撞循环 import。

def _cfg():
    """真正在用的 config.json 内容。sidecar_state 在 import 期就 load 了它。"""
    try:
        from sidecar_state import CFG
        return CFG if isinstance(CFG, dict) else {}
    except Exception:
        return {}


def _prompt_translate_deps():
    """prompt_translation.PromptTranslator.translate 需要的四个依赖。"""
    from sidecar_aline import _translation
    from sidecar_routes import load_routes
    from sidecar_util import _http_json, pick_model
    return _translation, load_routes, _http_json, pick_model


def _post_services():
    from sidecar_aline import _post_services as fn
    return fn()

# 控制通道与姿势任务队列：预览版把它们当模块级全局用，机械切出来时没带过来。
# 这里按需建单例（pv_routes 在本进程里只 import 一次，等于全进程唯一）。
_SCENE_CONTROL = None


def _scene_control():
    global _SCENE_CONTROL
    if _SCENE_CONTROL is None:
        from scene3d_control import SceneControl
        _SCENE_CONTROL = SceneControl()
    return _SCENE_CONTROL


def _pose_jobs():
    import pv_methods
    return pv_methods.pose_jobs()

def handle_get(self, p):
    if p == '/quick-edit/status':
        try:
            import quick_edit
            self._json(200, quick_edit.status())
        except Exception as ex:
            self._json(503, {'error': str(ex)[:600]})
        return True
    if p.startswith('/workflow/'):
        self._workflow_get(p)
        return True
    if p == '/scene3d/window/status':
        self._json(200,self._scene3d_window_status())
        return True
    if p.startswith('/scene3d/'):
        self._scene3d_get(p)
        return True
    if p.startswith('/reference-documents/'):
        try:self._json(200,_reference_documents().read(p[len('/reference-documents/'):]))
        except (ValueError,OSError) as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p.startswith('/references/'):
        try:
            data=_references().read(p[len('/references/'):])
            self.send_response(200);self.send_header('Content-Type','image/png');self.send_header('Content-Length',str(len(data)));self.send_header('Cache-Control','private, max-age=86400');self._cors();self.end_headers();self.wfile.write(data)
        except (ValueError,OSError) as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/runtime/status':
        self._json(200, _runtime_monitor().snapshot())
        return True
    if p == '/runtime/events':
        _runtime_events(self)
        return True
    if p == '/comfy/online':
        # UI 轮询专用：只检测 ComfyUI API，避免队列接口阻塞导致状态误判。
        # 2026-11-28：原来注释和代码挤在一行，"#" 把 self._json(...) 整个吞掉，
        # 这条路由实际返回空 200。补成可用实现（expander.py L873 有同名分支，正常走不到）。
        try:
            from sidecar_aline import COMFY as _COMFY
            _run = bool(_COMFY.running())
        except Exception:
            _run = False
        self._json(200, {'running': _run})
        return True


def handle_post(self, p, body, size):
    if p in ('/quick-edit/repair', '/quick-edit/segment', '/quick-edit/cancel', '/quick-edit/model', '/quick-edit/segment-model'):
        try:
            import quick_edit
            n = int(self.headers.get('Content-Length') or 0)
            limit = quick_edit.MAX_BODY if p.endswith(('/repair', '/segment')) else 1024
            if not 0 < n <= limit or self.headers.get('Content-Type', '').split(';')[0] != 'application/json':
                self._json(413, {'error': '修图请求大小或格式不正确'})
                return
            raw = self.rfile.read(n)
            if len(raw) != n:
                raise ValueError('修图上传中断')
            payload = json.loads(raw)
            if not isinstance(payload, dict):
                raise ValueError('修图参数必须为对象')
            if p.endswith('/segment-model'):
                self._json(200, quick_edit.install_segment_models())
            elif p.endswith('/model'):
                self._json(200, quick_edit.install_model())
            elif p.endswith('/cancel'):
                self._json(200, quick_edit.cancel(payload.get('request_id')))
            else:
                if p.endswith('/segment'):
                    payload['mode'] = 'segment'
                data = quick_edit.process(payload)
                self.send_response(200)
                self.send_header('Content-Type', 'image/png')
                self.send_header('Content-Length', str(len(data)))
                self.send_header('Cache-Control', 'no-store')
                self._cors(); self.end_headers(); self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except quick_edit.EditCancelled:
            self._json(200, {'cancelled': True})
        except Exception as ex:
            self._json(400, {'error': str(ex)[:600]})
        # 2026-11-28：这里原来是裸 return（下一行 return True 永远走不到）。
        # handle_post 返回 None 会让调用方 expander 判 falsy 继续往下走，
        # 最后落到 self.rfile.read(n) 重读已被消费的 body —— 该请求线程阻塞到超时。
        return True
    if p == '/references':
        try:
            n=int(self.headers.get('Content-Length') or 0)
            if self.headers.get('Content-Type','').split(';')[0]!='image/png' or not 0<n<=32*1024*1024:
                self._json(413,{'error':'参考图须为不超过 32 MiB 的 PNG'});return
            data=self.rfile.read(n)
            if len(data)!=n:raise ValueError('参考图上传中断')
            self._json(200,_references().save(data))
        except (ValueError,OSError) as ex:self._json(400,{'error':str(ex)[:600]})
        # 2026-11-28：同上，裸 return 让调用方以为没处理，会再补一份 404 响应 ——
        # 同一个 socket 上写第二份响应头，浏览器看到的是空响应 / 协议错。
        return True
    if p == '/reference-documents':
        try:self._json(200,_reference_documents().save(body))
        except (ValueError,OSError) as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/workflow/window' or p.startswith('/workflow/session/'):
        try:
            from workflow_windows import WINDOWS
            if p == '/workflow/window':
                result = WINDOWS.open(body, _bound_port(), _cfg().get('instanceId', ''), PY_DIR)
            else:
                result = WINDOWS.save(p.rsplit('/', 1)[-1], body, _post_services()[0])
            self._json(200, result)
        except Exception as ex: self._json(400, {'error': str(ex)[:600]})
        return True
    if p == '/scene3d/captures':
        try:
            from scene3d_captures import handle_capture
            self._json(200,handle_capture(self._scene3d_captures(),self._scene3d_drafts(),self._scene3d_store(),body))
        except (ValueError,OSError,TypeError,KeyError) as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/ai-pose/cancel':
        try:
            request_id=body.get('request_id')
            if not isinstance(request_id,str) or not request_id.startswith('pose-'):raise ValueError('姿势请求编号无效')
            _pose_jobs().cancel(request_id);self._json(200,{'ok':True})
        except ValueError as ex:self._json(400,{'error':str(ex)})
        return True
    if p == '/scene3d/ai-pose':
        try:
            from scene3d_ai_pose import validate_scene
            request_id=body.get('request_id')
            if not isinstance(request_id,str) or not request_id.startswith('pose-'):raise ValueError('姿势请求编号无效')
            validate_scene(body.get('scene'))
            self._json(200,_pose_jobs().run(request_id,body))
        except ValueError as ex:self._json(400,{'error':str(ex)[:600]})
        except Exception as ex:self._json(502,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/control/enqueue':
        try:
            operations=body.get('operations')
            if not isinstance(operations,list) or not 1<=len(operations)<=256:raise ValueError('控制指令无效')
            self._json(200,{'ok':True,'id':_scene_control().enqueue(operations,body.get('channel',''))})
        except ValueError as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/control/pending':
        try:self._json(200,{'commands':_scene_control().pending(body.get('channel',''))})
        except Exception as ex:self._json(500,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/control/done':
        try:self._json(200,{'ok':True,'remaining':_scene_control().done(body)})
        except Exception as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/control/last':
        try:self._json(200,_scene_control().last_result(body.get('channel','')))
        except Exception as ex:self._json(500,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/joint-review':
        try:self._json(200,self._scene3d_joint_review().update(body))
        except (ValueError,OSError,TypeError,KeyError) as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/window':
        try:self._json(200,self._open_scene3d_window(body))
        except (ValueError,OSError,subprocess.SubprocessError) as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/drafts':
        try:
            drafts=self._scene3d_drafts();key=body.get('channel');action=body.get('action')
            if action=='cleanup':drafts.cleanup();result={'ok':True}
            elif action=='open':result=drafts.state(drafts.open(key))
            elif action=='save':result=drafts.state(drafts.update(key,body))
            elif action=='capture':result=drafts.capture(key)
            elif action=='capture-ack':result=drafts.capture_ack(key,body.get('token'))
            elif action=='resume':result=drafts.resume(key)
            elif action=='touch':result=drafts.touch(key)
            elif action=='release':result=drafts.release(key)
            elif action=='apply':result=drafts.apply(key,_references().info((body.get('asset') or {}).get('id')))
            else:raise ValueError('未知临时场景操作')
            self._json(200,result)
        except (ValueError,OSError,TypeError,KeyError) as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/transfer':
        try:
            from scene3d_store import ID
            from pathlib import Path
            key=body.get('channel','');kind=body.get('type');scene_id=body.get('sceneId','')
            if not isinstance(key,str) or not ID.fullmatch(key) or kind not in ('dsh-scene3d-saved','dsh-scene3d-apply'):raise ValueError('编辑会话无效')
            store=self._scene3d_store()
            record=store.read(scene_id) if scene_id else {'name':'未命名场景'}
            result={'channel':key,'type':kind,'sceneId':scene_id,'name':record['name'],'revision':str(time.time_ns())}
            if kind=='dsh-scene3d-apply':
                if not scene_id:raise ValueError('请先保存场景')
                result['asset']=_references().info((body.get('asset') or {}).get('id'))
            folder=store.root/'transfers';folder.mkdir(exist_ok=True);temp=folder/('.'+key+'-'+result['revision']+'.tmp')
            temp.write_text(json.dumps(result,ensure_ascii=False),encoding='utf8');os.replace(temp,folder/(key+'.json'));self._json(200,result)
        except (ValueError,OSError,TypeError,KeyError) as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/scene3d/scenes':
        try:
            if body.get('action')=='delete':
                key=body.get('id');self._scene3d_store().read(key)
                self._scene3d_captures().delete_scene(key);self._scene3d_store().delete_cover(key);self._scene3d_store().path(key).unlink();self._json(200,{'ok':True});return
            from scene3d_captures import save_scene_album
            self._json(200,save_scene_album(self._scene3d_store(),self._scene3d_captures(),self._scene3d_drafts(),body))
        except (ValueError,OSError,TypeError) as ex:self._json(400,{'error':str(ex)[:600]})
        return True
    if p == '/references/prepare':
        try:self._json(200,_references().prepare(body.get('id')))
        except Exception as ex:self._json(400,{'error':'参考图准备失败：'+str(ex)[:600]})
        return True
    if p == '/prompt/translate':
        try:
            result = _prompt_translator().translate(body, *_prompt_translate_deps())
            self._json(200, result)
        except ValueError as ex:
            self._json(400, {'error':str(ex)})
        except Exception as ex:
            self._json(503, {'error':str(ex)})
        return True

