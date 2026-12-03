/**
 * 组件级门禁：把 src/ 里的 UI 组件挨个"渲染"一遍（用 tests/harness.mjs 的假 React/DOM）。
 *
 * 目的不是比对 DOM 结构，而是抓一类真实故障：模块里用到某个名字、却忘了 import →
 * 一渲染就 ReferenceError。这一轮已经用 free_audit 抓到过 kit.mjs 少了
 * PromptIcon/hostPalette/TaskAction/jget/EXPANDER/errText 的 import，
 * 纯构建 + --check 是**查不出来**的（产物语法合法），必须真调用一次。
 */
import { makeEnv } from './harness.mjs';

// src/ 的组件直接 new 不了：它们读 window / localStorage / document，先把假环境挂到全局。
const env = makeEnv();
for (const k of ['window', 'document', 'localStorage', 'navigator', 'location']) {
	try { globalThis[k] = env[k]; } catch (e) { /* node 的 navigator 只读，组件通常只需要存在 */ }
}
globalThis.window = env;
const problems = [];
const tried = [];
const ok = (m) => console.log('[ok  ] ' + m);
const bad = (m, e) => { problems.push(m + ' → ' + e); console.log('[FAIL] ' + m + ' → ' + e); };

function render(name, fn, props) {
	tried.push(name);
	try {
		const out = fn(props || {});
		if (out === undefined) return bad(name, '返回 undefined');
		ok(name + ' 渲染无异常');
	} catch (e) {
		const msg = (e && e.message) || String(e);
		// ReferenceError 一律算红：那就是漏 import
		bad(name, msg);
	}
}

const parts = await import('../src/ui/parts.mjs');
const kit = await import('../src/ui/kit.mjs');
const dictcard = await import('../src/ui/dictcard.mjs');

/* ---- parts：纯图标 / 色板 / 动作行 ---- */
render('PromptIcon', parts.PromptIcon, { name: 'preview', size: 16 });
render('PromptIcon(未知名)', parts.PromptIcon, { name: '不存在的形状' });
render('hostPalette', parts.hostPalette, { accent: '#5aa0eb', fg: '#111827', bg: '#ffffff' });
render('TaskAction', parts.TaskAction, { label: '任务', onClick: () => { } });
ok('parts 的色值助手：' + ['rgbOf', 'luminance', 'contrastRatio', 'mixHex'].filter((n) => typeof parts[n] === 'function').length + '/4 可调用');
try {
	// 这几个助手吃的是 rgbOf() 的结果对象，不是 hex 字符串（传 hex 会 NaN——这里顺手把它钉住）
	const black = parts.rgbOf('rgb(0, 0, 0)'), white = parts.rgbOf('rgba(255, 255, 255, 1)');
	const c = parts.contrastRatio(black, white);
	if (!(c > 20.9)) bad('contrastRatio', '黑白对比度异常：' + c); else ok('contrastRatio 黑白 = ' + c.toFixed(2));
	ok('rgbOf 解析 rgba：' + JSON.stringify(parts.rgbOf('rgba(10, 20, 30, 0.5)')));
	ok('mixHex 中点：' + parts.mixHex(parts.rgbOf('rgb(0,0,0)'), parts.rgbOf('rgb(255,255,255)'), 0.5));
	if (parts.rgbOf('#000000') !== null) bad('rgbOf(hex)', 'hex 不该能解析，返回了对象'); else ok('rgbOf 只认 rgb()/rgba()：hex 返回 null');
} catch (e) { bad('contrastRatio', e.message); }

/* ---- kit：下拉 / 浮动容器 / 弹窗 / 启动按钮 ---- */
render('SelectMenu', kit.SelectMenu, { options: ['a', 'b'], value: 'a', onChange: () => { } });
render('OverlayModal', kit.OverlayModal, { title: '标题', onClose: () => { }, children: null });
render('ComfyStartupButton', kit.ComfyStartupButton, { starting: false, online: true, session: {}, stopping: false });
render('CompatibilityCheck', kit.CompatibilityCheck, { S: {} });
render('OfflineComfyMark', kit.OfflineComfyMark, { size: 20 });
try { const st = kit.floating({ zIndex: 5 }); if (!st || typeof st !== 'object') bad('floating', '返回值不是对象'); else ok('floating 返回样式对象'); }
catch (e) { bad('floating', e.message); }
ok('kit 导出齐备：' + Object.keys(kit).length + ' 个');

/* ---- dictcard：编辑弹窗（需要一张卡） ---- */
const card = { label: '测试卡', cat: '角色', tags: ['1girl'], zh: {}, parts: {}, items: [] };
render('DictCardEditor', dictcard.DictCardEditor, { card, onClose: () => { }, onSave: () => { } });

console.log('\n试渲染 ' + tried.length + ' 个组件；问题 ' + problems.length + ' 项');
process.exit(problems.length ? 1 : 0);
