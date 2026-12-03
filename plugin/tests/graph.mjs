/** P3b 门禁：出图工作流的节点链（buildGraph）与模型族判定——纯函数，直接 import 断言。 */
import { buildGraph, effectiveClipType, comboOptions, looksLikeUpscaler, loraGroupsOf, promptBudgetOf, longestPromptOf, parseJsonField, DIT_INCOMPATIBLE, REGION_DEFAULTS } from '../src/data/graph.mjs';
import { latentNodeFor, isUnetClipType, MODEL_DEFAULTS } from '../src/data/models.mjs';

let fail = 0;
const ok = (c, m) => { console.log((c ? '[ok  ] ' : '[FAIL] ') + m); if (!c) fail++; };
const classes = (g) => Object.values(g).map((n) => n.class_type);
const byClass = (g, cls) => Object.entries(g).filter(([, n]) => n.class_type === cls);

/* ---------- 模型族 ---------- */
ok(isUnetClipType('qwen_image') && isUnetClipType('moss_image'), 'UNet 族：qwen_image / moss_image');
ok(!isUnetClipType('stable_diffusion') && !isUnetClipType(''), '非 UNet 族：stable_diffusion / 空值');
ok(latentNodeFor('qwen_image') === 'EmptyLatentImage', 'qwen_image 用 4 通道 latent：' + latentNodeFor('qwen_image'));
ok(latentNodeFor('moss_image') === 'EmptyFlux2LatentImage', 'moss_image 用 FLUX.2 latent：' + latentNodeFor('moss_image'));
ok(latentNodeFor('qwen_image', 'CustomLatent') === 'CustomLatent', '显式覆盖节点名优先');

/* ---------- checkpoint 链（SDXL 形态） ---------- */
const ckptGraph = buildGraph({ ckpt: 'sdxl.safetensors', clipType: 'stable_diffusion', steps: 28, cfg: 6.5, w: 832, h: 1216, seed: 42, pos: 'a cat', neg: 'bad' });
ok(!!ckptGraph['1'] && ckptGraph['1'].class_type === 'CheckpointLoaderSimple', 'checkpoint 链第一节点是 CheckpointLoaderSimple');
ok(!ckptGraph['2'], '没给 clip 就不额外建 CLIPLoader（吃 checkpoint 内置）');
ok(ckptGraph['1'].inputs.ckpt_name === 'sdxl.safetensors', 'ckpt_name 透传');
const clipInputs = byClass(ckptGraph, 'CLIPTextEncode').map(([, n]) => n.inputs.text);
ok(clipInputs.includes('a cat') && clipInputs.includes('bad'), '正负提示词进了两个 CLIPTextEncode');
ok(byClass(ckptGraph, 'EmptyLatentImage')[0][1].inputs.width === 832, '宽高进 latent 节点');
ok(byClass(ckptGraph, 'KSampler')[0][1].inputs.seed === 42, '种子进 KSampler');
ok(byClass(ckptGraph, 'KSampler')[0][1].inputs.cfg === 6.5, 'cfg 进 KSampler');
ok(byClass(ckptGraph, 'SaveImage').length === 1, '有一个 SaveImage 出口');

/* ---------- UNet 链（Anima 形态） ---------- */
const unetGraph = buildGraph({ ckpt: 'anima-aesthetic-v1.1.safetensors', unet: 'anima-aesthetic-v1.1.safetensors', clip: 'qwen_3_06b_base.safetensors', clipType: 'qwen_image', vae: 'qwen_image_vae.safetensors', steps: 30, cfg: 4, w: 1024, h: 1024, seed: 7, pos: 'p', neg: 'n' });
ok(unetGraph['1'].class_type === 'UNETLoader', 'UNet 链第一节点是 UNETLoader');
ok(unetGraph['2'].class_type === 'CLIPLoader' && unetGraph['2'].inputs.type === 'qwen_image', 'CLIPLoader 的 type 跟着面板选：qwen_image');
ok(!!byClass(unetGraph, 'VAELoader').length, '外部 VAE 建了 VAELoader');

/* ---------- UNet 链缺件要报清楚 ---------- */
const needVae = (() => { try { buildGraph({ ckpt: 'x', unet: 'x', clip: 'c', clipType: 'qwen_image', vae: '' }); return ''; } catch (e) { return e.message; } })();
ok(/VAE/.test(needVae), 'UNet 链缺 VAE 时抛「需要外部 VAE」：' + needVae.slice(0, 40));
const needClip = (() => { try { buildGraph({ ckpt: 'x', unet: 'x', clip: '', clipType: 'moss_image', vae: 'v' }); return ''; } catch (e) { return e.message; } })();
ok(/文本编码器/.test(needClip), 'UNet 链缺文本编码器时报清楚：' + needClip.slice(0, 40));

/* ---------- LoRA 串链 ---------- */
const withLora = buildGraph({ ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n', loras: [{ name: 'a.safetensors', model: 0.8, clip: 0.6 }, { name: 'b.safetensors', model: 1, clip: 1 }] });
const loras = byClass(withLora, 'LoraLoader');
ok(loras.length === 2, '两个 LoRA 建两个 LoraLoader');
ok(loras[1][1].inputs.model[0] === loras[0][0], 'LoRA 串成链（后一个吃前一个的输出）');
ok(loras[0][1].inputs.strength_model === 0.8 && loras[0][1].inputs.strength_clip === 0.6, 'LoRA 双强度透传');

/* LoRA mode：model_only 走 LoraLoaderModelOnly，不碰 clip 链 */
const mixedLora = buildGraph({
	ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n',
	loras: [
		{ name: 'char.safetensors', model: 1, clip: 1 },
		{ name: 'style.safetensors', model: 0.5, clip: 0.5, mode: 'model_only' },
	],
});
const moOnly = byClass(mixedLora, 'LoraLoaderModelOnly');
ok(moOnly.length === 1, 'mode=model_only 建 LoraLoaderModelOnly：' + moOnly.length + ' 个');
ok(moOnly[0] && moOnly[0][0] === '11', 'model_only 占自己那一号（11）');
ok(moOnly[0] && moOnly[0][1].inputs.strength_model === 0.5 && moOnly[0][1].inputs.clip === undefined, 'model_only 只带 strength_model，没有 clip 输入');
// 整条链一支 standard 都没有时，clip 仍指向编码器本身
const allMo = buildGraph({ ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n', loras: [{ name: 's.safetensors', model: 1, clip: 1, mode: 'model_only' }] });
ok(byClass(allMo, 'CLIPTextEncode')[0][1].inputs.clip[0] === '1', '全是 model_only 时 CLIPTextEncode 直连 checkpoint');
// 空 name 跳过，不生成坏节点
const emptyLora = buildGraph({ ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n', loras: [{ name: '', model: 1, clip: 1 }, { name: 'ok.safetensors', model: 1, clip: 1 }] });
ok(!('10' in emptyLora) && emptyLora['11'] && emptyLora['11'].inputs.lora_name === 'ok.safetensors', '空 name 被跳过，不占节点号也不生成坏节点');

// 界面存的是 modelOnly:true（不是 mode），graph 两种都要认
const legacyField = buildGraph({
	ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n',
	loras: [{ name: 'style.safetensors', model: 0.7, clip: 0.7, modelOnly: true }],
});
ok(byClass(legacyField, 'LoraLoaderModelOnly').length === 1, 'modelOnly:true（界面字段）也走 LoraLoaderModelOnly');
ok(byClass(legacyField, 'LoraLoaderModelOnly')[0][1].inputs.strength_model === 0.7, 'modelOnly 分支权重取 model 值');
// modelOnly:false 仍走标准 LoraLoader
const offField = buildGraph({ ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n', loras: [{ name: 'x.safetensors', model: 1, clip: 1, modelOnly: false }] });
ok(byClass(offField, 'LoraLoader').length === 1 && byClass(offField, 'LoraLoaderModelOnly').length === 0, 'modelOnly:false 走标准 LoraLoader');

/* 架构适配表：这些节点对 DiT 无效/有害，表要在导出里 */
ok(DIT_INCOMPATIBLE && typeof DIT_INCOMPATIBLE === 'object', 'DIT_INCOMPATIBLE 已导出');
ok(Object.keys(DIT_INCOMPATIBLE).includes('ModelSamplingSD3') && Object.keys(DIT_INCOMPATIBLE).includes('FreeU_V2'), '适配表含 SD3 shift 与 FreeU_V2（实测证伪项）');
ok(!Object.keys(DIT_INCOMPATIBLE).includes('LoraLoader'), '适配表只列无效节点，LoraLoader 不该在里面');

/* ---------- 分区提示词（areaCond → ConditioningSetAreaPercentage） ---------- */
const noArea = buildGraph({ ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n' });
ok(byClass(noArea, 'ConditioningSetAreaPercentage').length === 0, '不给 areaCond 就不建分区节点');

const withArea = buildGraph({
	ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n',
	areaCond: [
		{ text: '上半身：白色衬衫 + 蓝色领带', x: 0, y: 0, w: 1, h: 0.5, strength: 1.2 },
		{ text: '下半身：百褶裙到膝上', x: 0, y: 0.5, w: 1, h: 0.5, strength: 1 },
	],
});
ok(byClass(withArea, 'ConditioningSetAreaPercentage').length === 2, '两个区建两个 ConditioningSetAreaPercentage');
ok(byClass(withArea, 'ConditioningCombine').length === 2, '两次 combine 并回正向');
const areaNodes = byClass(withArea, 'ConditioningSetAreaPercentage').map(([, n]) => n.inputs);
ok(areaNodes[0].width === 1 && areaNodes[0].height === 0.5 && areaNodes[0].y === 0, '第一个区的百分比透传：w=1 h=0.5 y=0');
ok(areaNodes[0].strength === 1.2, 'strength 透传：' + areaNodes[0].strength);
// KSampler 的 positive 要指向最后那个 combine（83 → 81），不是原始编码
const ksPos = byClass(withArea, 'KSampler')[0][1].inputs.positive;
ok(ksPos[0] === '81', 'KSampler 的 positive 指向最后一个 combine：' + ksPos[0]);
// 号段必须避开分段编码的 41-48 / 51-58 / 61-67 / 71-77
const areaIds = byClass(withArea, 'ConditioningSetAreaPercentage').map(([id]) => Number(id));
ok(areaIds.every((i) => i >= 90 && i <= 97), '分区节点号落在 90-97：' + areaIds.join(','));
ok(byClass(withArea, 'CLIPTextEncode').length === 4, '两条提示词 + 两个分区编码 = 4 个 CLIPTextEncode');

// clamp：越界要夹住
const clamped = buildGraph({
	ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n',
	areaCond: [{ text: 'X', x: -5, y: 99, w: 0, h: 3, strength: -1 }, { text: '', w: 1 }, { text: 'Y', w: 1 }],
});
const cNodes = byClass(clamped, 'ConditioningSetAreaPercentage').map(([, n]) => n.inputs);
ok(cNodes.length === 2, '空 text 的区被跳过（3 项里只建 2 个）：' + cNodes.length);
ok(cNodes[0].x === 0 && cNodes[0].y === 1 && cNodes[0].width === 0.05 && cNodes[0].height === 1 && cNodes[0].strength === 0,
	'越界值被夹住：x=' + cNodes[0].x + ' y=' + cNodes[0].y + ' w=' + cNodes[0].width + ' h=' + cNodes[0].height + ' s=' + cNodes[0].strength);
// 上限 4 个区
const over4 = buildGraph({ ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'p', neg: 'n', areaCond: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }, { text: 'e' }, { text: 'f' }] });
ok(byClass(over4, 'ConditioningSetAreaPercentage').length === 4, '超过 4 个区只取前 4 个：' + byClass(over4, 'ConditioningSetAreaPercentage').length);
// 分区模式与分段编码共存时号段不撞
const both = buildGraph({ ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 512, h: 512, seed: 1, pos: 'A\n\nB\n\nC', neg: 'n', splitEncoding: true, areaCond: [{ text: 'X', w: 1, h: 1 }] });
ok(byClass(both, 'ConditioningSetAreaPercentage').length === 1 && byClass(both, 'CLIPTextEncode').length === 5,
	'分段编码与分区提示词共存：分段 3 + 负 1 + 区 1 = 5 个编码，1 个分区节点');

// DiT 底座必须跳过分区：ConditioningSetAreaPercentage 在 Anima 上抛
// IndexError: tuple index out of range（samplers.py:776 resolve_areas_and_cond_masks_multidim）
const ditArea = buildGraph({
	unet: 'anima-aesthetic-v1.1.safetensors', clip: 'qwen_3_06b_base.safetensors',
	clipType: 'qwen_image', vae: 'qwen_image_vae.safetensors',
	steps: 20, cfg: 3, w: 896, h: 1152, seed: 1, pos: 'p', neg: 'n',
	areaCond: [{ text: '上半身：白衬衫', x: 0, y: 0, w: 1, h: 0.5, strength: 1.2 }],
});
ok(byClass(ditArea, 'ConditioningSetAreaPercentage').length === 0, 'DiT 底座（Anima）跳过分区节点，不生成 ConditioningSetAreaPercentage');
ok(byClass(ditArea, 'KSampler')[0][1].inputs.positive[0] === '4', 'DiT 底座正向直接吃原始编码（4），不接 combine');
// SDXL 上仍要正常生成
const sdxlArea = buildGraph({ ckpt: 'sd_xl_base_1.0.safetensors', clipType: 'stable_diffusion', steps: 8, cfg: 5, w: 832, h: 1216, seed: 1, pos: 'p', neg: 'n', areaCond: [{ text: '领带', w: 1, h: 0.5 }] });
ok(byClass(sdxlArea, 'ConditioningSetAreaPercentage').length === 1, '非 DiT 底座（SDXL）正常生成分区节点');

/* 局部重绘区域：默认值可覆盖 */ok(REGION_DEFAULTS && Array.isArray(REGION_DEFAULTS.hands) && REGION_DEFAULTS.hands.length === 2, 'REGION_DEFAULTS 手部两个框');
ok(REGION_DEFAULTS.feet.length === 1 && REGION_DEFAULTS.feet[0].square === false, 'REGION_DEFAULTS 脚部一个框且非正方形');
const detailBase = { ckpt: 'sdxl.safetensors', steps: 20, cfg: 5, w: 768, h: 1024, seed: 1, pos: 'p', neg: 'n' };
const dDefault = buildGraph(Object.assign({}, detailBase, { detail: { mode: 'hands', denoise: 0.4, guide: 768 } }));
const dOverride = buildGraph(Object.assign({}, detailBase, { detail: { mode: 'hands', denoise: 0.4, guide: 768, regions: { hands: [{ key: 'only', x: 0.5, y: 0.5, w: 0.2, h: 0.2, square: true }] } } }));
ok(byClass(dDefault, 'ImageCrop').length === 2, '默认区域：hands 模式出 2 个 Crop（左右手）');
ok(byClass(dOverride, 'ImageCrop').length === 1, 'regions 覆盖：只出 1 个 Crop');
// 覆盖后框的位置要跟着算：中心 0.5/0.5，短边 0.2*768≈154 → 左上角约 (307,435)
const cropOne = byClass(dOverride, 'ImageCrop')[0][1].inputs;
ok(Math.abs(cropOne.x - (Math.round(768 * 0.5) - Math.round(Math.round(Math.min(768 * 0.2, 1024 * 0.2)) / 2))) <= 1, 'regions 覆盖后 x 按中心-半宽算：' + cropOne.x);
ok(cropOne.width === cropOne.height, 'square:true 时框是正方形：' + cropOne.width + '×' + cropOne.height);

/* ---------- 检测器分支（Impact Pack + Subpack） ---------- */
{
	// 默认：detectScale=2 → 建 310 放大 / 311 缩回，输出指 311
	const det = buildGraph(Object.assign({}, detailBase, { detail: { detector: 'hand' } }));
	ok(byClass(det, 'UltralyticsDetectorProvider').length === 1, 'detector:hand 建 UltralyticsDetectorProvider');
	ok(det['300'].inputs.model_name === 'bbox/hand_yolov8s.pt', 'hand 映射到 bbox/hand_yolov8s.pt');
	ok(byClass(det, 'BboxDetectorSEGS').length === 1 && byClass(det, 'DetailerForEach').length === 1, 'BboxDetectorSEGS + DetailerForEach 各一个');
	ok(!!det['310'] && !!det['311'], 'detectScale 默认 2：放大/缩回节点都在');
	ok(JSON.stringify(det['9'].inputs.images) === '["311",0]', '输出走 311 缩回原尺寸');
	// 实测最优参数：threshold .15 / drop 1 / dilation 20
	ok(det['301'].inputs.threshold === 0.15 && det['301'].inputs.drop_size === 1 && det['301'].inputs.dilation === 20,
		'检测默认值 = 实测全召回配置（.15 / 1 / 20）');
	// SEGS 坐标系一致性：检测图和 DetailerForEach 的 image 必须是同一路
	ok(det['301'].inputs.image[0] === '310' && det['302'].inputs.image[0] === '310',
		'检测图与 DetailerForEach 的 image 同源（都指 310），否则 bbox 错位');
	ok(det['302'].inputs.segs[0] === '301' && det['310'].inputs.width === detailBase.w * 2 && det['310'].inputs.height === detailBase.h * 2,
		'放大尺寸按主图 ×2：' + det['310'].inputs.width + '×' + det['310'].inputs.height);
	// 关掉放大：不建 310/311，输出直接吃 302
	const det1 = buildGraph(Object.assign({}, detailBase, { detail: { detector: 'hand', detectScale: 1, threshold: 0.5, dropSize: 10 } }));
	ok(!det1['310'] && !det1['311'], 'detectScale:1 时不建放大节点');
	ok(JSON.stringify(det1['9'].inputs.images) === '["302",0]', 'detectScale:1 输出直接是 302');
	ok(det1['301'].inputs.threshold === 0.5 && det1['301'].inputs.drop_size === 10, 'threshold / dropSize 可覆盖');
	// 与猜坐标互斥：给了 detector 就不该再出 ImageCrop
	const detBoth = buildGraph(Object.assign({}, detailBase, { detail: { detector: 'hand', mode: 'hands' } }));
	ok(byClass(detBoth, 'ImageCrop').length === 0, 'detector 与 mode 同时给：只走检测器，不出 ImageCrop 猜坐标');
	// face 映射
	const detFace = buildGraph(Object.assign({}, detailBase, { detail: { detector: 'face' } }));
	ok(detFace['300'].inputs.model_name === 'bbox/face_yolov8m.pt', 'face 映射到 bbox/face_yolov8m.pt');
	// 自定义模型名直接透传
	const detCustom = buildGraph(Object.assign({}, detailBase, { detail: { detector: 'bbox/my.pt' } }));
	ok(detCustom['300'].inputs.model_name === 'bbox/my.pt', '未知取值当模型名透传');
	// Impact 的两个隐式必填
	ok(det['302'].inputs.wildcard === '' && det['302'].inputs.cycle === 1, 'DetailerForEach 补了 wildcard="" / cycle=1（缺则 400）');
	// hires 开着时放大基数跟着变
	const detH = buildGraph(Object.assign({}, detailBase, { hires: { enabled: true, scale: 2 }, detail: { detector: 'hand' } }));
	ok(detH['310'].inputs.width === detailBase.w * 2 * 2, 'hires 2x 时放大基数是主图 ×4：' + detH['310'].inputs.width);

	/* --- 三选一：hands / face / both --- */
	// 单数 "hand" 是老写法，必须继续认（不能当模型名透传）
	ok(det['300'].inputs.model_name === 'bbox/hand_yolov8s.pt', '单数 "hand" 仍映射到手模型（老存档兼容）');
	const detHands = buildGraph(Object.assign({}, detailBase, { detail: { detector: 'hands' } }));
	ok(detHands['300'].inputs.model_name === 'bbox/hand_yolov8s.pt' && !detHands['303'], 'hands：只一个检测器，不出 303');
	ok(!detHands['305'] && JSON.stringify(detHands['302'].inputs.segs) === '["301",0]', 'hands：无 concat，segs 直连 301');
	const detTwo = buildGraph(Object.assign({}, detailBase, { detail: { detector: 'both' } }));
	ok(detTwo['300'].inputs.model_name === 'bbox/hand_yolov8s.pt' && detTwo['303'].inputs.model_name === 'bbox/face_yolov8m.pt',
		'both：两个 provider（手 300 / 脸 303）');
	ok(byClass(detTwo, 'BboxDetectorSEGS').length === 2, 'both：两条 BboxDetectorSEGS');
	ok(detTwo['305'] && detTwo['305'].class_type === 'ImpactSEGSConcat', 'both：出 ImpactSEGSConcat');
	ok(JSON.stringify(Object.keys(detTwo['305'].inputs)) === '["segs1","segs2"]', 'both：concat 用 segs1/segs2 两个键');
	ok(JSON.stringify(detTwo['302'].inputs.segs) === '["305",0]', 'both：DetailerForEach 吃 concat 结果');
	// concat 要求两条 SEGS 的 image shape 一致，不同源会被 Impact 静默丢掉
	ok(JSON.stringify(detTwo['301'].inputs.image) === JSON.stringify(detTwo['304'].inputs.image),
		'both：两条 SEGS 吃同一张检测图（shape 必须一致，否则 Impact 静默丢一条）');
	ok(detTwo['302'].inputs.image[0] === '310', 'both：DetailerForEach 的 image 也指放大图');
	// 脸和手的默认留白/强度不同（实测：脸用 crop 3.0 + denoise .42 会整体糊）
	ok(detHands['301'].inputs.crop_factor === 3 && detHands['302'].inputs.denoise === 0.42, 'hands 默认 crop 3.0 / denoise 0.42');
	const detFaceOnly = buildGraph(Object.assign({}, detailBase, { detail: { detector: 'face' } }));
	ok(detFaceOnly['301'].inputs.crop_factor === 1.5 && detFaceOnly['302'].inputs.denoise === 0.32, 'face 默认 crop 1.5 / denoise 0.32');
	ok(detTwo['301'].inputs.crop_factor === 3 && detTwo['304'].inputs.crop_factor === 1.5, 'both：手 3.0 脸 1.5 各用各的');
	ok(detTwo['302'].inputs.denoise === 0.32, 'both：共用 DetailerForEach，denoise 取小的（脸优先）');
	// 显式给了就听显式的
	const detExplicit = buildGraph(Object.assign({}, detailBase, { detail: { detector: 'both', cropFactor: 2, denoise: 0.5 } }));
	ok(detExplicit['301'].inputs.crop_factor === 2 && detExplicit['304'].inputs.crop_factor === 2 && detExplicit['302'].inputs.denoise === 0.5,
		'显式 cropFactor / denoise 覆盖分类默认值');
}

/* ---------- comboOptions / looksLikeUpscaler ---------- */
const oi = { N: { input: { required: { k1: [['a', 'b']], k2: ['COMBO', { options: ['c', 'd'] }], k3: ['x', 'y'] } } } };
ok(JSON.stringify(comboOptions(oi, 'N', 'k1')) === '["a","b"]', '形态1：首项就是数组');
ok(JSON.stringify(comboOptions(oi, 'N', 'k2')) === '["c","d"]', '形态3：["COMBO",{options}]');
ok(JSON.stringify(comboOptions(oi, 'N', 'k3')) === '["x","y"]', '兜底：字符串数组');
ok(comboOptions(oi, 'N', 'nope').length === 0 && comboOptions(null, 'N', 'k1').length === 0, '缺字段返回空数组不抛错');
ok(looksLikeUpscaler('4x-UltraSharp.pth') && !looksLikeUpscaler('checkpoints/sdxl.safetensors'), '放大模型判定（排除 checkpoints/loras/vae 等目录）');

/* ---------- loraGroupsOf ---------- */
const groups = loraGroupsOf(['角色/xx/a.safetensors', '风格/s.safetensors'], {}, []);
ok(Array.isArray(groups) && groups.length >= 1, 'loraGroupsOf 返回分组（' + groups.length + ' 组：' + groups.map((g) => g.label).join('/') + '）');
ok(groups.every((g) => Array.isArray(g.items) && g.items.length > 0), '每组都有 items');

/* ---------- 提示词预算 ---------- */
const fake = { '1': { class_type: 'CLIPTextEncode', inputs: { text: 'a'.repeat(50) } }, '2': { class_type: 'CLIPTextEncode', inputs: { text: 'b'.repeat(20) } } };
ok(promptBudgetOf(fake) >= 70, 'promptBudgetOf 统计总字符：' + promptBudgetOf(fake));
const longest = longestPromptOf(fake);
ok(longest && longest.len === 50 && longest.text.length === 50, 'longestPromptOf 返回最长那条 {len,text}：' + JSON.stringify(longest && longest.len));

/* ---------- 杂项 ---------- */
ok(parseJsonField('{"a":1}', {}).a === 1, 'parseJsonField 正常解析');
ok(parseJsonField('不是 JSON', { d: 1 }).d === 1, 'parseJsonField 坏串回退默认值');
ok(effectiveClipType('sdxl.safetensors', 'qwen_image', '') === 'stable_diffusion', '非 UNet 底模强制 stable_diffusion');
ok(effectiveClipType('anima.safetensors', 'qwen_image', 'anima.safetensors') === 'qwen_image', 'UNet 族保留原 clipType');
ok(MODEL_DEFAULTS.unet && MODEL_DEFAULTS.clip && MODEL_DEFAULTS.vae, 'MODEL_DEFAULTS 三项齐备');

console.log(fail ? '\n失败 ' + fail + ' 项' : '\n全部通过');
process.exit(fail ? 1 : 0);
