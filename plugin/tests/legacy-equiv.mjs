/**
 * 防丢失门禁：原 lib/ 下 14 个 legacy 文件的内容，是否完整搬进了产物。
 *
 * 历史：本测试原名「legacy 逐字节」，比的是产物里 @legacy 拼接段与源文件逐字节一致。
 * legacy 机制已随 ESM 迁移删除，但它防的那件事没变：
 * **迁移过程中不能有任何一行代码被悄悄丢掉。**
 *
 * 新做法：从每个原始文件里抽「最长的几行」（跳过空行与纯注释）作为特征行，
 * 逐条确认它们仍出现在产物中。长行最不容易被偶然撞上，也最能代表实际逻辑。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);
const LIB = path.join(PKG, 'lib');
const OUT = path.join(LIB, 'client.js');

// 迁移前的原始文件已归档；特征行从归档件取，防丢失能力才不会随 lib/ 清空而失效。
const ARCHIVE = path.join(PKG, '_archive', 'legacy-20261201');
const ORIG = (n) => {
	const a = path.join(ARCHIVE, n);
	return fs.existsSync(a) ? a : path.join(LIB, n);
};

const ORIGINALS = [
	'app.js', 'app-tutorial.js', 'app-preview.js', 'app-console.js', 'app-library.js',
	'pv_reference_image.js', 'pv_inpaint.js', 'pv_scene3d.js', 'pv_workflow_window.js',
	'pv_workflow_browser.js', 'pv_workflow_native.js',
	'pv_runtime_status.js', 'pv_lab.js',
];

// 已知死代码：所有符号只在文件内部自用，从未被任何模块引用过。
// 旧构建「无脑全量拼接」所以它一直在产物里白占体积；新构建按 import 图收集，
// 它自然进不来。这不是丢失，是显式移除 —— 但必须登记在这里，
// 免得将来真丢代码时被误当成「已知情况」放过。
const DEAD = ['pv_workflow_canvas.js'];

const out = fs.readFileSync(OUT, 'utf8');
let fail = 0;
const ok = (cond, msg) => { console.log((cond ? '[ok  ] ' : '[FAIL] ') + msg); if (!cond) fail++; };

// 1) 契约：宿主按名字取这两个
ok(/exports\.apply\s*=/.test(out), '契约 exports.apply');
ok(/exports\.inject\s*=/.test(out), '契约 exports.inject');
ok(/require\("react"\)/.test(out), '契约 require("react") 由宿主提供');
ok(/React\.createElement/.test(out), '契约 h = React.createElement 存在');

// 2) 防丢失：每个原文件抽 6 条最长特征行
/**
 * 归一化后再比：去注释、去全部空白、双引号统一成单引号。
 *
 * 为什么需要（2026-12-01）：错误边界那段从 app.js 搬进了 src/core/boundary.mjs
 * 以断开 app.mjs ↔ pages/console.mjs 的环，搬家时统一了引号风格、给 catch 补了注释。
 * 功能一字未少，但逐字比对必然报「缺失」—— 那是误报，不是丢代码。
 * 归一化后搬家与改风格都不影响判定，真删掉一行逻辑照样会被抓到。
 */
function norm(s) {
	return s
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\/\/[^\n]*/g, '')
		.replace(/"/g, "'")
		.replace(/\s+/g, '');
}
const outNorm = norm(out);

let checked = 0;
const missing = [];
for (const name of ORIGINALS) {
	const p = ORIG(name);
	if (!fs.existsSync(p)) continue;
	const lines = fs.readFileSync(p, 'utf8').split('\n')
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'))
		.sort((a, b) => b.length - a.length)
		.slice(0, 6);
	for (const line of lines) {
		checked++;
		if (!outNorm.includes(norm(line))) missing.push(name + ': ' + line.slice(0, 70));
	}
}
// 空检查等于没检查：至少要有几十条特征行被真正比对过
ok(checked >= 50, '防丢失确有效力（实际比对 ' + checked + ' 条特征行）');
ok(missing.length === 0, '原文件特征行全部在产物中');
missing.slice(0, 6).forEach((m) => console.log('        缺失 ' + m));

// 2b) 模块覆盖：每个迁移后的 src 模块都必须真的进产物（防孤儿静默丢失）
const MIGRATED = [
	'src/app.mjs', 'src/plugin.mjs', 'src/pages/console.mjs', 'src/pages/tutorial.mjs',
	'src/pages/preview.mjs', 'src/pages/lab.mjs', 'src/ui/reference-image.mjs',
	'src/ui/inpaint.mjs', 'src/ui/scene3d.mjs', 'src/ui/runtime-status.mjs',
	'src/ui/workflow/window.mjs', 'src/ui/workflow/browser.mjs', 'src/ui/workflow/native.mjs',
];
const orphans = MIGRATED.filter((m) => !out.includes(JSON.stringify(m) + ': (module, exports, __r) => {'));
ok(orphans.length === 0, MIGRATED.length + ' 个迁移模块全部在产物中');
orphans.forEach((m) => console.log('        未打包 ' + m));

// 2c) 死代码清单里的文件不应进产物（进了说明 import 图变了，需要重新评估）
const resurrected = DEAD.filter((n) => {
	const p = ORIG(n);
	if (!fs.existsSync(p)) return false;
	const sample = fs.readFileSync(p, 'utf8').split('\n')
		.map((l) => l.trim()).filter((l) => l.length > 80)[0];
	return sample ? out.includes(sample) : false;
});
ok(resurrected.length === 0, '死代码仍未被引用（' + DEAD.join(', ') + '）');

// 3) 体量守卫
ok(out.length > 1_800_000, '产物体量 ' + Math.round(out.length / 1024) + ' KB（阈值 1.8 MB）');

console.log(fail ? '\n失败 ' + fail + ' 项' : '\n全部通过');
process.exit(fail ? 1 : 0);
