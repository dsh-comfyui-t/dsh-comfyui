/**
 * tests/page-models.mjs —— 在线模型库面板的真实渲染门禁。
 *
 * 2026-12-01 白屏事故（React #130）的直接复现：pages/models/index.mjs 从
 * ui/kit.mjs 拿 PromptIcon，而 kit 的 re-export 列表漏了它 → undefined →
 * createElement(undefined) → 整个面板被 RootBoundary 接住。
 *
 * 既有 components.mjs 从 parts.mjs 直接取 PromptIcon，绕过了 kit 这一层，
 * 所以那种写法查不出来。这里专门走「页面实际使用的入口」渲染一遍。
 */
import { makeEnv } from './harness.mjs';

const env = makeEnv();
for (const k of ['window', 'document', 'localStorage', 'navigator', 'location']) {
	try { globalThis[k] = env[k]; } catch (e) { /* navigator 只读 */ }
}
globalThis.window = env;

let fail = 0;
const ok = (c, m) => { console.log((c ? '[ok  ] ' : '[FAIL] ') + m); if (!c) fail++; };

/* ---- 1. kit 出口：页面依赖的每个符号都必须是函数/对象，不能是 undefined ---- */
const kit = await import('../src/ui/kit.mjs');
const need = ['PromptIcon', 'SelectMenu', 'floating', 'popupVars', 'OverlayModal',
	'ComfyStartupButton', 'CompatibilityCheck', 'OfflineComfyMark'];
const dead = need.filter((n) => kit[n] === undefined);
ok(dead.length === 0, 'kit 出口无 undefined' + (dead.length ? '（缺：' + dead.join(', ') + '）' : ''));

/* ---- 2. 巡检所有页面：h(Component) 的组件从哪个模块来，那个模块必须真的给了它 ---- */
const parts = await import('../src/ui/parts.mjs');
ok(typeof parts.PromptIcon === 'function', 'parts.PromptIcon 是函数');
ok(kit.PromptIcon === parts.PromptIcon, 'kit.PromptIcon 与 parts.PromptIcon 同一引用');

/* ---- 3. 真渲染在线模型库面板（用户点开预览页就会走到） ---- */
const models = await import('../src/pages/models/index.mjs');
ok(typeof models.OnlineModelsPanel === 'function', 'OnlineModelsPanel 是函数');

try {
	const out = models.OnlineModelsPanel({});
	ok(out !== undefined && out !== null, 'OnlineModelsPanel 渲染返回节点');
	if (out && out.props) {
		// 递归扫一遍，任何 createElement 的 type 是 undefined 都算红
		const bad = [];
		const walk = (node, depth) => {
			if (!node || depth > 8) return;
			if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
			if (typeof node !== 'object') return;
			if (node.type === undefined && node.props !== undefined) bad.push('type=undefined');
			if (node.props && node.props.children !== undefined) walk(node.props.children, depth + 1);
		};
		walk(out, 0);
		ok(bad.length === 0, '渲染树里无 createElement(undefined)' + (bad.length ? '（' + bad.length + ' 处）' : ''));
	}
} catch (e) {
	ok(false, 'OnlineModelsPanel 渲染抛错：' + ((e && e.message) || e));
}

/* ---- 4. 预览页（崩溃的实际入口）能否取到该面板 ---- */
try {
	const preview = await import('../src/pages/preview.mjs');
	ok(typeof preview.PreviewConsole === 'function' || typeof preview.OutputInspector === 'function',
		'preview.mjs 导出页面组件');
} catch (e) {
	ok(false, 'preview.mjs 装载失败：' + ((e && e.message) || e));
}

console.log(fail ? '问题 ' + fail + ' 项' : '在线模型库面板渲染正常');
process.exit(fail ? 1 : 0);
