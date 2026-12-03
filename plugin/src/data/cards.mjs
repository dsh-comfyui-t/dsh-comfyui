/**
 * cards.mjs —— 卡片的数据层：字段规范化（中文字段/特征锁/conditioning）、内置卡、
 * USER 覆盖层、磁盘合并与回写、目录同步、LoRA 目录管理。P3d 从 app.js + app-library.js
 * + app-console.js 切出：只依赖 api/user/dict/presets/feedback，不认识任何组件。
 */
// 2026-11-28：补上 CONSOLE_HEADERS。本文件有 6 处在用它（L247 syncCardsFromDisk、
// L288 dirList、L295 dirWrite、L305 dirClear、L561 LoRA 导入、L626），但 import 里
// 一直没有它 —— 每逢调用就在求值 headers 对象时抛 ReferenceError，被外层 try/catch
// 吞成"空列表"。用户看到的现象就是「风格卡/角色卡消失了」，而后端 /cards 明明有 6 张。
import { jget, jpost, sidecarHeaders, CONSOLE_HEADERS, EXPANDER, COMFY } from '../core/api.mjs';
import { USER, saveUser } from '../core/user.mjs';
import { LIB } from './dict.mjs';
import { SEED_PRESETS } from './presets.mjs';
import { MSG, repaintAll, clientLog } from '../core/feedback.mjs';

const CARD_ZH = {
	"1girl": "单人女", "1boy": "单人男", "solo": "单人", "group": "多人",
	"long hair": "长发", "blonde hair": "金发", "brown hair": "棕发", "red hair": "红发", "silver hair": "银发", "white hair": "白发", "curly hair": "卷发", "wavy hair": "波浪发", "green eyes": "绿眼睛", "purple eyes": "紫眼睛", "heterochromia": "异色瞳", "no glasses": "不戴眼镜", "black hair": "黑发", "long black hair": "黑色长发", "maple leaf hair ornament": "枫叶发饰", "straight hair": "直发", "blunt bangs": "齐刘海", "short hair": "短发",
	"ponytail": "马尾", "twintails": "双马尾", "braid": "辫子", "bun": "丸子头", "bangs": "刘海",
	"blue eyes": "蓝眼睛", "small breasts": "小胸", "medium breasts": "中等胸", "large breasts": "大胸", "huge breasts": "巨乳", "slim": "纤细身材", "pubic hair": "阴毛", "hairy": "体毛", "red eyes": "红眼睛", "detailed eyes": "眼睛细节", "sparkling eyes": "闪亮眼", "eyes": "眼睛",
	"glasses": "眼镜", "round eyewear": "圆框眼镜", "maple leaf hair ornament": "枫叶发饰", "hair ornament": "发饰",
	"beige trench coat": "米色风衣", "trench coat": "风衣", "white shirt": "白衬衫", "shirt": "衬衫",
	"blue necktie": "蓝领带", "necktie": "领带", "black skirt": "黑裙", "skirt": "裙子",
	"dress": "连衣裙", "jacket": "外套", "uniform": "制服", "stockings": "丝袜", "kneehighs": "及膝袜",
	"closed mouth": "闭嘴", "smile": "微笑", "open mouth": "张嘴", "blush": "脸红",
};

function zhOf(t) {
	const s = String(t || "").toLowerCase().trim();
	if (!s) return "";
	if (CARD_ZH[s]) return CARD_ZH[s];
	let best = "", hit = "";
	for (const k of Object.keys(CARD_ZH)) { if (s.indexOf(k) >= 0 && k.length > best.length) { best = k; hit = CARD_ZH[k]; } }
	return hit;
}

function zhFillParts(parts) {
  const out = {};
  for (const k of Object.keys(parts || {})) {
    const raw = parts[k];
    if (typeof raw === "string") { out[k] = raw; continue; }
    if (raw && !Array.isArray(raw)) { out[k] = raw; continue; }
    const arr = Array.isArray(raw) ? raw : [];
    out[k] = arr.map((x) => {
      const t = String((x && x.t) || "").trim();
      let n = String((x && x.n) || "").trim();
      if (t && (!n || n === t)) { const z = zhOf(t); if (z && z !== t) n = z; }
      return { t: t, n: n || t };
    }).filter((x) => x.t);
  }
  return out;
}

const CF_ORDER = ["trigger", "base", "hair", "eyes", "glasses", "outfit", "proportion", "extra"];

function cfNormPart(v) {
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string")
    ? { t: x, n: zhOf(x) || x }
    : { t: String((x && x.t) || ""), n: String((x && x.n) || (x && x.t) || "") }).filter((x) => x.t);
  if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean).map((x) => ({ t: x, n: zhOf(x) || x }));
  return [];
}

/** 比例预设：卡的 proportion 只存 preset 名，插入时展开成词（2026-10-29） */
const PROPORTION_PRESETS = [
  ["chibi", "Q版 3头身", ["chibi", "super deformed"]],
  ["half", "半身 5-6头身", ["portrait", "upper body"]],
  ["adult", "成年 7-8头身", ["tall", "mature proportions"]],
  ["none", "不锁比例", []],
  ["custom", "自定义", null],
];

/**
 * 把 proportion 展开成词串：兼容老卡（数组）与新卡（{preset,custom}）。
 *
 * 0.9.0：这段原来只写在 console.mjs 里，cards.mjs 的 cfTagsOf 用
 * `typeof proportionTags === "function"` 探测 —— 跨模块根本探不到，守卫恒为 false，
 * 于是从磁盘卡 / 卡包进来的角色卡 tags 里永远没有比例段，而编辑界面（走 console 版本）
 * 却显示「插入时注入：xxx」。同一张卡两处口径不一致。
 * 现在提到这里做唯一实现，console.mjs 复用。
 */
function proportionTags(v) {
  if (!v) return "";
  if (Array.isArray(v)) return cfNormPart(v).map((x) => String(x.t || "").trim()).filter(Boolean).join(", ");
  const preset = String((v || {}).preset || "");
  if (preset === "custom") return String((v || {}).custom || "").trim();
  const hit = PROPORTION_PRESETS.filter((x) => x[0] === preset)[0];
  return (hit && hit[2]) ? hit[2].join(", ") : "";
}

function cfTagsOf(parts) {
  const p = (parts && typeof parts === "object") ? parts : {};
  const out = [];
  const trg = String(p.trigger || "").trim();
  if (trg) out.push(trg);
  for (const k of CF_ORDER) {
    if (k === "trigger") continue;
    if (k === "proportion") { const sp = proportionTags(p[k]); if (sp) out.push(sp); continue; }
    const s = cfNormPart(p[k]).map((x) => String(x.t || "").trim()).filter(Boolean).join(", ");
    if (s) out.push(s);
  }
  if (out.length) return out.join(", ");
  // 兜底：不认识的键也把词捞出来（英文键 / 自定义分组），总比判成「没有卡」好
  const loose = [];
  const walk = (v) => {
    if (!v) return;
    if (typeof v === "string") { const s = v.trim(); if (s) loose.push(s); return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === "object") { if (v.t) walk(v.t); else Object.keys(v).forEach((k) => walk(v[k])); }
  };
  Object.keys(p).forEach((k) => { if (k !== "trigger") walk(p[k]); });
  return Array.from(new Set(loose)).join(", ");
}

function cfPartsFromTags(tags) {
  const parts = { trigger: "", base: [], hair: [], eyes: [], glasses: [], outfit: [], extra: [] };
  String(tags || "").split(",").map((x) => x.trim()).filter(Boolean).forEach((tok, i) => {
    if (i === 0 && tok.indexOf(" ") < 0) { parts.trigger = tok; return; }
    parts.extra.push({ t: tok, n: zhOf(tok) || tok });
  });
  return parts;
}

function cardFromJson(c) {
  const nm = String((c && c.name) || "").trim();
  if (!nm) return null;
  const tags = String(c.tags || cfTagsOf((c && c.parts) || {})).trim();
  if (!tags) return null;
  const condRaw = (c && (c.conditioning || c.cond)) || null;
  // 这里原本直接 `return { … };`，于是紧随其后的"透明拷贝其它字段"
  // 整段成了死代码 —— baseModels / cover / embeddedDir / training / regression 从来没被保留过。
  // 改成先落到 rec，再走下面的白名单拷贝，最后统一 return rec。
  const rec = {
    id: "u" + String(Date.now()) + "_" + Math.random().toString(36).slice(2, 7),
    name: nm,
    tags: tags,
    note: String(c.note || ""),
    cover: String(c.cover || ""),
    file: String((c && c.__file) || (c && c.file) || ""),
    parts: zhFillParts((c && c.parts && typeof c.parts === "object") ? c.parts : cfPartsFromTags(tags)),
    neg: cfNormPart(c && c.neg),
    lora: String((c && c.lora) || ""),
    loraW: Number(c && c.loraW) > 0 ? Number(c.loraW) : 0.7,
    loraAlt: String((c && c.loraAlt) || ""),
    conditioning: (condRaw && typeof condRaw === "object" && condRaw.presets && Object.keys(condRaw.presets).length) ? condRaw : undefined,
    locks: (c && Array.isArray(c.locks)) ? c.locks : [],
  };
  // 0.7.92：卡里其它字段（cover / loraNote / schemaVersion / embeddedDir / packMode / baseModels …）
  // 以前只抄上面这份白名单 → 导入卡包时 `cover` 和 `embeddedDir` 到面板就没了，随后 persistCards 落盘自然也没有。
  Object.keys(c || {}).forEach((k) => {
    if (k in rec || k === "__file" || k === "cond") return;
    if (c[k] !== undefined) rec[k] = c[k];
  });
  return rec;
}

function healUserZh() {
  /* zhFillParts / zhOf / CARD_ZH 已提到本函数之前，这里真的能补到中文了 */
  const fix = (c) => (c && c.parts && typeof c.parts === "object" ? Object.assign({}, c, { parts: (typeof zhFillParts === "function" ? zhFillParts(c.parts) : c.parts) }) : c);
  if (Array.isArray(USER.cards)) USER.cards = USER.cards.map(fix);
  if (Array.isArray(USER.styleCards)) USER.styleCards = USER.styleCards.map(fix);
}

function ensureSeeds() {
	if (typeof SEED_PRESETS === 'undefined' || !SEED_PRESETS.length) return 0;
	const baseNeg = SEED_PRESETS[0].neg || '';
	const have = new Set((USER.presets || []).map((p) => p.cat + '\u0000' + p.name));
	let added = 0;
	for (const s of SEED_PRESETS) {
		const key = s.cat + '\u0000' + s.name;
		if (have.has(key)) continue;
		const item = Object.assign({}, s);
		if (item.neg === null || item.neg === undefined) item.neg = baseNeg;
		delete item.seed;
		USER.presets = (USER.presets || []).concat([item]);
		added++;
	}
	if (added) saveUser();
	return added;
}

function builtinCards() {
  return [{
    id: "demo",
    name: "示例角色",
    note: "演示用 · 可删 · 照它新建你自己的卡",
    tags: "1girl, solo, long hair, black hair, blue eyes, white shirt, black skirt",
    neg: ["blonde hair", "short hair", "red eyes"],
  }];
}

function allCards() {
	const out = builtinCards().map((c) => Object.assign({ builtin: true }, c));
	for (const c of USER.cards || []) {
		const i = out.findIndex((x) => x.id === c.id);
		if (i >= 0) out[i] = Object.assign({}, out[i], c);
		else out.push(Object.assign({ builtin: false }, c));
	}
  /** 自建的排前面（自己的最常用），内置沉底 */
  out.sort((a, b) => (a.builtin === b.builtin ? 0 : a.builtin ? 1 : -1));

	return out;
}

const CARD_DISK = { runs: 0, busy: false, okAt: 0, note: "", pending: false, pendingForce: false };

function cardFileKey(p) { return String(p || "").replace(/\//g, "\\").toLowerCase(); }

const COVER_RESCUE = [];   // 0.7.87：磁盘卡缺封面时，待回写的 { kind: 'card'|'style', file, cover }

/**
 * 0.9.0：角色卡与风格卡共用这张待回写表，但两者是**并发**同步的（syncAllDirs 同时发）。
 * 原来两边都 `splice` 走整张表再各自丢弃对方那类，谁先落地谁就把对方的封面回写吞掉，
 * 表现为「设了封面、下次进来又掉」，且每次丢的侧不同。
 * 所以取用时只取自己那类，别人的原样留下。
 */
function takeCoverRescue(kind) {
	const mine = [], rest = [];
	for (const x of COVER_RESCUE) {
		if ((x.kind || "card") === kind) mine.push(x); else rest.push(x);
	}
	COVER_RESCUE.length = 0;
	for (const x of rest) COVER_RESCUE.push(x);
	return mine;
}

function mergeDiskCards(list, dir) {
	USER.cards = USER.cards || [];
	const arr = Array.isArray(list) ? list : [];
	// 0.7.65：目录为空 = 这一类就该是空的（面板 = 目录），把只在面板里的历史卡也清掉
	if (!arr.length) {
		// 正在落盘的卡先留着（写入成功后会从磁盘读回来；失败则下次同步清掉并报错）。
		// 0.9.0：**从未落盘**的手工卡也必须留着 —— cardsDir 配错、盘符掉线、卡 JSON
		// 全坏时侧车照样回 ok:true + 空数组；此时清空等于把用户手工新建、还没写盘的
		// 角色卡永久删掉，紧跟着的 saveUser() 还会把空数组写进 localStorage，刷新也回不来。
		const keep = USER.cards.filter((x) => x && (x.pendingDisk || !x.fromDisk));
		const had = USER.cards.length - keep.length;
		USER.cards = keep;
		return { changed: had > 0, added: 0, updated: 0, skipped: 0, removed: had,
			msg: "磁盘同步" + (dir ? "（" + dir + "）" : "") + "：目录为空 · 清空面板 " + had + " 张"
				+ (keep.length ? " · 保留 " + keep.length + " 张尚未落盘的卡" : "") };
	}
	const onDisk = {};
	let added = 0, updated = 0, skipped = 0, removed = 0;
	arr.forEach((c) => {
		const nm = String((c && c.name) || "").trim();
		if (!nm) { skipped++; return; }
		const file = String((c && c.__file) || "");
		const rec = Object.assign({}, c);
		delete rec.__file;
		rec.file = file;
		rec.fromDisk = true;
		if (dir) rec.diskDir = String(dir);
		if (file) onDisk[cardFileKey(file)] = true;
		const byId = rec.id ? USER.cards.findIndex((x) => x && x.id && String(x.id) === String(rec.id)) : -1;
		const byName = USER.cards.findIndex((x) => String((x && x.name) || "").trim() === nm);
		const at = byId >= 0 ? byId : byName;
		if (at >= 0) {
			const cur = USER.cards[at] || {};
			// 0.7.87：磁盘卡里没封面、本地记录里有 → 保住本地封面并回写磁盘
			//（老版本「设封面不落盘」留下的存量，进一次控制台就被这里整条替换掉，封面于是每次都掉）
			if (!String(rec.cover || "") && String(cur.cover || "")) {
				rec.cover = cur.cover;
				if (rec.file) COVER_RESCUE.push({ kind: "card", id: rec.id, file: rec.file, cover: rec.cover });
			}
			if (cur.fromDisk || byId >= 0) { USER.cards[at] = rec; updated++; }
			else skipped++;          // 界面手工卡：同名也留着
		} else { USER.cards.push(rec); added++; }
	});
	for (let i = USER.cards.length - 1; i >= 0; i--) {
		const c = USER.cards[i];
		if (!c || !c.fromDisk) continue;
		const f = cardFileKey(c.file);
		if (!f || !onDisk[f]) { USER.cards.splice(i, 1); removed++; }
	}
	if (COVER_RESCUE.length) {
		const todo = takeCoverRescue("card");
		todo.forEach((x) => {
			const hit = (USER.cards || []).filter((c) => c && c.file && String(c.file) === String(x.file))[0];
			if (hit) { try { writeCardToDisk(hit); } catch (e) { } }
		});
	}
	const changed = (added + updated + removed) > 0;
	const msg = "磁盘同步" + (dir ? "（" + dir + "）" : "") + "：" + arr.length + " 张 · 新增 " + added
		+ " · 更新 " + updated + " · 保护跳过 " + skipped + " · 移除 " + removed;
	return { changed: changed, added: added, updated: updated, skipped: skipped, removed: removed, msg: msg };
}

function syncCardsFromDisk(opts) {
	const o = opts || {};
	if (CARD_DISK.busy) {
		// 正在同步时不能静默丢弃：用户点「重扫磁盘」会毫无反应，
		// 看起来就像按钮坏了。记下意愿，本轮结束后自动补跑一次。
		CARD_DISK.pending = true;
		if (o.force) CARD_DISK.pendingForce = true;
		return Promise.resolve(null);
	}
	CARD_DISK.busy = true;
	return fetch(EXPANDER + "/cards", { headers: Object.assign({}, CONSOLE_HEADERS) })
		.then((r) => r.json())
		.then((d) => {
			CARD_DISK.busy = false; CARD_DISK.runs++;
			if (!d || d.ok === false) throw new Error(String((d && d.error) || "侧车返回 ok=false"));
			const list = Array.isArray(d.cards) ? d.cards : [];
			// 0.7.78：目录空但面板里有「只在内存」的卡 → 先落盘再重扫（风格卡早就有这条兜底，角色卡以前没有）。
			// 0.9.0：force 也要走这条 —— 原来 force 把兜底整个绕开，于是「重扫磁盘」在
			// 侧车回空列表时直接清空面板，手工卡再也回不来。
			if (!list.length && !o.bootstrapped) {
				const local = (USER.cards || []).filter((c) => c && !c.fromDisk && String(c.name || "").trim());
				if (local.length) {
					CARD_DISK.busy = false;
					return persistCards(local, "cards")
						.then(() => syncCardsFromDisk({ quiet: true, bootstrapped: true }))
						.catch(() => d);
				}
			}
			if (list.length) CARD_DISK.runs = 0;
			if (!list.length && !o.force && CARD_DISK.runs < 6) {
				setTimeout(() => syncCardsFromDisk({ quiet: true }), 2500);
				if (o.quiet !== true) MSG("磁盘上没有角色卡：" + String(d.dir || "（config.json 没配 cardsDir）") + " · 放好卡后点「重扫磁盘」");
				return d;
			}
			const res = mergeDiskCards(list, d.dir);
			CARD_DISK.okAt = Date.now(); CARD_DISK.note = res.msg;
			if (res.changed) { saveUser(); repaintAll(); }
			MSG(res.msg);
			return d;
		})
		.catch((e) => {
			CARD_DISK.busy = false; CARD_DISK.runs++;
			const m = "磁盘同步失败：" + String((e && e.message) || e);
			CARD_DISK.note = m;
			if (o.force || o.quiet !== true) MSG(m);
			if (!o.force && CARD_DISK.runs < 6) setTimeout(() => syncCardsFromDisk({ quiet: true }), 2500);
			return null;
		})
		.then((v) => {
			// 忙碌期间被折起来的请求，在这里补跑一次（force 意愿一并继承）
			if (CARD_DISK.pending) {
				const force = CARD_DISK.pendingForce;
				CARD_DISK.pending = false;
				CARD_DISK.pendingForce = false;
				setTimeout(() => syncCardsFromDisk({ quiet: true, force: force }), 0);
			}
			return v;
		});
}

const DIR_SYNC = { style: { busy: false, runs: 0 }, dict: { busy: false, runs: 0 } };

function dirList(kind) {
	return fetch(EXPANDER + "/dir/list?kind=" + encodeURIComponent(String(kind)), { headers: Object.assign({}, CONSOLE_HEADERS) })
		.then((r) => r.json());
}

function dirWrite(kind, card, path) {
	return fetch(EXPANDER + "/dir/write", {
		method: "POST",
		headers: Object.assign({ "Content-Type": "application/json" }, CONSOLE_HEADERS),
		body: JSON.stringify({ kind: String(kind || ""), card: card || {}, path: String(path || "") }),
	}).then((r) => r.json());
}

function dirClear(kind, label) {
	const tip = "确定清空「" + label + "」？\n\n会把这些文件整包搬到 本地绘画\\_清空备份-<时间戳>\\" + kind + "\\（不硬删，想恢复搬回来就行），面板里对应的卡/词也一起清掉。";
	if (!window.confirm(tip)) return Promise.resolve(null);
	return fetch(EXPANDER + "/dir/clear", {
		method: "POST",
		headers: Object.assign({ "Content-Type": "application/json" }, CONSOLE_HEADERS),
		body: JSON.stringify({ kind: String(kind || "") }),
	})
		.then((r) => r.json())
		.then((d) => {
			if (!d || !d.ok) throw new Error(String((d && d.error) || "侧车没响应"));
			if (kind === "cards") USER.cards = [];
			else if (kind === "style") USER.styleCards = [];
			else if (kind === "dict") { USER.frags = {}; USER.dictFiles = {}; }
			saveUser();
			repaintAll();
			MSG("已清空「" + label + "」：搬走 " + String(d.count || 0) + " 个文件 → " + String(d.backup || ""));
			if (d.failed && d.failed.length) MSG("有 " + d.failed.length + " 个没搬动：" + d.failed[0]);
			return d;
		})
		.catch((e) => { MSG("清空失败：" + String((e && e.message) || e)); return null; });
}

function mergeDiskStyle(list, dir) {
	USER.styleCards = USER.styleCards || [];
	const arr = Array.isArray(list) ? list : [];
	if (!arr.length) {
		const had = USER.styleCards.length;
		USER.styleCards = USER.styleCards.filter((c) => c && c.builtin);
		return { changed: had !== USER.styleCards.length, added: 0, updated: 0, removed: had - USER.styleCards.length,
			msg: "风格卡同步" + (dir ? "（" + dir + "）" : "") + "：目录为空 · 清空自建卡 " + (had - USER.styleCards.length) + " 张" };
	}
	const onDisk = {};
	let added = 0, updated = 0, removed = 0;
	arr.forEach((c) => {
		const rec = Object.assign({}, c);
		const file = String(rec.__file || "");
		delete rec.__file; delete rec.__envkey;
		rec.file = file; rec.fromDisk = true;
		if (dir) rec.diskDir = String(dir);
		const nm = String(rec.name || "").trim();
		if (!nm) return;
		onDisk[cardFileKey(file) + "|" + nm] = true;
		const at = USER.styleCards.findIndex((x) => x && ((rec.id && String(x.id) === String(rec.id)) || String(x.name || "").trim() === nm));
		if (at >= 0) {
			const cur = USER.styleCards[at] || {};
			// 0.7.87：同 mergeDiskCards —— 磁盘没封面、本地有，就保住并回写
			if (!String(rec.cover || "") && String(cur.cover || "")) {
				rec.cover = cur.cover;
				if (rec.file) COVER_RESCUE.push({ kind: "style", file: rec.file, cover: rec.cover });
			}
			USER.styleCards[at] = rec; updated++;
		} else { USER.styleCards.push(rec); added++; }
	});
	for (let i = USER.styleCards.length - 1; i >= 0; i--) {
		const c = USER.styleCards[i];
		if (!c || !c.fromDisk) continue;
		if (!onDisk[cardFileKey(c.file) + "|" + String(c.name || "").trim()]) { USER.styleCards.splice(i, 1); removed++; }
	}
	if (COVER_RESCUE.length) {
		const todo = takeCoverRescue("style");
		todo.forEach((x) => {
			const hit = (USER.styleCards || []).filter((c) => c && c.file && String(c.file) === String(x.file))[0];
			if (hit) { try { dirWrite("style", hit, String(hit.file || "")).catch(() => { }); } catch (e) { } }
		});
	}
	return {
		changed: (added + updated + removed) > 0, added: added, updated: updated, removed: removed,
		msg: "风格卡同步" + (dir ? "（" + dir + "）" : "") + "：磁盘 " + arr.length + " 张 · 新增 " + added + " · 更新 " + updated + " · 移除 " + removed,
	};
}

function dictPairsOf(c) {
	const src = Array.isArray(c && c.pairs) ? c.pairs : (Array.isArray(c && c.cards) ? c.cards : []);
	const out = [];
	src.forEach((p) => {
		if (Array.isArray(p)) {
			const cn = String(p[0] || "").trim(), en = String(p[1] || "").trim();
			if (cn || en) out.push([cn, en]);
		} else if (p && typeof p === "object") {
			const cn = String(p.cn || p.n || "").trim(), en = String(p.en || p.t || "").trim();
			if (cn || en) out.push([cn, en]);
		} else if (typeof p === "string" && p.trim()) out.push([p.trim(), ""]);
	});
	return out;
}

function mergeDiskDict(list, dir) {
	const next = {}, files = {};
	(Array.isArray(list) ? list : []).forEach((c) => {
		const cat = String((c && (c.cat || c.category)) || (c && c.name) || "").trim();
		const pairs = dictPairsOf(c);
		if (!cat || !pairs.length) return;
		next[cat] = pairs;
		files[cat] = String((c && c.__file) || "");
	});
	const prevFiles = USER.dictFiles || {};
	const out = Object.assign({}, USER.frags || {});
	Object.keys(next).forEach((cat) => { out[cat] = next[cat]; });
	let removed = 0, toWrite = [];
	Object.keys(prevFiles).forEach((cat) => {
		if (!next[cat] && out[cat]) { delete out[cat]; removed++; }
	});
	Object.keys(out).forEach((cat) => {
		if (!next[cat] && !prevFiles[cat]) toWrite.push(cat);
	});
	const before = JSON.stringify(USER.frags || {});
	USER.frags = out;
	USER.dictFiles = files;
	toWrite.forEach((cat) => { try { dirWrite("dict", { cat: cat, name: cat, pairs: out[cat] }, "").catch(() => { }); } catch (e) { } });
	return {
		changed: before !== JSON.stringify(out), count: Object.keys(next).length,
		msg: "词库同步" + (dir ? "（" + dir + "）" : "") + "：磁盘 " + Object.keys(next).length + " 类 / "
			+ (Array.isArray(list) ? list.length : 0) + " 张卡片 · 移除 " + removed + " 类"
			+ (toWrite.length ? " · 本地 " + toWrite.length + " 类已落盘" : ""),
	};
}

let DICT_FLUSH_T = null;

function dictFlush() {
	const cats = USER.frags || {};
	Object.keys(cats).forEach((cat) => {
		const pairs = (cats[cat] || []).filter((p) => p && (String(p[0] || "").trim() || String(p[1] || "").trim()));
		if (!pairs.length) return;
		dirWrite("dict", { cat: cat, name: cat, pairs: pairs }, "").catch(() => { });
	});
}

function dictFlushSoon() {
	if (DICT_FLUSH_T) clearTimeout(DICT_FLUSH_T);
	DICT_FLUSH_T = setTimeout(() => { DICT_FLUSH_T = null; try { dictFlush(); } catch (e) { /* ignore */ } }, 1200);
}

function bootstrapDir(kind, cards) {
	const src = (cards || []).filter((c) => c && String(c.name || c.cat || "").trim());
	if (!src.length) return Promise.resolve(0);
	return src.reduce((p, c) => p.then(() => dirWrite(kind, c, c.file || "").catch(() => null)), Promise.resolve()).then(() => src.length);
}

function syncKindFromDisk(kind, opts) {
	// 0.7.78：这个函数只处理风格卡/词库；角色卡有 mergeDiskCards + syncCardsFromDisk 那条线
	if (kind !== "style" && kind !== "dict") return Promise.resolve(null);
	const o = opts || {};
	const st = DIR_SYNC[kind] || (DIR_SYNC[kind] = { busy: false, runs: 0, pending: false, pendingForce: false });
	if (st.busy) {
		// 和 syncCardsFromDisk 对齐：挂载后 1.2s 会自动跑一次 syncAllDirs，
		// 用户在这个窗口里点「同步目录」原来被静默吞掉，按钮看起来是坏的。
		// 记下意愿，本轮结束后补跑一次。
		st.pending = true;
		if (o.force) st.pendingForce = true;
		return Promise.resolve(null);
	}
	st.busy = true;
	return dirList(kind)
		.then((d) => {
			st.busy = false; st.runs++;
			if (!d || d.ok === false) throw new Error(String((d && d.error) || "侧车返回 ok=false"));
			const list = Array.isArray(d.cards) ? d.cards : [];
			if (!list.length && kind === "style") {
				const local = (USER.styleCards || []).filter((c) => c && !c.fromDisk && !c.builtin);
				if (local.length) return bootstrapDir("style", local).then(() => dirList(kind)).then((d2) => ({ d: d2 || d, list: (d2 && d2.cards) || [] }));
			}
			// 词库同理：目录还空、面板里已经有词 → 先把面板的写进 词库\*.json，再按磁盘重建
			if (!list.length && kind === "dict" && Object.keys(USER.frags || {}).length) {
				try { dictFlush(); } catch (e) { /* ignore */ }
				return new Promise((res) => setTimeout(res, 900)).then(() => dirList(kind)).then((d2) => ({ d: d2 || d, list: (d2 && d2.cards) || [] }));
			}
			return { d: d, list: list };
		})
		.then((r) => {
			if (!r) return null;
			const d = r.d || {};
			const res = kind === "style" ? mergeDiskStyle(r.list, d.dir) : mergeDiskDict(r.list, d.dir);
			if (res && res.changed) { saveUser(); repaintAll(); }
			if (o.force || (res && res.changed)) MSG(res.msg);
			return d;
		})
		.catch((e) => {
			st.busy = false; st.runs++;
			if (o.force) MSG("同步失败：" + String((e && e.message) || e));
			return null;
		})
		.then((v) => {
			// 本轮结束：如果期间有人点过按钮，补跑一次（带 force 才弹提示）
			if (st.pending) {
				const force2 = st.pendingForce;
				st.pending = false; st.pendingForce = false;
				setTimeout(() => { try { syncKindFromDisk(kind, { quiet: true, force: force2 }); } catch (e) { /* ignore */ } }, 0);
			}
			return v;
		});
}

function syncAllDirs(opts) {
	try { syncCardsFromDisk(opts || { quiet: true }); } catch (e) { /* ignore */ }
	syncKindFromDisk("style", opts || {});
	syncKindFromDisk("dict", opts || {});
}

function normStyleLoras(c) {
  if (c && Array.isArray(c.loras) && c.loras.length) return c.loras.filter((l) => l && l.name).map((l) => ({ name: String(l.name), w: Number(l.w) > 0 ? Number(l.w) : 0.6 }));
  if (c && c.lora) return [{ name: String(c.lora), w: Number(c.loraW) > 0 ? Number(c.loraW) : 0.6 }];
  return [];
}

function shortLora(n) {
  return String(n || "").replace(/\.safetensors$/i, "").replace(/_comfyui$/, "");
}

function builtinStyleCards() {
  const base = "(@mochizuki_kei, mochizuki_kei style), 2d anime illustration, prominent clean lineart, expressive variable line weight, (lineart:1.4), flat style, extreme aesthetic, newest, masterpiece, best quality, amazing quality, very aesthetic, absurdres, HDR";
  return [
  { id: "st-mochi", modelFamily: "Anima", name: "もちづきけい · 官方画风", note: "官方预设 EMBBED 段（去掉 EMBBED: / BREAK,）", tags: base },
  { id: "st-clean", modelFamily: "Anima", name: "干净线稿 · 平涂", note: "线稿清楚 + 平涂上色，适合立绘", tags: "2d anime illustration, prominent clean lineart, expressive variable line weight, (lineart:1.4), flat color, cel shading, crisp clean outline" },
  { id: "st-paint", modelFamily: "Anima", name: "厚涂 · 电影光影", note: "厚涂质感 + 打光，适合氛围图", tags: "painterly illustration, thick brush strokes, rich texture, soft rim light, cinematic lighting, subtle glow, detailed background" },
  ];
}

function allStyleCards() {
  const out = builtinStyleCards().map((c) => Object.assign({ builtin: true }, c));
  for (const c of USER.styleCards || []) {
    const i = out.findIndex((x) => x.id === c.id);
    if (i >= 0) out[i] = Object.assign({}, out[i], c);
    else out.push(Object.assign({ builtin: false }, c));
  }
  /** 自建的排前面（自己的最常用），内置沉底 */
  out.sort((a, b) => (a.builtin === b.builtin ? 0 : a.builtin ? 1 : -1));

  return out;
}

function loraApplyList(list) {
	try { if (window.__dshSetLoras) window.__dshSetLoras(list); } catch (e) { }
}

function loraRefresh() {
	return jget(EXPANDER + "/loras", 20000).then((d) => {
		if (!d || !d.ok) throw new Error(String((d && d.error) || "侧车没响应"));
		const names = (d.loras || []).map((x) => x.name);
		loraApplyList(names);
		return { names: names, dir: d.dir, count: d.count, totalBytes: d.totalBytes };
	});
}

function loraShowResult(d) {
	if (!d) return null;
	if (!d.ok) { MSG("导入失败：" + String(d.error || "unknown")); return null; }
	if (d.items && d.items.length) {
		const good = d.items.filter((x) => x.ok);
		MSG("导入 " + good.length + " 支：" + good.map((x) => x.name + "（" + Math.round((x.bytes || 0) / 1048576) + " MB" + (x.dedup ? "·已有" : "") + "）").join("、"));
	} else {
		MSG("已导入 LoRA：" + d.name + "（" + Math.round((d.bytes || 0) / 1048576) + " MB）" + (d.dedup ? " · " + d.note : "") + (d.downloaded ? " · 下载 " + d.downloaded : ""));
	}
	return loraRefresh().then(() => d).catch(() => d);
}

function loraImport() {
	const pickFile = () => new Promise((res) => {
		let el = null;
		let timer = 0;
		// 只结算一次：选中 / 超时 / 出错都走这里。
		// 顺手把 input 从 DOM 摘掉、定时器清掉——否则每导入一次就泄漏一个元素，
		// 而那个 120 秒的兜底定时器即使选完文件也会一直挂到超时。
		const done = (f) => {
			if (timer) { clearTimeout(timer); timer = 0; }
			if (el) {
				el.onchange = null;
				if (el.parentNode) el.parentNode.removeChild(el);
				el = null;
			}
			res(f);
		};
		try {
			el = document.createElement("input");
			el.type = "file";
			el.accept = ".safetensors,.pt,.ckpt,.sft,.bin,.zip";
			el.style.position = "fixed";
			el.style.left = "-9999px";
			document.body.appendChild(el);
			el.onchange = () => done(el && el.files && el.files[0] ? el.files[0] : null);
			el.click();
			timer = setTimeout(() => done(null), 120000);
		} catch (e) { done(null); }
	});
	const upload = (file) => {
		if (/\.zip$/i.test(file.name)) { MSG("压缩包走本机路径那条（浏览器上传不支持解压）：把 " + file.name + " 的完整路径粘进来"); return Promise.resolve(null); }
		MSG("正在上传 " + file.name + "（" + Math.round(file.size / 1048576) + " MB）…");
		return fetch(EXPANDER + "/loras/import", {
			method: "POST",
			headers: Object.assign({ "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(file.name) }, CONSOLE_HEADERS),
			body: file,
		}).then((r) => r.json());
	};
	const byUrl = (u) => {
		// 允许「链接 + 空白 + token」，给 Civitai 这类要登录的直链用
		const m = String(u).trim().match(/^(\S+)\s+(\S+)$/);
		const url = m ? m[1] : String(u).trim();
		const token = m ? m[2] : "";
		MSG("正在从网站下载…（大模型要等，别关页面）");
		return jpost(EXPANDER + "/loras/import", { url: url, token: token }, 3600000);
	};
	const byPath = (p) => jpost(EXPANDER + "/loras/import", { path: p }, 900000);
	const scanDir = (dir) => jget(EXPANDER + "/loras/scan?dir=" + encodeURIComponent(dir), 30000).then((d) => {
		if (!d || !d.ok) throw new Error(String((d && d.error) || "侧车没响应"));
		if (!d.files || !d.files.length) { MSG("这个文件夹里没有 .safetensors / .pt / .ckpt / .zip：" + d.dir); return null; }
		const lines = d.files.map((x, i) => (i + 1) + ". " + x.name + "  [" + Math.round(x.bytes / 1048576) + " MB" + (x.zip ? " · zip" : "") + "]");
		const pick = window.prompt("下载文件夹里找到 " + d.count + " 个候选，输入序号导入（多个用逗号，如 1,3；留空取消）：\n\n" + lines.slice(0, 20).join("\n") + (lines.length > 20 ? "\n…还有 " + (lines.length - 20) + " 个" : ""), "");
		if (!pick || !pick.trim()) return null;
		const idx = pick.split(/[,，\s]+/).map((x) => parseInt(x, 10)).filter((n) => n >= 1 && n <= d.files.length);
		if (!idx.length) { MSG("序号不对，已取消"); return null; }
		MSG("开始导入 " + idx.length + " 个…");
		return idx.reduce((chain, n) => chain.then((acc) => {
			const f = d.files[n - 1];
			return byPath(f.path).then((r) => acc.concat([{ name: f.name, r: r }])).catch((e) => acc.concat([{ name: f.name, r: { ok: false, error: String(e) } }]));
		}), Promise.resolve([])).then((all) => {
			const good = all.filter((x) => x.r && x.r.ok);
			MSG("从文件夹导入 " + good.length + " / " + all.length + "：" + all.map((x) => x.name + (x.r && x.r.ok ? " ✓" : " ✗ " + String((x.r && x.r.error) || ""))).join(" · "));
			return { ok: good.length > 0 };
		});
	});
	return pickFile().then((file) => {
		const p = window.prompt(
			"导入 LoRA —— 下面四种填一个（留空 = 上传刚才选的文件）：\n" +
			"  · 网站直链：https://civitai.com/api/download/models/123456   （要登录就在链接后面空一格再粘 token）\n" +
			"  · 本机文件：D:\\下载\\xxx.safetensors\n" +
			"  · 压缩包：  D:\\下载\\xxx.zip（自动挑出里面的权重）\n" +
			"  · 文件夹：  C:\\Users\\你\\Downloads（列出候选让你挑序号）", "");
		const v = String(p || "").trim();
		if (!v) {
			if (!file) { MSG("没填来源，也没选文件 —— 已取消"); return null; }
			return upload(file);
		}
		if (/^https?:\/\//i.test(v)) return byUrl(v);
		if (/\.zip$/i.test(v)) return byPath(v);
		if (!/\.[a-z0-9]{1,6}$/i.test(v)) return scanDir(v);   // 没扩展名当文件夹
		return byPath(v);
	}).then(loraShowResult).catch((e) => { MSG("导入失败：" + String((e && e.message) || e)); return null; });
}

function loraDelete(name) {
	const nm = String(name || "").trim();
	if (!nm) { MSG("先在左边的下拉里选一支 LoRA，再点删除"); return Promise.resolve(null); }
	if (!window.confirm("删除 LoRA：「" + nm + "」？\n\n文件会搬进 models\\loras\\_trash-<时间戳>\\（不硬删，想恢复搬回来），ComfyUI 里的列表要重启后才会少这一支。")) return Promise.resolve(null);
	return jpost(EXPANDER + "/loras/del", { name: nm }, 60000).then((d) => {
		if (!d || !d.ok) throw new Error(String((d && d.error) || "侧车没响应"));
		MSG("已删除 " + d.name + "（剩 " + String(d.left) + " 支）→ " + String(d.trash || ""));
		return loraRefresh().then(() => d).catch(() => d);
	}).catch((e) => { MSG("删除失败：" + String((e && e.message) || e)); return null; });
}

function revealCardFile(kind, path) {
	const body = { kind: String(kind || ""), path: String(path || "") };
	fetch(EXPANDER + "/reveal", {
		method: "POST",
		headers: Object.assign({ "Content-Type": "application/json" }, CONSOLE_HEADERS),
		body: JSON.stringify(body),
	})
		.then((r) => r.json())
		.then((d) => MSG(d && d.ok ? ("已打开：" + String(d.path || "")) : ("打不开：" + String((d && (d.error || d.message)) || "侧车没响应"))))
		.catch((e) => MSG("打不开：" + ((e && e.message) || e)));
}

function persistCards(list, kind) {
	const arr = (list || []).filter(Boolean);
	if (!arr.length) return Promise.resolve({ ok: 0, fail: 0, errors: [] });
	return Promise.all(arr.map((rec) => {
		rec.pendingDisk = true;
		// 0.7.92：以前这里也是白名单 —— 导入的卡落盘时丢 cover / id / embeddedDir / schemaVersion。
		// 现在以整条记录为底（剔除运行时键），白名单字段再覆盖上去，和 writeCardToDisk 0.7.85 同一套写法。
		const keep = Object.assign({}, rec || {});
		["fromDisk", "diskDir", "pendingDisk", "busy", "edit", "__file"].forEach((k) => { delete keep[k]; });
		const card = Object.assign({}, keep, {
			name: rec.name, tags: rec.tags, note: rec.note, parts: rec.parts,
			// neg 原样保留 {t,n}（中文备注不能丢），纯字符串也兼容
			neg: (rec.neg || []).map((x) => (x && typeof x === "object")
				? { t: String(x.t || ""), n: String(x.n || "") }
				: String(x || "")).filter((x) => (x && typeof x === "object") ? x.t : x),
			lora: rec.lora || "", loraW: rec.loraW, loraAlt: rec.loraAlt || "",
			locks: (rec.locks || []), conditioning: rec.conditioning || null,
		});
		if (rec.id) card.id = String(rec.id);
		if (rec.cover) card.cover = String(rec.cover);
		return jpost(EXPANDER + "/dir/write", { kind: kind, card: card, path: String(rec.file || "") }, 60000)
			.then((d) => {
				if (!d || !d.ok) throw new Error(String((d && d.error) || "写入失败"));
				rec.file = String(d.path || rec.file || "");
				rec.fromDisk = true;
				delete rec.pendingDisk;
				return { name: rec.name, ok: true, conflict: !!d.conflict, existingTags: d.existingTags || "" };
			})
			.catch((e) => ({ name: rec.name, ok: false, error: String((e && e.message) || e) }));
	})).then((rs) => {
		const ok = rs.filter((x) => x.ok).length;
		const fail = rs.length - ok;
		const errors = rs.filter((x) => !x.ok).map((x) => x.name + "：" + x.error);
		const conflicts = rs.filter((x) => x.conflict).map((x) => x.name);
		try { saveUser(); } catch (e) { }
		clientLog("persistCards", "kind=" + kind + " ok=" + ok + " fail=" + fail +
			(conflicts.length ? " conflict=" + conflicts.join(",") : "") + (errors.length ? " errors=" + errors.join(" | ") : ""));
		// 落盘成功后按磁盘重建面板：面板 = 目录，避免「内存有、界面没有」
		// 0.7.78 修：kind='cards' 以前也调 syncKindFromDisk → 走进 mergeDiskDict，
		// 会把角色卡当词库分类写进 USER.frags 和 词库 目录。角色卡必须走 syncCardsFromDisk。
		if (ok) {
			try {
				if (kind === "cards") syncCardsFromDisk({ quiet: true });
				else syncKindFromDisk(kind);
			} catch (e) { clientLog("persistCards", "sync 失败 " + e); }
		}
		return { ok: ok, fail: fail, errors: errors, conflicts: conflicts };
	});
}

function writeCardToDisk(rec) {
  try {
    /**
     * 0.7.85：落盘曾经只写上面这份白名单 —— 卡 JSON 里白名单之外的字段（`id`、`schemaVersion`、
     * `loraNote`、`cover`、`packMode` …）会被**悄悄抹掉**：面板里还在，存一次盘就没了。
     * 2026-10-22 实测 <角色卡>.json 少了 `schemaVersion: 2` 与整条 `loraNote`（只有备份里还有）。
     * 现在以「面板里那张卡」为底，白名单字段覆盖上去，其余原样保留。
     */
    const keep = Object.assign({}, rec || {});
    ["fromDisk", "diskDir", "pendingDisk", "busy", "edit", "__file"].forEach((k) => { delete keep[k]; });
    const card = {
      name: rec.name, locks: normLocks(rec.locks), tags: rec.tags, note: rec.note, parts: rec.parts,
      neg: normPart(rec.neg).map((x) => String(x.t || "")).filter(Boolean),
      lora: rec.lora, loraW: rec.loraW, loraAlt: rec.loraAlt, conditioning: condForSave(rec.conditioning),
    };
    if (rec.id) card.id = String(rec.id);
    Object.keys(keep).forEach((k) => { if (!(k in card) && keep[k] !== undefined) card[k] = keep[k]; });
    const body = { path: String((rec && rec.file) || ""), card: card };
    // 0.7.60：没有来源文件也要落盘（新建一张 <角色卡目录>/<卡名>.json），这样目录即真相才成立
    jpost(EXPANDER + "/dir/write", { kind: "cards", card: body.card, path: body.path }, 30000)
      .then((d) => {
        if (!d || !d.ok) throw new Error((d && d.error) || "unknown");
        if (!rec.file && d.path) { rec.file = d.path; rec.fromDisk = true; }
        return d;
      })
      .catch((e) => MSG("磁盘写回失败：" + ((e && e.message) || e)));
  } catch (e) { /* ignore */ }
}

function normPart(v) {
	if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? { t: x, n: zhOf(x) } : { t: String((x && x.t) || ""), n: String((x && x.n) || "") })).filter((x) => x.t || x.n);
	if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean).map((t) => ({ t: t, n: zhOf(t) }));
	return [];
}

function normCond(x) {
  const c = (x && typeof x === "object") ? x : {};
  const src = (c.presets && typeof c.presets === "object") ? c.presets : {};
  const presets = {};
  for (const k of Object.keys(src)) {
    const p = src[k] || {};
    presets[k] = {
      asset: String(p.asset || ""),
      weights: String(p.weights || ""),
      strength: Number(p.strength) > 0 ? Number(p.strength) : 1,
      framing: String(p.framing || k),
      preprocess: p.preprocess || undefined,
      promptAdd: String(p.promptAdd || ""),
      negAdd: String(p.negAdd || ""),
      image: (p.image && typeof p.image === "object") ? { name: String(p.image.name || ""), b64: String(p.image.b64 || ""), sha256: String(p.image.sha256 || ""), w: p.image.w, h: p.image.h } : undefined,
    };
  }
  const keys = Object.keys(presets);
  const def = (c.default && presets[c.default]) ? c.default : (keys[0] || "");
  return {
    enabled: !!c.enabled,
    default: def,
    presets: presets,
    weights: (c.weights && typeof c.weights === "object") ? c.weights : undefined,
    conflictPolicy: String(c.conflictPolicy || "card-wins"),
    note: String(c.note || ""),
  };
}

function condForSave(cond) {
  const c = normCond(cond);
  return Object.keys(c.presets).length ? c : undefined;
}

function normLocks(list) {
  return (Array.isArray(list) ? list : []).filter(Boolean).map((x) => ({
    name: String(x.name || ""),
    tags: (Array.isArray(x.tags) ? x.tags : []).map(String).filter(Boolean),
    scope: (x.scope === "swap" || x.scope === "both") ? x.scope : "full",
    allow: (Array.isArray(x.allow) ? x.allow : []).map(String).filter(Boolean),
  }));
}

export { CARD_ZH, zhOf, zhFillParts, CF_ORDER, cfNormPart, cfTagsOf, cfPartsFromTags, PROPORTION_PRESETS, proportionTags, cardFromJson, healUserZh, ensureSeeds, builtinCards, allCards, CARD_DISK, cardFileKey, COVER_RESCUE, mergeDiskCards, syncCardsFromDisk, DIR_SYNC, dirList, dirWrite, dirClear, mergeDiskStyle, dictPairsOf, mergeDiskDict, DICT_FLUSH_T, dictFlush, dictFlushSoon, bootstrapDir, syncKindFromDisk, syncAllDirs, normStyleLoras, shortLora, builtinStyleCards, allStyleCards, loraApplyList, loraRefresh, loraShowResult, loraImport, loraDelete, revealCardFile, persistCards, writeCardToDisk, normPart, normCond, condForSave, normLocks };
