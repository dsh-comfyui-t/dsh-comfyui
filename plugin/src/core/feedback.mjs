/**
 * feedback.mjs —— 面向用户的提示通道：一行状态（MSG）、适配取证（DIAG）、整页重绘（repaintAll）、
 * 前端异常回传侧车（clientLog）。P3c 从 app.js 切出；全部经由 SINK 或 HTTP，不持有 UI 引用。
 */
import { SINK, SLOTS } from './store.mjs';
import { EXPANDER, CONSOLE_HEADERS } from './api.mjs';
import { CLIENT_VER } from './version.mjs';

function MSG(text) { SINK.call(SLOTS.msg, String(text)); }

function DIAG(text) {
	const line = String(text);
	try { console.warn("[适配] " + line); } catch (e) { /* ignore */ }
	try { MSG(line); } catch (e) { /* ignore */ }
	try {
		const KEY = "dsh-adapt-log";
		const old = window.localStorage.getItem(KEY);
		const arr = old ? JSON.parse(old) : [];
		arr.push(new Date().toISOString().slice(11, 19) + "  " + line);
		while (arr.length > 40) arr.shift();
		window.localStorage.setItem(KEY, JSON.stringify(arr));
	} catch (e) { /* ignore */ }
}

function repaintAll() { SINK.call(SLOTS.repaint); }

function clientLog(tag, detail) {
	try {
		fetch(EXPANDER + "/log", {
			method: "POST",
			headers: Object.assign({ "Content-Type": "application/json" }, CONSOLE_HEADERS),
			body: JSON.stringify({ text: "v" + CLIENT_VER + " [" + tag + "] " + String(detail || "") }),
		}).catch(() => {});
	} catch (e) { /* ignore */ }
}

export { MSG, DIAG, repaintAll, clientLog };
