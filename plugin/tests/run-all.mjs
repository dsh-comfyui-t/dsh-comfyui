/** 一条命令跑全部门禁：node tests/run-all.mjs（CI 语义：任一红灯退 1） */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);
const steps = [
	['构建一致性', ['tools/build.mjs', '--check']],
	// 静态层第一道：0.9 迁移后每个符号都要显式 export，漏一个就是 React #130 白屏
	['导出契约', ['tests/exports.mjs']],
	// 0.9 迁移后 import 是顶部 const 解构（非 live binding）：成环即 undefined 白屏
	['无循环依赖', ['tests/cycles.mjs']],
	// 按 import 图收集：没人 import 的模块会静默不进产物，必须显式登记
	['孤儿模块', ['tests/orphans.mjs']],
	['产物语法', ['--check', 'lib/client.js']],
	['legacy 逐字节', ['tests/legacy-equiv.mjs']],
	['装载 + 契约', ['tests/smoke.mjs']],
	['数据模块', ['tests/data-modules.mjs']],
	['store 与槽', ['tests/core-store.mjs']],
	['存档与词库视图', ['tests/user-store.mjs']],
	// 工作台布局：原 tests/workbench-layout.mjs 测的是 _archive/dead-20261201 里的死模块，已随它一起归档。
	['出图工作流', ['tests/graph.mjs']],
	['组件渲染', ['--import', './tests/register.mjs', 'tests/components.mjs']],
	// pv_* 那组组件一直是盲区：产物语法合法、符号也定义了，但没人引用就白搭
	// （0.10.0-refactor 合并预览版时 PvLabCards 的挂载行就是这样丢的）。
	['pv 组件挂载', ['--import', './tests/register.mjs', 'tests/smoke_pv_cards.mjs']],
	// 全页面真渲染：专查 createElement(undefined)（React #130 白屏）。
	// components.mjs 只覆盖 10 个组件，且从 parts 直接取件，绕过了 kit 出口。
	['全页面渲染', ['--import', './tests/register.mjs', 'tests/render-all.mjs']],
	['模型库面板', ['--import', './tests/register.mjs', 'tests/page-models.mjs']],
	// 最贴近线上的一条：真跑 apply(ctx)，验 DSH 插槽实际收到的组件
	['插槽注册', ['--import', './tests/register.mjs', 'tests/slots.mjs']],
	['卡片数据层', ['--import', './tests/register.mjs', 'tests/cards.mjs']],
	['模型库与分支', ['--import', './tests/register.mjs', 'tests/registry.mjs']],
];
let bad = 0;
for (const [name, argv] of steps) {
	const r = spawnSync(process.execPath, argv, { cwd: PKG, encoding: 'utf8' });
	const tail = (r.stdout || '').trim().split('\n').slice(-1)[0] || '';
	const pass = r.status === 0;
	if (!pass) bad++;
	console.log((pass ? '[ok  ] ' : '[FAIL] ') + name.padEnd(14) + ' ' + tail.slice(0, 90));
	if (!pass && r.stderr) console.log('        ' + r.stderr.trim().split('\n').slice(0, 3).join(' | '));
}
console.log(bad ? '\n红灯 ' + bad + ' 项' : '\n全部门禁通过');
process.exit(bad ? 1 : 0);
