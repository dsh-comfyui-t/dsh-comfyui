# -*- coding: utf-8 -*-
"""提示词扩写 sidecar + ComfyUI 生命周期管理。

两个职责：
  A) 提示词扩写 —— 本地 8B 优先，不通走 DeepSeek（浏览器直连 LLM 会被 CORS/密钥卡住）
  B) ComfyUI 的按需启停 —— 本进程只有 ~27 MB，所以让它常驻当"启动器"，
     ComfyUI（~880 MB 内存 + 显存）按需拉起、闲置自动卸载模型。

为什么把 B 放在这里而不是 DSH 插件里：
  DSH 的客户端页面碰不到进程；host 插件能起但不能在"用户打开页面时"被触发。
  而一个常驻的本地 HTTP 服务两者都能做到，且 CORS 已验证可用。

端点：
  GET  /health              健康检查
  POST /expand              {text, negative} -> {positive, negative, model}
  GET  /comfy/status        -> {running, idle_seconds, auto_unload_in}
  POST /comfy/start         确保 ComfyUI 在跑（不在就拉起），并重置闲置计时
  POST /comfy/touch         重置闲置计时（页面有活动时调）
  POST /comfy/unload        让 ComfyUI 卸载模型、释放显存（进程留着，下次加载快）
  POST /comfy/stop          彻底关掉 ComfyUI 进程（连内存一起还）
  POST /open                {filename, subfolder} -> 在资源管理器里定位这张出图

闲置策略：超过 AUTO_UNLOAD_SECONDS 没有 comfy/* 活动 -> 自动 unload（不杀进程）。
"""
import argparse
import json
import mimetypes
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# --- 本机补丁 2026-10-21：自己把脚本目录加进 sys.path --------------------
# ⚠️ ComfyUI 便携版的 python_embeded 里有 python313._pth，解释器处于**隔离模式**：
#    sys.path 完全由 ._pth 决定，**不会**把脚本所在目录放进 sys.path[0]
#    （普通 Python 会）。实测：
#        sys.path[0] = E:\ComfyUI\ComfyUI_windows_portable\ComfyUI
#        插件目录在 sys.path 里: False
#    0.1.0 的 expander.py 是单文件、不 import 兄弟模块，所以什么解释器都能跑；
#    拆成 9 个 sidecar_*.py 之后，用 python_embeded\pythonw.exe 启动就是
#        ModuleNotFoundError: No module named 'sidecar_util'
#    并且进程 code=1 秒退 -> host 保活每 15s 重试，永远起不来。
#    这里补上，不再依赖解释器的默认行为。
_HERE = os.path.dirname(os.path.abspath(__file__))
_PKG = os.path.dirname(_HERE)   # 包根：work\ 等运行目录在这里
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
# --- 补丁结束 -----------------------------------------------------------


def _kick_cleanup():
    """一个月一次的历史清理（本次存储整理）。

    为什么挂在侧车启动上：插件的备份、构建存档、过程图会一直长，而用户不会记得
    手动清。挂在启动就变成"只要在用就会清"，不需要额外的常驻进程，也不依赖用户
    装计划任务。真正判断周期的是 cleanup.py 的 --auto（读 _archive\\.last-cleanup.json），
    侧车每次启动都会起一个子进程，但一个月内只真正动作一次。

    必须彻底旁路：detached 子进程 + DEVNULL + 全 catch。清理失败（文件被占用、
    权限不足）绝不能连累侧车启动 —— 这台机器上侧车起不来等于整个绘图台不可用。
    """
    try:
        import subprocess
        script = os.path.join(_PKG, 'tools', 'cleanup.py')
        if not os.path.isfile(script):
            return
        kw = {}
        if os.name == 'nt':
            kw['creationflags'] = 0x00000008 | 0x00000200   # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        subprocess.Popen([sys.executable, script, '--auto'], cwd=_PKG,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kw)
    except Exception:
        pass


# --- 本机补丁 2026-10-15 -------------------------------------------------
# 中文版 Windows 下 sys.stdout/stderr 默认 GBK；插件打印 '✗' / '✓' 这类字符时
# 会抛 UnicodeEncodeError 并**立刻结束整个进程**（实测：sidecar 一启动就 code=1，
# 日志只留下崩溃栈，真正的错误被自己的报错盖住）。强制 UTF-8 + 容错。

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
# --- 补丁结束 -----------------------------------------------------------

# 无状态工具函数已拆出（见 sidecar_util.py），此处导入以保持原调用点不变
from sidecar_util import (
    _NO_WINDOW,
    _dedupe,
    _dl_to,
    _hide_kwargs,
    _http_json,
    _http_post_nojson,
    _is_cjk,
    _models_list,
    _nl_unknown_ok,
    _norm_dir,
    _png_size,
    _port_already_serving,
    _port_open,
    _reveal_in_explorer,
    _rid,
    _scan_loras,
    _sha256_file,
    _slug,
    _tags,
    pick_model,
)
from sidecar_selfupdate import check_update

# 配置与模块级状态在 sidecar_state.py（0.5.4 起）
from sidecar_state import (
    HERE,
    CONFIG,
    PKG_JSON,
    STARTED_AT,
    KNOWN_CFG_KEYS,
    _pkg_meta,
    _PKG,
    VERSION_LOADED,
    CONFIG_VERSION,
    _load_cfg,
    CFG,
    COMFY_ROOT,
    COMFY_BASE,
    BACKEND_MODE,
    MANAGED,
    COMFY_PY,
    COMFY_MAIN,
    COMFY_PORT,
    WORK_DIR,
    CREDS,
    COMFY_EXTRA_ARGS,
    AUTO_UNLOAD_SECONDS,
    WATCH_INTERVAL,
    _read_creds,
    _CREDS_CACHE,
    COMFY_INPUT,
    COMFY_PATCHES,
)

# ComfyUI 进程管理在 sidecar_comfy.py（0.5.4 起）
from sidecar_comfy import (
    _comfy_exe,
    Comfy,
    StartupCancelled,
    kill_managed_comfy,
)

# 启动进度 / 取消 / 后台日志（2026-10-31）
from startup_progress import TRACKER


def _comfy_log_paths():
    """ComfyUI 的 stdout / stderr 落到哪。_launch() 里固定写这两个文件名。"""
    return {
        'stdout': os.path.join(WORK_DIR, 'comfy-stdout.log'),
        'stderr': os.path.join(WORK_DIR, 'comfy-stderr.log'),
    }


class _StartupProgress:
    """把 TRACKER 包成 Comfy.start(progress=...) 要的形状。

    每次 phase() 顺带灌一次日志增量 —— 启动期间前端每秒轮询，靠这个拿到输出。
    """

    def __init__(self, attempt_id):
        self.aid = str(attempt_id)

    def phase(self, text, pid=None):
        TRACKER.phase(self.aid, text, pid)
        TRACKER.pump_logs(self.aid, _comfy_log_paths())

    def cancelled(self):
        return TRACKER.cancelled(self.aid)

    def spawn(self, factory):
        """Comfy.start() 用它拉起进程：取消检查与 Popen 原子完成。"""
        return TRACKER.spawn(self.aid, factory)


def _reap_own_process(attempt_id):
    """取消后回收「本次启动自己拉起的」进程。

    `Comfy.start()` 抛 StartupCancelled 时，进程可能已经 Popen 出来了 ——
    只是还没等到端口就绪。不管它就会留成孤儿，用户以为停了其实还在跑，
    占着显存还抢 8188。这里按 TRACKER 记下的 PID 精确回收。

    不碰外部服务：已经在跑的 ComfyUI 会走 serving() 提前返回，
    根本不会走到可取消的路径，也就不会有 PID 落在这里。
    """
    snap = TRACKER.snapshot(attempt_id) or {}
    pid = snap.get('pid')
    if not pid:
        return ''
    try:
        COMFY._kill_pid(int(pid))
        COMFY._kill_strays()
        COMFY._wait_port_free(15)
        print('[comfy] 取消启动：已回收本次拉起的进程 PID %s' % pid, flush=True)
        return str(pid)
    except Exception as ex:
        print('[comfy] 取消启动：回收 PID %s 失败 %s' % (pid, ex), flush=True)
        return ''


def _run_startup(attempt_id, mode):
    """后台线程里跑一次完整启动，把结果写回 TRACKER。"""
    prog = _StartupProgress(attempt_id)
    try:
        ok, message = COMFY.start(prog)
        TRACKER.pump_logs(attempt_id, _comfy_log_paths())
        if TRACKER.cancelled(attempt_id) and not ok:
            _reap_own_process(attempt_id)
            TRACKER.mark_cancelled(attempt_id)
            TRACKER.finish(attempt_id, False, '已停止启动')
            return
        TRACKER.finish(attempt_id, ok, message)
    except StartupCancelled:
        killed = _reap_own_process(attempt_id)
        TRACKER.mark_cancelled(attempt_id)
        TRACKER.pump_logs(attempt_id, _comfy_log_paths())
        TRACKER.finish(attempt_id, False,
                      ('已停止启动，已回收进程 PID %s' % killed) if killed else '已停止启动')
    except Exception as ex:
        TRACKER.pump_logs(attempt_id, _comfy_log_paths())
        TRACKER.finish(attempt_id, False, '启动过程出错：%s' % ex)


# 卡的读写与 LLLite 资产在 sidecar_cards.py（0.5.4 起）
from sidecar_dirs import (
    _dir_scan,
    _dir_clear,
    _dir_split,
    _dir_write,
    _dir_del,
)
from sidecar_cards import (
    _cards_scan,
    _cards_write,
    _lllite_root,
    _lllite_tables,
    _cards_import,
    _cards_selfcontained,
    _stage_control_image,
    _stage_lllite_weights,
    _lllite_asset_add,
    _lllite_resolve,
    stage_init_image,
)

# 卡包打包与拆包在 sidecar_pack.py（0.5.4 起）
from sidecar_loras import (
    _loras_list,
    _loras_import_url,
    _loras_import_zip,
    _loras_scan,
    _loras_import_path,
    _loras_import_stream,
    _loras_del,
    _loras_file,
    _loras_rename,
    _loras_move,
)
from sidecar_pack import (
    PACK_MAGIC,
    CORE_EMBED,
    BASE_MODEL,
    _SHA_CACHE,
    _loras_dir,
    _pack_root,
    _sha_cached,
    _pack_sources,
    _resolve_path,
    _pack_build,
    _model_lists,
    _base_mismatch,
    _stylecards_unpack,
    _stylecards_packed,
)

# 见 sidecar_routes.py（0.5.4 起）
from sidecar_routes import (
    ROUTES_FILE,
    _LOCAL_CANDIDATES,
    _PROBE_DIAG,
    _ROUTE_CACHE,
    load_routes,
    load_user_routes,
    save_user_routes,
    probe_local,
    all_routes,
    _all_routes_uncached,
    find_route,
)

# 见 sidecar_llm.py（0.5.4 起）
from sidecar_llm import (
    NL_SYSTEM,
    SYSTEM,
    _QUALITY,
    _BAD_TAGS,
    _CAMERA_BLOCK,
    _CN_MAP,
    _INVENT_BLOCK,
    _EN_DROP,
    _SRC_TXT,
    _CN_DROP,
    _NL_BANNED,
    _NL_POSE,
    _NL_NEG_BASE,
    _keep_cjk,
    _cn_map_tags,
    tidy_nl,
    tidy_expand,
    expand,
    LOCAL_LLM_DIR,
    LOCAL_LLM_PORT,
    _LOCAL_LLM_PID,
    _local_llm_paths,
    _local_llm_models,
    local_llm_status,
    start_local_llm,
    stop_local_llm,
)

# 见 sidecar_config.py（0.5.4 起）
from sidecar_config import (
    _output_dirs,
    _resolve_output,
    _cfg_set,
    _comfy_models,
    _card_validate,
    _set_output_dir,
    _save_dir,
    _set_save_dir,
    _copy_to_save,
)

# 见 sidecar_auth.py（0.5.4 起）
# A 线（preview/8200）功能移植：模型库 / 历史 / 设置等 27 条路由的实现都搬到这里。
# 导入时会读一次配置，比 try_proxy 稳（不依赖 8200 是否在跑）。
try:
    import sidecar_aline as ALINE
except Exception as _aline_err:  # 移植模块坏了不能让整个 sidecar 起不来
    ALINE = None
    print('[aline] 模块导入失败，A 线路由将返回 503:', _aline_err)

# 预览版实验能力的侧车路由（prv 五件套）。同一原则：缺件降级，不阻断启动。
try:
    import pv_routes as PV
    import pv_support
    from pv_methods import PvMixin
except Exception as _pv_err:
    PV = None
    pv_support = None

    class PvMixin(object):
        pass

    print('[pv] 实验模块导入失败，预览版卡片将不可用:', _pv_err)

from sidecar_auth import (
    _LOCAL_ORIGIN_RE,
    _LAN_ORIGIN_RE,
    _OPEN_PATHS,
    _TOKEN_CACHE,
    _origin_ok,
    _token_file,
    _load_or_create_token,
    _token,
    _token_required,
    _auth_ok,
)



# ======================================================================
#  B) ComfyUI 生命周期
# ======================================================================
# 运行时黑框：Windows 上每跑一次控制台程序（netstat / taskkill）都会闪一个窗口。
# 统一用 CREATE_NO_WINDOW + STARTF_USESHOWWINDOW(SW_HIDE) 把它压掉。





COMFY = Comfy()







# 请求体上限分档：普通 JSON 接口与二进制上传分开，避免小接口也吃 256MB
MAX_BODY = 8 << 20            # /expand /cards/write /lllite /config/* ...
MAX_BODY_UPLOAD = 1024 << 20  # 卡包二进制上传：上限 1GB（unpack 是边收边落盘的流式写法，不吃内存）
UPLOAD_PATHS = ('/stylecards/unpack', '/cards/import', '/cards/selfcontained', '/loras/import', '/references')


# ============================================================================
# 提示词代填信箱（0.10.0）
#
# 外部（agent / 脚本）把一段 pos/neg 投递进来，前端轮询取走并填进输入框。
# 侧车进程内存里放一份，同时落盘到 WORK_DIR/prompt-pending.json，
# 侧车重启也不会丢掉还没被取走的那条。
#
# 语义是「取走即删」：GET 读到并返回后立刻清空。前端只有一个轮询者，
# 不会两边抢同一条；万一漏取，下次投递直接覆盖。
# ============================================================================
_PENDING_LOCK = threading.Lock()
# 2026-11-28：投递即通知，前端不再 3 秒轮询。
# 复用同一把锁做条件变量——put 时 notify_all，/prompt/events 的 SSE 线程 wait 醒来就推。
_PENDING_COND = threading.Condition(_PENDING_LOCK)
_PENDING_FILE = os.path.join(WORK_DIR, 'prompt-pending.json')


def _pending_read():
    if os.path.isfile(_PENDING_FILE):
        try:
            with open(_PENDING_FILE, encoding='utf-8') as f:
                d = json.load(f)
            if isinstance(d, dict) and (d.get('pos') or d.get('neg')):
                return d
        except Exception:
            pass
    return None


def _pending_write(item):
    tmp = _PENDING_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(item, f, ensure_ascii=False)
    os.replace(tmp, _PENDING_FILE)


def _pending_clear():
    try:
        if os.path.isfile(_PENDING_FILE):
            os.remove(_PENDING_FILE)
    except Exception:
        pass


def _pending_take():
    """取走并清空。返回 item 或 None。"""
    with _PENDING_LOCK:
        item = _pending_read()
        if item:
            _pending_clear()
        return item


def _pending_take_blocking(timeout):
    """等到有投递（或被 notify）或超时，然后取走。

    SSE 连接每轮调一次：没投递就挂在这儿，CPU 零消耗；投递进来立刻返回。
    超时返回 None，调用方发一行 keepalive 防止中间层掐连接。
    """
    with _PENDING_COND:
        if not _pending_read():
            _PENDING_COND.wait(timeout)
        item = _pending_read()
        if item:
            _pending_clear()
        return item


def _pending_put(body):
    pos = str((body or {}).get('pos') or '').strip()
    neg = str((body or {}).get('neg') or '').strip()
    if not pos and not neg:
        raise ValueError('pos 和 neg 都是空的，没什么可填')
    item = {
        'pos': pos[:20000],
        'neg': neg[:20000],
        'source': str((body or {}).get('source') or 'agent')[:120],
        'ts': int(time.time()),
    }
    with _PENDING_COND:
        _pending_write(item)
        _PENDING_COND.notify_all()
    return item




def _pack_out_dir():
    """0.7.54：卡包落盘目录 = cardsDir 同级「卡包」，不存在就建。"""
    try:
        cd = os.path.abspath(CFG.get('cardsDir') or '') if isinstance(CFG, dict) else ''
    except Exception:
        cd = ''
    base = os.path.dirname(cd) if cd else ''
    d = os.path.join(base, '卡包') if base else os.path.join(os.getcwd(), '卡包')
    if not os.path.isdir(d):
        os.makedirs(d)
    return d


def _reveal_card_target(path, kind):
    """0.7.52：打开某类卡片的落盘位置。path 有值且存在就选中它，否则按 kind 打开目录。"""
    k = str(kind or '').strip().lower()
    raw = str(path or '').strip()
    try:
        cd = os.path.abspath(CFG.get('cardsDir') or '') if isinstance(CFG, dict) else ''
    except Exception:
        cd = ''
    base = os.path.dirname(cd) if cd else ''
    dirs = {
        'cards': cd,
        'style': (os.path.join(base, '\u753b\u98ce') if base else ''),
        'dict': (os.path.join(base, '\u8bcd\u5e93') if base else ''),
        'pack': (os.path.join(base, '卡包') if base else ''),
    }
    want = dirs.get(k, '')
    if raw:
        p = os.path.abspath(raw)
        if os.path.isfile(p):
            ok, m = _reveal_in_explorer(p)
            return (ok, m, p)
        if os.path.isdir(p):
            want = p
    if not want:
        return (False, '\u6ca1\u6709\u53ef\u6253\u5f00\u7684\u76ee\u5f55\uff08config.json \u6ca1\u914d cardsDir\uff09', '')
    if not os.path.isdir(want):
        try:
            os.makedirs(want)
        except Exception as e:
            return (False, '\u76ee\u5f55\u4e0d\u5b58\u5728\u4e5f\u5efa\u4e0d\u51fa\u6765: %s (%s)' % (want, e), want)
    if os.name != 'nt':
        return (False, '\u4ec5\u652f\u6301 Windows', want)
    try:
        os.startfile(want)
        return (True, '\u5df2\u6253\u5f00\u76ee\u5f55', want)
    except Exception as e:
        return (False, str(e), want)


class H(PvMixin, BaseHTTPRequestHandler):
    routes = []

    def _cors(self):
        # ⚠️ 不能回 '*'：回 '*' 时 evil.com 的预检会通过，浏览器就能带着自定义头
        #    打侧车（见 docs/生成经验.md #8）。这里只回显白名单内的 Origin。
        _ao = self.headers.get('Origin') or ''
        self.send_header('Access-Control-Allow-Origin', _ao if (_ao and _origin_ok(self)) else 'null')
        self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Headers',
                         'Content-Type, X-Console-Token, X-Console-Client')
        self.send_header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS')
        # 自定义头默认不暴露给浏览器 JS，导出的文件名/统计靠它，必须显式放行
        self.send_header('Access-Control-Expose-Headers', 'X-Card-Meta, Content-Length')

    def _json(self, code, obj):
        if not _origin_ok(self):
            code = 403
            obj = {'ok': False, 'error': 'forbidden origin'}
        b = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(b)))
        self._cors()
        self.end_headers()
        self.wfile.write(b)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()


    def do_GET(self):
        p = self.path.split('?')[0]
        if not _auth_ok(self, p):
            self._json(401, {'ok': False, 'error': 'missing or bad X-Console-Token'})
            return
        if p == '/prompt/events':
            # 2026-11-28：投递即通知（SSE）。取代前端 3 秒一轮的 GET /prompt/pending。
            # 连上先补一条：页面在断线/刷新期间投递的那条不能丢。
            # 之后每轮阻塞在 _pending_take_blocking 上，没投递就 20 秒发一行 keepalive。
            # 前端用 fetch + ReadableStream 读（不是 EventSource）—— 因为要带
            # X-Console-Client 头过鉴权，而 EventSource 设不了自定义头。
            self.protocol_version = 'HTTP/1.1'
            try:
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
                self.send_header('Cache-Control', 'no-cache, no-store')
                self.send_header('Connection', 'close')
                self.send_header('X-Accel-Buffering', 'no')
                self._cors()
                self.end_headers()
                first = _pending_take()
                if first:
                    self.wfile.write(('data: ' + json.dumps(first, ensure_ascii=False) + '\n\n').encode('utf8'))
                    self.wfile.flush()
                while True:
                    it = _pending_take_blocking(20)
                    if it:
                        self.wfile.write(('data: ' + json.dumps(it, ensure_ascii=False) + '\n\n').encode('utf8'))
                    else:
                        self.wfile.write(b': keepalive\n\n')
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            return
        if p == '/prompt/pending':
            # 轮询取走即删（SSE 上线后只留给诊断/兜底用）。
            # ?peek=1 只读不清 —— 排查时用，否则一条用来诊断的 GET 就会把投递吃掉，
            # 界面那边永远取到 null，看起来像"没填"，其实是验证命令抢走了。
            if 'peek=1' in (self.path or ''):
                with _PENDING_LOCK:
                    self._json(200, {'ok': True, 'item': _pending_read()})
            else:
                self._json(200, {'ok': True, 'item': _pending_take()})
            return
        if p == '/stylecards/packed':
            self._json(200, _stylecards_packed())
            return
        if p == '/update/check':
            # 只查不装：看 GitHub 上有没有比当前更新的版本（成功缓存 6h，失败 10min）
            self._json(200, check_update(force=('force=1' in (self.path or ''))))
            return
        if p == '/version':
            now = _pkg_meta()
            self._json(200, {
                'ok': True,
                'loaded': VERSION_LOADED,              # 本进程装载时的版本
                'disk': now.get('version') or '',      # 磁盘上现在的版本
                'stale': bool(now.get('version') and VERSION_LOADED
                              and now.get('version') != VERSION_LOADED),
                'configVersion': CONFIG_VERSION,
                'configVersionOnDisk': (CFG.get('configVersionRaw') if isinstance(CFG, dict) else None),
                'minHost': _PKG.get('minHost') or '',
                'pid': os.getpid(),
                'startedAt': STARTED_AT,
                'unknownConfigKeys': (CFG.get('unknownKeys') or []) if isinstance(CFG, dict) else [],
                'limits': {'json': MAX_BODY, 'upload': MAX_BODY_UPLOAD, 'uploadPaths': list(UPLOAD_PATHS)},
                'tokenRequired': _token_required(),
            })
            return
        if p == '/feature-check':
            self._json(200, pv_support.feature_check())
        elif p == '/health':
            # 前端（A-alpha 移植块 verifySidecarHealth）按 apiVersion 校验 Sidecar 能力。
            # 8199 通过 sidecar_preview 透明代理提供了 A 线 v15 的全部路由，所以如实声明 15；
            # service / sidecarPort / instanceId 三个字段缺一个，前端就整块不认。
            try:
                _bound = int(self.server.server_address[1])
            except Exception:
                _bound = 0
            self._json(200, {'ok': True, 'service': 'dsh-comfyui-console', 'apiVersion': 15,
                             'dictionaryVersion': 1, 'postControlsVersion': 1, 'faceModelsVersion': 1,
                             'onlineModelsVersion': 2, 'modelAssetsVersion': 2, 'modelBrowserVersion': 2,
                             'routes': [r['name'] for r in self.routes],
                             'comfyPort': COMFY_PORT, 'sidecarPort': _bound,
                             'platform': os.name, 'instanceId': CFG.get('instanceId', '')})
        elif p == '/routes':
            self._json(200, {'routes': all_routes(force='refresh' in (self.path or '')), 'probed': _PROBE_DIAG})
        elif p == '/models':
            self._json(200, {'ok': True, 'models': _models_list(self.routes, self.path)})
        elif p == '/local/status':
            self._json(200, local_llm_status())
        elif p == '/comfy/status':
            self._json(200, COMFY.status())
        elif p == '/comfy/queue':
            # 让页面能区分"还在跑"和"失败了"，而不是傻等超时。
            info = {'running': COMFY.running(), 'busy': False, 'queue_running': 0,
                    'queue_pending': 0, 'exec_info': {}}
            if info['running']:
                try:
                    q = _http_json(COMFY_BASE + '/queue', '', timeout=5)
                    info['queue_running'] = len(q.get('queue_running') or [])
                    info['queue_pending'] = len(q.get('queue_pending') or [])
                    info['busy'] = info['queue_running'] > 0
                except Exception as e:
                    info['error'] = str(e)
            self._json(200, info)
        elif p == '/config/save':
            d = _save_dir()
            self._json(200, {
                'ok': True, 'dir': d,
                'exists': bool(d) and os.path.isdir(d),
            })
        elif p == '/cards':
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            d = ((q.get('dir') or [''])[0] or ((CFG.get('cardsDir') or '') if isinstance(CFG, dict) else ''))
            self._json(200, _cards_scan(d))
        elif p == '/loras':
            qs = self.path.split('?', 1)[1] if '?' in self.path else ''
            d = _loras_list('sha=1' in qs)
            # 0.7.136：给每个 LoRA 补上底模分类，前端据此分组。
            # _infer_model_base 读 safetensors header 里的 modelspec.architecture /
            # ss_base_model_version / ss_sd_model_name / modelspec.title，
            # 底层 _model_header_info_cached 按 realpath+size+mtime 缓存，二次请求几乎零成本。
            # ?base=0 可跳过（只想要快列表时用）。
            if 'base=0' not in qs:
                root = d.get('dir') or ''
                for it in (d.get('loras') or []):
                    try:
                        fp = os.path.join(root, str(it.get('name') or '').replace('/', os.sep))
                        it['base'] = ALINE._infer_model_base(ALINE._read_safetensors_metadata(fp))
                    except Exception:
                        it['base'] = '未知'
            self._json(200, d)
        elif p == '/loras/file':
            # 导出一个 LoRA：浏览器 <a download> 直接拉，所以不能要求自定义头（走 auth 白名单）。
            _q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            _nm = ((_q.get('name') or [''])[0] or '')
            _got, _err = _loras_file(_nm)
            if not _got:
                self._json(404, {'ok': False, 'error': _err})
                return
            _fp, _sz = _got
            _bn = os.path.basename(_fp)
            try:
                self.send_response(200)
                self.send_header('Content-Type', 'application/octet-stream')
                self.send_header('Content-Length', str(_sz))
                # 中文文件名（<角色LoRA>.safetensors / <画风卡>-…）必须用 RFC 5987 的 filename*
                self.send_header('Content-Disposition',
                                 "attachment; filename*=UTF-8''%s" % urllib.parse.quote(_bn))
                self._cors()
                self.send_header('Access-Control-Expose-Headers', 'Content-Disposition')
                self.end_headers()
                with open(_fp, 'rb') as _f:
                    while True:
                        _blk = _f.read(1 << 20)
                        if not _blk:
                            break
                        self.wfile.write(_blk)
            except Exception:
                pass
            return
        elif p == '/dir/list':
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            kind = ((q.get('kind') or ['cards'])[0] or 'cards')
            self._json(200, _dir_scan(kind))
        elif p == '/lllite':
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            d = ((q.get('dir') or [''])[0] or '')
            self._json(200, _lllite_tables(d))
        elif p == '/config/outdir':
            d = (CFG.get('outputDir') or '') if isinstance(CFG, dict) else ''
            self._json(200, {
                'ok': True, 'dir': d,
                'exists': bool(d) and os.path.isdir(d),
            })
        # ---- 模型库（0.8.0 从 A 线 preview/8200 移植，实现在 sidecar_aline.py）----
        elif p == '/models/roots':
            kind = (urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get('kind') or ['checkpoint'])[0]
            try:
                self._json(200, ALINE._model_roots_info(kind))
            except ValueError as ex:
                self._json(400, {'error': str(ex)})
        elif p in ('/models/catalog', '/models/browser'):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            try:
                if p == '/models/catalog':
                    result = ALINE._model_browser_catalog((q.get('q') or [''])[0])
                else:
                    result = ALINE._browse_model_library(
                        (q.get('kind') or ['models'])[0], (q.get('root_id') or ['0'])[0],
                        (q.get('folder') or [''])[0], (q.get('q') or [''])[0],
                        (q.get('preferred') or [''])[0], tree=(q.get('tree') or ['0'])[0] == '1')
                self._json(200, result)
            except (ValueError, OSError) as ex:
                self._json(400, {'error': str(ex)})
        elif p == '/models/library':
            kind = (urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get('kind') or ['checkpoint'])[0]
            try:
                self._json(200, ALINE._scan_model_library(kind))
            except (ValueError, OSError) as ex:
                self._json(400, {'error': str(ex)})
        elif p == '/models/preview':
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            try:
                root, source = ALINE._resolve_model_file(
                    (q.get('kind') or ['checkpoint'])[0], (q.get('name') or [''])[0],
                    (q.get('root_id') or [None])[0])
                found = ALINE._model_assets().read_preview(
                    root, source, (q.get('asset') or [None])[0], store=ALINE._model_assets_base())
                if not found:
                    self._json(404, {'error': '没有可用本地预览图'})
                    return
                path, mime, data = found
                self.send_response(200)
                self.send_header('Content-Type', mime)
                self.send_header('Content-Length', str(len(data)))
                self.send_header('Cache-Control', 'private, max-age=300')
                self.send_header('X-Content-Type-Options', 'nosniff')
                self._cors()
                self.end_headers()
                self.wfile.write(data)
            except (ValueError, OSError) as ex:
                self._json(400, {'error': str(ex)})
        elif p == '/models/detail':
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            try:
                self._json(200, ALINE._model_detail(
                    (q.get('kind') or ['checkpoint'])[0], (q.get('name') or [''])[0],
                    (q.get('root_id') or [None])[0]))
            except (ValueError, OSError) as ex:
                self._json(400, {'error': str(ex)})
# ---- 历史 / 设置 / 翻译 / 在线（0.8.0 从 A 线 preview/8200 移植）----
        elif p == '/translation/status':
            try:
                self._json(200, ALINE._translation().status())
            except Exception as ex:
                self._json(503, {'error': str(ex)})
        elif p == '/settings':
            self._json(200, ALINE._public_settings())
        elif p == '/outputs/detail':
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            try: self._json(200, ALINE._output_detail((q.get('path') or [''])[0]))
            except (ValueError, OSError) as ex: self._json(400, {'error': str(ex)})
        elif p == '/outputs/thumb':
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            try:
                data = ALINE._thumbnail_for_output((q.get('path') or [''])[0], (q.get('quality') or ['medium'])[0])
                self.send_response(200)
                self.send_header('Content-Type', 'image/webp')
                self.send_header('Content-Length', str(len(data)))
                self.send_header('Cache-Control', 'private, max-age=300')
                self.send_header('X-Content-Type-Options', 'nosniff')
                self._cors(); self.end_headers(); self.wfile.write(data)
            except (ValueError, OSError) as ex: self._json(400, {'error': str(ex)})
        elif p == '/outputs/view':
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            try:
                path = ALINE._authorized_output_path((q.get('path') or [''])[0])
                size = os.path.getsize(path)
                if size > 256 * 1024 * 1024: raise ValueError('输出图片超过 256 MiB 上限')
                mime = mimetypes.guess_type(path)[0] or 'application/octet-stream'
                self.send_response(200)
                self.send_header('Content-Type', mime)
                self.send_header('Content-Length', str(size))
                self.send_header('X-Content-Type-Options', 'nosniff')
                self.send_header('Cache-Control', 'private, max-age=30')
                self._cors(); self.end_headers()
                with open(path, 'rb') as inp:
                    while True:
                        chunk=inp.read(1024*1024)
                        if not chunk: break
                        self.wfile.write(chunk)
            except (ValueError, OSError) as ex: self._json(400, {'error': str(ex)})
        elif p == '/outputs':
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            request_id = (q.get('request_id') or [None])[0]
            event = None
            try:
                if request_id is not None:
                    event = ALINE._register_model_task(request_id)
                result = ALINE._scan_outputs((q.get('limit') or ['1000'])[0], (q.get('offset') or ['0'])[0],
                                       **({'cancel_event': event} if event is not None else {}))
                self._json(200, result)
            except ALINE.ModelTaskCancelled as ex:
                # 2026-11-28：这里原来写的是裸 ModelTaskCancelled —— 它只存在于
                # sidecar_aline 命名空间（本文件 L1271 用的是正确写法 ALINE.ModelTaskCancelled），
                # 于是 except 子句求值时自己抛 NameError，异常直接穿出 do_GET，
                # 客户端收到的是连接被掐断而不是 409。
                self._json(409, {'error': str(ex), 'cancelled': True})
            except (ValueError, OSError) as ex:
                self._json(400, {'error': str(ex)})
            finally:
                if event is not None:
                    ALINE._finish_model_task(request_id, event)
        elif p == '/comfy/online':
            # UI 轮询专用：只检测 ComfyUI API，避免队列接口阻塞导致状态误判。
            # 顺带给出跨域判定：服务在跑但浏览器连不上，多半是它由外部启动、没带 CORS 头。
            _run = COMFY.running()
            _out = {'running': _run}
            if _run:
                _out['cors'] = COMFY.cors()
            self._json(200, _out)
        elif p == '/comfy/startup':
            # 启动进度轮询（GET，每秒一次）：阶段文字 + PID + 耗时 + 后台日志增量。
            # 注意：前端用 jget 打这个端点，所以必须挂在 do_GET 分支里。
            import urllib.parse as _up2   # do_GET 里没有全局 urllib.parse，局部导入最稳
            q = _up2.parse_qs(_up2.urlsplit(self.path).query)
            _att = str((q.get('attempt') or [''])[0]).strip() or (TRACKER.active() or '')
            if not _att:
                self._json(200, {'ok': False, 'message': '没有进行中的启动', 'snapshot': None})
            else:
                TRACKER.pump_logs(_att, _comfy_log_paths())
                snap = TRACKER.snapshot(_att)
                self._json(200 if snap else 404, {'ok': bool(snap), 'attempt': _att, 'snapshot': snap})
        # ---- 诊断 / ComfyUI 更新（0.8.0 从 A 线移植）----
        elif p == '/diagnostics/compatibility':
            try: self._json(200, ALINE.COMPATIBILITY.snapshot(CFG, ALINE._path_settings(), ALINE.CROSS_PATHS, ALINE.RUNTIME_BRIDGE.probe, ALINE.BOUND_SIDECAR_PORT))
            except (ValueError,OSError) as ex: self._json(400, {'error':str(ex)})
        elif p == '/comfy/update':
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            self._json(200, ALINE._comfy_update_info(bool((q.get('refresh') or ['0'])[0] not in ('0', 'false', ''))))
        # ---- 生成后控制 / 词库 / 在线模型（0.8.0 从 A 线移植）----
        elif p in ('/post/workflows','/post/dependencies'):
            try:
                service,deps=ALINE._post_services()
                self._json(200,service.workflows() if p=='/post/workflows' else deps.status())
            except Exception as ex:self._json(400,{'error':str(ex)[:600]})
        elif p.startswith('/dictionary/'):
            self._dictionary_request('GET', p)
        elif p.startswith('/online/'):
            self._online_request('GET', p)
        elif PV is not None and PV.handle_get(self, p):
            return
        else:
            self._json(404, {'error': 'not found'})

    def do_POST(self):
        p = self.path.split('?')[0]
        if not _auth_ok(self, p):
            self._json(401, {'ok': False, 'error': 'missing or bad X-Console-Token'})
            return
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except Exception:
            n = 0
        limit = MAX_BODY_UPLOAD if p in UPLOAD_PATHS else MAX_BODY
        if n > limit:
            self._json(413, {'ok': False, 'error': 'body 过大: %d 字节（该接口上限 %d）' % (n, limit)})
            return
        if p == '/references':
            # 参考图是裸 PNG（不是 JSON），必须在下面的通用 JSON 读取之前截住。
            # 2026-11-28：原来只在 PV.handle_post 返回真时才 return —— 一旦 PV 没加载起来
            # （pv_routes 导入失败）或它判 falsy，就会继续往下走到通用 body 读取
            # self.rfile.read(n)，而这段 body 可能已被消费，该请求线程就阻塞到超时。
            # 现在无论如何都在这条分支收口。
            if PV is None:
                self._json(503, {'ok': False, 'error': '预览路由模块未加载，参考图接口不可用'})
                return
            if not PV.handle_post(self, p, None, n):
                self._json(404, {'ok': False, 'error': 'not found'})
            return
        if p == '/stylecards/unpack':
            auto = 'auto=1' in (self.path or '')
            import time as _t
            _t0 = _t.time()
            _r = _stylecards_unpack(self, n, 1 if auto else 0)
            _line = '[unpack %s] %.1f MB %.2fs auto=%d ok=%s card=%s err=%s' % (
                _t.strftime('%Y-%m-%d %H:%M:%S'), n / 1048576.0, _t.time() - _t0, auto,
                _r.get('ok'), ((_r.get('card') or {}).get('name') or ''), (_r.get('error') or ''))
            print(_line, flush=True)
            try:
                _lg = os.path.join(_PKG, 'work')
                os.makedirs(_lg, exist_ok=True)
                with open(os.path.join(_lg, 'unpack.log'), 'a', encoding='utf-8') as _f:
                    _f.write(_line + '\n')
            except Exception:
                pass
            self._json(200, _r)
            return
        if p == '/loras/import' and (self.headers.get('X-Filename') or ''):
            # 浏览器上传：body 是文件本身（不是 JSON），文件名走 X-Filename（URL 编码过）
            import urllib.parse as _up
            fn = _up.unquote(self.headers.get('X-Filename') or '')
            self._json(200, _loras_import_stream(self.rfile, n, fn))
            return
        try:
            _raw = self.rfile.read(n)
            body = json.loads(_raw or b'{}')
        except Exception as e:
            self._json(400, {'error': 'bad json: %s' % e})
            return
        if not isinstance(body, dict):
            self._json(400, {'ok': False, 'error': 'body 必须是 JSON 对象'})
            return

        if p == '/prompt/pending':
            # 外部投递口：把 pos/neg 存起来，前端下次轮询取走（取走即删）
            try:
                item = _pending_put(body)
            except ValueError as e:
                self._json(400, {'ok': False, 'error': str(e)})
                return
            self._json(200, {'ok': True, 'item': item})
            return

        if p == '/cards/validate':
            self._json(200, _card_validate(body))
            return

        if p in ('/stylecards/pack', '/cards/pack'):
            out, meta = _pack_build(body.get('card') or {},
                                    body.get('cardType') or ('role' if p == '/cards/pack' else 'style'),
                                    body.get('mode') or 'hybrid', body.get('embed') or [],
                                    bool(body.get('embedPatches')), bool(body.get('embedAssets')))
            plan = (meta or {}).pop('_pack_plan', None)
            if plan is None:
                self._json(400, meta or {'ok': False, 'error': '打包失败'})
                return
            blob_list = plan.get('blobs') or []
            head_bytes = plan.get('header') or b''
            # 2026-11-28：原来直接 sum(os.path.getsize(x) for x in blob_list)。任一 blob
            # 在打包规划之后被删掉、或被别的进程独占，就会抛 FileNotFoundError / OSError，
            # 而这一段没有 try —— 异常直接穿出 do_POST，客户端收到的是连接被掐断，
            # 前端连「哪个文件不见了」都看不到。
            try:
                total = len(head_bytes) + sum(os.path.getsize(x) for x in blob_list)
            except OSError as e:
                self._json(500, {'ok': False, 'error': '卡包写出失败，源文件不可读: %s' % e})
                return
            meta['bytes'] = total
            if bool(body.get('toDisk')):
                d_out = _pack_out_dir()
                fn = str(meta.get('filename') or '').strip() or 'card.dslcard'
                fn = ''.join(ch for ch in fn if ch not in '\\/:*?"<>|').strip() or 'card.dslcard'
                fp_out = os.path.join(d_out, fn)
                n = 2
                while os.path.isfile(fp_out):
                    stem, ext2 = os.path.splitext(fn)
                    fp_out = os.path.join(d_out, '%s-%d%s' % (stem, n, ext2))
                    n += 1
                try:
                    with open(fp_out, 'wb') as fh2:
                        fh2.write(head_bytes)
                        for fpp in blob_list:
                            with open(fpp, 'rb') as f2:
                                while True:
                                    b3 = f2.read(1 << 20)
                                    if not b3:
                                        break
                                    fh2.write(b3)
                except Exception as e:
                    self._json(500, {'ok': False, 'error': '\u5199\u5361\u5305\u5931\u8d25: %s' % e})
                    return
                out_meta = dict(meta)
                out_meta['ok'] = True
                out_meta['path'] = fp_out
                out_meta['bytes'] = total
                out_meta['filename'] = os.path.basename(fp_out)
                self._json(200, out_meta)
                return
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Length', str(total))
            self.send_header('X-Card-Meta', json.dumps(meta))
            self._cors()
            self.end_headers()
            self.wfile.write(head_bytes)
            for fp in blob_list:
                with open(fp, 'rb') as fh:
                    while True:
                        b2 = fh.read(1 << 20)
                        if not b2:
                            break
                        self.wfile.write(b2)
            return

        if p == '/cards/import':
            self._json(200, _cards_import(body or {}))
            return

        if p == '/cards/selfcontained':
            self._json(200, _cards_selfcontained(body or {}))
            return

        if p == '/cards/write':
            self._json(200, _cards_write(body))
            return
        if p == '/lllite/assets/add':
            self._json(200, _lllite_asset_add(body or {}))
            return
        if p == '/comfy/stage-init':
            # 图生图的初始图：从历史选（给 path）或前端上传（给 b64），铺到 ComfyUI input/dsh_init。
            # LoadImage 只认 input 目录里的短名，所以这一步不能省。
            try:
                self._json(200, stage_init_image(body or {}))
            except Exception as e:
                self._json(400, {'ok': False, 'error': str(e)})
            return
        if p == '/lllite/stage':
            # 把控制图与 LLLite 权重摆到 ComfyUI 能看见的位置，返回可写进 graph 的短名。
            # 面板 graph 走原生 ModelPatchLoader + AnimaLLLiteApply，这两个节点只认目录里的名字。
            body = body or {}
            try:
                root = _lllite_root(body.get('dir'))
                tables = _lllite_tables(root)
                assets = tables.get('assets') or {}
                weights = tables.get('weights') or {}
                aid = str(body.get('asset') or '')
                wk = str(body.get('weights_key') or '')
                a = assets.get(aid) or {}
                w = weights.get(wk) or {}
                if not a or not w:
                    out = {'ok': False, 'error': '资产或权重不在表里: %s / %s' % (aid, wk)}
                else:
                    out = {'ok': True, 'image': _stage_control_image(root, a),
                           'patch': _stage_lllite_weights(root, wk, w),
                           'weights_key': wk, 'asset': aid}
            except Exception as e:
                out = {'ok': False, 'error': 'staging 失败: %s' % e}
            self._json(200, out)
            return
        if p == '/lllite/resolve':
            self._json(200, _lllite_resolve(body))
            return
        if p == '/local/start':
            self._json(200, start_local_llm())
            return
        if p == '/local/stop':
            self._json(200, stop_local_llm())
            return
        if p == '/routes':
            try:
                act = body.get('action') or 'add'
                rs = load_user_routes()
                base = (body.get('base') or '').rstrip('/')
                model = body.get('model') or ''
                if act == 'add' and base:
                    rs = [r for r in rs if not (r.get('base', '').rstrip('/') == base
                                                and (r.get('model') or '') == model)]
                    rs.append({'name': body.get('name') or base, 'base': base,
                               'key': body.get('key') or '', 'model': model})
                    save_user_routes(rs)
                    self._json(200, {'ok': True, 'routes': all_routes(force=True)})
                elif act == 'delete' and base:
                    rs = [r for r in rs if not (r.get('base', '').rstrip('/') == base
                                                and (r.get('model') or '') == model)]
                    save_user_routes(rs)
                    self._json(200, {'ok': True, 'routes': all_routes(force=True)})
                else:
                    self._json(400, {'error': 'base 不能为空'})
            except Exception as e:
                self._json(500, {'error': str(e)})
        elif p == '/models':
            self._json(200, {'ok': True, 'models': _models_list(self.routes, self.path)})
        elif p == '/expand':
            try:
                self._json(200, expand(body.get('text', ''), body.get('negative', ''), self.routes,
                                    body.get('route'), body.get('model'), body.get('kind') or 'expand'))
            except Exception as e:
                self._json(502, {'error': str(e)})
        elif p == '/comfy/start':
            # 2026-10-31：带 attempt 时走「异步启动 + 轮询进度」，可以中途取消。
            # 不带 attempt 的老调用（生成页自动重连、其它内部调用）行为完全不变：
            # 同步阻塞到结束，直接拿 ok/message。这样不会把现有调用点改坏。
            _att = str(body.get('attempt') or '').strip()
            if _att:
                if not TRACKER.valid_id(_att):
                    self._json(400, {'ok': False, 'started': False, 'attempt': _att,
                                     'message': '无效的启动标识'})
                elif TRACKER.active() and TRACKER.active() != _att:
                    self._json(409, {'ok': False, 'message': '已有一次启动在跑，先停止它再试',
                                     'attempt': TRACKER.active()})
                elif not TRACKER.begin(_att):
                    # 这个 id 之前被取消过（停止请求先于启动到达），别再拉起来
                    self._json(200, {'ok': False, 'started': False, 'attempt': _att,
                                     'message': '已停止启动', 'status': COMFY.status()})
                else:
                    TRACKER.phase(_att, '正在准备启动…')
                    th = threading.Thread(target=_run_startup, args=(_att, body.get('mode')), daemon=True)
                    th.start()
                    self._json(200, {'ok': True, 'started': True, 'attempt': _att,
                                     'message': '已开始启动', 'status': COMFY.status()})
            else:
                ok, m = COMFY.start()
                self._json(200 if ok else 500, {'ok': ok, 'message': m, 'status': COMFY.status()})
        elif p == '/comfy/startup/cancel':
            _att = str(body.get('attempt') or '').strip() or (TRACKER.active() or '')
            if not _att:
                self._json(400, {'ok': False, 'message': '没有进行中的启动'})
            elif not TRACKER.valid_id(_att):
                self._json(400, {'ok': False, 'message': '无效的启动标识', 'attempt': _att})
            else:
                accepted, m = TRACKER.cancel(_att)
                self._json(200 if accepted else 409, {'ok': accepted, 'message': m,
                                                      'attempt': _att, 'status': COMFY.status()})
        elif p == '/comfy/touch':
            COMFY.touch()
            self._json(200, {'ok': True, 'status': COMFY.status()})
        elif p == '/comfy/unload':
            ok, m = COMFY.unload()
            self._json(200 if ok else 500, {'ok': ok, 'message': m, 'status': COMFY.status()})
        elif p == '/comfy/stop':
            ok, m = COMFY.stop()
            self._json(200 if ok else 500, {'ok': ok, 'message': m, 'status': COMFY.status()})
        elif p == '/open':
            err, path = _resolve_output(body.get('filename', ''), body.get('subfolder', ''))
            if err:
                self._json(400, {'ok': False, 'error': err, 'path': path})
            else:
                ok, m = _reveal_in_explorer(path)
                self._json(200 if ok else 500, {'ok': ok, 'message': m, 'path': path})
        elif p == '/config/save':
            ok, m, d = _set_save_dir(body.get('dir', ''))
            self._json(200 if ok else 400, {'ok': ok, 'message': m, 'dir': d})
        elif p == '/reveal':
            ok, m, tpath = _reveal_card_target(body.get('path', ''), body.get('kind', ''))
            self._json(200 if ok else 400, {'ok': ok, 'message': m, 'error': ('' if ok else m), 'path': tpath})
        elif p == '/save-json':
            fn0 = str(body.get('filename') or 'export.json').strip()
            # 0.7.78：拒绝 .. 路径段（以前会被拼成 '....逃逸.json' 落在卡包目录里）
            if '..' in fn0 or fn0.rstrip() in ('.', ''):
                self._json(400, {'ok': False, 'error': 'filename 非法（不能含 ..）: %s' % fn0})
                return
            txt = body.get('text')
            if txt is None:
                self._json(400, {'ok': False, 'error': '\u7f3a text'})
                return
            try:
                d_out = _pack_out_dir()
                fn = ''.join(ch for ch in fn0 if ch not in '\\/:*?"<>|').strip() or 'export.json'
                fp = os.path.join(d_out, fn)
                n2 = 2
                while os.path.isfile(fp):
                    stem, ext2 = os.path.splitext(fn)
                    fp = os.path.join(d_out, '%s-%d%s' % (stem, n2, ext2))
                    n2 += 1
                data = str(txt).encode('utf-8')
                with open(fp, 'wb') as fh3:
                    fh3.write(data)
                self._json(200, {'ok': True, 'path': fp, 'bytes': len(data)})
            except Exception as e:
                self._json(500, {'ok': False, 'error': '\u5199\u6587\u4ef6\u5931\u8d25: %s' % e})
        elif p == '/log':
            txt = str(body.get('text') or '')[:4000]
            try:
                lp = os.path.join(WORK_DIR, 'client-err.log')
                with open(lp, 'a', encoding='utf-8') as fh9:
                    fh9.write(time.strftime('[%Y-%m-%d %H:%M:%S] ') + txt + '\n')
                self._json(200, {'ok': True, 'path': lp})
            except Exception as e:
                self._json(500, {'ok': False, 'error': str(e)})
        elif p == '/loras/import':
            # 网址 / 本机路径（含 .zip）三态；上传模式在上面已 return
            _u = str(body.get('url') or '').strip()
            _p = str(body.get('path') or '').strip().strip('"')
            if _u:
                self._json(200, _loras_import_url(_u, body.get('token') or '', body.get('filename') or ''))
            elif _p.lower().endswith('.zip'):
                self._json(200, _loras_import_zip(_p))
            else:
                self._json(200, _loras_import_path(_p))
        elif p == '/loras/scan':
            self._json(200, _loras_scan(body.get('dir') or ''))
        elif p == '/loras/del':
            self._json(200, _loras_del(body.get('name') or ''))
        elif p == '/loras/rename':
            self._json(200, _loras_rename(body.get('name') or '', body.get('newName') or ''))
        elif p == '/loras/move':
            self._json(200, _loras_move(body.get('name') or '', body.get('folder') or ''))
        elif p == '/dir/write':
            self._json(200, _dir_write(body or {}))
        elif p == '/dir/clear':
            self._json(200, _dir_clear(body or {}))
        elif p == '/dir/split':
            self._json(200, _dir_split(str((body or {}).get('kind') or 'cards')))
        elif p == '/dir/del':
            self._json(200, _dir_del(body or {}))
        elif p == '/save':
            ok, m, path = _copy_to_save(body.get('filename', ''), body.get('subfolder', ''))
            self._json(200 if ok else 400, {'ok': ok, 'message': m, 'path': path})
        elif p == '/config/outdir':
            ok, m, d = _set_output_dir(body.get('dir', ''))
            self._json(200 if ok else 400, {'ok': ok, 'message': m, 'dir': d})
        elif p == '/comfy/restart':
            okStop, mStop = COMFY.stop()
            ok, m = COMFY.start()
            if not ok and not okStop:
                m = '%s；%s' % (mStop, m)
            self._json(200 if ok else 500, {'ok': ok, 'message': m, 'status': COMFY.status()})
        # ---- 模型库写操作（0.8.0 从 A 线 preview/8200 移植）----
        elif p == '/models/manage':
            try:
                self._json(200, ALINE._manage_model_files(body))
            except (ValueError, OSError) as ex:
                self._json(400, {'error': str(ex)})
        elif p in ('/models/tasks/cancel', '/outputs/tasks/cancel'):
            self._json(200, {'cancelled': ALINE._cancel_model_task((body or {}).get('request_id'))})
        elif p == '/models/preview':
            request_id = (body or {}).get('request_id')
            event = None
            try:
                if request_id is not None:
                    event = ALINE._register_model_task(request_id)
                kind = str((body or {}).get('kind') or 'checkpoint')
                name = str((body or {}).get('name') or '')
                root_id = (body or {}).get('root_id')
                kw = {'cancel_event': event} if event is not None else {}
                self._json(200, ALINE._fetch_model_preview(kind, name, root_id, fill=True, **kw))
            except ALINE.ModelTaskCancelled as ex:
                self._json(499, {'error': str(ex) or 'cancelled'})
            except (ValueError, OSError) as ex:
                self._json(400, {'error': str(ex)})
# ---- 历史 / 设置 / 翻译 / 扩写（0.8.0 从 A 线 preview/8200 移植）----
        elif p == '/translation/install':
            try:
                self._json(200, ALINE._translation().install())
            except Exception as ex:
                self._json(503, {'error': str(ex)})
        elif p == '/preview/translate':
            try:
                engine = ALINE._translation()
                self._json(200, ALINE._translation_module.preview_translate(ALINE._dictionary(), engine, body.get('texts', [])))
            except ValueError as ex:
                self._json(400, {'error': str(ex)})
            except Exception as ex:
                self._json(503, {'error': str(ex)})
        elif p in ('/outputs/preview-targets','/outputs/add-preview','/models/previews/manage'):
            try:
                # 2026-11-28：这三个名字只存在于 sidecar_aline 命名空间，原来裸写会在
                # 构造字典时抛 NameError，被下面兜成 503 —— 面板上只看到「预览设置没反应」。
                # 另外 _manage_model_preview 至今没有实现，用 getattr 兜住并明确回 501。
                _name = {'/outputs/preview-targets': '_output_preview_targets',
                         '/outputs/add-preview': '_add_output_preview',
                         '/models/previews/manage': '_manage_model_preview'}[p]
                fn = getattr(ALINE, _name, None)
                if fn is None:
                    raise NotImplementedError('模型预览管理接口尚未实现：' + _name)
                self._json(200, fn(body))
            except NotImplementedError as ex:
                self._json(501, {'error': str(ex)})
            except (ValueError,OSError) as ex:self._json(400,{'error':str(ex)[:600]})
            except Exception as ex:self._json(503,{'error':str(ex)[:600]})
        elif p == '/outputs/save-temp':
            try: self._json(200, ALINE._save_temp_to_custom(body))
            except (ValueError, OSError) as ex: self._json(400, {'error': str(ex)})
        elif p == '/outputs/manage':
            try: self._json(200, ALINE._manage_output(body))
            except (ValueError, OSError) as ex: self._json(400, {'error': str(ex)})
        elif p == '/filesystem/pick-folder':
            try: self._json(200, ALINE._pick_folder(body.get('initial', '')))
            except (ValueError, OSError, subprocess.SubprocessError) as ex: self._json(400, {'error': str(ex)})
        elif p == '/settings':
            try:
                if ALINE._POST_DEPENDENCIES and ALINE._POST_DEPENDENCIES.thread and ALINE._POST_DEPENDENCIES.thread.is_alive():raise ValueError('FaceDetailer 安装期间不能更改连接配置')
                if COMFY.running() and int(body.get('comfyPort', COMFY_PORT)) != COMFY_PORT:
                    raise ValueError('ComfyUI 正在运行，修改端口前请先关闭它')
                settings = ALINE._update_launch_settings(body)
                self._json(200, {'ok': True, 'settings': settings})
            except (ValueError, OSError) as ex:
                self._json(400, {'error': str(ex)})
        elif p == '/expand/cancel':
            try:
                ALINE.EXPANSIONS.cancel(body.get('request_id'))
                self._json(200, {'ok':True, 'cancelled':True})
            except ValueError as ex:
                self._json(400, {'error':str(ex)})
        elif p in ('/expand', '/weight-language'):
            try:
                # 老客户端没有 request_id 时仍可扩写，但无法精确取消。
                import uuid
                job_id = body.get('request_id') or 'legacy-' + uuid.uuid4().hex
                result = ALINE.EXPANSIONS.run(job_id, {'text':body.get('text', ''),
                    'negative':body.get('negative', ''), 'model_profile':body.get('model_profile'),
                    'action': 'weight-language' if p == '/weight-language' else 'expand'})
                self._json(200, result)
            except ValueError as ex:
                self._json(400, {'error':str(ex)})
            except Exception as ex:
                self._json(502, {'error':str(ex)})
        elif p == '/comfy/open-browser':
            opened = ALINE._open_default_browser(ALINE._comfy_browser_url())
            self._json(200 if opened else 500, {'ok': opened, 'url': ALINE._comfy_browser_url()})
        # ---- 提示词精修 / ComfyUI 更新执行（0.8.0 从 A 线移植）----
        elif p == '/comfy/update':
            try:
                self._json(200, ALINE._apply_comfy_update())
            except (ValueError, OSError, subprocess.SubprocessError) as ex:
                self._json(409, {'error': str(ex)[:800]})
            except Exception as ex:
                # 更新要动 git 和 pip，异常类型不可穷举（NameError / TimeoutExpired /
                # git 输出解码失败……）。漏一个就是连接被掐断、前端只显示网络错误，
                # 所以兜底成 JSON，至少让界面能显示真正的原因。
                self._json(500, {'error': (type(ex).__name__ + ': ' + str(ex))[:800]})
        elif p == '/refine':
            try:
                result = ALINE.refine(body.get('positive', ''), body.get('negative', ''),
                                body.get('instruction', ''), body.get('history', []), self.routes, body.get('model_profile'))
                self._json(200, result)
            except Exception as e:
                self._json(502, {'error':str(e)})
        # ---- 生成后控制 / 词库 / 在线模型（0.8.0 从 A 线移植）----
        elif p.startswith('/post/'):
            try:
                service,deps=ALINE._post_services()
                functions={'/post/workflows':lambda:service.save_workflow(body),'/post/workflows/delete':lambda:service.delete_workflow(body),
                           '/post/complete':lambda:service.complete(body),'/post/dependencies/install':lambda:deps.start(body),'/post/dependencies/cancel':deps.cancel,'/post/bridge/install':deps.install_bridge}
                if p not in functions:raise ValueError('未知生成后控制请求')
                self._json(200,functions[p]())
            except Exception as ex:self._json(400,{'error':str(ex)[:600]})
        elif p.startswith('/online/'):
            self._online_request('POST' , p, body)
        elif p.startswith('/dictionary/'):
            self._dictionary_request('POST', p, body)
        elif PV is not None and PV.handle_post(self, p, body, n):
            return
        else:
            self._json(404, {'error': 'not found'})

    # ---- 词库 / 在线模型 / 生成后控制（0.8.0 从 A 线移植）----
    def _dictionary_request(self, method, path, body=None):
        try:
            result = ALINE._dictionary().handle(method,path,urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query),body or {})
            self._json(200,result)
        except Exception as ex:
            if isinstance(ex,(ValueError,TypeError,KeyError)) or type(ex).__name__=='IntegrityError':
                self._json(400,{'error':str(ex)})
            else:
                self._json(503,{'error':'词库暂不可用：'+str(ex)})


    def _dictionary_mutation(self, method):
        if not _auth_ok(self, self.path.split("?")[0]): return
        path=urllib.parse.urlsplit(self.path).path
        if not path.startswith('/dictionary/'):
            self._json(404,{'error':'not found'}); return
        try:
            n=int(self.headers.get('Content-Length') or 0)
            if not 0<=n<=MAX_BODY:
                self._json(413,{'error':'request body too large'}); return
            body=json.loads(self.rfile.read(n) or b'{}')
            if not isinstance(body,dict): raise ValueError('expected JSON object')
        except (ValueError,TypeError) as ex:
            self._json(400,{'error':str(ex)}); return
        self._dictionary_request(method,path,body)


    def do_PATCH(self):
        self._dictionary_mutation('PATCH')


    def do_DELETE(self):
        self._dictionary_mutation('DELETE')


    def _online_request(self, method, path, body=None):
        try:
            service = ALINE._online_models()
            query = {key: values[0] for key, values in urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).items()}
            if method == 'GET' and path.startswith('/online/images/'):
                mime, data = service.image(path.rsplit('/', 1)[-1])
                self.send_response(200)
                self.send_header('Content-Type', mime)
                self.send_header('Content-Length', str(len(data)))
                self.send_header('X-Content-Type-Options', 'nosniff')
                self.send_header('Cache-Control', 'private, max-age=300')
                self._cors(); self.end_headers(); self.wfile.write(data)
                return
            if method == 'POST' and path == '/online/diagnostics':
                result = service.diagnose(body or {})
            elif method == 'GET' and re.fullmatch(r'/online/diagnostics/[a-f0-9]{32}', path):
                result = service.diagnosis(path.rsplit('/', 1)[-1])
            elif method == 'GET' and path == '/online/search':
                query['nsfw'] = query.get('nsfw') == '1'
                result = service.search(query)
            elif method == 'GET' and path == '/online/detail':
                result = service.detail(query.get('provider'), query.get('id'))
            elif method == 'GET' and path == '/online/targets':
                result = service.targets()
            elif method == 'GET' and path == '/online/downloads':
                result = service.downloads()
            elif path == '/online/settings' and method in ('GET', 'POST'):
                result = service.settings(body if method == 'POST' else None)
            elif method == 'POST' and path == '/online/access':
                result = service.check_access(body or {})
            elif method == 'POST' and path == '/online/downloads':
                result = service.start(body or {})
            elif method == 'POST' and re.fullmatch(r'/online/downloads/[a-f0-9]{32}/pause', path):
                result = service.pause(path.split('/')[-2])
            elif method == 'POST' and re.fullmatch(r'/online/downloads/[a-f0-9]{32}/retry', path):
                result = service.retry(path.split('/')[-2])
            elif method == 'POST' and path == '/online/downloads/clear':
                result = service.clear_finished()
            elif method == 'POST' and re.fullmatch(r'/online/downloads/[a-f0-9]{32}/cancel', path):
                result = service.cancel(path.split('/')[-2])
            else:
                self._json(404, {'error': '在线模型库接口不存在'}); return
            self._json(200, result)
        except ValueError as ex:
            self._json(400, {'error': str(ex)})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as ex:
            self._json(502, {'error': str(ex)[:700]})


    def log_message(self, *a):
        pass


# ===== 风格卡自包含容器 .dslcard v2（卡 + 内嵌 LoRA 权重） =====




def _mark_started_ok(port):
    """往 work/sidecar.err.log 追加一行「本次起来了」。

    err.log 只增不减：历史失败的 traceback 会一直留在里面（2026-10-22 报告 ②）。
    成功启动时补一条状态行，看日志的人一眼就知道哪一段是本次运行的。
    """
    try:
        with open(os.path.join(WORK_DIR, 'sidecar.err.log'), 'a', encoding='utf-8') as f:
            f.write('---------- started OK %s pid=%d port=%d v%s ----------\n'
                    % (time.strftime('%Y-%m-%dT%H:%M:%S'), os.getpid(), port, VERSION_LOADED or '?'))
    except Exception:
        pass


_SINGLETON_HANDLE = []


def _acquire_singleton(port):
    """进程级单实例锁。

    为什么需要：Windows 上 HTTPServer 的 allow_reuse_address=1 允许**多个进程绑同一端口**，
    而原先的 _port_already_serving 是"连一下看有没有人应答"——两个进程几乎同时启动时，
    谁也连不上谁，于是双双 bind 成功，堆出两个 sidecar（2026-11-03 实测：两个进程抢 8199，
    config.json 与 work/ 日志出现双写）。

    命名互斥体由内核保证原子性，不存在这个窗口；进程退出（含被强杀）时系统自动释放。
    返回 True=拿到锁，False=已有实例在跑。
    """
    try:
        import ctypes
        name = 'Local\\dsh-comfy-cards-next-sidecar-%d' % port
        k32 = ctypes.windll.kernel32
        h = k32.CreateMutexW(None, False, name)
        if not h:
            return True          # 拿不到 API 就不拦，宁可多起也不让它起不来
        if k32.GetLastError() == 183:   # ERROR_ALREADY_EXISTS
            k32.CloseHandle(h)
            return False
        _SINGLETON_HANDLE.append(h)     # 持有到进程结束
        return True
    except Exception:
        return True              # 非 Windows 或 ctypes 不可用：退化为无锁


def _watch_parent():
    """父进程（DSH）一没了就退出本进程。

    用户 2026-11-28 要求「ComfyUI 何时启停由用户决定，DSH 关闭时跟随关闭」。
    DSH 用 detached 方式 spawn 侧车，父进程退出时 Windows 不会连带杀子进程，
    所以这里主动盯 DSH 的 pid：句柄一 signaled（父已退出）就立刻 os._exit。
    退出后 Job 句柄由系统回收 -> KILL_ON_JOB_CLOSE -> ComfyUI 一起被收掉。
    没传 DSH_PARENT_PID（手工起侧车调试）时什么都不做。
    """
    ppid = (os.environ.get('DSH_PARENT_PID') or '').strip()
    if os.name != 'nt' or not ppid.isdigit() or int(ppid) <= 4:
        return
    try:
        import ctypes
        k32 = ctypes.WinDLL('kernel32', use_last_error=True)
        h = k32.OpenProcess(0x00100000, False, int(ppid))   # SYNCHRONIZE
        if not h:
            return
        while True:
            r = k32.WaitForSingleObject(h, 3000)
            if r == 0:                                      # WAIT_OBJECT_0：父进程已退出
                try:
                    print('[lifecycle] 父进程 %s 已退出，开始收尾' % ppid, flush=True)
                except Exception:
                    pass
                # 2026-11-29：Job 的 KILL_ON_JOB_CLOSE 在真机上至少没兜住过一次 ——
                # 11-28 17:21 起的 ComfyUI 成了孤儿，父进程 31512 退出后它还占着显存
                # 到第二天，期间 DSH 重启了两次都没把它带走。os._exit 会跳过一切清理，
                # 所以先主动收尾再退；best-effort，失败也照退（不能卡住 DSH 关闭）。
                try:
                    killed = kill_managed_comfy('DSH 退出')
                    if not killed:
                        print('[lifecycle] 退出收尾：没有需要收掉的 ComfyUI 进程', flush=True)
                except Exception as e:
                    try:
                        print('[lifecycle] 退出收尾异常（照常退出）: %r' % (e,), flush=True)
                    except Exception:
                        pass
                os._exit(0)
    except Exception:
        return


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=CFG['sidecarPort'])
    ap.add_argument('--no-watch', action='store_true', help='关掉闲置自动卸载')
    a = ap.parse_args()
    H.routes = load_routes()
    # 跟着 DSH 走：父进程一没就退出（进而由 Job 收掉 ComfyUI）
    try:
        threading.Thread(target=_watch_parent, name='watch-parent', daemon=True).start()
    except Exception:
        pass

    if not _acquire_singleton(a.port):
        print('已有 sidecar 实例持有 :%d 的单实例锁，本次直接退出（不重复起）' % a.port)
        return 0

    if _port_already_serving(a.port):
        print('端口 %d 已有 sidecar 在服务，本次直接退出（不重复起）' % a.port)
        return 0

    try:
        srv = ThreadingHTTPServer(('127.0.0.1', a.port), H)
    except OSError as e:
        print('端口 %d 绑不上（%s），退出' % (a.port, e))
        return 0

    # 真实监听端口回写：pv_* 模块的 _bound_port() 靠它拼本机编辑器 URL
    # （--port 0 时实际端口由系统分配，不能沿用 a.port）
    global BOUND_PORT
    BOUND_PORT = int(srv.server_address[1])
    try:
        pv_support.BOUND_PORT = BOUND_PORT
    except Exception:
        pass

    print('DSH sidecar @ http://127.0.0.1:%d  (v%s · configVersion %d)'
          % (a.port, VERSION_LOADED or '?', CONFIG_VERSION))

    print('  扩写路线（按序试）:', ', '.join(r['name'] for r in H.routes))
    print('  ComfyUI 闲置 %.0f 分钟自动卸载模型（进程保留）' % (AUTO_UNLOAD_SECONDS / 60))
    print('  ComfyUI 当前状态:', '运行中' if COMFY.running() else '未运行')
    _mark_started_ok(a.port)

    _kick_cleanup()   # 月度归档清理，独立子进程，失败不影响启动

    if not a.no_watch:
        t = threading.Thread(target=COMFY.watcher, daemon=True)
        t.start()

    srv.serve_forever()
    return 0


if __name__ == '__main__':
    sys.exit(main())
