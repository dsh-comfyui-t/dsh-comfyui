/**
 * tests/cycles.mjs —— 循环依赖门禁（React #130 白屏的真正根因）。
 *
 * 为什么必须有这一道（2026-12-01 事故）：
 * build.mjs 把每个 import 改写成模块顶部的
 *     const { TabBoundary } = __r("src/app.mjs");
 * **这不是 live binding**。两个模块成环时，先被执行的那个回头拿对方，
 * 拿到的是「已放进缓存但还没填充」的空 exports 对象，解构出来全是 undefined，
 * 而且是永久的 undefined。
 *
 * 事故链条：
 *     plugin.mjs → __r(app.mjs) → __r(pages/console.mjs) → __r(app.mjs) ← 空对象
 *     console.mjs 里 TabBoundary = undefined
 *     Console 渲染到 h(TabBoundary, …) → createElement(undefined)
 *     → React #130，被 RootBoundary 接住 → 整页只剩一行红字
 *
 * 静态检查（exports.mjs）查不出这种：源码里 TabBoundary 确实 export 了，
 * 只是运行期在环上被解构成 undefined。只能靠建图找环。
 *
 * 修复原则不是「让环也能跑」，而是**消灭环**：
 *   - UI 层反向 import plugin.mjs（死 import）→ 直接删；
 *   - 两侧共用的纯函数/常量 → 拆到零依赖的小模块。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);
const SRC = path.join(PKG, 'src');

const RE_IMPORT = /^[ \t]*import[ \t]+(?:([\w$]+)[ \t]*,?[ \t]*)?(?:\{([^}]*)\})?[ \t]*from[ \t]*['"]([^'"]+)['"]/gm;

function walk(dir, acc = []) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walk(p, acc);
		else if (e.name.endsWith('.mjs')) acc.push(p);
	}
	return acc;
}

const graph = new Map();
for (const p of walk(SRC)) {
	const rel = path.relative(SRC, p).replace(/\\/g, '/');
	const src = fs.readFileSync(p, 'utf8');
	const deps = [];
	for (const m of src.matchAll(RE_IMPORT)) {
		const spec = m[3];
		if (!spec.startsWith('.')) continue;
		let t = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
		if (!t.endsWith('.mjs')) t += '.mjs';
		deps.push(t);
	}
	graph.set(rel, deps);
}

const cycles = [];
const state = new Map();
const stack = [];
function dfs(node) {
	const st = state.get(node);
	if (st === 'done') return;
	if (st === 'visiting') {
		const at = stack.indexOf(node);
		const cyc = stack.slice(at).concat(node);
		// 同族去重：按集合签名，避免 A→B→A 与 B→A→B 各报一次
		const sig = [...new Set(cyc)].sort().join('>');
		if (!cycles.some((c) => c.sig === sig)) cycles.push({ sig, path: cyc });
		return;
	}
	state.set(node, 'visiting');
	stack.push(node);
	for (const d of graph.get(node) || []) dfs(d);
	stack.pop();
	state.set(node, 'done');
}
for (const n of graph.keys()) dfs(n);

if (cycles.length) {
	console.log('循环依赖 ' + cycles.length + ' 组（环上符号在产物里会解构成 undefined）：');
	for (const c of cycles) console.log('  ⟲ ' + c.path.join(' → '));
	process.exit(1);
}
console.log('无循环依赖（' + graph.size + ' 个模块）');
