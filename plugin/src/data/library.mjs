/**
 * library.mjs —— 词库视图的组装：内置 LIB + 用户自定义分类 / 隐藏 / 移动 / 覆盖。
 * 纯函数（只读 USER 与 LIB），不碰 DOM。P2 从 app.js 切出。
 */
import { LIB } from './dict.mjs';
import { USER } from '../core/user.mjs';

function builtinKey(p) {
	if (Object.prototype.hasOwnProperty.call(LIB, p)) return p;
	for (const k of Object.keys(USER.moved || {})) if ((USER.moved || {})[k] === p) return k;
	return "";
}

function allLib() {
	const out = {};
	// 0.7.66：词库「清空（含内置）」后，内置词库整体不出现在面板里
	// 0.7.81：只跳过内置循环 —— 早退会把 USER.frags / USER.cats 一起砍掉，导入进来的卡也会「全部 0 条」
	const hideBuiltin = !!(USER && USER.hideBuiltinDict);
	/**
	 * 2026-11-28：USER.hidden 是从 localStorage 反序列化来的，任何一项不是数组
	 * （手改配置、旧版本写坏、导入卡覆盖）都会让下面那行 .map 抛 TypeError，
	 * 而 allLib() 在渲染路径上，整个词库面板跟着白屏。这里统一先洗干净。
	 */
	if (USER && USER.hidden && typeof USER.hidden === 'object') {
		for (const hk of Object.keys(USER.hidden)) {
			if (!Array.isArray(USER.hidden[hk])) USER.hidden[hk] = [];
		}
	}
	for (const k of (hideBuiltin ? [] : Object.keys(LIB))) { if (String(k).indexOf("角色-") === 0) continue; const hid = new Set(((USER.hidden || {})[builtinKey(k) || k] || []).map((x) => String(x).trim())); const dest = (USER.moved || {})[k] || k; const ovs = (USER.ov || {})[k] || []; const arr = LIB[k].filter((p) => !hid.has(String(p[0]).trim())).map((p) => { const r = ovs.find((x) => x[0] === String(p[0]).trim()); return r ? [r[1], r[2]] : p; }); if (arr.length) out[dest] = (out[dest] || []).concat(arr); }
	for (const k of Object.keys(USER.frags || {})) { if (String(k).indexOf("角色-") === 0) continue;
		out[k] = (out[k] || []).concat(USER.frags[k]);
	}

	for (const k of (USER.cats || [])) { if (!out[k]) out[k] = []; }
	return out;
}

export { allLib, builtinKey };
