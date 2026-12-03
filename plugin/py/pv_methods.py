# -*- coding: utf-8 -*-
"""pv_methods.py —— 预览版 H 类的 3D 场景 / 工作流方法，原样搬到老版本侧车。

生成物：tools/port_preview_methods.mjs。只改了两处路径口径：
  _model_source_cache_path() → _data_root()（侧车工作目录下的 data 根）
  HERE                       → PY_DIR（py 模块所在目录）
方法体其余部分与预览版逐行一致，包括报错文案与参数校验。
"""

import json
import mimetypes
import os
import subprocess
import sys
import tempfile

from pv_support import _references, _data_root, _runtime_monitor, _runtime_events, _prompt_translator
from sidecar_aline import BOUND_SIDECAR_PORT
from sidecar_state import CFG

PY_DIR = os.path.dirname(os.path.abspath(__file__))
_SCENE3D_WINDOW_PROCESS = None
POSE_JOBS = None


def pose_jobs():
    """PoseJobs 需要一个"扩写任务表"，老版本在 sidecar_aline.EXPANSIONS 里。"""
    global POSE_JOBS
    if POSE_JOBS is None:
        from scene3d_ai_pose import PoseJobs
        from expansions import EXPANSIONS
        POSE_JOBS = PoseJobs(EXPANSIONS)
    return POSE_JOBS


class PvMixin(object):
    """class H(PvMixin, BaseHTTPRequestHandler) —— 预览版那批 self._scene3d_* 方法。"""

    def _scene3d_store(self):
        from scene3d_store import SceneStore
        return SceneStore(os.path.join(os.path.dirname(_data_root()),'scene3d'))

    def _scene3d_captures(self):
        from scene3d_captures import CaptureStore
        return CaptureStore(self._scene3d_store().root,_references())

    def _scene3d_joint_review(self):
        from scene3d_joint_review import JointReviewStore
        with open(os.path.join(PY_DIR,'scene3d','catalog.json'),encoding='utf8') as stream:
            catalog=json.load(stream)
        return JointReviewStore(self._scene3d_store().root/'developer',catalog)

    def _scene3d_drafts(self):
        from scene3d_drafts import DraftStore
        return DraftStore(self._scene3d_store().root)

    def _open_scene3d_window(self, body):
        channel=str(body.get('channel') or '')
        origin=str(body.get('origin') or '')
        if not __import__('re').fullmatch(r'[a-f0-9-]{8,80}', channel):
            raise ValueError('3D 编辑会话无效')
        if not (origin.startswith('http://127.0.0.1:') or origin.startswith('http://localhost:') or origin.startswith('http://[::1]:')):
            raise ValueError('3D 编辑来源无效')
        if body.get('instance') and str(body.get('instance')) != CFG.get('instanceId', ''):
            raise ValueError('3D 编辑实例不匹配')
        scene=str(body.get('scene') or '')
        if not __import__('re').fullmatch(r'[A-Za-z0-9_-]{0,80}', scene):
            raise ValueError('3D 场景标识无效')
        width=max(320,min(4096,int(body.get('w') or 896)))
        height=max(320,min(4096,int(body.get('h') or 1152)))
        from urllib.parse import urlencode
        theme_raw=body.get('theme') or {}
        theme_tokens={}
        if isinstance(theme_raw,dict):
            for key,value in theme_raw.items():
                if isinstance(key,str) and __import__('re').fullmatch(r'--cc-[a-z-]{1,40}',key) and isinstance(value,str) and 0 < len(value) < 200:
                    theme_tokens[key]=value
        params={'channel':channel,'origin':origin,'instance':CFG.get('instanceId',''),'scene':scene,'w':width,'h':height,'draft':'1','theme':json.dumps(theme_tokens,separators=(',',':')) if theme_tokens else ''}
        if body.get('anima'): params['anima']='1'
        query=urlencode(params)
        url='http://127.0.0.1:%d/scene3d/editor.html#%s' % (BOUND_SIDECAR_PORT, query)
        script=os.path.join(PY_DIR,'scene3d_window.py')
        from scene3d_windows import LOCK, current, restore, remember
        global _SCENE3D_WINDOW_PROCESS
        with LOCK:
            existing=current(PY_DIR, CFG.get('instanceId',''))
            if existing:
                if existing.get('draft') and existing['channel'] != channel:
                    raise ValueError('另一个 3D 场景窗口仍在编辑，请先关闭该窗口后重试')
                restore(existing)
                return {'ok':True,'reused':True,'channel':existing['channel'],'draft':bool(existing.get('draft')),'ready':existing.get('ready',True)}
            if _SCENE3D_WINDOW_PROCESS and _SCENE3D_WINDOW_PROCESS.poll() is None:
                raise ValueError('3D 编辑窗口仍在启动，请稍后重试')
            from editor_runtime import require_editor
            require_editor('scene3d', PY_DIR, quick=True)
            self._scene3d_drafts().open(channel)
            log_path=os.path.join(tempfile.gettempdir(),'dsh-scene3d-window.log')
            with open(log_path,'ab') as log_file:
                _SCENE3D_WINDOW_PROCESS=subprocess.Popen([sys.executable,script,url],cwd=PY_DIR,
                stdin=subprocess.DEVNULL,stdout=log_file,stderr=log_file,
                start_new_session=os.name!='nt')
            remember(PY_DIR, CFG.get('instanceId',''), _SCENE3D_WINDOW_PROCESS.pid, channel, draft=True, backend='electron')
            return {'ok':True,'url':url,'channel':channel,'draft':True,'ready':False}

    def _scene3d_window_status(self):
        from scene3d_windows import current
        existing=current(PY_DIR, CFG.get('instanceId',''))
        proc=_SCENE3D_WINDOW_PROCESS
        return {'running':bool(existing or (proc and proc.poll() is None)),
                'channel':existing['channel'] if existing else '',
                'ready':bool(existing and existing.get('ready',True)),
                'error':existing.get('error','') if existing else ('Electron 编辑器启动失败，请查看 dsh-scene3d-window.log' if proc and proc.poll() not in (None,0) else '')}

    def _scene3d_get(self,p):
        try:
            if p.startswith('/scene3d/ai-pose/progress/'):
                self._json(200,POSE_JOBS.status(p.rsplit('/',1)[-1]));return
            if p.startswith('/scene3d/captures/image/'):
                parts=p.split('/')
                if len(parts)!=7:raise ValueError('截图路径无效')
                data=self._scene3d_captures().image(*parts[4:]);self.send_response(200);self.send_header('Content-Type','image/png');self.send_header('Content-Length',str(len(data)));self.send_header('Cache-Control','no-store');self._cors();self.end_headers();self.wfile.write(data);return
            if p=='/scene3d/joint-review':self._json(200,self._scene3d_joint_review().read());return
            if p.startswith('/scene3d/drafts/'):
                row=self._scene3d_drafts().read(p.rsplit('/',1)[-1])
                if p.startswith('/scene3d/drafts/state/'):
                    row=self._scene3d_drafts().state(row)
                self._json(200,row);return
            if p.startswith('/scene3d/transfer/'):
                from scene3d_store import ID
                from pathlib import Path
                key=p[len('/scene3d/transfer/'): ]
                if not ID.fullmatch(key):raise ValueError('编辑会话无效')
                file=self._scene3d_store().root/'transfers'/(key+'.json')
                self._json(200,json.loads(file.read_text(encoding='utf8')) if file.is_file() and not file.is_symlink() else {});return
            if p.startswith('/scene3d/scenes/') and p.endswith('/cover'):
                key=p[len('/scene3d/scenes/'):-len('/cover')]
                data=self._scene3d_store().cover(key)
                self.send_response(200);self.send_header('Content-Type','image/jpeg');self.send_header('Content-Length',str(len(data)));self.send_header('Cache-Control','no-store');self.send_header('X-Content-Type-Options','nosniff');self._cors();self.end_headers();self.wfile.write(data);return
            if p=='/scene3d/scenes':self._json(200,self._scene3d_store().list());return
            if p.startswith('/scene3d/scenes/'):self._json(200,self._scene3d_store().read(p[len('/scene3d/scenes/'): ]));return
            if p=='/scene3d/catalog':
                with open(os.path.join(PY_DIR,'scene3d','catalog.json'),encoding='utf8') as stream:self._json(200,json.load(stream))
                return
            from pathlib import Path
            from urllib.parse import unquote
            base=Path(PY_DIR,'scene3d').resolve();file=base/unquote(p[len('/scene3d/'):])
            if file.is_symlink() or not file.resolve().is_relative_to(base) or not file.is_file() or file.suffix not in ('.html','.css','.js','.json','.glb','.txt','.ttf','.hdr','.jpg'):raise ValueError('3D资源不存在')
            from scene3d_assets import asset_etag
            tag=asset_etag(file)
            if self.headers.get('If-None-Match')==tag:
                self.send_response(304);self.send_header('ETag',tag);self.send_header('Cache-Control','no-cache');self._cors();self.end_headers();return
            data=file.read_bytes();self.send_response(200);self.send_header('Content-Type',{'js':'text/javascript','glb':'model/gltf-binary','hdr':'application/octet-stream'}.get(file.suffix[1:],mimetypes.guess_type(str(file))[0] or 'application/octet-stream'));self.send_header('Content-Length',str(len(data)));self.send_header('Cache-Control','no-cache');self.send_header('ETag',tag);self.send_header('X-Content-Type-Options','nosniff');self._cors();self.end_headers();self.wfile.write(data)
        except (ValueError,OSError,KeyError) as ex:self._json(400,{'error':str(ex)[:600]})

    def _workflow_get(self, p):
        try:
            from workflow_windows import WINDOWS
            if p.startswith('/workflow/session/'):
                self._json(200, WINDOWS.get(p.rsplit('/', 1)[-1])); return
            from pathlib import Path
            files = {name: Path(PY_DIR, 'workflow', name) for name in
                     ('editor.html', 'react.js', 'react-dom.js', 'react-LICENSE.txt', 'react-dom-LICENSE.txt')}
            files['client.js'] = Path(PY_DIR, 'lib', 'client.js')
            file = files.get(p[len('/workflow/'):])
            if not file or not file.is_file(): raise ValueError('工作流资源不存在')
            data = file.read_bytes()
            self.send_response(200)
            self.send_header('Content-Type', 'text/javascript; charset=utf-8' if file.suffix == '.js' else 'text/html; charset=utf-8' if file.suffix == '.html' else 'text/plain; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self._cors(); self.end_headers(); self.wfile.write(data)
        except (ValueError, OSError) as ex: self._json(400, {'error': str(ex)[:600]})
