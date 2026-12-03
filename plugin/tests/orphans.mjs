/**
 * tests/orphans.mjs —— 孤儿模块门禁：源码里有、产物里没有的模块必须登记。
 *
 * 为什么要有：build.mjs 从 entry 出发按 import 图收集，没有任何模块引用它时，
 * 它**不会**进产物，也不会有任何报错 —— 静默消失。
 * 两种可能必须区分开：
 *   · 死代码（被新实现取代，旧文件没删）—— 登记即可；
 *   · 漏接引用（本该挂上去的页面/面板没挂）—— 那是功能缺失，必须修。
 *
 * 现状（2026-12-01 检查）：ui/workbench.mjs 与 ui/workbench-layout.mjs 是前者 ——
 * CfyFrame / WB_MODULE_ORDER 只在这两个文件内部出现，产物里从没出现过，
 * 其职责已由 ui/workbench-panel.mjs（WORKBENCH_MODULES / defaultWorkbenchLayout 等）承担。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);
const SRC = path.join(PKG, 'src');
const CLIENT = path.join(PKG, 'lib', 'client.js');

/**
 * 已知死代码：登记过就不再报警，但必须写明为什么可以不要。
 *
 * 2026-12-01 已清空 —— 原登记的两个模块（ui/workbench.mjs、ui/workbench-layout.mjs）
 * 连同它们那个只测死代码的测试，都已移到 _archive/dead-20261201/ 并附了说明。
 * 源码树里不再有孤儿模块；这里重新出现条目就意味着又有人加了没接上的文件。
 */
const KNOWN_DEAD = {};

function walk(dir, acc = []) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walk(p, acc);
		else if (e.name.endsWith('.mjs')) acc.push(p);
	}
	return acc;
}

const onDisk = walk(SRC).map((p) => 'src/' + path.relative(SRC, p).replace(/\\/g, '/'));
const client = fs.readFileSync(CLIENT, 'utf8');
const packed = new Set(
	[...client.matchAll(/"(src\/[^"]+\.mjs)": \(module, exports, __r\) =>/g)].map((m) => m[1]),
);

const orphans = onDisk.filter((m) => !packed.has(m));
const unregistered = orphans.filter((m) => !KNOWN_DEAD[m]);
const stale = Object.keys(KNOWN_DEAD).filter((m) => !orphans.includes(m));

let fail = 0;
if (unregistered.length) {
	console.log('未登记的孤儿模块 ' + unregistered.length + ' 个（要么接上引用，要么登记为死代码）：');
	for (const m of unregistered) console.log('  ✗ ' + m);
	fail++;
}
if (stale.length) {
	console.log('登记已失效（这些模块现在已经在产物里了，可以从 KNOWN_DEAD 删掉）：');
	for (const m of stale) console.log('  · ' + m);
	fail++;
}
if (!fail) {
	console.log('源码 ' + onDisk.length + ' 个模块 / 产物 ' + packed.size + ' 个；孤儿 '
		+ orphans.length + ' 个且均已登记为死代码');
}
process.exit(fail ? 1 : 0);
