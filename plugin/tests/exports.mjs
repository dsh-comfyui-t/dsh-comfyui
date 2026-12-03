/**
 * tests/exports.mjs —— 导出契约门禁。
 *
 * 背景（2026-12-01 事故）：0.9 把 lib/app-*.js 的「共享作用域」迁成真 ESM 之后，
 * 每个符号都要显式 export。kit.mjs 从 parts.mjs import 了 PromptIcon 却忘了把
 * 它写进末尾的 export {} —— pages/models/index.mjs 从 kit 拿到 undefined，
 * 一渲染就是 React #130（element type is invalid ... got: undefined），整个页面白屏。
 *
 * 这类错在静态层面完全能查出来，却一路过了 build、过了所有既有门禁：
 * 产物语法合法（undefined 是合法值）、组件测试没覆盖到那个页面。
 * 所以单列一道，专查 import 与 export 的配对。
 *
 * 查三件事：
 *   1. src/**\/*.mjs 里每个 import { X } 的 X 必须在目标模块的 export 列表里；
 *   2. kit.mjs 是所有页面的 UI 出口，凡从它 import 的符号必须被它 re-export；
 *   3. 反查 lib/client.js：每个 exports.X = X 的 X 在赋值点必须已绑定。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);
const SRC = path.join(PKG, 'src');

const RE_EXPORT_DECL = /^[ \t]*export[ \t]+(?:async[ \t]+)?(?:function|const|let|var|class)[ \t]+([A-Za-z_$][\w$]*)/gm;
const RE_EXPORT_LIST = /^[ \t]*export[ \t]*\{([^}]*)\}/gm;
const RE_EXPORT_DEFAULT = /^[ \t]*export[ \t]+default\b/m;
const RE_IMPORT = /^[ \t]*import[ \t]+(?:([\w$]+)[ \t]*,?[ \t]*)?(?:\{([^}]*)\})?[ \t]*from[ \t]*['"]([^'"]+)['"]/gm;

function walk(dir, acc = []) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walk(p, acc);
		else if (e.name.endsWith('.mjs') || e.name.endsWith('.js')) acc.push(p);
	}
	return acc;
}

const files = new Map();
for (const p of walk(SRC)) {
	files.set(path.relative(SRC, p).replace(/\\/g, '/'), fs.readFileSync(p, 'utf8'));
}

/** 某文件的导出名集合（含 export {} 列表与 default）。 */
function exportsOf(src) {
	const names = new Set();
	// 注意：不要先 exec() 再 matchAll() —— 共享的 /g 正则被 exec 走过之后
	// lastIndex 不复位，matchAll 会从中间开始扫，导致整片符号被误判成"未导出"。
	for (const m of src.matchAll(RE_EXPORT_DECL)) names.add(m[1]);
	for (const m of src.matchAll(RE_EXPORT_LIST)) {
		for (const item of m[1].split(',')) {
			const t = item.trim();
			if (!t) continue;
			names.add(t.includes(' as ') ? t.split(' as ').pop().trim() : t);
		}
	}
	if (RE_EXPORT_DEFAULT.test(src)) names.add('default');
	return names;
}

const exp = new Map();
for (const [rel, src] of files) exp.set(rel, exportsOf(src));

const problems = [];

// 1) 全量 import/export 配对
for (const [rel, src] of files) {
	const base = path.posix.dirname(rel);
	for (const m of src.matchAll(RE_IMPORT)) {
		const def = m[1];
		const group = m[2];
		const spec = m[3];
		if (!spec.startsWith('.')) continue;
		let target = path.posix.normalize(path.posix.join(base, spec));
		if (!target.endsWith('.mjs') && !target.endsWith('.js')) target += '.mjs';
		const names = exp.get(target);
		if (!names) {
			problems.push(`${rel}: 找不到被 import 的模块 ${spec}`);
			continue;
		}
		if (def && !names.has('default')) {
			problems.push(`${rel}: import 默认值 from ${spec}，但目标没有 default 导出`);
		}
		if (!group) continue;
		for (const item of group.split(',')) {
			const t = item.trim();
			if (!t) continue;
			const orig = t.split(' as ')[0].trim();
			if (orig && !names.has(orig)) {
				problems.push(`${rel}: import { ${orig} } from ${spec} —— 目标未导出该符号`);
			}
		}
	}
}

// 2) kit.mjs 出口完整性
const kitRel = 'ui/kit.mjs';
const kitNames = exp.get(kitRel);
if (kitNames) {
	const users = new Map();
	for (const [rel, src] of files) {
		if (rel === kitRel) continue;
		for (const m of src.matchAll(RE_IMPORT)) {
			if (!m[3].endsWith('kit.mjs')) continue;
			const want = [];
			if (m[2]) want.push(...m[2].split(',').map((s) => s.trim().split(' as ')[0].trim()).filter(Boolean));
			if (m[1]) want.push(m[1]);
			for (const n of want) {
				if (!users.has(n)) users.set(n, []);
				users.get(n).push(rel);
			}
		}
	}
	for (const [n, where] of users) {
		if (!kitNames.has(n)) {
			problems.push(`kit.mjs 未 re-export ${n}，但 ${where.slice(0, 3).join(', ')} 从 kit 导入它 → 运行期是 undefined`);
		}
	}
}

// 3) 产物自检：exports.X = X 时 X 必须已绑定
const clientPath = path.join(PKG, 'lib', 'client.js');
if (fs.existsSync(clientPath)) {
	const client = fs.readFileSync(clientPath, 'utf8');
	const defBlocks = [...client.matchAll(/"(src\/[^"]+\.mjs)": \(module, exports, __r\) => \{([\s\S]*?)\n\t\t\t\}/g)];
	for (const [, modName, body] of defBlocks) {
		for (const m of body.matchAll(/exports\.([A-Za-z_$][\w$]*) = ([A-Za-z_$][\w$]*);/g)) {
			const [, exported, bound] = m;
			const head = body.slice(0, m.index);
			const declared =
				new RegExp(`(?:^|[\\s;{(,])(?:const|let|var|function|class)\\s+${bound}\\b`).test(head) ||
				new RegExp(`const\\s*\\{[^}]*\\b${bound}\\b[^}]*\\}`).test(head) ||
				new RegExp(`(?:const|let|var)\\s+${bound}\\s*=`).test(head);
			if (!declared) {
				problems.push(`${modName}: exports.${exported} = ${bound}，但赋值前 ${bound} 未绑定 → 导出 undefined`);
			}
		}
	}
}

if (problems.length) {
	console.log(`导出契约: ${problems.length} 处问题`);
	for (const p of problems.slice(0, 20)) console.log('  ✗ ' + p);
	process.exit(1);
}
console.log(`导出契约: ${files.size} 个模块全部配对`);
