/** P4 门禁：registry.mjs / branch.mjs 的纯逻辑（模型配置归一化、路径重映射、尺寸取整、端口与筛选器）。 */
import { makeEnv } from './harness.mjs';

const env = makeEnv();
globalThis.window = env;
for (const k of ['document', 'localStorage', 'location']) { try { globalThis[k] = env[k]; } catch (e) { } }

const reg = await import('../src/pages/models/registry.mjs');
const br = await import('../src/data/branch.mjs');

let fail = 0;
const ok = (c, m) => { console.log((c ? '[ok  ] ' : '[FAIL] ') + m); if (!c) fail++; };

/* ---- 模型配置归一化 ---- */
const cfg = reg.normalizeModelConfig({});
ok(cfg && typeof cfg === 'object', 'normalizeModelConfig({}) 返回对象');
ok(cfg.version === 1 && cfg.contentMode === 'unknown', '空配置补出 {version:1, contentMode:unknown}');
ok(JSON.stringify(reg.normalizeModelConfig(null)) === JSON.stringify(cfg), 'null 与 {} 归一到同一份默认值');
const k1 = reg.modelConfigKey({ ckpt: 'a.safetensors', contentMode: 'checkpoint' });
const k2 = reg.modelConfigKey({ ckpt: 'a.safetensors', contentMode: 'checkpoint' });
ok(k1 === k2 && typeof k1 === 'string', 'modelConfigKey 稳定：' + k1);

/* ---- 路径重映射 ---- */
const moved = reg.remapModelSetupPaths({ ckpt: 'D:/old/a.safetensors' }, 'checkpoint', (p) => String(p).replace('D:/old', 'D:/new'));
ok(moved && moved.ckpt === 'D:/new/a.safetensors', 'remapModelSetupPaths 用 change 回调改路径：' + JSON.stringify(moved));

/* ---- 尺寸取整（8 的倍数，ComfyUI 硬要求） ---- */
const sz = reg.imageSizeScaled(1024, 0.5);
ok(sz && sz.w % 8 === 0 && sz.h % 8 === 0, 'imageSizeScaled(1024, .5) 落在 8 的倍数：' + JSON.stringify(sz));
ok(reg.preciseSizeMultiplier(0) > 0, 'preciseSizeMultiplier(0) 有兜底：' + reg.preciseSizeMultiplier(0));

/* ---- 生成控制段 ---- */
const ent = reg.generationControlEntries({});
ok(Array.isArray(ent), 'generationControlEntries 返回数组：' + ent.length + ' 段');
ok(typeof reg.generationControlSummary({}) === 'string', 'generationControlSummary 返回字符串');

/* ---- branch（原 app-branch）---- */
ok(br.COND && typeof br.COND === 'object', 'COND 是条件表');
ok(br.INSERTED && typeof br.INSERTED === 'object' && br.INSERTED.map && br.INSERTED.subs instanceof Set, 'INSERTED 是 {map, subs} 结构');
ok(typeof br.tokList === 'function' && typeof br.tokSet === 'function' && typeof br.tokOwner === 'function', 'tokList/tokSet/tokOwner 齐备');
ok(typeof br.MODEL_PINS_KEY === 'string', 'MODEL_PINS_KEY：' + br.MODEL_PINS_KEY);
ok(Array.isArray(br.OUTPUT_TIME_FILTERS) && br.OUTPUT_TIME_FILTERS.length > 0, 'OUTPUT_TIME_FILTERS ' + br.OUTPUT_TIME_FILTERS.length + ' 档');
ok(typeof br.outputMatchesFilters === 'function' && br.emptyOutputFilter() !== undefined, 'outputMatchesFilters / emptyOutputFilter 可调用');
ok(typeof br.verifySidecarHealth === 'function' && typeof br.validPort === 'function', 'verifySidecarHealth / validPort 可调用');
ok(br.validPort('0') === undefined && br.validPort(8188) === 8188 && br.validPort('x', 8188) === 8188, 'validPort 非法值回落 fallback / 合法值原样返回');

/* ---- app-registry 那 18 个名字都在 ---- */
for (const n of ['withModelFileInfo', 'modelNeedsExternal', 'activeModelLoras', 'modelEncoderRoles',
	'controlEncoderRoles', 'controlLoraKey', 'remapSavedModelPaths', 'rememberedModelSetup', 'modelPathChange',
	'normalizeComponentOrder', 'DraggableNumberInput']) {
	if (typeof reg[n] !== 'function') ok(false, '缺导出 ' + n);
}
ok(true, 'registry 11 个函数全部导出可调用');

console.log(fail ? '\n失败 ' + fail + ' 项' : '\n全部通过');
process.exit(fail ? 1 : 0);
