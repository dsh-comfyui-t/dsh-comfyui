/** P2 门禁：user 存档模块（localStorage + 迁移 + 副作用钩子）与词库视图 / 胶囊状态。 */
const store = new Map();
let throwOnWrite = false;
globalThis.window = {
	localStorage: {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => { if (throwOnWrite) throw new Error('QuotaExceeded'); store.set(k, String(v)); },
		removeItem: (k) => store.delete(k),
	},
};

const user = await import('../src/core/user.mjs');
const lib = await import('../src/data/library.mjs');
const cards = await import('../src/data/card-state.mjs');

let fail = 0;
const ok = (c, m) => { console.log((c ? '[ok  ] ' : '[FAIL] ') + m); if (!c) fail++; };

/* ---------- 迁移 ---------- */
const m1 = user.migrateState({ __v: 1, presets: [{ name: 'x' }] });
ok(m1.state.__v === user.STATE_VERSION && Array.isArray(m1.state.styleCards), '1 → 2 迁移补出 styleCards，版本升到 ' + user.STATE_VERSION);
ok(m1.state.presets.length === 1, '迁移不动老字段');
const m2 = user.migrateState(null);
ok(m2.state && m2.state.__v === user.STATE_VERSION, '空档也能给出合法结构');

/* ---------- 读写 ---------- */
ok(user.lsWrite({ a: 1 }) === true, 'lsWrite 成功返回 true');
ok(user.lsRead().a === 1, 'lsRead 读回刚写的键');
user.lsWrite({ b: 2 });
ok(user.lsRead().a === 1 && user.lsRead().b === 2, 'lsWrite 是合并写，不覆盖已有键');
store.set(user.LS_KEY, '{坏 JSON');
ok(user.lsRead() && typeof user.lsRead() === 'object', '坏档不抛错，退回空对象');
ok(store.has(user.LS_KEY + '.broken'), '坏档另存备份键 ' + user.LS_KEY + '.broken');

/* ---------- 钩子 ---------- */
let failed = 0, after = 0;
user.setUserHooks({ onWriteFail: () => failed++, afterSave: () => after++ });
ok(user.saveUser() === true && after === 1 && failed === 0, '成功保存：afterSave 触发一次，onWriteFail 不触发');
throwOnWrite = true;
ok(user.saveUser() === false && failed === 1, '写失败：返回 false 并触发 onWriteFail');
throwOnWrite = false;

/* ---------- 词库视图 ---------- */
const all = lib.allLib();
ok(Object.keys(all).length >= 8, 'allLib 组装出 ' + Object.keys(all).length + ' 个分类');
const withHidden = (() => {
	const before = (all['质量'] || []).length;
	user.USER.hidden = { 质量: [(all['质量'] || [])[0][0]] };
	return { before, after: (lib.allLib()['质量'] || []).length };
})();
ok(withHidden.after === withHidden.before - 1, '隐藏一个词条后分类少一条（' + withHidden.before + ' → ' + withHidden.after + '）');
delete user.USER.hidden;
user.USER.frags = { '自建分类': [['测试词', 'test_tag']] };
ok((lib.allLib()['自建分类'] || []).length === 1, '用户自定义分类进视图');
delete user.USER.frags;

/* ---------- 胶囊状态 ---------- */
ok(cards.capPolOf('Test_Tag') === '', '未记录的词性为空');
cards.setCapPol('Test_Tag', 'neg');
ok(cards.capPolOf('test_tag') === 'neg', '词性写入后按小写键读回（大小写不敏感）');
cards.setCapPol('Test_Tag', '');
ok(cards.capPolOf('TEST_TAG') === '', '非 pos/neg 的值等于清除');
ok(user.lsRead().capPol !== undefined, '词性改动已落盘（saveUser 生效）');

ok(cards.dictCardTargetCat({ all: true }) === cards.PR_HOME_CAT, '「全部」分组 → 落到自加词');
ok(cards.dictCardTargetCat({ custom: true, name: '我的组' }) === '我的组', '自建分组 → 自己');
ok(cards.dictCardTargetCat({ src: ['A', 'B'], name: 'X' }) === 'B', '内置分组 → 最后一个源分类');
ok(cards.dictCardTargetCat(null) === '', '空分组 → 空串');

const idx = cards.tagIndex();
const anyKey = Object.keys(idx)[0];
ok(!!anyKey && idx[anyKey].cn, 'tagIndex 建立了英文→中文索引（示例 ' + anyKey + ' → ' + (idx[anyKey] && idx[anyKey].cn) + '）');
ok(cards.capNoteOf(anyKey) === idx[anyKey].cn, '没有手填备注时退回词库中文名');
user.USER.capNote = { [anyKey]: '我写的备注' };
ok(cards.capNoteOf(anyKey) === '我写的备注', '手填备注优先');
delete user.USER.capNote;

console.log(fail ? '\n失败 ' + fail + ' 项' : '\n全部通过');
process.exit(fail ? 1 : 0);
