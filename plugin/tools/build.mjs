#!/usr/bin/env node
/**
 * build.mjs —— 前端构建器（零依赖）
 *
 * 源码只有一类：src/**\/*.mjs，真 ESM（有 import / export）。
 * 从 src/entry.mjs 出发按 import 图收集，打包成 DSH 客户端插件认的
 * window.__ModuleLoader__.load({id, factory}) 单文件。
 *
 * 宿主加载方式、require("react") 语义、exports.apply/inject 契约一律不变。
 *
 * 用法：
 *   node tools/build.mjs            重建 lib/client.js（旧产物备份到 .build-backup/）
 *   node tools/build.mjs --check    只比对不写，不一致退 1
 *   node tools/build.mjs --print    打印模块图与产物统计
 *
 * 约定：
 *   - 相对 import 在生成期烧成绝对键；裸 import（如 "react"）走宿主 require。
 *   - 只打包「从 entry 可达」的模块 —— 孤儿模块不会进产物。
 *     所以要新增功能，必须让它从 entry（或 entry 引到的模块）可达。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);
const LIB = path.join(PKG, 'lib');
const OUT = path.join(LIB, 'client.js');
const SRC = path.join(PKG, 'src');
const IND = '\t\t';

// 产物身份与入口。原来是 tools/legacy.json 的两个字段；
// legacy 机制下线后只此两项，没有理由再单独养一份清单文件。
const PLUGIN_ID = 'dsh-comfy-cards-next';
const ENTRY = 'src/entry.mjs';

const read = (p) => fs.readFileSync(p, 'utf8');
const rel = (p) => path.relative(PKG, p).split(path.sep).join('/');

/* ------------------------------------------------------------------ 模块图 */

function canon(spec, fromKey) {
	// 生成期把相对路径解析成仓库内的绝对键（相对 PKG）
	const base = path.posix.dirname(fromKey);
	const joined = path.posix.normalize(path.posix.join(base, spec));
	if (!joined.startsWith('..')) return joined;
	return spec;
}

function isRelative(spec) { return spec.startsWith('.') || spec.startsWith('/'); }
function isInternal(spec) { return isRelative(spec) || spec.startsWith('@'); }

const IMPORT_FROM_RE = /^([ \t]*)import\s+([\s\S]+?)\s+from\s+['"]([^'"]+)['"]\s*;?\s*$/;
const IMPORT_BARE_RE = /^([ \t]*)import\s+['"]([^'"]+)['"]\s*;?\s*$/;
const EXPORT_DECL_RE = /^([ \t]*)export\s+(const|let|var|function|async\s+function|class)\s+([A-Za-z_$][\w$]*)/;
const EXPORT_LIST_RE = /^([ \t]*)export\s*\{([^}]*)\}\s*(?:from\s*['"]([^'"]+)['"])?\s*;?\s*$/;
const EXPORT_DEFAULT_RE = /^([ \t]*)export\s+default\s+([\s\S]*)$/;

function parseImportNames(clause) {
	// "a, { b, c as d }, * as ns" -> { def, ns, named:[[orig, alias]] }
	const out = { def: null, ns: null, named: [] };
	let rest = clause.trim();
	const nsMatch = rest.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
	if (nsMatch) { out.ns = nsMatch[1]; rest = rest.replace(nsMatch[0], '').replace(/,\s*/, ''); }
	const braces = rest.match(/\{([\s\S]*)\}/);
	if (braces) {
		braces[1].split(',').map((s) => s.trim()).filter(Boolean).forEach((pair) => {
			const m = pair.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
			if (m) out.named.push([m[1], m[2] || m[1]]);
		});
		rest = rest.replace(braces[0], '').replace(/,\s*$/, '');
	}
	const def = rest.trim().replace(/,$/, '').trim();
	if (def) out.def = def;
	return out;
}

/** 把一个 ESM 源文件转成 (module, exports, __r) 闭包体。 */
function transformEsModule(key, code, warnings) {
	const lines = code.split('\n');
	const out = [];
	const exported = new Set();
	for (const line of lines) {
		let m;
		if ((m = line.match(IMPORT_BARE_RE))) {
			const spec = m[2];
			out.push(m[1] + (isInternal(spec) ? `__r(${JSON.stringify(isRelative(spec) ? canon(spec, key) : spec)});` : `require(${JSON.stringify(spec)});`));
			continue;
		}
		if ((m = line.match(IMPORT_FROM_RE))) {
			const indent = m[1], clause = m[2], spec = m[3];
			const src = isInternal(spec) ? `__r(${JSON.stringify(isRelative(spec) ? canon(spec, key) : spec)})` : `require(${JSON.stringify(spec)})`;
			const { def, ns, named } = parseImportNames(clause);
			const stmts = [];
			if (ns) stmts.push(`const ${ns} = ${src};`);
			if (def) stmts.push(`const ${def} = ${src};`); // 兼容宿主的 CJS 语义（require("react") 直接是对象）
			if (named.length) stmts.push(`const { ${named.map(([o, a]) => (o === a ? o : `${o}: ${a}`)).join(', ')} } = ${src};`);
			out.push(indent + stmts.join(' '));
			continue;
		}
		if ((m = line.match(EXPORT_LIST_RE))) {
			const indent = m[1], names = m[2], from = m[3];
			const pairs = names.split(',').map((s) => s.trim()).filter(Boolean).map((pair) => {
				const p = pair.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
				return p ? [p[1], p[2] || p[1]] : null;
			}).filter(Boolean);
			if (from) {
				const src = isInternal(from) ? `__r(${JSON.stringify(isRelative(from) ? canon(from, key) : from)})` : `require(${JSON.stringify(from)})`;
				const tmp = `__re${out.length}`;
				out.push(indent + `const ${tmp} = ${src};`);
				pairs.forEach(([o, a]) => out.push(indent + `exports.${a} = ${tmp}.${o};`));
			} else {
				pairs.forEach(([o, a]) => out.push(indent + `exports.${a} = ${o};`));
			}
			continue;
		}
		if ((m = line.match(EXPORT_DEFAULT_RE))) {
			const indent = m[1], body = m[2];
			if (/^(async\s+)?function\s+[A-Za-z_$]/.test(body) || /^class\s+[A-Za-z_$]/.test(body)) {
				const name = body.replace(/^(async\s+)?(function|class)\s+/, '').replace(/[\s(].*$/, '');
				out.push(indent + body);
				out.push(indent + `exports.default = ${name};`);
			} else {
				out.push(indent + `exports.default = ${body}`);
			}
			continue;
		}
		if ((m = line.match(EXPORT_DECL_RE))) {
			exported.add(m[3]);
			out.push(line.replace(/^([ \t]*)export\s+/, '$1'));
			continue;
		}
		if (/^[ \t]*export\s+/.test(line)) {
			warnings.push(key + ': 未识别的 export 形式 → ' + line.trim().slice(0, 80));
			out.push(line.replace(/^([ \t]*)export\s+/, '$1'));
			continue;
		}
		out.push(line);
	}
	exported.forEach((name) => out.push(IND + `exports.${name} = ${name};`));
	return out.join('\n');
}

/* ------------------------------------------------------------------ 打包 */

function bundle() {
	const warnings = [];
	const mods = []; // { key, body }

	// src/**/*.mjs（从 entry 出发按 import 图收集）
	const seen = new Set();
	const order = [];
	const walk = (key) => {
		if (seen.has(key)) return;
		seen.add(key);
		const p = path.join(PKG, key);
		if (!fs.existsSync(p)) throw new Error('找不到模块：' + key);
		const code = read(p);
		const body = transformEsModule(key, code, warnings);
		// 先递归依赖，保证注册顺序稳定（运行期仍是惰性，顺序只为可读）
		const specs = [...code.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
		for (const s of specs) if (isRelative(s)) walk(canon(s, key));
		order.push({ key, body });
	};
	walk(ENTRY);
	order.forEach((m) => mods.push(m));

	// 3) 组装
	const head = [
		'/**',
		' * ⚠️ 自动生成，不要直接改这个文件。',
		' *',
		' * 由 tools/build.mjs 打包：src 下的 .mjs（真 ESM）。',
		' * 改源码后：node tools/build.mjs（--check 只比对不写）',
		' *',
		' * 架构与加页流程见 docs/architecture.md。',
		' */',
		'window.__ModuleLoader__.load({',
		'\tid: ' + JSON.stringify(PLUGIN_ID) + ',',
		'\tfactory: (require) => {',
		'\t\tvar module = { exports: {} };',
		'\t\tvar exports = module.exports;',
		'',
		'\t\tconst __defs = {',
	].join('\n');
	const defs = mods.map((m) => '\t\t\t' + JSON.stringify(m.key) + ': (module, exports, __r) => {\n' + m.body + '\n\t\t\t}').join(',\n');
	const tail = [
		'\t\t};',
		'\t\tconst __cache = Object.create(null);',
		'\t\tconst __r = (key) => {',
		'\t\t\tif (__cache[key]) return __cache[key];',
		'\t\t\tconst def = __defs[key];',
		'\t\t\tif (!def) throw new Error("模块未打包：" + key);',
		'\t\t\tconst m = { exports: {} };',
		'\t\t\t__cache[key] = m.exports;',
		'\t\t\tdef(m, m.exports, __r);',
		'\t\t\treturn m.exports;',
		'\t\t};',
		'\t\tconst __main = __r(' + JSON.stringify(ENTRY) + ');',
		'\t\tObject.keys(__main).forEach((k) => { if (k !== "default") exports[k] = __main[k]; });',
		'\t\treturn module.exports;',
		'\t},',
		'});',
		'',
	].join('\n');
	return { text: head + '\n' + defs + '\n' + tail, warnings, mods };
}

/* ------------------------------------------------------------------ CLI */

const args = process.argv.slice(2);
const { text, warnings, mods } = bundle();
const old = fs.existsSync(OUT) ? read(OUT) : '';

if (args.includes('--print')) {
	console.log('模块 ' + mods.length + ' 个：');
	mods.forEach((m) => console.log('  ' + m.key + '  ' + m.body.length + ' 字符'));
	console.log('产物 ' + text.length + ' 字符 / ' + text.split('\n').length + ' 行');
}
warnings.forEach((w) => console.log('[warn] ' + w));

if (args.includes('--check')) {
	if (text === old) { console.log('[ok  ] client.js 与源码一致（' + text.length + ' 字符）'); process.exit(0); }
	console.log('[FAIL] client.js 落后于源文件：' + (text.length - old.length) + ' 字符差');
	process.exit(1);
}

if (text === old) { console.log('[ok  ] 无变化，未写盘'); process.exit(0); }
const backupDir = path.join(PKG, '.build-backup');
fs.mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
if (old) fs.writeFileSync(path.join(backupDir, 'client.js.bak-' + stamp), old, 'utf8');
// 2026-11-28：备份只保留最近 2 份。
// 之前从不清理，攒了 6 份 × 2.31 MB ≈ 14 MB，占了整个插件目录的 67%。
try {
	const KEEP = 2;
	const stale = fs.readdirSync(backupDir)
		.filter((f) => f.startsWith('client.js.bak-'))
		.sort()
		.reverse()
		.slice(KEEP);
	for (const f of stale) {
		try { fs.unlinkSync(path.join(backupDir, f)); } catch (e) { /* 被占用就下次再清 */ }
	}
	if (stale.length) console.log('已清理 ' + stale.length + ' 份旧备份，保留最近 ' + KEEP + ' 份');
} catch (e) { /* 目录读不到就跳过，不影响打包 */ }
fs.writeFileSync(OUT, text, 'utf8');
console.log('打包完成: ' + old.length + ' -> ' + text.length + ' 字符  (模块 ' + mods.length + ' 个, 备份 .build-backup/client.js.bak-' + stamp + ')');
