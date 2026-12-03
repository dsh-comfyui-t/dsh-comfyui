/**
 * host-bridge.mjs —— 前端触达 host（Node 侧）的唯一通道。
 *
 * 2026-11-29 用户要求「插件的启停用户决定」：侧车不再随 DSH 启动自动拉起，
 * 改为用户点「启动 ComfyUI」时才拉起。但浏览器起不了进程，必须由 host 提供一个
 * HTTP 入口 —— host 那边用 ctx.webServer 注册了三条路由：
 *
 *   GET  /comfy-console/sidecar        → { ok, online, healthy, port, pid }
 *   POST /comfy-console/sidecar/start  → 拉起侧车并等端口就绪
 *   POST /comfy-console/sidecar/stop   → 停侧车（ComfyUI 由 Job 连带关闭）
 *
 * online 与 healthy 是两个概念：online 只看端口在不在 listen，healthy 是再打一次
 * /health 看进程是否真在应答。僵死的侧车两者会分离（online=true, healthy=false）。
 *
 * 关键设计：**404 必须当成"host 还没升级"而不是错误**。
 * 用户明确要求「dsh 不重启」，所以这次只重建前端、host 改动等下次重启才生效。
 * 这期间前端打这些路由会拿到 404 —— 此时 supported=false，调用方退回老行为
 * （等侧车自己出现），而不是把面板搞成一片报错。
 *
 * 同源请求，浏览器自动带上 10725 的 token cookie，不需要额外头。
 */

const BASE = '/comfy-console/sidecar'

/** 探测 host 路由是否已上线。结果缓存 10 秒，避免每帧都打一次 404。
 *  原来缓存 30 秒：若 DSH 在缓存窗口内重启（本机实测会自重启），
 *  前端要白等最多 30 秒才认出新 host，期间一律退回老行为。10 秒够省请求了。 */
const PROBE_MS = 10000
const PROBE = { at: 0, supported: false, inflight: null }

async function rawJson(path, opts, timeoutMs) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null
  const timer = ctl ? setTimeout(() => { try { ctl.abort() } catch (e) { /* ignore */ } }, timeoutMs) : null
  try {
    const r = await fetch(path, Object.assign({
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctl ? ctl.signal : undefined,
    }, opts || {}))
    if (r.status === 404) return { __notFound: true }
    let body = null
    try { body = await r.json() } catch (e) { body = null }
    return { ok: r.ok, status: r.status, body: body }
  } catch (e) {
    return { ok: false, status: 0, body: null, error: String((e && e.message) || e) }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * host 生命周期路由是否可用。
 * 只有明确拿到 404 才判"未升级"；网络错误不下结论（下次再探）。
 */
export async function hostBridgeReady(force) {
  const now = Date.now()
  if (!force && PROBE.at && now - PROBE.at < PROBE_MS) return PROBE.supported
  if (PROBE.inflight) return PROBE.inflight
  PROBE.inflight = (async () => {
    const r = await rawJson(BASE, { method: 'GET' }, 4000)
    if (r.__notFound) { PROBE.supported = false; PROBE.at = now; return false }
    if (r.status === 200) { PROBE.supported = true; PROBE.at = now; return true }
    return PROBE.supported   // 其它情况沿用上次结论，不覆盖
  })()
  try { return await PROBE.inflight } finally { PROBE.inflight = null }
}

/** 侧车在线状态。host 未升级时返回 null（调用方据此退回老行为）。 */
export async function sidecarStatus() {
  if (!(await hostBridgeReady())) return null
  const r = await rawJson(BASE, { method: 'GET' }, 5000)
  if (r.__notFound) { PROBE.supported = false; PROBE.at = Date.now(); return null }
  return (r.body && typeof r.body === 'object') ? r.body : null
}

/**
 * 请求 host 拉起侧车。返回 { ok, online, already, message }。
 * 冷启动约 1–3 秒，给 30 秒余量（ensureServices 内部封顶 8 秒轮询）。
 */
export async function sidecarStart() {
  if (!(await hostBridgeReady())) {
    return { ok: false, online: false, unsupported: true, message: '当前 host 还不支持手动启动（需 DSH 重启后生效）' }
  }
  const r = await rawJson(BASE + '/start', { method: 'POST' }, 30000)
  if (r.__notFound) {
    PROBE.supported = false; PROBE.at = Date.now()
    return { ok: false, online: false, unsupported: true, message: '当前 host 还不支持手动启动（需 DSH 重启后生效）' }
  }
  if (r.body && typeof r.body === 'object') return r.body
  return { ok: false, online: false, message: r.error || ('HTTP ' + r.status) }
}

/** 请求 host 停掉侧车。ComfyUI 由 Job 连带关闭。 */
export async function sidecarStop() {
  if (!(await hostBridgeReady())) {
    return { ok: false, online: true, unsupported: true, message: '当前 host 还不支持手动停止（需 DSH 重启后生效）' }
  }
  const r = await rawJson(BASE + '/stop', { method: 'POST' }, 15000)
  if (r.__notFound) {
    PROBE.supported = false; PROBE.at = Date.now()
    return { ok: false, online: true, unsupported: true, message: '当前 host 还不支持手动停止（需 DSH 重启后生效）' }
  }
  if (r.body && typeof r.body === 'object') return r.body
  return { ok: false, online: true, message: r.error || ('HTTP ' + r.status) }
}

/**
 * 确保侧车在线：已在线直接返回；否则请 host 拉起并等就绪。
 * host 未升级（unsupported）时返回 { ok: false, unsupported: true }，
 * 调用方据此决定是"等自动出现"还是"报错"。
 *
 * healthy === false 表示端口在听但 /health 不应答 —— 僵死。这种不能当"已在线"
 * 返回，否则面板会一直转圈（2026-12-01 审查发现的缺口）。交给 sidecarStart，
 * host 侧会先收掉僵死进程再重拉。
 */
export async function ensureSidecar() {
  const st = await sidecarStatus()
  const zombie = !!(st && st.online && st.healthy === false)
  if (st && st.online && !zombie) {
    return { ok: true, online: true, already: true, port: st.port }
  }
  const r = await sidecarStart()
  if (zombie && r && r.ok) return Object.assign({}, r, { revived: true })
  return r
}
