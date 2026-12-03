/**
 * user.mjs —— 用户存档（localStorage 老档 + 迁移 + 读写）。P2 从 app.js 整块切出。
 * 存档结构版本与迁移表钉在这里：以后改字段只动这个文件。
 * 副作用（提示文案 / 词库落盘）通过 setUserHooks 注入，模块本身不认识 UI。
 */
let hooks = { onWriteFail: null, afterSave: null };
/** 注入副作用：写失败时提示、写成功后触发词库落盘。由 legacy 启动时调一次。 */
export function setUserHooks(next) { hooks = Object.assign({}, hooks, next || {}); }

const LS_KEY = "dsh-comfyui-console/v1";

const STATE_VERSION = 2;

const STATE_MIGRATIONS = {
	// 1 -> 2：加 styleCards 数组（0.2.0 引入），老档没有就当空
	1: (u) => { if (!Array.isArray(u.styleCards)) u.styleCards = []; return u; },
};

function migrateState(raw) {
	const st = Object.assign({}, raw || {});
	let from = Number(st.__v || 1);
	if (!(from > 0)) from = 1;
	while (from < STATE_VERSION) {
		const fn = STATE_MIGRATIONS[from];
		if (fn) { try { fn(st); } catch (e) { /* 迁移失败不阻塞启动 */ } }
		from += 1;
	}
	const migrated = Number(st.__v || 1) < STATE_VERSION;
	st.__v = STATE_VERSION;
	return { state: st, migrated };
}

function lsRead() {
	try {
		const raw = window.localStorage.getItem(LS_KEY);
		return raw ? JSON.parse(raw) : {};
	} catch (e) {
		try {
			const raw = window.localStorage.getItem(LS_KEY) || "";
			if (raw) window.localStorage.setItem(LS_KEY + ".broken", raw);
		} catch (e2) { /* ignore */ }
		return {};
	}
}

function lsWrite(patch) {
	try {
		const cur = lsRead();
		const next = Object.assign({}, cur, patch);
		window.localStorage.setItem(LS_KEY, JSON.stringify(next));
		return true;
	} catch (e) { return false; }
}

const USER = migrateState(Object.assign({
	presets: [],       // [{name, cat, pos, neg, w, h, steps, cfg, sampler, scheduler, ckpt, loras}]
	frags: {},         // {'自定义分类': [[cn, en], ...]}
	last: null,
	styleCards: [],   // 自建风格卡
}, lsRead())).state;
/** 写盘失败 → 通知宿主提示；成功后触发词库延迟落盘（老 saveUser 的两件事）。 */
function saveUser() {
	const ok = lsWrite(USER);
	if (!ok && hooks.onWriteFail) { try { hooks.onWriteFail(); } catch (e) { } }
	if (hooks.afterSave) { try { hooks.afterSave(); } catch (e) { } }
	return ok;
}

export { USER, saveUser, lsRead, lsWrite, migrateState, LS_KEY, STATE_VERSION };
