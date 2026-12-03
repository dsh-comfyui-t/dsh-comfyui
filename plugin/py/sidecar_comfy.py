"""dsh-comfyui-console 侧车：ComfyUI 进程管理。

从 expander.py 拆出（0.5.4）。职责就一件事：把 ComfyUI 那个进程管好——
起 / 停 / 重启 / 查状态 / 闲置卸载 / 等它就绪。

约定：这里只读 sidecar_state 里的配置，不写回去。要改配置走 config 端点。
"""

import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from startup_progress import StartupCancelled

from sidecar_state import (
    AUTO_UNLOAD_SECONDS,
    CFG,
    COMFY_EXTRA_ARGS,
    COMFY_MAIN,
    COMFY_PORT,
    COMFY_BASE,
    BACKEND_MODE,
    MANAGED,
    COMFY_PY,
    COMFY_ROOT,
    WATCH_INTERVAL,
    WORK_DIR,
)
from sidecar_util import (
    _hide_kwargs,
    _http_json,
    _http_post_nojson,
)


# ── Job Object（单例）──────────────────────────────────────────────────────
#
# 为什么需要（2026-11-28 用户要求「dsh 关闭时 ComfyUI 跟随关闭」）：
# ComfyUI 用 DETACHED_PROCESS 起（见 _launch 的 flags），完全脱离侧车的进程组；
# 侧车是 DSH 的子进程，DSH 一关侧车就没了，但 ComfyUI 会继续在后台吃显存。
# 绑上 Job 之后，侧车进程句柄一关（正常退出、崩溃、taskkill /F 强杀都算），
# 系统替我们把 ComfyUI 一起收掉，不需要侧车有机会跑任何清理代码。
#
# 2026-12-01 审查修正：旧实现每次 _bind_to_job 都 CreateJobObjectW 新建一个 Job
# 再 append 到 _JOB_HANDLES，从不清空 —— 用户每启停一次 ComfyUI 就泄漏一个内核
# 句柄（启停 50 次就是 50 个 Job 对象挂着），而旧 Job 里的进程早就没了，纯占坑。
# 改成整个侧车生命周期只建一个 Job，所有 ComfyUI 都绑进它：
#   · 句柄唯一，无泄漏；
#   · KILL_ON_JOB_CLOSE 仍在侧车退出时一次性带走 Job 里所有进程；
#   · 顺带省掉每次 bind 重复定义 ctypes 结构体的开销。

_JOB = None        # 内核 Job 句柄；None 表示还没建或建失败
_JOB_K32 = None    # 建 Job 用的 kernel32（use_last_error=True）


def _ensure_job():
    """惰性创建单例 Job，返回句柄；失败返回 None（不抛异常）。"""
    global _JOB, _JOB_K32
    if _JOB:
        return _JOB
    if os.name != 'nt':
        return None
    try:
        import ctypes

        class _IO_COUNTERS(ctypes.Structure):
            _fields_ = [
                ('ReadOperationCount', ctypes.c_ulonglong),
                ('WriteOperationCount', ctypes.c_ulonglong),
                ('OtherOperationCount', ctypes.c_ulonglong),
                ('ReadTransferCount', ctypes.c_ulonglong),
                ('WriteTransferCount', ctypes.c_ulonglong),
                ('OtherTransferCount', ctypes.c_ulonglong),
            ]

        class _BASIC(ctypes.Structure):
            _fields_ = [
                ('PerProcessUserTimeLimit', ctypes.c_int64),
                ('PerJobUserTimeLimit', ctypes.c_int64),
                ('LimitFlags', ctypes.c_uint32),
                ('MinimumWorkingSetSize', ctypes.c_size_t),
                ('MaximumWorkingSetSize', ctypes.c_size_t),
                ('ActiveProcessLimit', ctypes.c_uint32),
                ('Affinity', ctypes.c_size_t),
                ('PriorityClass', ctypes.c_uint32),
                ('SchedulingClass', ctypes.c_uint32),
            ]

        class _EXT(ctypes.Structure):
            _fields_ = [
                ('BasicLimitInformation', _BASIC),
                ('IoInfo', _IO_COUNTERS),
                ('ProcessMemoryLimit', ctypes.c_size_t),
                ('JobMemoryLimit', ctypes.c_size_t),
                ('PeakProcessMemoryUsed', ctypes.c_size_t),
                ('PeakJobMemoryUsed', ctypes.c_size_t),
            ]

        k32 = ctypes.WinDLL('kernel32', use_last_error=True)
        job = k32.CreateJobObjectW(None, None)
        if not job:
            _joblog('CreateJobObjectW 失败 err=%s' % ctypes.get_last_error())
            return None
        info = _EXT()
        info.BasicLimitInformation.LimitFlags = 0x2000   # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
            _joblog('SetInformationJobObject 失败 err=%s' % ctypes.get_last_error())
            k32.CloseHandle(job)
            return None
        _JOB = job
        _JOB_K32 = k32
        _joblog('Job 已创建（单例，KILL_ON_JOB_CLOSE）')
        return job
    except Exception as e:
        _joblog('_ensure_job 异常: %r' % (e,))
        return None


def _bind_to_job(pid):
    """把 ComfyUI 绑进单例 Job。失败返回 False，不抛异常，不影响出图。"""
    job = _ensure_job()
    if not job:
        return False
    try:
        import ctypes
        # 2026-11-29：这里原来是 0x0100 | 0x0200，注释却写着
        # "PROCESS_SET_QUOTA | PROCESS_TERMINATE" —— 注释对，代码错。
        # PROCESS_TERMINATE 是 0x0001，0x0200 是 PROCESS_SET_INFORMATION。
        # 后果：AssignProcessToJobObject 每次都返回 ERROR_ACCESS_DENIED(5)，
        # 「关 DSH 时 ComfyUI 跟随关闭」从 11-28 上线起就没真正靠 Job 生效过一次
        # （11-28 17:21 起的 ComfyUI 成了孤儿，一直活到第二天）。
        # 实测三种 mask 对照（本机做过一次 A/B/C 对照实验）：
        #   0x0100|0x0200          -> FAILED err=5
        #   0x0100|0x0001          -> OK
        #   0x0100|0x0200|0x0001   -> FAILED err=5   （多带 SET_INFORMATION 反而砸掉）
        # MSDN 对 AssignProcessToJobObject 的要求就是这两个位，别再加别的。
        ACCESS = 0x0100 | 0x0001                 # PROCESS_SET_QUOTA | PROCESS_TERMINATE
        h = _JOB_K32.OpenProcess(ACCESS, False, int(pid))
        if not h:
            _joblog('OpenProcess(pid=%s, access=0x%04X) 失败 err=%s'
                    % (pid, ACCESS, ctypes.get_last_error()))
            return False
        ok = bool(_JOB_K32.AssignProcessToJobObject(job, h))
        err = ctypes.get_last_error() if not ok else 0
        _JOB_K32.CloseHandle(h)
        # 注意：Job 句柄故意不关 —— 一关就等于「Job 空了」，系统会立刻杀掉里面
        # 所有进程。它必须活到侧车进程结束，由系统在那时回收，KILL_ON_JOB_CLOSE
        # 才会触发。这也是它必须是单例的原因：关掉就是主动杀掉 ComfyUI。
        if not ok:
            _joblog('AssignProcessToJobObject(pid=%s) 失败 err=%s —— '
                    'Job 兜底不可用，改由 kill_managed_comfy 在退出时收尾' % (pid, err))
            return False
        _joblog('ComfyUI pid=%s 已绑进 Job（KILL_ON_JOB_CLOSE）' % pid)
        return True
    except Exception as e:
        _joblog('_bind_to_job 异常: %r' % (e,))
        return False


# 本侧车拉起的 ComfyUI 进程（venv 启动器的 pid）。退出时就算 Job 没兜住，
# 也能按这个名单 taskkill /T 收尾 —— 见 kill_managed_comfy。
# 只记存活进程，登记前会过滤（见 _launch）。
_COMFY_PIDS = []


def _pid_alive(pid):
    """pid 是否还活着。

    不能用 os.kill(pid, 0) —— Windows 上 Python 的 os.kill 对任意 pid 直接走
    TerminateProcess，0 也一样，等于拿探活当杀手用。改用 OpenProcess(SYNCHRONIZE)
    + WaitForSingleObject(0)：WAIT_TIMEOUT 表示还在跑。
    """
    try:
        import ctypes
        SYNCHRONIZE = 0x00100000
        WAIT_TIMEOUT = 0x00000102
        k32 = ctypes.WinDLL('kernel32', use_last_error=True)
        h = k32.OpenProcess(SYNCHRONIZE, False, int(pid))
        if not h:
            return False          # 打不开就是没了（或已退出）
        r = k32.WaitForSingleObject(h, 0)
        k32.CloseHandle(h)
        return r == WAIT_TIMEOUT
    except Exception:
        return True               # 判不了就当活着：宁可多收一次，也别漏收


def _joblog(msg):
    """写进程管理诊断日志（Job 绑定、退出收尾）。

    为什么不光 print：生产里侧车是 pythonw.exe 起的，它是 GUI 子系统，**没有 stdout**，
    所有 print 直接丢弃（2026-11-29 踩到 —— 手动起侧车验证时 [job] 一条都没出现，
    一度以为 _bind_to_job 没被调用，实际是被 pythonw 吞了）。Job 绑定这种事只在
    进程退出的瞬间看得出后果，没有落盘日志等于没法诊断。
    所以这里固定写 work/job.log，stdout 只作附带。
    """
    line = '%s %s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), msg)
    try:
        with open(os.path.join(WORK_DIR, 'job.log'), 'a', encoding='utf-8') as f:
            f.write(line)
    except Exception:
        pass
    try:
        print('[job] ' + msg, flush=True)
    except Exception:
        pass


def kill_managed_comfy(why=''):
    """侧车退出前的最后一道保险：把本侧车拉起的 ComfyUI 收掉。

    为什么需要（2026-11-29 实测）：
    DSH 重启两次后，11-28 17:21 起的 ComfyUI（PID 29132，父进程 31512 早已退出）
    仍在跑，成了孤儿，显存一直占着。而 _watch_parent 的退出路径是 os._exit(0)，
    跳过所有清理代码，只能指望 Job 的 KILL_ON_JOB_CLOSE。

    ⚠ 2026-12-01 更新：Job 兜不住的**真因已经找到并修好** —— 是 OpenProcess 的
    权限位写错（0x0200 当成 PROCESS_TERMINATE，实际是 PROCESS_SET_INFORMATION），
    修正后 AssignProcessToJobObject 成功，强杀侧车时 ComfyUI 会被系统连带收掉
    （已验证：taskkill /F 后 8188 立刻释放）。所以本函数现在是**双保险的第二重**，
    不再是唯一指望。

    因此加了个短路：Job 若已生效，os._exit 一到系统就会收尾，这里直接返回。
    不短路的话，_stray_pids() 要走一次 PowerShell，超时上限 25 秒 ——
    DSH 关闭时会把侧车的退出拖慢到那个量级，纯属白等。

    全程 best-effort，不抛异常、不阻塞退出。
    """
    try:
        if _JOB:
            # Job 已建起来：KILL_ON_JOB_CLOSE 会接管，不用再自己动手。
            # 单例 Job 下"有句柄"等价于"绑定成功过"，故不必再数个数。
            _joblog('%s：Job 已生效，交给 KILL_ON_JOB_CLOSE 收尾' % (why or '退出'))
            return []
    except Exception:
        pass
    killed = []
    try:
        c = Comfy()
        for pid in list(_COMFY_PIDS):
            try:
                if c._kill_pid(pid):
                    killed.append(pid)
            except Exception:
                pass
    except Exception:
        pass
    try:
        # 名单可能漏（例如进程在记录之前就 fork 了），按命令行再扫一遍。
        c2 = Comfy()
        for pid in c2._stray_pids():
            if pid == os.getpid() or pid in killed:
                continue
            try:
                if c2._kill_pid(pid):
                    killed.append(pid)
            except Exception:
                pass
    except Exception:
        pass
    try:
        _COMFY_PIDS.clear()
    except Exception:
        pass
    if killed:
        try:
            _joblog('%s：已收掉 ComfyUI 进程 %r' % (why or '退出', killed))
        except Exception:
            pass
    else:
        try:
            _joblog('%s：没有需要收掉的 ComfyUI 进程' % (why or '退出'))
        except Exception:
            pass
    return killed


def _comfy_exe():
    r"""优先用 pythonw.exe 启动 ComfyUI。

    为什么：comfyroot\python_embeded\python.exe 是 venv 启动器，它会**再 exec 一次**
    真解释器（<ComfyUI根>\runtime\python312\python.exe）。re-exec 出来的进程不继承
    CREATE_NO_WINDOW / DETACHED_PROCESS，于是照样弹一个黑框。
    pythonw.exe 是 GUI 子系统，没有控制台可弹；stdout/stderr 已重定向到日志文件，
    所以 ComfyUI 的 print / traceback 一样能落盘。
    """
    if os.name == 'nt' and COMFY_PY:
        w = os.path.join(os.path.dirname(COMFY_PY), 'pythonw.exe')
        if os.path.isfile(w):
            return w
    return COMFY_PY

class Comfy:
    def __init__(self):
        self.lock = threading.Lock()
        self.last_activity = time.time()
        self.unloaded_at = 0.0

    # ---------- 启动进度 / 取消（2026-10-31 新增）----------
    #
    # start() 原来是纯同步阻塞，前端只能干等。这里给它挂一个可选的 progress
    # 回调对象，实现两个方法即可：
    #     phase(text, pid=None)   报告当前阶段
    #     cancelled() -> bool     是否已被要求停止
    # 传 None 时行为与旧版完全一致（其它调用点不受影响）。
    #
    # 取消只回收「本次启动自己拉起的」进程：已在跑的 ComfyUI 走 serving() 提前
    # 返回「已在运行」，根本不会进到可取消的路径，所以外部服务不会被误杀。

    @staticmethod
    def _phase(progress, text, pid=None):
        if progress is None:
            return
        try:
            progress.phase(text, pid)
        except Exception:
            pass

    @staticmethod
    def _cancelled(progress):
        if progress is None:
            return False
        try:
            return bool(progress.cancelled())
        except Exception:
            return False

    @classmethod
    def _check_cancel(cls, progress):
        if cls._cancelled(progress):
            raise StartupCancelled('已停止启动')

    @staticmethod
    def port_open(port=COMFY_PORT, timeout=0.6):
        import socket
        s = socket.socket()
        s.settimeout(timeout)
        try:
            s.connect(('127.0.0.1', port))
            return True
        except Exception:
            return False
        finally:
            try:
                s.close()
            except Exception:
                pass

    @staticmethod
    def pid_on_port(port=COMFY_PORT):
        """按监听端口找 PID（netstat，纯标准库）。"""
        try:
            out = subprocess.run(['netstat', '-ano', '-p', 'TCP'], capture_output=True,
                                 text=True, timeout=10, **_hide_kwargs()).stdout
            for line in out.splitlines():
                if (':%d ' % port) in line and 'LISTENING' in line:
                    return int(line.split()[-1])
        except Exception:
            pass
        return None

    def running(self):
        """ComfyUI 现在能不能用。

        ⚠️ 必须按后端模式选探测方式：
          managed  本地端口有人占着就算"进程在" —— 快，不依赖 HTTP
          remote   comfyUrl 指向别处，**本机端口毫无意义**（本机 8188 恰好有实例
                   在跑就会误判成"远程可用"），只能真问 HTTP
        2026-10-21 实测踩到：remote 下用 port_open 误判为 True，
        于是 busy() 去连不可达的远程 /queue，挂满 10 秒，面板像死了。
        """
        if MANAGED:
            return self.port_open()
        # 远程要真问 HTTP，3 秒封顶；面板会周期性问，所以加 5 秒 TTL 缓存，
        # 免得网络抖一下面板就反复卡。
        now = time.time()
        cached = getattr(self, '_probe_cache', None)
        if cached and (now - cached[0]) < 5:
            return cached[1]
        ok = self.serving(3)
        self._probe_cache = (now, ok)
        return ok

    def touch(self):
        with self.lock:
            self.last_activity = time.time()

    def busy(self):
        """ComfyUI 是否正在执行任务。卸载/关闭前必须查，否则会打断正在跑的图。"""
        if not self.running():
            return False
        try:
            q = _http_json(COMFY_BASE + '/queue', '', timeout=5)
            return len(q.get('queue_running') or []) > 0
        except Exception:
            return False

    def serving(self, timeout=3):
        """端口上是不是**真在应答**（不只是端口被占用）。"""
        try:
            _http_json(COMFY_BASE + '/system_stats', '', timeout=timeout)
            return True
        except Exception:
            return False

    def _cors_probe(self):
        """带 Origin 打一次 /system_stats：响应里有 ACAO 才算跨域可用。

        浏览器视角：ComfyUI 的 create_origin_only_middleware 在 Host 端口 != Origin 端口时
        直接 403，而且那个 403 不经过 CORS 中间件、不带任何 Access-Control-Allow-*，
        浏览器于是统一报 TypeError: Failed to fetch —— 面板分不清"服务没起"和"起来了但拒了跨域"。
        侧车不受同源策略约束，这里替它判一次。Origin 随便给一个非 8188 的回环端口即可触发校验。
        """
        try:
            req = urllib.request.Request(COMFY_BASE + '/system_stats',
                                         headers={'Origin': 'http://127.0.0.1:1'})
            with urllib.request.urlopen(req, timeout=3) as r:
                return bool(r.headers.get('Access-Control-Allow-Origin'))
        except Exception:
            # 403（被中间件拒）走到这里；超时/连接拒绝同理，都算"跨域不可用"
            return False

    def cors(self, ttl=5):
        """跨域是否可用。面板会周期性问，加 5 秒缓存免得每次都打一趟。"""
        now = time.time()
        c = getattr(self, '_cors_cache', None)
        if c and (now - c[0]) < ttl:
            return c[1]
        ok = self._cors_probe()
        self._cors_cache = (now, ok)
        return ok

    def _alive(self, pid):
        """进程还在不在（taskkill 对 venv 启动器只杀壳，必须实测）。"""
        try:
            r = subprocess.run(['tasklist', '/FI', 'PID eq %s' % pid, '/NH'],
                               capture_output=True, text=True, timeout=15, **_hide_kwargs())
            return str(pid) in (r.stdout or '')
        except Exception:
            return False

    def _kill_pid(self, pid):
        """杀掉进程**树**：comfyroot 的 python.exe 是 venv 启动器，会再 exec 一次真解释器，
        只杀启动器会把真正占着 user\\comfyui.db 的子进程留在那里 —— 这就是
        「点了启动仍然 ASSETS_STARTUP_FAILED: in_use」的直接原因。"""
        pid = int(pid)
        try:
            subprocess.run(['taskkill', '/PID', str(pid), '/F', '/T'],
                           capture_output=True, text=True, timeout=25, **_hide_kwargs())
        except Exception:
            pass
        if not self._alive(pid):
            return True
        try:
            os.kill(pid, 9)
        except Exception:
            pass
        if not self._alive(pid):
            return True
        try:
            subprocess.run(['powershell', '-NoProfile', '-Command',
                            'Stop-Process -Id %d -Force -ErrorAction SilentlyContinue' % pid],
                           capture_output=True, text=True, timeout=20, **_hide_kwargs())
        except Exception:
            pass
        return not self._alive(pid)

    def _wait_port_free(self, seconds=30):
        for _ in range(int(seconds)):
            if not self.port_open():
                return True
            time.sleep(1)
        return not self.port_open()

    def _stray_pids(self):
        """找出所有跑着 ComfyUI main.py 的 python 进程（含还没绑端口的）。
        端口探不到它们，但 sqlite 资产库 user\\comfyui.db 是单实例独占的，
        留下的幽灵会让每次启动都以 ASSETS_STARTUP_FAILED: in_use 失败。"""
        try:
            ps = ("Get-CimInstance Win32_Process -Filter \"Name='python.exe' OR Name='pythonw.exe'\" | "
                  "Where-Object { $_.CommandLine -like '*main.py*' } | "
                  "Select-Object -ExpandProperty ProcessId")
            r = subprocess.run(['powershell', '-NoProfile', '-Command', ps],
                               capture_output=True, text=True, timeout=25, **_hide_kwargs())
            out = []
            for line in (r.stdout or '').splitlines():
                line = line.strip()
                if line.isdigit():
                    out.append(int(line))
            return out
        except Exception:
            return []

    def _kill_strays(self, keep=()):
        killed, seen = [], []
        for pid in self._stray_pids():
            seen.append(pid)
            if pid in keep or pid == os.getpid():
                continue
            if self._kill_pid(pid):
                killed.append(pid)
        try:
            with open(os.path.join(WORK_DIR, 'comfy-strays.log'), 'a', encoding='utf-8') as f:
                f.write('%s seen=%r killed=%r\n' % (time.strftime('%H:%M:%S'), seen, killed))
        except Exception:
            pass
        return killed

    def _log_hint(self):
        """从 comfy-stderr.log 尾部捞出最可能让用户看懂的那一行失败原因"""
        try:
            fp = os.path.join(WORK_DIR, 'comfy-stderr.log')
            with open(fp, 'rb') as f:
                f.seek(0, 2)
                size = f.tell()
                f.seek(max(0, size - 40000))
                txt = f.read().decode('utf-8', 'replace')
            lines = [re.sub(r'\x1b\[[0-9;]*m', '', x).strip() for x in txt.splitlines()]
            lines = [x for x in lines if x]
            for key, hint in (
                ('ASSETS_STARTUP_FAILED', '另有一个 ComfyUI 占着 user\\comfyui.db（资产库单实例锁）'),
                ('already using this database', '另有一个 ComfyUI 占着 user\\comfyui.db'),
                ('Address already in use', '端口被占：另一个 ComfyUI 已绑 8188'),
                ('comfyui-workflow-templates is not installed', '缺 comfyui-workflow-templates（不影响启动，仅模板）'),
                ('ModuleNotFoundError', '缺 Python 依赖'),
                ('CUDA out of memory', '显存不足'),
            ):
                for x in reversed(lines):
                    if key in x:
                        return hint
            return ''
        except Exception:
            return ''

    def _launch(self):
        exe = _comfy_exe()
        if not os.path.exists(exe):
            return None, '找不到 ' + exe
        flags = 0
        if os.name == 'nt':
            flags = 0x00000008 | 0x00000200 | 0x08000000  # DETACHED | NEW_PROCESS_GROUP | NO_WINDOW        # ⚠️ 必须把 stdout/stderr 落到文件。
        #    早先用了 DEVNULL，出图卡住时**完全拿不到服务端日志**，无从判断。踩过。
        try:
            out = open(os.path.join(WORK_DIR, 'comfy-stdout.log'), 'ab', buffering=0)
            err = open(os.path.join(WORK_DIR, 'comfy-stderr.log'), 'ab', buffering=0)
        except Exception:
            out = err = subprocess.DEVNULL
        args = [exe, '-s', COMFY_MAIN,
                '--listen', '127.0.0.1', '--port', str(COMFY_PORT),
                '--enable-cors-header', '*', '--disable-auto-launch'] + COMFY_EXTRA_ARGS
        # 面板里设的「出图落地位置」⇒ 传给 ComfyUI（extraComfyArgs 里已有就不重复加）
        _od = (CFG.get('outputDir') or '').strip() if isinstance(CFG, dict) else ''
        if _od and '--output-directory' not in args:
            try:
                os.makedirs(_od, exist_ok=True)
                args += ['--output-directory', _od]
            except Exception:
                pass
        # CREATE_BREAKAWAY_FROM_JOB：让 ComfyUI 先离开 DSH 所在的 Job，
        # 再绑进我们自己的 Job，少一层嵌套。
        # 2026-12-01 更正：这里原先注释说「err=5 是因为父 Job 不允许嵌套」——**不对**。
        # 真因是 _bind_to_job 里 OpenProcess 的权限位写错（见那里的说明），修好后
        # 不带 breakaway 也能 assign 成功。所以本标志现在只是减少嵌套层数，
        # 不是成功的前提；父 Job 不允许 breakaway 时 Popen 会抛错，自动退回。
        BREAKAWAY = 0x01000000
        kw = dict(cwd=COMFY_ROOT, stdout=out, stderr=err, stdin=subprocess.DEVNULL,
                  startupinfo=_hide_kwargs().get('startupinfo'))
        proc = None
        if os.name == 'nt':
            try:
                proc = subprocess.Popen(args, creationflags=flags | BREAKAWAY, **kw)
            except OSError as e:
                _joblog('Popen 带 CREATE_BREAKAWAY_FROM_JOB 失败(%s)，退回不带该标志'
                        '（不影响 Job 绑定，只是多一层嵌套）' % (e,))
                proc = None
        if proc is None:
            try:
                proc = subprocess.Popen(args, creationflags=flags, **kw)
            except Exception as e:
                return None, 'Popen 失败: %s' % e
        # 先记 pid 名单：Job 万一没绑上，退出时靠这个名单收尾（kill_managed_comfy）。
        # 2026-12-01 审查：这个列表以前只增不减，启停几十次后里面全是已死进程的
        # pid，退出时 _kill_pid 对僵尸 pid 白跑一轮（每次 taskkill 都要等返回）。
        # 每次登记前先剔掉已经不存在的，列表长度稳定在实际存活数量。
        try:
            _COMFY_PIDS[:] = [q for q in _COMFY_PIDS if _pid_alive(q)]
            _COMFY_PIDS.append(proc.pid)
        except Exception:
            pass
        # 绑进 Job：DSH/侧车一退出，ComfyUI 跟着被系统收掉（用户 2026-11-28 要求）
        try:
            _bind_to_job(proc.pid)
        except Exception as e:
            _joblog('_bind_to_job 抛出异常: %r' % (e,))
        return proc, ''

    def start(self, progress=None):
        """确保 ComfyUI 在跑。带自愈：僵尸进程清掉、进程秒退自动重试一次。

        2026-10-18 用户反馈「每次重启都会拉起失败，需要再点一次」——
        根因是上一轮进程没退干净（端口还占着或应答不了），旧实现只探端口，
        于是把僵尸当「已在运行」，或者新进程绑定失败直接退出。

        progress 不为 None 时（2026-10-31）：每进入一个阶段回调 phase()，
        并在每个等待循环里 poll 一次 cancelled()，被取消就抛 StartupCancelled。
        传 None 与旧行为一模一样。
        """
        if not MANAGED:
            return False, ('远程模式（backendMode=%s，地址 %s）：本插件不管理 ComfyUI 进程。'
                           '要能起停，把 config.json 的 comfyRoot 指向本地 ComfyUI 安装目录；'
                           '只想连远程就保持现状。' % (BACKEND_MODE, COMFY_BASE))
        self.touch()
        self._phase(progress, '正在检测是否已在运行…')
        if self.serving(2):
            return True, '已在运行'
        if self.port_open():
            # 端口占着但不应答：给它 20 秒自证，还不行就当僵尸杀掉
            self._phase(progress, '端口已被占用但暂无应答，等它自证（最多 20 秒）…')
            for _ in range(20):
                time.sleep(1)
                self._check_cancel(progress)
                if self.serving(2):
                    return True, '已在运行'
            pid = self.pid_on_port()
            if pid:
                print('[comfy] 端口被占但无应答，清理僵尸 PID %s' % pid, flush=True)
                self._phase(progress, '清理占用端口的僵尸进程 PID %s…' % pid, pid)
                self._kill_pid(pid)
            self._wait_port_free(20)
            self._check_cancel(progress)

        last = ''
        # 先把所有跑着 main.py 的进程清掉（端口探不到它们，但资产库锁在它们手里）
        self._phase(progress, '正在清理残留的 ComfyUI 进程…')
        strays = self._kill_strays()
        if strays:
            print('[comfy] 清掉 %d 个残留 ComfyUI 进程: %s' % (len(strays), strays), flush=True)
            self._phase(progress, '已清理 %d 个残留进程' % len(strays))
            self._wait_port_free(15)
        for attempt in (1, 2):
            self._check_cancel(progress)
            if self.serving(2):
                return True, '已在运行'
            self._phase(progress, '正在拉起 ComfyUI（第 %d 次尝试）…' % attempt)
            # 有 progress 时走 spawn()：取消检查与 Popen 在同一个临界区里完成。
            # 不这样做，用户点了停止之后仍可能冒出一个迟到的进程。
            if progress is not None and hasattr(progress, 'spawn'):
                proc, m = progress.spawn(self._launch)
            else:
                proc, m = self._launch()
            if proc is None:
                return False, m
            self._phase(progress, '进程已创建，等待端口就绪…', getattr(proc, 'pid', None))
            for _ in range(45):
                time.sleep(1)
                self._check_cancel(progress)
                if self.serving(2):
                    return True, '已拉起（日志: comfy-stderr.log）'
                if proc.poll() is not None:
                    last = '进程启动后立即退出（exit=%s）' % proc.returncode
                    break
            else:
                last = '45 秒内端口不应答'
            if attempt == 1:
                print('[comfy] 第 1 次拉起失败（%s），清端口后重试一次' % last, flush=True)
                self._phase(progress, '第 1 次拉起失败（%s），清理后重试…' % last)
                pid = self.pid_on_port()
                if pid:
                    self._kill_pid(pid)
                self._kill_strays()
                self._wait_port_free(15)
                time.sleep(2)
        hint = self._log_hint()
        extra = ('；原因: ' + hint) if hint else ''
        return False, '拉起失败：%s%s（日志: comfy-stderr.log）' % (last, extra)

    def unload(self, force=False):
        """让 ComfyUI 卸载模型、释放显存；**进程保留**。

        正在出图时默认拒绝（不然会把跑了一半的任务打断）。
        """
        if not self.running():
            return True, 'ComfyUI 没在跑，无需卸载'
        if not force and self.busy():
            return False, '正在出图，暂不卸载（等它跑完）'
        self.touch()
        try:
            # ⚠️ /free 返回空 body，按 JSON 解析会抛错，见 docs/生成经验.md #4
            _http_post_nojson(COMFY_BASE + '/free',
                              {'unload_models': True, 'free_memory': True}, timeout=30)
            with self.lock:
                self.unloaded_at = time.time()
            return True, '已请求卸载模型'
        except Exception as e:
            return False, 'unload 失败: %s' % e

    def stop(self):
        """彻底关掉 ComfyUI 进程：杀掉监听进程，并**等端口真的释放**再返回。"""
        if not MANAGED:
            return False, ('远程模式（backendMode=%s，地址 %s）：本插件不管理 ComfyUI 进程。'
                           '要能起停，把 config.json 的 comfyRoot 指向本地 ComfyUI 安装目录；'
                           '只想连远程就保持现状。' % (BACKEND_MODE, COMFY_BASE))
        if not self.port_open() and not self.serving(1):
            return True, 'ComfyUI 没在跑'
        pid = self.pid_on_port()
        if not pid:
            if self._wait_port_free(10):
                return True, '已关闭'
            return False, '找不到监听 %d 的进程' % COMFY_PORT
        if not self._kill_pid(pid):
            return False, 'taskkill 失败 (PID %s)' % pid
        if self._wait_port_free(30):
            time.sleep(0.5)
            return True, '已关闭 (PID %s)' % pid
        # 还占着：再杀一次，别让下一轮 start 撞上僵尸
        pid2 = self.pid_on_port()
        if pid2:
            self._kill_pid(pid2)
            if self._wait_port_free(15):
                return True, '已关闭 (PID %s)' % pid2
        return False, 'taskkill 后仍在监听 %d' % COMFY_PORT

    def status(self):
        with self.lock:
            idle = time.time() - self.last_activity
        rn = self.running()
        return {
            'running': rn,
            'busy': self.busy() if rn else False,   # 没在跑就别再去问 /queue（省一次超时）
            # 去依赖化：面板要知道自己在跟"本地托管"还是"远程"说话
            'backend_mode': BACKEND_MODE,
            'managed': MANAGED,
            'comfy_base': COMFY_BASE,
            'idle_seconds': round(idle, 1),
            'auto_unload_after': AUTO_UNLOAD_SECONDS,
            'auto_unload_in': max(0, round(AUTO_UNLOAD_SECONDS - idle, 1)),
            'last_unload_ago': (round(time.time() - self.unloaded_at, 1)
                                if self.unloaded_at else None),
        }

    def watcher(self):
        """后台巡检：闲置超时且**不在出图** -> 卸载模型（不杀进程）。

        ⚠️ 远程模式下**不启用**：那台 ComfyUI 可能是别人的，替人清显存是越界行为。
        """
        if not MANAGED:
            print('[comfy] 远程模式（%s）：不做闲置自动卸载' % COMFY_BASE, flush=True)
            return
        while True:
            try:
                time.sleep(WATCH_INTERVAL)
                with self.lock:
                    idle = time.time() - self.last_activity
                if idle >= AUTO_UNLOAD_SECONDS and self.running():
                    if self.busy():
                        # 正在出图：把计时器推后，别在人家跑图时卸载
                        self.touch()
                        print('[comfy] 闲置超时但正在出图，推迟卸载', flush=True)
                        continue
                    ok, m = self.unload()
                    print('[comfy] 闲置 %.0f 秒，自动卸载: %s (%s)' % (idle, ok, m), flush=True)
            except Exception as e:
                print('[comfy] watcher 异常:', e, flush=True)
