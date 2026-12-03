# -*- coding: utf-8 -*-
"""pv_support.py -- from preview expander.py (references / runtime / prompt translation)."""

import importlib.util
import json
import os
import threading
import time

from sidecar_state import CFG, COMFY_PORT, WORK_DIR

PY_DIR = os.path.dirname(os.path.abspath(__file__))


def _data_root():
    root = os.path.join(WORK_DIR, 'data')
    try:
        os.makedirs(root, exist_ok=True)
    except OSError:
        pass
    return root


def _load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(PY_DIR, filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_REFERENCE_IMAGES = None
_REFERENCE_LOCK = threading.Lock()
_REFERENCE_DOCUMENTS = None


def _references():
    global _REFERENCE_IMAGES
    with _REFERENCE_LOCK:
        if _REFERENCE_IMAGES is None:
            module = _load_module('dsh_reference_images', 'reference_images.py')
            _REFERENCE_IMAGES = module.ReferenceImages(
                os.path.join(_data_root(), 'reference_images'),
                lambda: 'http://127.0.0.1:%d' % COMFY_PORT)
        return _REFERENCE_IMAGES


def _reference_documents():
    global _REFERENCE_DOCUMENTS
    references = _references()
    with _REFERENCE_LOCK:
        if _REFERENCE_DOCUMENTS is None:
            module = _load_module('dsh_reference_editor_store', 'reference_editor_store.py')
            _REFERENCE_DOCUMENTS = module.ReferenceEditorDocuments(references)
        return _REFERENCE_DOCUMENTS


_RUNTIME_MONITOR = None
_RUNTIME_MONITOR_LOCK = threading.Lock()


def _runtime_monitor():
    global _RUNTIME_MONITOR
    with _RUNTIME_MONITOR_LOCK:
        if _RUNTIME_MONITOR is None:
            module = _load_module('dsh_runtime_monitor', 'runtime_monitor.py')
            _RUNTIME_MONITOR = module.RuntimeMonitor(COMFY_PORT, CFG.get('instanceId', ''))
        return _RUNTIME_MONITOR


def _runtime_events(handler):
    monitor = _runtime_monitor()
    handler.protocol_version = 'HTTP/1.1'
    handler.send_response(200)
    handler.send_header('Content-Type', 'text/event-stream; charset=utf-8')
    handler.send_header('Cache-Control', 'no-cache, no-store')
    handler.send_header('Connection', 'close')
    handler._cors()
    handler.end_headers()
    revision = -1
    try:
        while not monitor.stop_event.is_set():
            data = monitor.snapshot()
            if data['revision'] != revision:
                handler.wfile.write(('data: ' + json.dumps(data, ensure_ascii=False) + '\n\n').encode('utf8'))
                revision = data['revision']
            else:
                handler.wfile.write(b': keepalive\n\n')
            handler.wfile.flush()
            time.sleep(.1)
            monitor.wait(revision, 10)
    except (BrokenPipeError, ConnectionResetError, OSError):
        pass


_PROMPT_TRANSLATOR = None
_TRANSLATION_LOCK = threading.Lock()


def _prompt_translator():
    global _PROMPT_TRANSLATOR
    with _TRANSLATION_LOCK:
        if _PROMPT_TRANSLATOR is None:
            module = _load_module('dsh_prompt_translation', 'prompt_translation.py')
            _PROMPT_TRANSLATOR = module.PromptTranslator()
        return _PROMPT_TRANSLATOR


def _bound_port():
    """Actual sidecar listen port.

    expander.py 以 __main__ 运行时，`import expander` 会得到**另一个模块对象**，
    拿不到真正的 BOUND_PORT；所以先读 __main__ 与本模块的回写值，最后退回 argv。
    """
    import sys as _sys
    for owner in (_sys.modules.get('__main__'), _sys.modules.get(__name__),
                  _sys.modules.get('expander')):
        port = getattr(owner, 'BOUND_PORT', 0) if owner is not None else 0
        try:
            port = int(port or 0)
        except (TypeError, ValueError):
            port = 0
        if port:
            return port
    argv = list(getattr(_sys, 'argv', None) or [])
    for i, a in enumerate(argv):
        if a == '--port' and i + 1 < len(argv):
            try:
                return int(argv[i + 1])
            except (TypeError, ValueError):
                return 0
        if a.startswith('--port='):
            try:
                return int(a.split('=', 1)[1])
            except (TypeError, ValueError):
                return 0
    return 0
# ---------------------------------------------------------------- 特性自检
FEATURE_VERSIONS = {
    'referenceImagesVersion': 1,
    'referenceDocumentsVersion': 1,
    'quickEditVersion': 3,
    'imageEditorExportsVersion': 2,
    'runtimeMonitorVersion': 1,
    'scene3dDraftsVersion': 2,
    'nativeEditorsVersion': 1,
}


def _editor_exports_wired():
    """editor_exports.py 目前只有三个纯函数（original_params / annotated_png / save_unique），
    没有任何路由入口，expander.py 也从没 import 过它。

    只凭「文件存在」就报版本，前端会认为功能可用、点下去调 /outputs/editor-export → 404，
    而界面上一点提示都没有。

    所以要两道都过才算接入：
      1. editor_exports.py 里真的导出了 handle()
      2. expander.py 真的 import 了它（否则 handle 写了也没人调，照样 404）
    只查第 1 点不够 —— 光在文件里写个 handle() 不代表路由挂上了。
    """
    path = os.path.join(PY_DIR, 'editor_exports.py')
    if not os.path.isfile(path):
        return False
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as fh:
            if 'def handle(' not in fh.read():
                return False
    except OSError:
        return False
    try:
        with open(os.path.join(PY_DIR, 'expander.py'), 'r', encoding='utf-8', errors='replace') as fh:
            src = fh.read()
    except OSError:
        return False
    return ('import editor_exports' in src) or ('from editor_exports' in src)


def feature_check():
    """预览版前端用 /feature-check 判断侧车够不够新；这里按实际装上的模块回答。

    只有对应资源真的存在，才把版本号报出去 —— 免得前端以为能用、一点就报错。

    0.9.0：原生编辑器（3D / 工作流）除 .py 之外还依赖静态资源。判断依据与
    editor_runtime.FILES 对齐，逐个查真实文件而不是只看目录名 —— 目录在、
    里面的 main.cjs 不在，点开照样 400。
      3D    ：py/desktop/{main,preload}.cjs + py/lib/scene3d.js + py/scene3d/
      工作流：py/workflow/{editor.html,react.js} + py/lib/workflow_window.js
    工作流那套静态资源从未随任何一版分发过（连 _archive 里都没有），所以这项
    恒为 0；3D 的资源随包分发后应当报出真实版本号。
    """
    present = lambda name: os.path.isfile(os.path.join(PY_DIR, name))
    has_dir = lambda name: os.path.isdir(os.path.join(PY_DIR, name))
    has_rel = lambda rel: os.path.isfile(os.path.join(PY_DIR, *rel.split('/')))

    out = {}
    out['referenceImagesVersion'] = FEATURE_VERSIONS['referenceImagesVersion'] if present('reference_images.py') else 0
    out['referenceDocumentsVersion'] = FEATURE_VERSIONS['referenceDocumentsVersion'] if present('reference_editor_store.py') else 0
    out['quickEditVersion'] = FEATURE_VERSIONS['quickEditVersion'] if present('quick_edit.py') else 0
    out['imageEditorExportsVersion'] = FEATURE_VERSIONS['imageEditorExportsVersion'] if _editor_exports_wired() else 0
    out['runtimeMonitorVersion'] = FEATURE_VERSIONS['runtimeMonitorVersion'] if present('runtime_monitor.py') else 0

    scene3d_ready = (
        present('scene3d_drafts.py')
        and present('electron_runtime.py')
        and has_rel('desktop/main.cjs')
        and has_rel('desktop/preload.cjs')
        and has_rel('lib/scene3d.js')
        and has_dir('scene3d')
    )
    out['scene3dDraftsVersion'] = FEATURE_VERSIONS['scene3dDraftsVersion'] if scene3d_ready else 0

    workflow_ready = (
        present('scene3d_windows.py')
        and present('workflow_windows.py')
        and present('electron_runtime.py')
        and has_rel('desktop/main.cjs')
        and has_rel('workflow/editor.html')
        and has_rel('lib/workflow_window.js')
    )
    out['nativeEditorsVersion'] = FEATURE_VERSIONS['nativeEditorsVersion'] if workflow_ready else 0
    return out