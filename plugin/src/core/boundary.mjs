import { React, h } from '../ui/react.mjs';
import { S } from '../ui/styles.mjs';

/**
 * core/boundary.mjs —— 错误边界与崩溃取证
 *
 * 为什么单独一个模块（2026-12-01 白屏事故后拆出来的）：
 * 这些原本都在 app.mjs 里，而 app.mjs 需要 pages/console.mjs 的 Console 来渲染，
 * pages/console.mjs 又需要这里的 TabBoundary —— 于是 app.mjs ↔ pages/console.mjs
 * 成环。build.mjs 把 import 改写成模块顶部的
 *     const { TabBoundary } = __r("src/app.mjs");
 * 这不是 live binding：先进入 console.mjs 时，app.mjs 的 exports 还是空对象，
 * 解构出来 TabBoundary 就是 undefined。Console 渲染到 h(TabBoundary, …) 时
 * React 抛 #130（element type is invalid ... got: undefined），外层 RootBoundary
 * 接住，整页只剩一行红字。
 *
 * 拆出来后本模块只依赖 ui/react.mjs 与 ui/styles.mjs，两个都不回头依赖 app.mjs，
 * 环即断。app.mjs 仍然 re-export 这些符号，外部契约不变。
 *
 * LAST_ERR 从 let 导出改成 get/set 函数：跨模块写一个 let 导出，在产物里拿到的是
 * const 解构，赋值会抛 TypeError: Assignment to constant variable。
 */

/* ================= 自检与崩溃取证（模块级） ================= */
let LAST_TAB_INFO = '';
let LAST_ERR = '';
let LAST_CRASH = '';
try { LAST_CRASH = localStorage.getItem('comfyui.lastCrash') || ''; } catch (e0) { /* 无 localStorage */ }

/**
 * 当前标签页信息（诊断用）。
 *
 * ⚠ 现状：setTabInfo 目前没有任何调用点 —— 归档的 lib/app.js 里这个变量也只有
 * `let LAST_TAB_INFO = ""` 一句定义、从未被赋值过。所以 console.mjs 里那句
 * `getTabInfo() ? h("span", …)` 实际上永远不渲染。这是迁移前就存在的空实现，
 * 不是这次拆模块弄丢的。留着是因为崩溃取证本来就该记录当前页签，
 * 将来补上赋值点即可生效。
 */
export function getTabInfo() { return LAST_TAB_INFO; }
export function setTabInfo(v) { LAST_TAB_INFO = v == null ? '' : String(v); }

/** 最近一次业务错误文案。跨模块写必须走 setLastErr。 */
export function getLastErr() { return LAST_ERR; }
export function setLastErr(v) { LAST_ERR = v == null ? '' : String(v); }

/**
 * 最近一次崩溃栈（持久化到 localStorage，重启后仍能看到上次崩在哪）。
 * 内部由 __noteCrash 写入并落盘；RootBoundary 的兜底文案直接读 LAST_CRASH。
 * 这个 getter 目前没有外部调用点，供后续诊断面板取用。
 */
export function getLastCrash() { return LAST_CRASH; }

function tabTextLen(n) {
	if (n === null || n === undefined || n === false) return 0;
	if (typeof n === 'string' || typeof n === 'number') return String(n).length;
	if (Array.isArray(n)) return n.reduce((a, x) => a + tabTextLen(x), 0);
	if (typeof n !== 'object') return 0;
	return tabTextLen(n.kids) + (n.props && typeof n.props.placeholder === 'string' ? n.props.placeholder.length : 0);
}

function __noteCrash(where, err) {
	var msg = String((err && err.stack) || err || '?');
	if (msg.length > 300) msg = msg.slice(0, 300);
	LAST_CRASH = where + '：' + msg;
	try { localStorage.setItem('comfyui.lastCrash', LAST_CRASH); } catch (e1) { /* 配额或禁用 */ }
}

const __BoundaryBase = (React && React.Component) ? React.Component : (class { constructor(p) { this.props = p || {}; } render() { return this.props.children; } });

/** 单页边界：某个标签页崩了只显示一行红字 */
export class TabBoundary extends __BoundaryBase {
	constructor(props) { super(props); this.state = { err: null }; }
	static getDerivedStateFromError(e) { return { err: e }; }
	componentDidCatch(e) { __noteCrash('TabBoundary', e); }
	render() {
		if (this.state && this.state.err) {
			var m = String((this.state.err && this.state.err.message) || this.state.err);
			return h('div', { style: Object.assign({}, S.bad, { minHeight: '120px' }) }, '这个页面崩了：' + m + '（把这句发给我）');
		}
		return this.props.children;
	}
}

/** 根边界：连 Console 自己崩了也只留字，不整页白 */
export class RootBoundary extends __BoundaryBase {
	constructor(props) { super(props); this.state = { err: null }; }
	static getDerivedStateFromError(e) { return { err: e }; }
	componentDidCatch(e) { __noteCrash('RootBoundary', e); }
	render() {
		if (this.state && this.state.err) {
			var m = String((this.state.err && this.state.err.message) || this.state.err);
			return h('div', { style: { position: 'fixed', inset: 0, zIndex: 2147483001, background: 'var(--c-card)', color: 'var(--c-bad)', font: '13px/1.6 system-ui', padding: '16px', overflow: 'auto' } },
				'Comfy Cards Next 整体崩了：' + m + ' —— 这行字请发给我（上次崩溃：' + LAST_CRASH + '）');
		}
		return this.props.children;
	}
}

/** 卡包档位的中文名：导出与导入共用同一套说法 */
export const PACK_MODE_CN = { baked: '完整导出', hybrid: '快速导出', recipe: '配方导出' };

export const RES_PRESETS = [
	['竖 832×1216', 832, 1216],   // ⚠️ 这个尺寸会画成两个人，见 docs/生成经验.md #2
	['竖 896×1152', 896, 1152],
	['竖 1024×1408', 1024, 1408],
	['竖 768×1344', 768, 1344],
	['方 1024×1024', 1024, 1024],
	['竖 1152×1344', 1152, 1344],
	['横 1216×832', 1216, 832],
	['横 1344×768', 1344, 768],
	['横 1152×896', 1152, 896],
];
