/**
 * api.mjs —— 侧车/ComfyUI 的地址、握手头与 JSON 请求封装。P2 从 app.js + app-util.js 切出。
 * 与 UI 无关：任何页面都能 import，不需要 React。
 */

export const CONSOLE_HEADERS = { "X-Console-Client": "1" };

const CUI_CFG = (() => {
	let w = {}, ls = {};
	try { w = (typeof window !== "undefined" && window.__DSH_CUI__) || {}; } catch (e) { }
	try { ls = JSON.parse(localStorage.getItem("dsh-comfyui-console/ports") || "{}") || {}; } catch (e) { }
	/**
	 * 2026-11-28：localStorage 这条通道收一道口子。
	 *
	 * 这个 key 是 0.8/0.9 时代写的，两个模块各读各的字段（branch.mjs 读 sidecarPort
	 * 并校验安装身份，这里读 sidecar 什么都不校验）。一旦里面残留了旧端口或远程地址，
	 * 前端就会把所有请求打到没人监听的地方，表现是列表全空、状态一直"连接中"，
	 * 而侧车日志干干净净——排查起来极费劲。
	 *
	 * 所以 localStorage 只接受「确实是本机回环」的地址；宿主若真的注入了
	 * window.__DSH_CUI__ 就照单全收（宿主最权威，不做过滤）。
	 */
	const localOnly = (v) => {
		const s = String(v || "").trim().replace(/\/+$/, "");
		if (!s) return "";
		try {
			const u = new URL(s);
			if (!/^https?:$/.test(u.protocol)) return "";
			return /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname) ? s : "";
		} catch (e) { return ""; }
	};
	const pick = (fromHost, fromLs, fallback) =>
		String(fromHost || "").replace(/\/+$/, "") || localOnly(fromLs) || fallback;
	/**
	 * 2026-12-03：localStorage 里那个 key 有两种写法，这里两种都认。
	 *
	 * preview.mjs 存的是 { sidecarPort: 8202 }（端口数字），而这里过去只读
	 * ls.sidecar（完整 URL）。字段名对不上，于是存的端口从未生效——
	 * 前端一路用 fallback 8202，用户把 config.json 的 sidecarPort 改成别的值
	 * 也不起作用，表现是"连不上"而侧车日志干净。
	 *
	 * 端口数字同样只接受本机回环，越界或非数字一律丢弃。
	 */
	const fromPort = (v) => {
		const n = parseInt(v, 10);
		return (n > 0 && n < 65536) ? "http://127.0.0.1:" + n : "";
	};
	return {
		comfy: pick(w.comfyUrl, ls.comfy || fromPort(ls.comfyPort), "http://127.0.0.1:8188"),
		sidecar: pick(w.sidecarUrl, ls.sidecar || fromPort(ls.sidecarPort), "http://127.0.0.1:8202"),
	};
})();

const COMFY = CUI_CFG.comfy;

const EXPANDER = CUI_CFG.sidecar;

function instanceHeaders() { return CONSOLE_HEADERS; }

function sidecarHeaders(url) {
	return String(url || "").indexOf(EXPANDER) === 0 ? Object.assign({}, CONSOLE_HEADERS) : {};
}

async function jget(url, timeoutMs, signal) {
	const ctl = new AbortController();
	const t = setTimeout(() => ctl.abort(), timeoutMs || 8000);
	/**
	 * 2026-11-28：第三参 signal 原先被直接丢弃 —— 调用方传了 AbortSignal
	 * （kit / workbench-panel / pages/models 的切页停止、branch 的翻译取消），
	 * 于是 abort() 毫无效果，请求照旧跑完，继续占着同源 6 个连接之一。
	 * 这里把外部 signal 与内部超时合并：任一触发都中止。
	 */
	const onAbort = () => { try { ctl.abort(); } catch (e) { } };
	if (signal) {
		if (signal.aborted) onAbort();
		else { try { signal.addEventListener("abort", onAbort, { once: true }); } catch (e) { } }
	}
	try {
		const r = await fetch(url, { signal: ctl.signal, headers: sidecarHeaders(url) });
		if (!r.ok) {
			/**
			 * ComfyUI 校验失败返回 HTTP 400，**真正的错误在响应体里**：
			 *   {"error":{"type":"prompt_outputs_failed_validation","message":"..."},
			 *    "node_errors":{"3":{"errors":[{"details":"vae_name: '' not in [...]"}]}}}
			 *
			 * 只抛 `HTTP 400` 用户看不到任何原因。这里把 node_errors 逐条摊平，
			 * 直接告诉他是哪个节点、哪个类、哪个字段。
			 */
			let detail = "";
			try {
				const txt = await r.text();
				try {
					const j = JSON.parse(txt);
					const lines = [];
					const ne = j.node_errors || {};
					for (const nid of Object.keys(ne)) {
						const node = ne[nid] || {};
						const cls = node.class_type ? node.class_type + " " : "";
						for (const e of (node.errors || [])) {
							lines.push("节点 " + nid + "（" + cls + "）：" + (e.details || e.message || ""));
						}
					}
					if (lines.length) detail = " · " + lines.join(" ｜ ");
					else if (j.error && (j.error.message || j.error.type)) {
						detail = " · " + (j.error.message || j.error.type);
					}
				} catch (e2) {
					if (txt) detail = " · " + txt.slice(0, 300);
				}
			} catch (e3) { /* 读不出就算 */ }
			throw new Error("HTTP " + r.status + detail);
		}
		return await r.json();
	} finally {
		clearTimeout(t);
		if (signal) { try { signal.removeEventListener("abort", onAbort); } catch (e) { } }
	}
}

async function jpost(url, body, timeoutMs, signal) {
	const ctl = new AbortController();
	const t = setTimeout(() => ctl.abort(), timeoutMs || 20000);
	const onAbort = () => { try { ctl.abort(); } catch (e) { } };
	if (signal) {
		if (signal.aborted) onAbort();
		else { try { signal.addEventListener("abort", onAbort, { once: true }); } catch (e) { } }
	}
	try {
		const r = await fetch(url, {
			method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, sidecarHeaders(url)),
			body: JSON.stringify(body || {}), signal: ctl.signal,
		});
		if (!r.ok) {
			/**
			 * ComfyUI 校验失败返回 HTTP 400，**真正的错误在响应体里**：
			 *   {"error":{"type":"prompt_outputs_failed_validation","message":"..."},
			 *    "node_errors":{"3":{"errors":[{"details":"vae_name: '' not in [...]"}]}}}
			 *
			 * 只抛 `HTTP 400` 用户看不到任何原因。这里把 node_errors 逐条摊平，
			 * 直接告诉他是哪个节点、哪个类、哪个字段。
			 */
			let detail = "";
			try {
				const txt = await r.text();
				try {
					const j = JSON.parse(txt);
					const lines = [];
					const ne = j.node_errors || {};
					for (const nid of Object.keys(ne)) {
						const node = ne[nid] || {};
						const cls = node.class_type ? node.class_type + " " : "";
						for (const e of (node.errors || [])) {
							lines.push("节点 " + nid + "（" + cls + "）：" + (e.details || e.message || ""));
						}
					}
					if (lines.length) detail = " · " + lines.join(" ｜ ");
					else if (j.error && (j.error.message || j.error.type)) {
						detail = " · " + (j.error.message || j.error.type);
					}
				} catch (e2) {
					if (txt) detail = " · " + txt.slice(0, 300);
				}
			} catch (e3) { /* 读不出就算 */ }
			throw new Error("HTTP " + r.status + detail);
		}
		return await r.json();
	} finally {
		clearTimeout(t);
		if (signal) { try { signal.removeEventListener("abort", onAbort); } catch (e) { } }
	}
}

function touch() { try { jpost(EXPANDER + "/comfy/touch", {}, 5000).catch(() => { }); } catch (e) { } }

function errText(e) { return (e && e.message) ? e.message : String(e); }

export { CUI_CFG, COMFY, EXPANDER, instanceHeaders, sidecarHeaders, jget, jpost, touch, errText };
