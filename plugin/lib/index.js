/**
 * Host 侧（Node）—— DSH 启动时拉起「提示词扩写 + ComfyUI 生命周期」sidecar。
 *
 * 自包含设计：整个插件包拷到别的机器也能用。
 *   - 路径全部来自同目录的 config.json（install.ps1 会生成）
 *   - sidecar（expander.py）就在插件包里，不依赖外部目录
 *   - ComfyUI 路径自动探测常见位置；找不到会在日志里写明怎么改
 *
 * 职责划分：
 *   - sidecar ~27 MB，**常驻**，本插件在 DSH 启动时拉起
 *   - ComfyUI ~880 MB 内存 + 显存，**按需**（页面调 /comfy/start 才拉）
 *
 * ⚠️ 日志一律落文件，不要只 console.log ——
 *    DSH 里 console 输出看不到，2026-10-12 排查"重启后服务没起来"时因此无法取证。
 */
import { spawn, execFileSync } from 'node:child_process'
import { createConnection } from 'node:net'
import { request } from 'node:http'
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本包目录（插件根）：lib/ 的上一层 */
let PKG_DIR = ''
try {
  PKG_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
} catch (e) {
  PKG_DIR = process.cwd()
}

// ---- 更新元数据（只在模块装载时读一次：进程内保持"已加载版本"，与磁盘版本比对可判"要不要重启"）----
let PKG = {}
try { PKG = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')) } catch (e) { PKG = {} }
const PLUGIN_VERSION = PKG.version || '0.0.0'
const CONFIG_VERSION = Number((PKG.dsh && PKG.dsh.configVersion) || 1)
const MIN_HOST = (PKG.dsh && PKG.dsh.minHost) || ''

/** config.json 的默认骨架：迁移时只补缺失键，用户键与未知键原样保留。 */
const CONFIG_DEFAULTS = {
  comfyRoot: '', pythonExe: '', workDir: '', credsFile: '',
  comfyPort: 8188, sidecarPort: 8202,
  // ⚠️ --disable-pinned-memory 缺失会让出图从 42 秒掉到 15 分钟以上，见 docs/生成经验.md #1
  extraComfyArgs: ['--disable-pinned-memory', '--disable-async-offload', '--disable-dynamic-vram', '--cache-none'],
  outputDir: '', saveDir: '', cardsDir: '', allowLan: false,
  // 2026-11-29：默认 false —— 侧车只由用户的「启动 ComfyUI」按钮拉起，不随 DSH 启动。
  // 设 true 恢复老的「随 DSH 启动 + 每分钟保活」行为，作为路由注册失败时的自救开关。
  autoStartSidecar: false,
}

/**
 * 把 config.json 升到当前 configVersion。
 * 规则：① 不删任何用户键（含本版不认识的键）② 只补缺失键 ③ 写入 configVersion ④ 幂等
 */
function migrateConfigFile() {
  const cfgPath = join(PKG_DIR, 'config.json')
  if (!existsSync(cfgPath)) return { migrated: false, from: null }
  let c = {}
  try { c = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch (e) {
    return { migrated: false, from: null, error: String((e && e.message) || e) }
  }
  const from = Number(c.configVersion || 0)
  if (from >= CONFIG_VERSION) return { migrated: false, from }
  const out = Object.assign({}, c)
  for (const k of Object.keys(CONFIG_DEFAULTS)) if (out[k] === undefined) out[k] = CONFIG_DEFAULTS[k]
  out.configVersion = CONFIG_VERSION
  if (!out._note) out._note = 'configVersion 由插件按 package.json 的 dsh.configVersion 自动维护；升级插件会就地迁移，不需要重装。'
  try {
    writeFileSync(cfgPath, JSON.stringify(out, null, 2) + '\n', 'utf8')
  } catch (e) {
    return { migrated: false, from, error: String((e && e.message) || e) }
  }
  return { migrated: true, from, to: CONFIG_VERSION }
}

/** 首次装载时按 config.example.json 生成 config.json（只写探测到的值，其余留空给用户填）。 */
function bootstrapConfig(found) {
  const cfgPath = join(PKG_DIR, 'config.json')
  const exPath = join(PKG_DIR, 'config.example.json')
  let base = {}
  try { if (existsSync(exPath)) base = JSON.parse(readFileSync(exPath, 'utf8')) } catch (e) { base = {} }
  const out = Object.assign({}, CONFIG_DEFAULTS, base, found, { configVersion: CONFIG_VERSION })
  try {
    writeFileSync(cfgPath, JSON.stringify(out, null, 2) + '\n', 'utf8')
    console.log('[comfyui-console] 已生成 config.json（按探测结果填充，cardsDir/outputDir 请自行确认）')
    return true
  } catch (e) {
    console.log('[comfyui-console] 生成 config.json 失败: ' + (e && e.message))
    return false
  }
}

/** 读 config.json；缺项用默认值并自动探测 ComfyUI。 */
function loadConfig() {
  const cfgPath = join(PKG_DIR, 'config.json')
  const migration = migrateConfigFile()
  let c = {}
  if (existsSync(cfgPath)) {
    try { c = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch (e) {
      // 解析失败不能静默回落默认值 —— 用户手改漏个逗号、编辑器写了 BOM、
      // 文件被截断都会走到这里。原来 catch 成 `c = {}` 之后所有显式配置
      // （comfyRoot / pythonExe / 端口）一起作废，日志却只说「找不到 Python」，
      // 症状跟真实原因完全无关。这里把原因记下来，装载日志会打出来。
      c = {}
      try { c.__parseError = String((e && e.message) || e) } catch (e2) { /* ignore */ }
    }
  }
  const looksLikeComfy = (p) => {
    try {
      if (!p) return false
      return existsSync(join(p, 'python_embeded', 'python.exe')) || existsSync(join(p, 'main.py'))
    } catch (e) { return false }
  }
  let root = c.comfyRoot || ''
  if (!looksLikeComfy(root)) {
    const home = process.env.USERPROFILE || 'C:\\'
    const cands = [
      'E:\\ComfyUI\\ComfyUI_windows_portable',
      'C:\\ComfyUI\\ComfyUI_windows_portable',
      'D:\\ComfyUI\\ComfyUI_windows_portable',
      'F:\\ComfyUI\\ComfyUI_windows_portable',
      join(home, 'ComfyUI_windows_portable'),
      join(home, 'Desktop', 'ComfyUI_windows_portable'),
      join(home, 'Downloads', 'ComfyUI_windows_portable'),
    ]
    for (const p of cands) { if (looksLikeComfy(p)) { root = p; break } }
  }
  const py = (c.pythonExe && existsSync(c.pythonExe))
    ? c.pythonExe
    : (root ? join(root, 'python_embeded', 'python.exe') : '')
  const work = c.workDir || PKG_DIR
  try { mkdirSync(work, { recursive: true }) } catch (e) { /* ignore */ }
  let cfgFound = existsSync(cfgPath)
  if (!cfgFound) {
    cfgFound = bootstrapConfig({ comfyRoot: root || '', pythonExe: py || '', workDir: work })
  }
  return {
    comfyRoot: root,
    pythonExe: py,
    workDir: work,
    sidecarPort: Number(c.sidecarPort) || 8202,
    comfyPort: Number(c.comfyPort) || 8188,
    expander: join(PKG_DIR, 'py', 'expander.py'),
    cfgFound,
    configVersion: Number(c.configVersion || CONFIG_VERSION),
    migration,
    // 2026-11-29：自救开关必须显式投影出来，否则 apply() 里读到的永远是 undefined，
    // 用户在 config.json 写 true 也不生效。只有字面量 true 才算开 —— 字符串 "true" 不认。
    autoStartSidecar: c.autoStartSidecar === true,
  }
}

const CFG = loadConfig()
const LOGFILE = join(CFG.workDir, 'host-plugin.log')

log('plugin ' + PLUGIN_VERSION + ' 装载 · configVersion=' + CFG.configVersion + '/' + CONFIG_VERSION
  + (CFG.migration && CFG.migration.migrated ? '（已就地迁移 v' + CFG.migration.from + '→v' + CFG.migration.to + '）' : '')
  + (CFG.migration && CFG.migration.error ? '（迁移失败：' + CFG.migration.error + '）' : '')
  + (CFG.__parseError ? ' · ★ config.json 解析失败，全部配置已回落默认值：' + CFG.__parseError : '')
  + (MIN_HOST ? ' · minHost=' + MIN_HOST : ''));

function log(msg) {
  const line = new Date().toISOString() + '  ' + msg + '\n'
  try { appendFileSync(LOGFILE, line) } catch (e) { /* ignore */ }
  try { console.log('[comfyui-console] ' + msg) } catch (e) { /* ignore */ }
}

/** 探端口 —— 用 net.connect，不碰 HTTP/TLS（本机 schannel 是坏的）。 */
function portOpen(port, timeoutMs = 900) {
  return new Promise((resolve) => {
    let done = false
    let sock = null
    const finish = (v) => {
      if (done) return
      done = true
      try { if (sock) sock.destroy() } catch { /* ignore */ }
      resolve(v)
    }
    try {
      sock = createConnection({ host: '127.0.0.1', port })
      sock.setTimeout(timeoutMs)
      sock.once('connect', () => finish(true))
      sock.once('timeout', () => finish(false))
      sock.once('error', () => finish(false))
    } catch { finish(false) }
  })
}

/** 子进程输出落文件的 fd（打不开就退化为 ignore，绝不抛）。 */
function openLogFd(name) {
  try { return openSync(join(CFG.workDir, name), 'a') } catch (e) { return 'ignore' }
}

/**
 * 侧车是否真的能应答。
 *
 * portOpen 只做 TCP 握手 —— 一个僵死的侧车（进程卡住但 socket 仍 listen）
 * 也能连上，于是被判成 online，start 返回 already，用户点「启动 ComfyUI」
 * 之后一直转圈（2026-12-01 审查发现的缺口）。
 *
 * 这里补一次 HTTP 探测：只要拿到任何状态码（含 401/404）就算活着，
 * 连不上、超时、连接被重置才算僵死。不用 CFG 里的 token ——
 * 探测器要能在 token 还没读到时也能判断存活。
 */
function sidecarHealthy(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    let req = null
    try {
      req = request({
        host: '127.0.0.1', port, path: '/health', method: 'GET',
        headers: { Connection: 'close' }, timeout: timeoutMs,
      }, (res) => {
        res.resume()                       // 丢掉 body，只要状态行
        finish(true)                       // 有响应 = 进程在干活
      })
      req.once('timeout', () => { try { req.destroy() } catch { } finish(false) })
      req.once('error', () => finish(false))
      req.end()
    } catch { finish(false) }
  })
}

/**
 * 拉起子进程。
 *
 * 2026-10-16：sidecar 改用 `pythonw.exe`（GUI 子系统，**不分配控制台**）启动。
 * 原先只靠 `windowsHide: true`，在本机会失效 —— 系统装了 Windows Terminal 1.24，
 * 由 WT 接管的新控制台窗口忽略隐藏标志，于是每次装载本插件都弹出黑框
 * （2026-10-16 18:19 实测：WindowsTerminal.exe / OpenConsole.exe 与 python.exe 同秒启动）。
 * pythonw 没有控制台可弹；它的 stdout/stderr 仍按句柄继承，所以照旧接进
 * `sidecar.out.log` / `sidecar.err.log`，expander.py 的 print 与 traceback 不丢。
 */
/**
 * 日志轮转：err.log 超过 2 MB 就滚成 .1。
 *
 * err.log 是追加写的，之前失败的 traceback 会一直躺在文件里，用户补完文件重启后
 * 看到旧 traceback 会以为还没修好（2026-10-22 报告 ②）。轮转 + 启动分隔线一起解决。
 */
function rotateLog(name, maxBytes) {
  try {
    const p = join(CFG.workDir, name)
    if (statSync(p).size > (maxBytes || 2 * 1024 * 1024)) renameSync(p, p + '.1')
  } catch (e) { /* 文件不存在或正被占用，忽略 */ }
}

/**
 * 拉起抑制窗口：一次拉起后 20 秒内不再重复拉起。
 * 踩过（2026-11-03）：手动起侧车与保活同时发生，端口还没 listen 时探测判"不在线"，
 * 保活又 spawn 了一个 —— 两个 pythonw 并存，谁抢到端口谁活，另一个白跑，
 * config.json 与 work/ 日志出现双写。侧车侧虽有 _port_already_serving，
 * 但那个检查与 bind 之间有竞态，挡不住这种情况。
 */
const LAUNCH_GRACE_MS = 20000
let lastLaunchAt = 0
let ensureInflight = null

function launch(exe, args, cwd, tag) {
  const lowered = /(^|[\\/])python\.exe$/i.test(exe)
  const wantExe = lowered ? exe.replace(/python\.exe$/i, 'pythonw.exe') : exe
  const useExe = lowered && existsSync(wantExe) ? wantExe : exe
  if (lowered && useExe !== wantExe) log('⚠ 找不到 pythonw.exe，退回 python.exe（可能弹控制台）: ' + wantExe)
  log('launch ' + tag + ' -> ' + useExe + '  cwd=' + cwd)
  // 两份都要轮转：原来只处理 err.log，out.log（每次 spawn 的重定向目标）无限增长。
  rotateLog('sidecar.err.log')
  rotateLog('sidecar.out.log')
  const outFd = openLogFd('sidecar.out.log')
  const errFd = openLogFd('sidecar.err.log')
  try {
    appendFileSync(join(CFG.workDir, 'sidecar.err.log'),
      '\n---------- sidecar start ' + new Date().toISOString() + ' (' + tag + ') ----------\n')
  } catch (e) { /* 忽略 */ }
  const child = spawn(useExe, args, {
    cwd,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outFd, errFd],
    // 2026-11-28 用户要求「dsh 关闭时 ComfyUI 跟随关闭」。
    // 侧车是 detached 起的，DSH 退出（含被强杀）它不会自己死；把 DSH 的 pid 传下去，
    // 侧车用守护线程盯着这个 pid，父进程没了就自己退出 —— 退出即关 Job 句柄，
    // 系统连带把 ComfyUI 收掉。这条链不依赖任何一方有机会跑清理代码。
    env: Object.assign({}, process.env, { DSH_PARENT_PID: String(process.pid) })
  })
  for (const fd of [outFd, errFd]) {
    try { if (typeof fd === 'number') closeSync(fd) } catch (e) { /* ignore */ }
  }
  child.on('error', (e) => log('拉起失败 ' + tag + ': ' + (e && e.message)))
  child.on('exit', (code, sig) => log('子进程退出 ' + tag + ' pid=' + child.pid + ' code=' + code + ' sig=' + sig))
  child.unref()
  log('已 spawn ' + tag + ' pid=' + child.pid)
  return child
}

/**
 * 确保侧车在线，返回最终是否在线。
 * opts.quiet=true 时只在"本该在线却不在"的情况下打日志——保活循环每 60 秒调一次，
 * 不能让日志文件每天长 4000 行。
 */
async function ensureServices(opts) {
  // 单飞：两处同时调进来（用户连点「启动」、或启动按钮撞上自动探测）时共用同一次启动。
  // 不加这道闸两边都会看到「端口没开」，于是各 launch 一个 pythonw ——
  // 第二个必然端口冲突退出，还留下一个没人认领的僵尸进程。
  if (ensureInflight) return ensureInflight
  ensureInflight = ensureServicesOnce(opts)
  try {
    return await ensureInflight
  } finally {
    ensureInflight = null
  }
}

async function ensureServicesOnce(opts) {
  const quiet = !!(opts && opts.quiet)
  // force：跳过 20 秒抑制窗口。用户显式点「启动 ComfyUI」时必须用，
  // 否则「启动 → 停止 → 20 秒内再启动」会被窗口挡掉，直接返回「侧车启动失败」，
  // 而 sidecar.err.log 里其实只有一行「刚拉过，不重复拉起」（2026-12-01 实测）。
  // 抑制窗口原本是防「手动起 + 保活」撞车，保活已经随 autoStartSidecar 取消，
  // 现在它只该防连点，不该挡住用户重启。
  const force = !!(opts && opts.force)
  try {
    const already = await portOpen(CFG.sidecarPort)
    if (!quiet) {
      log('ensureServices: 检查 :' + CFG.sidecarPort + ' …  config.json 存在=' + CFG.cfgFound
        + '  comfyRoot=' + (CFG.comfyRoot || '(未找到)') + '  pythonExe=' + (CFG.pythonExe || '(未找到)'))
    }
    if (already) {
      if (!quiet) log('sidecar 已在运行 (:' + CFG.sidecarPort + ')，跳过')
    } else if (!force && Date.now() - lastLaunchAt < LAUNCH_GRACE_MS) {
      log('sidecar 刚拉过 ' + Math.round((Date.now() - lastLaunchAt) / 1000)
        + 's，仍在启动窗口内，本次不重复拉起')
    } else if (!CFG.pythonExe || !existsSync(CFG.pythonExe)) {
      log('✗ 找不到 Python：' + (CFG.pythonExe || '(空)')
        + '  → 请在 ' + join(PKG_DIR, 'config.json') + ' 里填 comfyRoot 或 pythonExe')
    } else if (!existsSync(CFG.expander)) {
      log('✗ 找不到 expander.py：' + CFG.expander)
    } else {
      log('sidecar 未运行，准备拉起')
      try {
        lastLaunchAt = Date.now()
        launch(CFG.pythonExe, [CFG.expander, '--port', String(CFG.sidecarPort)], CFG.workDir, 'sidecar')
      } catch (e) {
        log('sidecar 拉起异常: ' + (e && e.message))
      }
    }
    // 只有真要拉起时才等它起来；已在线直接返回。轮询代替死等 3 秒：
    // 侧车冷启动 1-3 秒，8 秒封顶，一探到就往下走，避免"还没 listen 就判失败"再拉一个。
    if (!already) {
      for (let i = 0; i < 16; i++) {
        await new Promise((r) => setTimeout(r, 500))
        if (await portOpen(CFG.sidecarPort)) break
      }
    }
    const ok = await portOpen(CFG.sidecarPort)
    if (!quiet || !ok) {
      log('ensureServices 结束：:' + CFG.sidecarPort + ' ' + (ok ? '在线 ✓' : '仍不在线 ✗'))
    }
    return ok
  } catch (e) {
    log('ensureServices 异常: ' + (e && e.message))
    return false
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 生命周期路由：浏览器 → host
//
// 2026-11-29 用户要求「插件的启停用户决定」：侧车不再随 DSH 启动自动拉起，也不再
// 保活重启 —— 只有用户在面板上点「启动 ComfyUI」时才拉起侧车，侧车再去拉 ComfyUI。
//
// 但浏览器起不了进程，前端必须有一条通道能触达 host。webServer 就是这个实例的
// HTTP carrier（10725 那套 token 鉴权现成），把路由挂上去即可，不必另开端口。
//
// ⚠ 必须用 ctx.inject，不能用 ctx.get。
// 踩过（2026-11-29 01:00 实测 host-plugin.log）：apply() 执行时 webServer 服务还没
// 注册，ctx.get('webServer') 拿到 undefined，三条路由一条都没挂上 —— 点「启动
// ComfyUI」根本没有通道能拉起侧车，直接死锁。DSH 自己的 dsh-client-modules 和
// dsh-client-hmr 都是 ctx.inject(["webServer"], cb)：服务就绪后才回调、缺失则不回调，
// 正是这里要的语义 —— 插件照常加载，只是路由没挂，前端退回老行为。
// ═══════════════════════════════════════════════════════════════════════════
const LIFECYCLE_PATH = '/comfy-console/sidecar'

/** 写一个 JSON 响应。路由已由 webServer 接管生命周期，这里只管 body。 */
function sendJson(res, code, obj) {
  try {
    const body = JSON.stringify(obj)
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(body)
  } catch (e) {
    try { res.end() } catch (e2) { /* 连接已断，忽略 */ }
  }
}

/**
 * 从 netstat 的 LISTENING 行里抠出占有某端口的 pid。找不到返回 0。
 *
 * ⚠️ execFileSync 会**同步阻塞事件循环**，netstat 在连接多时能跑满 4 秒 —— 那段时间
 * 整个 DSH host（同进程的所有会话、所有 HTTP/SSE）都停着。前端健康探测每次轮询都会
 * 走到这里，所以结果缓存 1.5 秒：pid 不会在 1.5 秒内换人，重复查询纯属浪费。
 */
const PID_CACHE = new Map()
const PID_CACHE_MS = 1500
function pidOnPort(port, opts) {
  const now = Date.now()
  const hit = PID_CACHE.get(port)
  if (hit && !(opts && opts.fresh) && now - hit.at < PID_CACHE_MS) return hit.pid
  let pid = 0
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 4000 })
    for (const line of out.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue
      const cols = line.trim().split(/\s+/)
      if (cols.length < 5) continue
      const local = cols[1] || ''
      if (!local.endsWith(':' + port)) continue
      const n = Number(cols[4])
      if (Number.isInteger(n) && n > 4) { pid = n; break }
    }
  } catch (e) { /* netstat 不可用就当作找不到 */ }
  PID_CACHE.set(port, { at: now, pid: pid })
  return pid
}

/**
 * 注册生命周期路由。返回是否把回调交出去了，供 apply 打日志。
 *
 *   GET  /comfy-console/sidecar        → { ok, online, port, pid }      纯探测，零副作用
 *   POST /comfy-console/sidecar/start  → 拉起侧车并等端口就绪
 *   POST /comfy-console/sidecar/stop   → 结束侧车（ComfyUI 由 Job 连带关闭）
 *
 * ⚠️ 宿主的 WebRoute 契约里只有 { kind, path, handler }，没有 method —— 路由是按路径吃
 * 所有方法的。所以启停这两个副作用接口必须在 handler 里自己校验：否则一张
 * <img src="/comfy-console/sidecar/stop"> 预取、一个跨站表单，都能把正在出图的进程杀掉。
 */
function registerLifecycle(ctx) {
  if (!ctx || typeof ctx.inject !== 'function') {
    log('⚠ ctx.inject 不可用 → 生命周期路由未注册，前端将退回「等侧车自动出现」的老行为')
    return false
  }

  /** 副作用接口只收 POST；GET 一律 405，避免被预取/表单误触发。 */
  const postOnly = (fn) => async (req, res) => {
    const m = String((req && req.method) || 'GET').toUpperCase()
    if (m !== 'POST') {
      sendJson(res, 405, { ok: false, message: 'method not allowed: ' + m + '（该接口只接受 POST）' })
      return
    }
    return fn(req, res)
  }

  const handlers = {
    get: async (req, res) => {
      const m = String((req && req.method) || 'GET').toUpperCase()
      if (m !== 'GET' && m !== 'HEAD') {
        sendJson(res, 405, { ok: false, message: 'method not allowed: ' + m + '（该接口只接受 GET）' })
        return
      }
      const online = await portOpen(CFG.sidecarPort).catch(() => false)
      // online 只说明端口在 listen —— 僵死进程也会 listen。能不能干活要看 /health。
      const healthy = online ? await sidecarHealthy(CFG.sidecarPort) : false
      sendJson(res, 200, {
        ok: true,
        online,
        healthy,
        port: CFG.sidecarPort,
        pid: online ? pidOnPort(CFG.sidecarPort) : 0,
      })
    },
    start: async (req, res) => {
      const online = await portOpen(CFG.sidecarPort).catch(() => false)
      const healthy = online ? await sidecarHealthy(CFG.sidecarPort) : false
      if (healthy) {
        sendJson(res, 200, {
          ok: true, online: true, healthy: true, already: true,
          port: CFG.sidecarPort, pid: pidOnPort(CFG.sidecarPort),
        })
        return
      }
      let note = ''
      if (online && !healthy) {
        // 端口在、/health 不应答 = 僵死。不先收掉的话 ensureServices 会认为它
        // 已在运行而直接跳过拉起，用户点「启动 ComfyUI」永远不会生效。
        const dead = pidOnPort(CFG.sidecarPort, { fresh: true })
        log('生命周期路由：侧车端口在但 /health 无应答，判定僵死 pid=' + dead + '，先收掉')
        if (!dead) {
          // 查不到占用者（别的账户的进程、权限不足、pid 解析失败）：
          // 原来这里什么也不做却照样往下走，最后回 200 healthy:true，排障方向被带偏。
          sendJson(res, 500, {
            ok: false, online: true, healthy: false, port: CFG.sidecarPort, pid: 0,
            message: '端口 ' + CFG.sidecarPort + ' 被占用但查不到占用进程，无法清理',
          })
          return
        }
        try { process.kill(dead, 'SIGTERM') } catch (e) {
          try { process.kill(dead, 'SIGKILL') } catch (e2) { /* 已不存在 */ }
        }
        let freed = false
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 250))
          if (!(await portOpen(CFG.sidecarPort).catch(() => false))) { freed = true; break }
        }
        if (!freed) {
          // kill 没生效（进程顽固 / 没权限）时不能继续往下假装成功
          sendJson(res, 500, {
            ok: false, online: true, healthy: false, port: CFG.sidecarPort, pid: dead,
            message: '端口 ' + CFG.sidecarPort + ' 仍被 pid=' + dead + ' 占用，清理失败',
          })
          return
        }
        note = '（已清理无应答的侧车 pid=' + dead + '）'
      }
      log('生命周期路由：用户请求启动侧车')
      let ok = false
      // force：这是用户显式点击，必须绕开 20 秒抑制窗口。
      try { ok = await ensureServices({ force: true }) } catch (e) { log('生命周期路由：ensureServices 异常 ' + (e && e.message)) }
      // ensureServices 返回的只是「端口开着」—— 被别的程序占着时它同样是 true。
      // 直接把它当成 healthy 会回出「启动成功」的假象，前端随后一直转圈。
      const healthyNow = ok ? await sidecarHealthy(CFG.sidecarPort).catch(() => false) : false
      sendJson(res, healthyNow ? 200 : 500, {
        ok: healthyNow,
        online: ok,
        healthy: healthyNow,
        port: CFG.sidecarPort,
        pid: healthyNow ? pidOnPort(CFG.sidecarPort, { fresh: true }) : 0,
        // message 只写「原因」，不带「侧车启动失败」这种前缀 ——
        // 前端 app-console.js 会自己加 "侧车启动失败：" 前缀，两边都写就会拼成
        // "侧车启动失败：侧车启动失败，详见 sidecar.err.log"（2026-12-01 用户实际看到的就是这句）。
        message: healthyNow ? note : (ok ? '端口已开但侧车无应答（可能被其它程序占用）' + note : ('详见 sidecar.err.log' + note)),
      })
    },
    stop: async (req, res) => {
      const pid = pidOnPort(CFG.sidecarPort, { fresh: true })
      if (!pid) {
        sendJson(res, 200, { ok: true, online: false, port: CFG.sidecarPort, message: '侧车本来就没在运行' })
        return
      }
      log('生命周期路由：用户请求停止侧车 pid=' + pid)
      try { process.kill(pid, 'SIGTERM') } catch (e) {
        try { process.kill(pid, 'SIGKILL') } catch (e2) { /* 已经没有这个进程了 */ }
      }
      // 等端口释放，最多 6 秒
      for (let i = 0; i < 24; i++) {
        await new Promise((r) => setTimeout(r, 250))
        if (!(await portOpen(CFG.sidecarPort).catch(() => false))) break
      }
      const online = await portOpen(CFG.sidecarPort).catch(() => false)
      if (!online) {
        // 用户明确停掉了，抑制窗口没有意义，清掉它，让下一次「启动」立刻生效。
        lastLaunchAt = 0
      }
      sendJson(res, online ? 500 : 200, {
        ok: !online,
        online,
        port: CFG.sidecarPort,
        message: online ? '侧车仍在运行，可能被别的进程托管' : '侧车已停止（ComfyUI 由 Job 连带关闭）',
      })
    },
  }

  try {
    ctx.inject(['webServer'], (webCtx) => {
      const ws = webCtx && webCtx.webServer
      if (!ws || typeof ws.register !== 'function') {
        log('⚠ webServer 已就绪但缺少 register → 生命周期路由未注册')
        return
      }
      // kind 必须是 'exact'：'prefix' 会让 /start 和 /stop 都落到 get 上。
      // 启停两条包一层 postOnly，把方法校验补上（契约里没有 method 字段）。
      const routes = [
        [LIFECYCLE_PATH, handlers.get],
        [LIFECYCLE_PATH + '/start', postOnly(handlers.start)],
        [LIFECYCLE_PATH + '/stop', postOnly(handlers.stop)],
      ]
      try {
        if (typeof webCtx.effect === 'function') {
          // effect 的回调返回 disposer，插件卸载时自动摘掉路由。
          // 逐条注册：某一条撞车（插件挂两次 / 热重载残留）不能连带把剩下两条也丢掉。
          const registered = []
          for (const [path, handler] of routes) {
            try {
              webCtx.effect(() => ws.register({ kind: 'exact', path, handler }), 'comfy-console: ' + path)
              registered.push(path)
            } catch (e) {
              log('⚠ 路由注册失败 ' + path + ': ' + (e && e.message))
            }
          }
          log('生命周期路由已注册 ' + registered.length + '/' + routes.length + ': ' + (registered.join(' ') || '(无)'))
        } else {
          for (const [path, handler] of routes) ws.register({ kind: 'exact', path, handler })
        }
        log('生命周期路由已注册: GET ' + LIFECYCLE_PATH + ' · POST ' + LIFECYCLE_PATH + '/start · POST ' + LIFECYCLE_PATH + '/stop')
      } catch (e) {
        log('生命周期路由注册失败: ' + (e && e.message))
      }
    })
    return true
  } catch (e) {
    log('ctx.inject 失败: ' + (e && e.message))
    return false
  }
}

export const name = 'dsh-comfy-cards-next'
export const version = PLUGIN_VERSION
export const configVersion = CONFIG_VERSION

/**
 * Cordis host 插件入口。**同步返回**，后台再拉起服务。
 * 绝不允许抛异常（抛了会影响 DSH 启动）。
 *
 * 2026-11-29 起**不再自动拉起侧车、也不再保活重启**：启停完全由用户决定，
 * 走面板「启动 ComfyUI」按钮 → 前端打 /comfy-console/sidecar/start → ensureServices()。
 * 这里只负责把那条路由挂上，然后把控制权交回用户。
 *
 * 想回到「随 DSH 启动自动拉起」的老行为：把 config.json 的 autoStartSidecar 设成 true，
 * 下面那段会照旧在 4 秒后拉起一次。这是给路由注册失败时的自救开关。
 */
const KEEPALIVE_MS = 60000
const KEEPALIVE_RETRY_MIN_MS = 15000
const KEEPALIVE_RETRY_MAX_MS = 300000

export function apply(ctx) {
  try {
    log('apply() 被调用 —— host 插件已装载')

    // ① 先把生命周期路由挂上。失败也不影响插件加载，只是前端会退回老行为。
    registerLifecycle(ctx)

    let stopped = false
    let timer = null
    let fails = 0

    const schedule = (ms) => {
      if (stopped) return
      timer = setTimeout(tick, ms)
      if (timer && typeof timer.unref === 'function') timer.unref()
    }

    async function tick() {
      if (stopped) return
      let online = false
      try { online = await portOpen(CFG.sidecarPort) } catch { online = false }
      if (online) {
        if (fails) log('保活：侧车已恢复 (:' + CFG.sidecarPort + ')')
        fails = 0
        schedule(KEEPALIVE_MS)
        return
      }
      log('保活：侧车不在线 (:' + CFG.sidecarPort + ')，第 ' + (fails + 1) + ' 次尝试拉起')
      try { online = await ensureServices({ quiet: true }) } catch (e) { log('保活异常: ' + (e && e.message)) }
      if (online) {
        fails = 0
        schedule(KEEPALIVE_MS)
      } else {
        fails++
        schedule(Math.min(KEEPALIVE_RETRY_MAX_MS, KEEPALIVE_RETRY_MIN_MS * fails))
      }
    }

    // ② 只有显式打开自救开关时才恢复"随 DSH 启动拉起 + 保活"。
    //    默认不启动任何东西 —— 用户没点按钮，就什么都不该发生。
    if (CFG.autoStartSidecar === true) {
      log('autoStartSidecar=true → 恢复自动拉起 + 保活（自救模式）')
      schedule(4000)   // 启动后先等 4 秒，别跟 DSH 自己的启动抢资源
    } else {
      log('autoStartSidecar 未开启 → 侧车等待用户点「启动 ComfyUI」再拉起')
    }

    // Cordis 卸载插件时停掉保活；拿不到 effect 也不影响功能（进程退出即止）
    if (ctx && typeof ctx.effect === 'function') {
      try {
        ctx.effect(() => () => {
          stopped = true
          if (timer) clearTimeout(timer)
        })
      } catch (e) { /* ignore */ }
    }
  } catch (e) {
    log('apply 异常: ' + (e && e.message))
  }
}

export { ensureServices, portOpen, sidecarHealthy, loadConfig }
