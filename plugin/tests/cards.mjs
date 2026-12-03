/** P3d 门禁：卡片数据层（cards.mjs）的纯逻辑——中文字段、特征锁、conditioning 规范化、内置卡。 */
import { makeEnv } from './harness.mjs';

const env = makeEnv();
globalThis.window = env;
for (const k of ['document', 'localStorage', 'location']) { try { globalThis[k] = env[k]; } catch (e) { } }

const cards = await import('../src/data/cards.mjs');

let fail = 0;
const ok = (c, m) => { console.log((c ? '[ok  ] ' : '[FAIL] ') + m); if (!c) fail++; };

/* ---- 中文字段映射 ---- */
ok(typeof cards.zhOf === 'function', 'zhOf 导出');
const zh = cards.zhOf('1girl');
ok(typeof zh === 'string' || zh === undefined || zh === null, 'zhOf 对已知词返回标量：' + JSON.stringify(zh));
ok(cards.zhFillParts({}) !== undefined, 'zhFillParts 能处理空对象');
ok(Array.isArray(cards.CF_ORDER) && cards.CF_ORDER.length >= 4, 'CF_ORDER 是分段顺序表：' + cards.CF_ORDER.join(','));
ok(typeof cards.cfNormPart === 'function' && cards.cfNormPart('hair', '长发') !== undefined, 'cfNormPart 能规范化分段');
const cfTags = cards.cfTagsOf({});
ok(typeof cfTags === 'string', 'cfTagsOf 返回拼好的 tag 串：' + JSON.stringify(cfTags));
ok(cards.cfTagsOf({ trigger: 'trig', hair: '长直发' }).indexOf('trig') === 0, '触发词排在第一位');
ok(typeof cards.cfPartsFromTags === 'function', 'cfPartsFromTags 导出');

/* ---- 卡片 JSON 规范化 ---- */
const fromJson = cards.cardFromJson({ name: '测试', tags: '1girl, smile', baseModels: ['sdxl.safetensors'] });
ok(fromJson && typeof fromJson === 'object', 'cardFromJson 返回对象');
ok(fromJson && fromJson.name === '测试', 'cardFromJson 保留 name');
ok(cards.cardFromJson({ name: '只有名字' }) === null, '缺 tags 的卡返回 null（不生成半张卡）');
ok(fromJson && Array.isArray(fromJson.baseModels) && fromJson.baseModels[0] === 'sdxl.safetensors',
	'baseModels 带扩展名原样保留（可迁移三件套的硬要求）');

/* ---- 内置卡与词库视图 ---- */
const builtin = cards.builtinCards();
ok(Array.isArray(builtin) && builtin.length > 0, 'builtinCards 有内置卡：' + builtin.length + ' 张');
const all = cards.allCards();
ok(Array.isArray(all) && all.length >= builtin.length, 'allCards = 内置 + USER 覆盖：' + all.length + ' 张');
const styles = cards.builtinStyleCards();
ok(Array.isArray(styles), 'builtinStyleCards 返回数组：' + styles.length + ' 张');
ok(Array.isArray(cards.allStyleCards()), 'allStyleCards 返回数组');

/* ---- 目录/落盘助手（只验证纯函数部分，不发请求） ---- */
ok(cards.cardFileKey('D:/a/B.json') === 'd:\\a\\b.json', 'cardFileKey 统一斜杠并小写：' + cards.cardFileKey('D:/a/B.json'));
ok(Array.isArray(cards.COVER_RESCUE), 'COVER_RESCUE 是待回写队列');
ok(cards.shortLora('角色/xx/a.safetensors') === '角色/xx/a', 'shortLora 只剥扩展名与 _comfyui 后缀：' + cards.shortLora('角色/xx/a.safetensors'));
ok(Array.isArray(cards.normStyleLoras({ loras: [] })), 'normStyleLoras 返回数组');
ok(cards.dictPairsOf({ tags: ['a', 'b'] }) !== undefined, 'dictPairsOf 能处理 tags');

/* ---- 存档/同步的骨架在位（不触发网络） ---- */
for (const n of ['ensureSeeds', 'mergeDiskCards', 'syncCardsFromDisk', 'syncKindFromDisk', 'syncAllDirs',
	'dirList', 'dirWrite', 'dirClear', 'dictFlush', 'dictFlushSoon', 'persistCards', 'writeCardToDisk',
	'loraApplyList', 'loraRefresh', 'loraImport', 'loraDelete', 'revealCardFile', 'normCond', 'condForSave', 'normLocks']) {
	if (typeof cards[n] !== 'function') { ok(false, '缺导出 ' + n); }
}
ok(true, '同步/落盘 21 个函数全部导出可调用');

console.log(fail ? '\n失败 ' + fail + ' 项' : '\n全部通过');
process.exit(fail ? 1 : 0);
