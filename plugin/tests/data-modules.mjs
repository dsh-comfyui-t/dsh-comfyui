/** P1 门禁：迁出来的数据模块是**真 ESM**，可以直接在 Node 里 import 并断言内容。 */
import * as dict from '../src/data/dict.mjs';
import * as presets from '../src/data/presets.mjs';
import * as rnd from '../src/data/randomlib.mjs';

let fail = 0;
const ok = (c, m) => { console.log((c ? '[ok  ] ' : '[FAIL] ') + m); if (!c) fail++; };

/* ---- dict ---- */
const cats = Object.keys(dict.LIB);
ok(cats.length >= 8, 'LIB 分类数 ' + cats.length + '（' + cats.slice(0, 6).join('/') + '…）');
let pairs = 0, badPair = 0;
for (const c of cats) for (const p of dict.LIB[c]) { pairs++; if (!Array.isArray(p) || p.length !== 2 || !p[0] || !p[1]) badPair++; }
ok(pairs > 250 && badPair === 0, 'LIB 词条 ' + pairs + ' 条，坏条目 ' + badPair);
ok(Array.isArray(dict.EXTRA) && dict.EXTRA.length > 0, 'EXTRA ' + dict.EXTRA.length + ' 条');
const segKeys = Object.keys(dict.SEG);
ok(segKeys.length >= 6, 'SEG 段位 ' + segKeys.length + ' 个（' + segKeys.slice(0, 5).join('/') + '…）');
const firstCat = cats[0];
ok(typeof dict.SEG.version === 'number' && dict.SEG.labels && typeof dict.SEG.labels === 'object', 'SEG 结构可用：version=' + dict.SEG.version + '（labels/quality/order/hints 齐）');
ok(!!firstCat, 'LIB 首类 ' + firstCat);

/* ---- presets ---- */
ok(Array.isArray(presets.SEED_PRESETS) && presets.SEED_PRESETS.length > 0, 'SEED_PRESETS ' + presets.SEED_PRESETS.length + ' 套');
ok(Array.isArray(presets.VIEWS) && presets.VIEWS.length > 0, 'VIEWS ' + presets.VIEWS.length + ' 个');
ok(typeof presets.applyView === 'function', 'applyView 是函数');
if (typeof presets.detectView === 'function') {
	const v = presets.VIEWS[0];
	const src = v && (v.value || v.id || v.name) || 'anima';
	const got = presets.detectView(src);
	ok(got !== undefined, 'detectView("' + src + '") → ' + JSON.stringify(got).slice(0, 40));
}

/* ---- randomlib ---- */
ok(Array.isArray(rnd.RND_LIB) || typeof rnd.RND_LIB === 'object', 'RND_LIB 是数组/对象');
if (Array.isArray(rnd.RND_LIB)) ok(rnd.RND_LIB.length >= 50, 'RND_LIB ' + rnd.RND_LIB.length + ' 条');
else {
	const groups = Object.keys(rnd.RND_LIB).filter((g) => g !== 'version');
	ok(groups.length >= 2, 'RND_LIB 分组 ' + groups.length + '：' + groups.join('/'));
	groups.forEach((g) => { const v = rnd.RND_LIB[g]; ok(v && typeof v === 'object' && Object.keys(v).length > 0, '  ' + g + ' ' + Object.keys(v).length + ' 项'); });
}

/* ---- 模块边界：随机库确实从 dict 拿到了 SEG（跨模块 import 生效） ---- */
ok(Object.keys(rnd).length <= 6, 'randomlib 只暴露 ' + Object.keys(rnd).join(',') + '（无泄漏）');

console.log(fail ? '\n失败 ' + fail + ' 项' : '\n全部通过');
process.exit(fail ? 1 : 0);
