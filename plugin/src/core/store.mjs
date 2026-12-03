/**
 * store.mjs —— P2：全局状态的唯一住处。
 *
 * 两件事：
 *   1. 命名空间切片（`appStore`）：`get / set / patch / subscribe`，订阅者拿到 (value, changedKeys)。
 *   2. 回调槽（`SINK`）：替代散在 app.js / app-preview.js / app-console.js 里的
 *      `let XXX_SINK = null` 全局钩子。槽是"组件挂载时登记、卸载时注销"的单槽，
 *      和原来的赋值语义一一对应，但**集中在一处**：谁注册了什么、有没有人接，都能一眼查。
 *
 * 设计约束：
 *   - 不 import React / DOM（这不是组件库）；
 *   - 不 import legacy（任何方向都不），只被 legacy 注入使用；
 *   - 所有写操作都走 `set`，这样"谁改了状态"永远能在 store 里打点。
 */

/** 命名空间切片：默认值合并、浅比较、按 key 通知。 */
export function createStore(initial) {
	let state = Object.assign({}, initial || {});
	const subs = new Set();
	const read = () => state;
	const get = (key) => (key === undefined ? state : state[key]);
	const emit = (changed) => {
		for (const fn of subs) { try { fn(state, changed); } catch (e) { /* 订阅者自己炸，不影响别的订阅者 */ } }
	};
	const set = (keyOrPatch, maybeValue) => {
		const patch = (typeof keyOrPatch === 'string') ? { [keyOrPatch]: maybeValue } : (keyOrPatch || {});
		const changed = {};
		let touched = false;
		for (const k of Object.keys(patch)) {
			if (Object.is(state[k], patch[k])) continue;
			state = Object.assign({}, state, { [k]: patch[k] });
			changed[k] = patch[k];
			touched = true;
		}
		if (touched) emit(Object.keys(changed));
		return state;
	};
	const subscribe = (fn, opts) => {
		if (typeof fn !== 'function') return () => { };
		subs.add(fn);
		if (opts && opts.immediate) { try { fn(state, []); } catch (e) { } }
		return () => { subs.delete(fn); };
	};
	return { get, set, subscribe, read, get subscribers() { return subs.size; } };
}

/** 应用级切片。键名用点号分组的字符串即可，取用方按需挑。 */
export const appStore = createStore({
	tab: 'generate',
	conn: { open: false },
	modelPicker: { open: false, kind: null, current: '' },
	outputView: null,
	cardVersion: 0,
	msg: '',
});

/** 回调槽：单槽语义（后注册者覆盖前者），与旧 `let XXX_SINK = null` 完全等价。 */
const sinkMap = new Map();
export const SINK = {
	/** 登记一个槽；fn 传 null/undefined 等于注销。 */
	set(name, fn) {
		if (typeof fn === 'function') sinkMap.set(name, fn); else sinkMap.delete(name);
		return fn;
	},
	clear(name) { sinkMap.delete(name); },
	get(name) { const f = sinkMap.get(name); return typeof f === 'function' ? f : null; },
	has(name) { return typeof sinkMap.get(name) === 'function'; },
	/** 调槽：没人接返回 false（调用方据此走降级分支，跟旧的 if (XXX_SINK) 等价）。 */
	call(name, ...args) {
		const f = sinkMap.get(name);
		if (typeof f !== 'function') return false;
		try { f(...args); return true; } catch (e) { return false; }
	},
	/** 仅供测试/诊断 */
	names() { return [...sinkMap.keys()]; },
};

/** 旧名 → 槽名，集中一处，免得各文件里字符串写串。 */
export const SLOTS = {
	msg: 'msg',
	openConn: 'openConn',
	modelPicker: 'modelPicker',
	modelPicked: 'modelPicked',
	outputView: 'outputView',
	repaint: 'repaint',
	clearCardState: 'clearCardState',
	/** 历史图 → 局部重绘底图（2026-11-28）：图片查看器里点「局部重绘」，把那张 output 图
	 *  注册成 /references asset 再打开重绘弹窗。跨组件，所以走槽。 */
	inpaintFromOutput: 'inpaintFromOutput',
};
