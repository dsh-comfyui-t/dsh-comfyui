/**
 * last-image.mjs —— 「上次出的那张图」的本地指针，以及 ComfyUI 图片 URL 拼装。
 * P3b 从 app-util.js 切出：只碰 localStorage 与字符串，不碰 React。
 */
import { COMFY } from '../core/api.mjs';

const LAST_IMG_KEY = "dsh.comfy.lastImage";

function readLastImage() {
	try {
		const raw = window.localStorage.getItem(LAST_IMG_KEY);
		if (!raw) return null;
		const o = JSON.parse(raw);
		return (o && o.image) ? o : null;
	} catch (e) { return null; }
}

function viewUrl(img) {
	return COMFY + "/view?filename=" + encodeURIComponent(img.filename) +
		"&subfolder=" + encodeURIComponent(img.subfolder || "") +
		"&type=" + encodeURIComponent(img.type || "output") + "&t=" + Date.now();
}

export { LAST_IMG_KEY, readLastImage, viewUrl };
