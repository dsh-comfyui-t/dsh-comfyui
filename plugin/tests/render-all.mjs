/**
 * tests/render-all.mjs —— 全页面渲染冒烟：专抓 React #130。
 *
 * 触发条件很窄：createElement(type, ...) 的 type 是 undefined。
 * 常见来源是「import 了但对方没导出」，静态检查能查一部分，
 * 但 h(Xxx.SomeMember)、数据驱动组件、条件返回 undefined 这类只能真渲染才暴露。
 *
 * 判定口径：只把「渲染树里出现 type === undefined」算红。
 * 组件因为缺 props / 缺 context 抛别的错不算 —— 那属于集成测试的范畴，
 * 这一道只负责回答一个问题：还有没有第二处白屏。
 */
import fs from 'node:fs';
import { makeEnv } from './harness.mjs';

const env = makeEnv();
for (const k of ['window', 'document', 'localStorage', 'navigator', 'location']) {
	try { globalThis[k] = env[k]; } catch (e) { /* navigator 只读 */ }
}
globalThis.window = env;

const PROBLEMS = [];
const SKIPPED = [];

/** 递归找 createElement(undefined) —— 同时看 props.children 与常见容器属性。 */
function findBadTypes(node, path, depth, out) {
	if (!node || depth > 10) return;
	if (Array.isArray(node)) {
		node.forEach((n, i) => findBadTypes(n, path + '[' + i + ']', depth + 1, out));
		return;
	}
	if (typeof node !== 'object') return;
	if (node.$$typeof !== undefined || node.props !== undefined) {
		if (node.type === undefined) out.push(path);
	}
	const p = node.props;
	if (!p) return;
	for (const key of ['children', 'header', 'footer', 'left', 'right', 'body', 'content', 'title', 'icon', 'extra']) {
		if (p[key] !== undefined) findBadTypes(p[key], path + '.' + key, depth + 1, out);
	}
}

/** 渲染一个组件函数，返回问题描述或 null。 */
function probe(name, fn, props) {
	// 唯一算红的是 undefined：大写导出拿到 undefined，正是环上被解构的典型症状，
	// 传进 createElement 就是 React #130。传 undefined 进 probe 会抛 TypeError，
	// 而 TypeError 会被当成"缺 props 跳过" —— 那正好会放过真凶，所以先单独拦。
	if (fn === undefined) {
		return name + ' → 导出值是 undefined（环上解构 / 漏 export）';
	}
	// 大写开头的常量（PACK_MODE_CN / RES_PRESETS / COMFY_ICON_PATH …）不是组件，跳过
	if (typeof fn !== 'function') return null;
	try {
		const out = fn(props || {});
		const bad = [];
		findBadTypes(out, name, 0, bad);
		return bad.length ? name + ' → ' + bad.slice(0, 3).join(', ') + ' 处 type=undefined' : null;
	} catch (e) {
		const msg = (e && e.message) || String(e);
		// createElement(undefined) 在部分实现里会以这种形式直接抛
		if (/element type is invalid|type is invalid|got: undefined/i.test(msg)) {
			return name + ' → ' + msg.slice(0, 120);
		}
		// class 组件不能用 () 调用，换 new 试一次再判
		if (/cannot be invoked without 'new'|not a constructor/i.test(msg)) {
			try {
				const inst = new fn(props || {});
				const out = typeof inst.render === 'function' ? inst.render() : null;
				const bad = [];
				findBadTypes(out, name, 0, bad);
				return bad.length ? name + ' → ' + bad.slice(0, 3).join(', ') + ' 处 type=undefined' : null;
			} catch (e2) {
				SKIPPED.push(name + ' (class): ' + ((e2 && e2.message) || e2).slice(0, 50));
				return null;
			}
		}
		SKIPPED.push(name + ': ' + msg.slice(0, 60));
		return null;
	}
}

/** 把模块里所有「看起来是组件」的导出（大写开头）挨个渲染。 */
function sweep(rel, mod, props) {
	let n = 0;
	for (const [key, val] of Object.entries(mod)) {
		if (!/^[A-Z]/.test(key)) continue;
		// 排除 Hook 与常量工厂
		if (/^use[A-Z]/.test(key)) continue;
		// 注意：不在这里过滤 typeof val !== 'function'。
		// 大写开头却拿到 undefined，正是环上被解构的典型症状，必须让 probe 报出来。
		n++;
		const p = probe(rel + ':' + key, val, props);
		if (p) PROBLEMS.push(p);
	}
	return n;
}

const pages = [
	// ConsoleSafe 就是 DSH 注册进 main 插槽的那个壳：它若拿到 undefined 的 Console
	// 或 RootBoundary，宿主侧即 createElement(undefined) → React #130 整页白屏。
	['app.mjs', { panel: {}, ctx: {}, settings: {} }],
	['core/boundary.mjs', {}],
	['pages/console.mjs', { panel: {}, ctx: {}, settings: {}, cards: [], styles: [] }],
	['pages/preview.mjs', { images: [], outputs: [], settings: {} }],
	['pages/models/index.mjs', {}],
	['pages/models/registry.mjs', { models: [], value: {} }],
	['pages/lab.mjs', { modules: [], value: {} }],
	['pages/tutorial.mjs', { steps: [], index: 0 }],
	['plugin.mjs', { ctx: {}, slots: {} }],
];

// 动态扫 src/ui 下的实际文件：手写清单会漏（先前漏了 css/theme/workbench/
// workbench-layout/runtime-status），也会写错（先前写了个不存在的 drag.mjs）。
const uiDir = new URL('../src/ui/', import.meta.url);
const uiModules = fs.readdirSync(uiDir)
	.filter((n) => n.endsWith('.mjs'))
	.sort()
	.map((n) => 'ui/' + n);

let total = 0;
for (const [rel, props] of pages) {
	let mod;
	try {
		mod = await import('../src/' + rel);
	} catch (e) {
		PROBLEMS.push(rel + ' → 模块装载失败: ' + ((e && e.message) || e).slice(0, 120));
		continue;
	}
	total += sweep(rel, mod, props);
}
for (const rel of uiModules) {
	let mod;
	try {
		mod = await import('../src/' + rel);
	} catch (e) {
		// 这些模块有副作用依赖，装载失败单独记
		SKIPPED.push(rel + ' 装载跳过: ' + ((e && e.message) || e).slice(0, 70));
		continue;
	}
	total += sweep(rel, mod, {});
}

if (PROBLEMS.length) {
	console.log('发现 ' + PROBLEMS.length + ' 处 #130 隐患：');
	for (const p of PROBLEMS.slice(0, 15)) console.log('  ✗ ' + p);
	process.exit(1);
}
console.log('试渲染 ' + total + ' 个组件；无 createElement(undefined)'
	+ (SKIPPED.length ? '（' + SKIPPED.length + ' 项因缺 props/context 跳过）' : ''));

// 跳过项要看得见：数量突然变多或出现陌生名字，说明有组件根本没能渲染，
// 那部分的 #130 风险是未验证的，不是"已通过"。
if (SKIPPED.length && process.env.DSH_RENDER_VERBOSE) {
	console.log('  跳过明细：');
	for (const s of SKIPPED) console.log('    · ' + s);
}
