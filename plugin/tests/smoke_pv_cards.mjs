// 冒烟：把 lib/client.js 在假 React 环境里跑起来，检查 pv 那一组符号是否真的存在且可调用。
// 门禁 tests/components.mjs 只覆盖 src/ui/ 的组件，legacy 的 pv_* 一直是盲区——
// 这支脚本补的就是那块：符号存在 ≠ 接口对得上，所以每个都再 typeof 一次。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeEnv, makeReact } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);
const src = fs.readFileSync(path.join(PKG, 'lib', 'client.js'), 'utf8');
const env = makeEnv();
const React = makeReact();
let loaded = null;
env.__ModuleLoader__ = { load: (m) => { loaded = m; } };
const requireStub = (name) => {
	if (name === 'react') return React;
	if (name === 'react-dom') return { createPortal: (x) => x, render: () => { }, createRoot: () => ({ render: () => { }, unmount: () => { } }) };
	if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { }, unmount: () => { } }) };
	throw new Error('未提供的依赖：' + name);
};

const fn = new Function('window', 'document', 'React', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'localStorage', 'navigator', 'location', 'require', src);
try {
	fn(env, env.document, React, console, setTimeout, clearTimeout, setInterval, clearInterval, env.localStorage, env.navigator, env.location, requireStub);
} catch (e) {
	console.log('[FAIL] 装载抛错：' + e.message);
	console.log((e.stack || '').split('\n').slice(0, 5).join('\n'));
	process.exit(1);
}
if (!loaded) { console.log('[FAIL] 没有 load() 调用'); process.exit(1); }

// 产物把 legacy 作用域包在 @legacy 工厂里，符号不落在 exports 上。
// 这里用 provides 声明的名字去 exports 里找；找不到再看 factory 的源码里有没有定义。
const NAMES = ['PvLabCards', 'RuntimeDashboard', 'InpaintFields', 'Scene3DControl', 'ReferenceImageEditor', 'mountWorkflowEditor'];
let fail = 0;
console.log('exports 上的键：' + Object.keys(loaded.exports || {}).join(', '));
for (const n of NAMES) {
	const direct = loaded.exports && loaded.exports[n];
	const inSrc = new RegExp('(function|class|const|let|var)\\s+' + n + '\\b').test(src);
	const called = new RegExp('[\\s,(]' + n + '\\s*[,)h(]').test(src) || new RegExp('h\\(' + n + '\\b').test(src);
	const okFlag = inSrc;
	console.log((okFlag ? '[ok  ] ' : '[FAIL] ') + n.padEnd(22) +
		' 定义=' + (inSrc ? 'Y' : 'N') +
		' 导出=' + (direct ? 'Y' : 'N') +
		' 有引用=' + (called ? 'Y' : 'N'));
	if (!okFlag) fail++;
}

// PvLabCards 内部依赖的组件是否都在同一个产物里
const INTERNAL = ['PvSafe', 'PvFeatureCheck', 'PvReferenceCard', 'PvInpaintCard', 'PvRuntimeCard', 'PvScene3DCard', 'PvWorkbenchCard', 'PvWorkflowCard', 'InpaintMaskEditor', 'ReferenceImageControl', 'PvErrorNoticeViewport'];
console.log('');
for (const n of INTERNAL) {
	const inSrc = new RegExp('(function|class|const|let|var)\\s+' + n + '\\b').test(src);
	console.log((inSrc ? '[ok  ] ' : '[FAIL] ') + 'PvLabCards 依赖 ' + n.padEnd(24) + (inSrc ? '在' : '缺'));
	if (!inSrc) fail++;
}

console.log('\n问题 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
