/**
 * card-state.mjs —— 胶囊（词条）的小状态：词性、中文备注、新卡落哪个分类。
 * P2 从 app.js 切出，依赖 user 存档与词库视图，全是纯逻辑。
 */
import { USER, saveUser } from '../core/user.mjs';
import { allLib } from './library.mjs';

const PR_HOME_CAT = "自加词";

function dictCardTargetCat(grp) {
	if (!grp) return "";
	if (grp.all) return PR_HOME_CAT;
	if (grp.custom) return grp.name;
	return (grp.src && grp.src[grp.src.length - 1]) || grp.name || "";
}

function capPolOf(tag) {
	const k = String(tag || "").trim().toLowerCase();
	if (!k) return "";
	return (USER.capPol || {})[k] || "";
}

function setCapPol(tag, v) {
	const k = String(tag || "").trim().toLowerCase();
	if (!k) return;
	USER.capPol = USER.capPol || {};
	if (v === "pos" || v === "neg") USER.capPol[k] = v; else delete USER.capPol[k];
	saveUser();
}

function tagIndex() {
	const idx = {};
	try {
		const lib = allLib();
		Object.keys(lib).forEach((cat) => {
			(lib[cat] || []).forEach((p) => {
				const cn = String((p && p[0]) || "").trim();
				const en = String((p && p[1]) || "").trim();
				if (!cn) return;
				en.split(",").forEach((raw) => {
					const tk = raw.trim().toLowerCase();
					if (tk && !idx[tk]) idx[tk] = { cat: cat, cn: cn, en: en };
				});
			});
		});
	} catch (e) { /* 词库没加载好就当全部不认识，不影响功能 */ }
	return idx;
}

function capNoteOf(tag) {
	const k = String(tag || "").trim().toLowerCase();
	if (!k) return "";
	const mine = (USER.capNote || {})[k];
	if (mine) return mine;
	const hit = tagIndex()[k];
	return hit ? hit.cn : "";
}

/**
 * 写胶囊的中文备注。2026-11-28 补：原先只有读（capNoteOf）没有写，
 * dictcard.mjs 里 5 处 setCapNote(...) 全在函数体内，模块求值检查抓不到，
 * 实际表现是「词库卡片里改胶囊备注必抛 ReferenceError」，备注永远是空。
 *
 * 传空串等于清掉自定义备注 —— capNoteOf 会回落到词库里该标签的默认中文。
 */
function setCapNote(tag, note) {
	const k = String(tag || "").trim().toLowerCase();
	if (!k) return;
	USER.capNote = USER.capNote || {};
	const v = String(note == null ? "" : note).trim();
	if (v) USER.capNote[k] = v; else delete USER.capNote[k];
	saveUser();
}

export { PR_HOME_CAT, dictCardTargetCat, capPolOf, setCapPol, capNoteOf, setCapNote, tagIndex };
