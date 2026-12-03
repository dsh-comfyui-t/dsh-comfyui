/**
 * tests/slots.mjs —— 插槽注册门禁：DSH 真正拿到手的组件是什么。
 *
 * 这是最贴近线上的一条：宿主按名字调 apply(ctx)，apply 里三次
 * ctx.slots.register(spec, Component)。宿主随后就是 createElement(Component)。
 * Component 是 undefined 的话，报错栈落在 DSH 自己的 assets/index-*.js，
 * 和插件源码一个字都不沾 —— 2026-12-01 白屏排查卡住就是这个原因。
 *
 * 所以这里把 apply 真跑一遍，把 register 收到的每个组件都验一遍。
 */
import { makeEnv } from './harness.mjs';
import { React, h } from '../src/ui/react.mjs';

const env = makeEnv();
for (const k of ['window', 'document', 'localStorage', 'navigator', 'location']) {
	try { globalThis[k] = env[k]; } catch (e) { /* navigator 只读 */ }
}
globalThis.window = env;

let fail = 0;
const ok = (c, m) => { console.log((c ? '[ok  ] ' : '[FAIL] ') + m); if (!c) fail++; };

const plugin = await import('../src/plugin.mjs');

/* ---- 1. 宿主按名字取的契约 ---- */
ok(typeof plugin.apply === 'function', 'plugin.apply 是函数');
ok(plugin.inject !== undefined, 'plugin.inject 已导出（' + JSON.stringify(plugin.inject) + '）');

/* ---- 2. 真跑 apply，接住每次 register ---- */
const registered = [];
const ctx = {
	slots: {
		inject(name, cb) { cb(); },
		register(spec, comp) {
			registered.push({ slot: (spec && spec.name) || '?', id: spec && (spec.id || spec.key) || '?', comp });
			return { dispose() { } };
		},
	},
};
try {
	plugin.apply(ctx);
	ok(true, 'apply(ctx) 执行无异常');
} catch (e) {
	ok(false, 'apply(ctx) 抛错：' + ((e && e.message) || e));
}

ok(registered.length >= 3, '共注册 ' + registered.length + ' 个插槽');

/* ---- 3. 每个注册的组件都必须能被 createElement 接受 ---- */
for (const r of registered) {
	const kind = typeof r.comp;
	const isComp = kind === 'function' || (r.comp && typeof r.comp === 'object' && r.comp.$$typeof !== undefined);
	ok(isComp, r.slot + ' / ' + r.id + ' → 组件类型 ' + (r.comp === undefined ? 'undefined ★' : kind));
	if (!isComp) continue;
	// 再真渲染一次，抓渲染树里的 type=undefined
	try {
		const out = h(r.comp, { panel: {}, ctx: {}, settings: {} });
		const bad = [];
		const walk = (n, d) => {
			if (!n || d > 8) return;
			if (Array.isArray(n)) { n.forEach((x) => walk(x, d + 1)); return; }
			if (typeof n !== 'object') return;
			if (n.props !== undefined && n.type === undefined) bad.push('type=undefined');
			if (n.props && n.props.children !== undefined) walk(n.props.children, d + 1);
		};
		walk(out, 0);
		ok(bad.length === 0, r.slot + ' → 渲染树无 createElement(undefined)');
	} catch (e) {
		const msg = (e && e.message) || String(e);
		// class 组件：换 new
		if (/cannot be invoked without 'new'|not a constructor/i.test(msg)) {
			ok(true, r.slot + ' → class 组件，跳过实例化');
		} else {
			ok(false, r.slot + ' → 渲染抛错：' + msg.slice(0, 90));
		}
	}
}

/* ---- 4. 侧栏图标那条尤其要单看：它常被当成纯装饰，坏了没人发现 ---- */
const icon = registered.find((r) => r.slot === 'sidebar.panellist');
ok(!!icon, '找到 sidebar.panellist 注册项');
if (icon) {
	ok(typeof icon.comp === 'function', '侧栏图标是函数（PanelIcon）');
	const styles = await import('../src/ui/styles.mjs');
	ok(icon.comp === styles.PanelIcon, '侧栏图标就是 styles.PanelIcon（同一引用）');
}

console.log(fail ? '问题 ' + fail + ' 项' : '插槽注册全部可用');
process.exit(fail ? 1 : 0);
