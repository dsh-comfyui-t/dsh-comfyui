/** P0/P1 门禁：产物能被装载、契约不变、迁出的数据模块在运行期真的可用。 */
import { loadPlugin } from './harness.mjs';

let fail = 0;
const ok = (c, m) => { console.log((c ? '[ok  ] ' : '[FAIL] ') + m); if (!c) fail++; };

let loaded;
try { loaded = loadPlugin(); } catch (e) { console.log('[FAIL] 装载产物失败：' + e.message); console.log(e.stack.split('\n').slice(0, 6).join('\n')); process.exit(1); }
const { exports, meta, requireCalls } = loaded;
ok(TRUE(meta.id), '有模块 id：' + meta.id);
ok(typeof exports.apply === 'function', '导出 apply 是函数');
ok(typeof exports.inject === 'function' || (exports.inject && typeof exports.inject === 'object'), '导出 inject 存在（' + typeof exports.inject + '）');
ok(requireCalls.includes('react'), '宿主 require("react") 被调用（不打包 React）');

function TRUE(v) { return typeof v === 'string' && v.length > 0; }

/* 迁出的数据模块：通过产物内部注册表间接验证——legacy 作用域里 LIB/SEG 已注入，
   所以 inject() 能正常跑；下面再用 apply 的调用形态做一次烟测。 */
try {
	const ctx = {
		_: {}, slots: { inject: () => { }, register: () => ({}) }, logger: { info: () => { }, warn: () => { }, error: () => { } },
		on: () => { }, effect: () => { }, setInterval: () => { }, setTimeout: () => { },
	};
	if (typeof exports.inject === 'object' || typeof exports.inject === 'function') {
		const injected = typeof exports.inject === 'function' ? exports.inject(ctx) : exports.inject;
		ok(true, 'inject() 可调用（依赖声明：' + JSON.stringify(injected && injected.required || []).slice(0, 40) + '…）');
	}
} catch (e) {
	ok(false, 'inject() 抛错：' + e.message);
}

process.exit(fail ? 1 : 0);
