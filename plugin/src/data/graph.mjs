/**
 * graph.mjs —— 出图工作流构建：节点链、模型/采样器/分辨率解析、LoRA 分组、提示词预算。
 * P3b 从 app-util.js 切出：整段无 React、无 DOM、无 legacy 引用，可在 Node 里直接单测。
 */
import { MODEL_DEFAULTS, isUnetClipType, latentNodeFor, UNET_CLIP_TYPES } from './models.mjs';

function promptBudgetOf(graph) {
	try {
		for (const id in graph) {
			const n = graph[id];
			if (!n) continue;
			if (n.class_type === "CLIPLoader" || n.class_type === "CLIPLoaderGGUF") {
				const ty = String((n.inputs && n.inputs.type) || "").toLowerCase();
				if (/qwen|moss|lumina|t5|flux|sd3/.test(ty)) return 6000;
				return 600;
			}
		}
	} catch (e) { /* ignore */ }
	try {
		for (const id in graph) {
			const ct = graph[id] && graph[id].class_type;
			if (ct === "EmptySD3LatentImage" || ct === "EmptyFlux2LatentImage") return 6000;
		}
	} catch (e) { /* ignore */ }
	return 600;
}

function longestPromptOf(graph) {
	let worst = { len: 0, text: "" };
	try {
		for (const id in graph) {
			const n = graph[id];
			if (!n || n.class_type !== "CLIPTextEncode") continue;
			const t = (n.inputs && n.inputs.text) || "";
			if (t.length > worst.len) worst = { len: t.length, text: t };
		}
	} catch (e) { /* ignore */ }
	return worst;
}

function parseJsonField(text, fallback) {
	if (text == null) return fallback || null;
	const s = String(text).trim();
	if (!s) return null;
	try { return JSON.parse(s); } catch (e) { return fallback || null; }
}

function loraGroupsOf(names, meta, cards) {
	const charLoras = new Set();
	for (const c of (cards || [])) {
		if (c && c.lora) charLoras.add(String(c.lora));
	}
	const map = new Map();
	for (const nm of names || []) {
		const m = (meta && meta[nm]) || {};
		const folder = String(m.folder || "").replace(/\\/g, "/").split("/").filter(Boolean)[0] || "";
		const base = String(m.base || "").trim() || "未知";
		// drop 是「拖到这一组要挪进的文件夹」：文件夹组 = 文件夹名，根目录散文件组 = 空（= 挪回根目录）
		let key, label, drop;
		if (folder) {
			// 文件夹名就是分类名；叫「角色」这类名字的归角色组
			drop = folder;
			label = /^(角色|人物|character|char|chars)$/i.test(folder) ? "角色" : folder;
			key = label === "角色" ? "\u0000char" : folder;
		} else if (charLoras.has(nm)) {
			drop = "角色"; key = "\u0000char"; label = "角色";
		} else {
			drop = ""; key = "\u0000base:" + base; label = base;
		}
		if (!map.has(key)) map.set(key, { key, label, drop, items: [] });
		map.get(key).items.push(nm);
	}
	const out = [...map.values()];
	/** 角色排最前，其余按条目多的在前、同数按名字 */
	out.sort((a, b) => {
		if (a.label === "角色" && b.label !== "角色") return -1;
		if (b.label === "角色" && a.label !== "角色") return 1;
		if (b.items.length !== a.items.length) return b.items.length - a.items.length;
		return a.label.localeCompare(b.label);
	});
	return out;
}

function comboOptions(oi, node, key) {
	const v = oi && oi[node] && oi[node].input && oi[node].input.required
		&& oi[node].input.required[key];
	if (!Array.isArray(v) || !v.length) return [];
	// 形态3：["COMBO", {options:[...]}]
	if (v[0] === "COMBO") {
		const opt = (v.length > 1 && v[1] && v[1].options) || [];
		return Array.isArray(opt) ? opt.slice() : [];
	}
	// 形态1 / 2：第一项就是名字数组（第二项可有可无）
	if (Array.isArray(v[0])) return v[0].slice();
	// 兜底：直接是字符串数组
	if (typeof v[0] === "string") return v.slice();
	return [];
}

function looksLikeUpscaler(name) {
	const s = String(name || "");
	if (!s) return false;
	const bad = /(^|[\\/])(checkpoints|loras|vae|text_encoders|clip|clip_vision|embeddings|controlnet|unet|diffusion_models|style_models|photomaker|model_patches)([\\/]|$)/i;
	return !bad.test(s);
}

/**
 * 架构适配表：这些节点对 **DiT**（Qwen-Image 系 / Anima / MOSS-Image）无效或有害。
 *
 * 依据是 2026-11-28 的五组对照 —— 同 seed（20261128）/ 同提示词 / 同 LoRA / 896×1152，
 * 只改一处，其余全部固定：
 *
 *   ModelSamplingSD3 shift 3.0    → **纯噪声**（2.0 MB，整幅噪点）
 *     SD3 的 rectified-flow 时间步按 SD3 的 sigma 定义重参数化，与 Qwen-Image 的不对齐。
 *     错位之后采样从第一步就走偏，20 步全跑完也回不来。
 *
 *   ModelSamplingAuraFlow 1.73    → 出图，但**服装与比例漂移**
 *     风衣变成敞开的短外套、领口多出胸章、腿变细。shift 改的是「哪些时间步学结构、
 *     哪些学细节」的分配；Anima 的先验是在 shift≈1 下学的，偏移后底层结构 token
 *     （服装轮廓、领口、肢体长度）被重新采样。这和 §14 里 `discrete_flow_shift=3.1`
 *     只用于 LLLite 训练、出图不能动，是同一个机制。
 *
 *   FreeU_V2（1.3/1.4/0.9/0.2）   → 与基线**解压后像素完全相同**
 *     FreeU 作用于 UNet 的 encoder-decoder skip：b1/b2 放大 backbone 特征、s1/s2 抑制
 *     skip 特征。DiT 没有这个结构，节点接受输入后原样输出，耗时也不变。
 *
 * 结论：这些节点在 SD3 / Flux / SDXL 上确实有效，**跨架构不能照抄社区工作流**。
 * UI 侧应该在底模属于 DiT 族时把这些入口置灰，别让用户点了没反应还以为是 bug。
 */
const DIT_INCOMPATIBLE = Object.freeze({
	ModelSamplingSD3: "纯噪声——时间步定义与 Qwen-Image 不对齐",
	ModelSamplingFlux: "同 SD3——Flux 专用 shift",
	ModelSamplingAuraFlow: "结构漂移——shift 改了先验分布",
	FreeU: "零作用——DiT 无 UNet skip 结构",
	FreeU_V2: "零作用——同上",
});

/**
 * 局部重绘的默认区域：**按画面百分比**给，不是像素。
 *
 * 这些值只对**全身竖图**成立。半身、坐姿、举手过头、趴姿都会框偏 —— 框偏不会崩，
 * 只是那块被无意义地重画一遍。要按姿态定位得接检测器（hand_yolov8s 等），那是另一个阶段。
 *
 * 调用方可以用 `o.detail.regions` 整体覆盖，形如：
 *   { hands: [{ x:0.18, y:0.52, w:0.30, h:0.30, square:true }, ...], feet: [...] }
 * `square: true` 表示按短边取正方形（手部用），false 表示直接用 w/h（脚部用）。
 */
const REGION_DEFAULTS = Object.freeze({
	hands: Object.freeze([
		Object.freeze({ key: "handL", x: 0.20, y: 0.58, w: 0.36, h: 0.28, square: true }),
		Object.freeze({ key: "handR", x: 0.80, y: 0.58, w: 0.36, h: 0.28, square: true }),
	]),
	feet: Object.freeze([
		Object.freeze({ key: "feet", x: 0.20, y: 0.98, w: 0.60, h: 0.22, square: false }),
	]),
});

// === VAE 解码档位（2026-11-28）===
// 出图时 U-Net 采样会把显存吃到接近上限，VAE 解码是最后一步、也是最容易 OOM 的一步。
// 侧车 runtime_monitor 按当前可用显存给出档位，buildGraph 据此换解码节点：
//   full      整段 GPU 解码，最快
//   tiled     VAEDecodeTiled，分块解码，省一半左右解码显存，慢 20-40%
//   emergency DSHVAEDecodeCPU（插件自带自定义节点），整段甩给 CPU，慢但一定出得来
// 没传档位时一律按 full 处理 —— 老调用方和测试不需要改就能跑。
const VAE_TIER_VALUES = ["full", "tiled", "emergency"];

function vaeDecodeNode(samples, vae, tier, tileSize) {
	const mode = VAE_TIER_VALUES.indexOf(tier) >= 0 ? tier : "full";
	if (mode === "tiled") {
		// temporal_size / temporal_overlap 是 VAEDecodeTiled 的 required 参数（图像 VAE 不用，但必须给）
		return { class_type: "VAEDecodeTiled", inputs: { samples: samples, vae: vae, tile_size: tileSize || 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 } };
	}
	if (mode === "emergency") {
		// tile_size 留 0 = 整段 CPU 解码；CPU 内存吃紧时再传 512 分块
		return { class_type: "DSHVAEDecodeCPU", inputs: { samples: samples, vae: vae, tile_size: 0, overlap: 64 } };
	}
	return { class_type: "VAEDecode", inputs: { samples: samples, vae: vae } };
}

function buildGraph(o) {
	const g = {};
	// UNet 链：底模是单文件 DiT（UNETLoader 读 diffusion_models），文本编码器外挂。
	// 判据是「这个编码器类型是否属于 UNet 族」（UNET_CLIP_TYPES），不是只认 qwen_image ——
	// MOSS-Image 也是这一族（moss_image_* DiT + Qwen3.5-9B TE + FLUX.2 VAE）。
	const animaUNet = isUnetClipType(o.clipType);
	if (animaUNet) {
		g["1"] = { class_type: "UNETLoader", inputs: { unet_name: o.unet || o.ckpt || MODEL_DEFAULTS.unet, weight_dtype: "default" } };
		// type 必须跟着面板选的那个走：qwen_image 与 moss_image 的 TE 实现不同，
		// 写死会让 CLIPLoader 用错编码器（MOSS 会被当成 Qwen-Image，回 400 或出噪声）。
		g["2"] = { class_type: "CLIPLoader", inputs: { clip_name: o.clip, type: o.clipType || "qwen_image" } };
	} else {
		g["1"] = { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: o.ckpt } };
		// checkpoint 自带 CLIP，直接取 ["1",1]。原来这里无条件另建 CLIPLoader，
		// 等于要求 SDXL/SD1.5 也必须外挂一个独立编码器文件——本机 text_encoders 里只有 qwen 编码器，
		// 于是选任何 SDXL 底模都凑不出可用的 clip。只有用户显式给了 clip 文件时才另建。
		if (o.clip) g["2"] = { class_type: "CLIPLoader", inputs: { clip_name: o.clip, type: o.clipType || "stable_diffusion" } };
	}
	// VAE 同理：没指定外部 VAE 就用 checkpoint 内置的 ["1",2]。
	// Anima 分支底模是 UNETLoader（只有一个 MODEL 输出），没有内置 CLIP/VAE 可取，
	// 所以这两样必须显式给出——缺了就直接报清楚，别让 ComfyUI 回一个看不懂的 400。
	let vaeSrc = animaUNet ? null : ["1", 2];
	if (o.vae) { g["3"] = { class_type: "VAELoader", inputs: { vae_name: o.vae } }; vaeSrc = ["3", 0]; }
	if (!vaeSrc) throw new Error("当前底模需要外部 VAE，请在「VAE」里选一个");
	if (animaUNet && !o.clip) throw new Error("当前底模需要外部文本编码器（" + (o.clipType || "qwen") + "），请在「文本编码器」里选一个");
	let modelSrc = ["1", 0], clipSrc = g["2"] ? ["2", 0] : ["1", 1];
	/**
	 * LoRA 链。每项 { name, model, clip, mode }。
	 *
	 * `mode` 两种：
	 *   "standard"（默认）→ LoraLoader，同时改 model 与 clip
	 *   "model_only"      → LoraLoaderModelOnly，只改 model，clip 保持上一个的状态
	 *
	 * 为什么要 model_only：画风 LoRA 的触发词往往已经在提示词里写死了，再让它去改 CLIP
	 * 会把文本编码往它训练时的语料分布上拉，等于给提示词加了一层看不见的偏置。
	 * 角色 LoRA 需要改 CLIP（触发词要靠它挂上），画风件通常不需要。
	 *
	 * 坑：model_only 之后 clipSrc 仍指向上一个 standard 节点的输出。如果整条链一支
	 * standard 都没有，clipSrc 就一直是 ["1"/"2", …] —— 这是对的，不是 bug。
	 *
	 * 两种写法都认：
	 *   { mode: "model_only" }  脚本 / 手写 JSON
	 *   { modelOnly: true }     预览版存档里的预留字段（app-preview.js:1455 在读它，但没有赋值点）
	 * 界面上 selLoras 目前两个都不产出，所以这只是兼容读 —— 真正的开关还没接进 UI。
 */
	(o.loras || []).forEach((L, i) => {
		if (!L || !L.name) return; // 空行跳过，别生成一个 lora_name="" 的坏节点
		const id = String(10 + i);
		if (String(L.mode || "") === "model_only" || L.modelOnly === true) {
			g[id] = {
				class_type: "LoraLoaderModelOnly",
				inputs: { model: modelSrc, lora_name: L.name, strength_model: L.model },
			};
			modelSrc = [id, 0];
			return;
		}
		g[id] = {
			class_type: "LoraLoader",
			inputs: { model: modelSrc, clip: clipSrc, lora_name: L.name, strength_model: L.model, strength_clip: L.clip },
		};
		modelSrc = [id, 0]; clipSrc = [id, 1];
	});
	/**
	 * 提示词编码。
	 *
	 * 不分段（默认）：一个 CLIPTextEncode，跟原来一样。
	 * 分段（o.splitEncoding）：按空行切开，每段独立编码再用 ConditioningCombine 串起来。
	 *
	 * 为什么值得分段：超预算时 ComfyUI **静默截断**，单节点塞整条会把后半截全吃掉
	 * （`COMPOSITION:` 段一没了构图就全乱）；分段之后截断只影响最后一段。
	 * 六段式预设本来就是按 `\n\n` 写的，天然适配。
	 *
	 * 节点号：正段 41..48 / 负段 51..58，combine 正 61..67 / 负 71..77。
	 * 段数上限 8 —— 再多就把剩下的并进最后一段，别把节点号挤到 LoRA 的 10+n 上。
	 */
	const splitSegments = (text) => String(text || "")
		.split(/\n\s*\n/)
		.map((s) => s.trim())
		.filter(Boolean);
	const encodeCond = (text, base) => {
		const segs = o.splitEncoding ? splitSegments(text) : [];
		if (segs.length < 2) {
			g[base] = { class_type: "CLIPTextEncode", inputs: { text: text, clip: clipSrc } };
			// 节点 id 必须是字符串：ComfyUI 的 [node_id, output_index] 里 node_id 按字符串查表，
			// 传数字 4 会被当成无效引用（这里 base 是数字，必须 String 一次）
			return [String(base), 0];
		}
		const MAXSEG = 8;
		const list = segs.length > MAXSEG
			? segs.slice(0, MAXSEG - 1).concat([segs.slice(MAXSEG - 1).join("\n\n")])
			: segs;
		const cbase = base === 4 ? 41 : 51;
		const kbase = base === 4 ? 61 : 71;
		let acc = null;
		list.forEach((s, i) => {
			const id = String(cbase + i);
			g[id] = { class_type: "CLIPTextEncode", inputs: { text: s, clip: clipSrc } };
			if (!acc) { acc = [id, 0]; return; }
			const kid = String(kbase + i - 1);
			g[kid] = { class_type: "ConditioningCombine", inputs: { conditioning_1: acc, conditioning_2: [id, 0] } };
			acc = [kid, 0];
		});
		return acc;
	};
	const posSrc = encodeCond(o.pos, 4);
	const negSrc = encodeCond(o.neg, 5);
	/**
	 * 分区提示词：把额外条件按**画面百分比**裁到局部，再并回正向。
	 *
	 * 解决的问题：一条全图提示词里塞「裙长到膝、腿占身高 48%、手在身侧」这种空间要求，
	 * 各条会互相拉扯 —— 模型只能取一个折中。分区之后每条约束只在自己那块生效。
	 *
	 * 输入 `o.areaCond`：`[{ text, x, y, w, h, strength }]`，除 text 外全是 0~1 的小数。
	 * 节点号 90–97（每区 2 个：CLIPTextEncode + ConditioningSetAreaPercentage），
	 * combine 用 80–83 —— 和分段编码的 41–48 / 51–58 / 61–67 / 71–77 完全不重叠。
	 *
	 * 上限 4 个区：再多节点号会挤到 100，且实测 4 条以上权重互相抵消得厉害。
	 *
	 * ⚠️ **DiT 底座（Anima / Qwen-Image / MOSS）上这个节点会崩**，所以下面判了 animaUNet。
	 *    实测（2026-11-28，同一份图结构只换底模）：
	 *      SDXL  sd_xl_base_1.0  832×1216 / 8 步        → 18.1 秒出图 ✅
	 *      Anima UNETLoader + qwen_3_06b_base            → IndexError: tuple index out of range ❌
	 *        at comfy/samplers.py:776 in resolve_areas_and_cond_masks_multidim
	 *          area += (round(a[d + a_len] * dims[d]),)
	 *    原因是这个函数拿 `noise.shape[2:]` 当维度表逐维解包 area，DiT 的 latent 在采样器里
	 *    走另一条形状路径，维度数与 area 元组长度对不上。
	 *    **不是节点拼错** —— 同一套 90/91/80 号节点在 SDXL 上原样跑通。
	 *    所以 DiT 底座上静默跳过分区（正向直接吃原始条件），不摆假动作。
	 */
	let posFinal = posSrc;
	if (!animaUNet && Array.isArray(o.areaCond) && o.areaCond.length) {
		const _cl = (v, lo, hi, dflt) => {
			const n = Number(v);
			return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
		};
		let acc = posSrc, used = 0;
		o.areaCond.slice(0, 4).forEach((a) => {
			if (!a || !String(a.text || "").trim()) return; // 空行跳过，别生成空编码
			const n = 90 + used * 2;
			g[String(n)] = { class_type: "CLIPTextEncode", inputs: { text: String(a.text), clip: clipSrc } };
			g[String(n + 1)] = {
				class_type: "ConditioningSetAreaPercentage",
				inputs: {
					conditioning: [String(n), 0],
					width: _cl(a.w, 0.05, 1, 1), height: _cl(a.h, 0.05, 1, 1),
					x: _cl(a.x, 0, 1, 0), y: _cl(a.y, 0, 1, 0),
					strength: _cl(a.strength, 0, 10, 1),
				},
			};
			g[String(80 + used)] = {
				class_type: "ConditioningCombine",
				inputs: { conditioning_1: acc, conditioning_2: [String(n + 1), 0] },
			};
			acc = [String(80 + used), 0];
			used++;
		});
		posFinal = acc;
	}
	/**
	 * 主 latent：空 latent（文生图），或从一张图编码（图生图）。
	 *
	 * 图生图这条支路是补能力缺口 —— 原来 denoise 写死 1.0，整条链只有 txt2img，
	 * 改图 / 局部重绘 / 风格迁移都没法做。
	 * LoadImage 读的是 ComfyUI 的 input 目录；面板侧车 /comfy/upload 会把本地图 staging 进去。
	 */
	let latentSrc = null, mainDenoise = 1.0;
	if (o.initImage && o.initImage.image) {
		g["36"] = { class_type: "LoadImage", inputs: { image: o.initImage.image } };
		g["37"] = { class_type: "VAEEncode", inputs: { pixels: ["36", 0], vae: vaeSrc } };
		latentSrc = ["37", 0];
		mainDenoise = Math.min(1, Math.max(0.01, Number(o.initImage.denoise) || 0.6));
	} else {
		g["6"] = { class_type: latentNodeFor(o.clipType, o.latent), inputs: { width: o.w, height: o.h, batch_size: 1 } };
		latentSrc = ["6", 0];
	}
	// 身份控制：ComfyUI 原生 ModelPatchLoader + AnimaLLLiteApply（控制图与权重已由 sidecar staging 到它能读的目录）
	let modelForSampler = modelSrc;
	if (o.lllite && o.lllite.image && o.lllite.patch) {
		g["20"] = { class_type: "LoadImage", inputs: { image: o.lllite.image } };
		g["21"] = { class_type: "ModelPatchLoader", inputs: { name: o.lllite.patch } };
		g["22"] = {
			class_type: "AnimaLLLiteApply",
			inputs: {
				model: modelSrc, model_patch: ["21", 0], image: ["20", 0],
				strength: Number(o.lllite.strength) || 1.0, start_percent: 0.0, end_percent: 1.0,
			},
		};
		modelForSampler = ["22", 0];
	}
	g["7"] = {
		class_type: "KSampler",
		inputs: {
			model: modelForSampler, positive: posFinal, negative: negSrc, latent_image: latentSrc,
			seed: o.seed, steps: o.steps, cfg: o.cfg,
			sampler_name: o.sampler, scheduler: o.scheduler, denoise: mainDenoise,
		},
	};
	g["8"] = vaeDecodeNode(["7", 0], vaeSrc, o.vaeTier, o.vaeTile);
	// ↑ 主采样解码。注意：开了二次采样时这一支**仍然要建** ——
	//   #33 只吃 latent（["7",0]），不需要像素；但 #8 留着会被判悬空节点，
	//   ComfyUI 照样执行一次完整 decode（1024×1408 大约多花 3~5 秒），纯浪费。
	//   所以下面 hires 分支里会把 #8 摘掉，由 #35 承担解码。

	/**
	 * 生成后放大。
	 *
	 * ⚠️ 为什么不直接生成高分辨率：模型在约 1 MP 上训练，直接出 8.29 MP（4K）	 *    属分布外崩坏。实测 3840x2160 花 19 分 34 秒、出 4 个脑袋；
	 *    而 960x544 出图 + 4x 放大只要 39~54 秒，解剖正确。
	 *
	 * ⚠️ 节点号用 30/31/32 —— 20/21/22 已被 LLLite 占用（LoadImage /
	 *    ModelPatchLoader / AnimaLLLiteApply），撞号会让工作流直接坏。
	 *
	 * 放大后**只保存最终图**（SaveImage 接在放大之后），
	 * 这样任务轮询拿到的是成品，不会误拿底图。
	 */
	let finalSrc = ["8", 0];
	/**
	 * 二次采样（hires fix）。
	 *
	 * 和下面那个 ESRGAN 放大的区别：ESRGAN 是**插值**，细节是猜的；
	 * 这里是 latent 放大后**再采一遍**，纹理（皮肤、发丝、织物）是重新生成的。
	 * 代价是慢一倍左右，收益比换采样器大得多。
	 *
	 * 三条硬约束：
	 *   1) 必须接同一条 model 链（modelForSampler），换链 = 画风断层
	 *   2) positive/negative 用同一组条件，否则构图会漂
	 *   3) denoise 高了改构图、低了没效果，0.35~0.55 是可用区间，默认 0.45
	 * 步数砍半：二次采样从 mid-noise 起步，不需要跑满。
	 * 节点号 33/34/35 避开 LLLite(20-22) 与放大(30-32)。
	 */
	if (o.hires && o.hires.enabled) {
		const hs = Math.min(2.5, Math.max(1.05, Number(o.hires.scale) || 1.5));
		g["33"] = {
			class_type: "LatentUpscaleBy",
			inputs: { samples: ["7", 0], upscale_method: "nearest-exact", scale_by: hs },
		};
		g["34"] = {
			class_type: "KSampler",
			inputs: {
				model: modelForSampler, positive: posFinal, negative: negSrc, latent_image: ["33", 0],
				seed: o.seed,
				steps: Math.max(6, Math.round(Number(o.steps) * 0.5)),
				cfg: o.cfg, sampler_name: o.sampler, scheduler: o.scheduler,
				denoise: Math.min(0.9, Math.max(0.05, Number(o.hires.denoise) || 0.45)),
			},
		};
		g["35"] = vaeDecodeNode(["34", 0], vaeSrc, o.vaeTier, o.vaeTile);
		finalSrc = ["35", 0];
		// 摘掉 #8：二次采样后它没人引用，留着就是一次白跑的整幅 decode
		delete g["8"];
	}
	/**
	 * 【实验性】手 / 脚局部重绘。
	 *
	 * 位置：二次采样之后、超分之前 —— 先别放大，放大模型不在时这条路也能跑。
	 * 做法：按画面比例框出目标区域 → 裁切 → 放大到引导尺寸 → 只对这块 latent 重采 →
	 *       缩回原尺寸 → 用羽化矩形蒙版贴回。**全程只用 ComfyUI 内置节点**，
	 *       不依赖 Impact Pack / 检测器 / 任何外部权重。
	 *
	 * 已知局限（这就是它标"实验性"的原因）：
	 *   区域是**按比例猜的**，不是检测出来的。全身竖图默认值可用；
	 *   半身、坐姿、举手过头、趴姿会框偏。框偏不会崩，只是那块被无意义地重画一遍。
	 *   真要按姿态自动定位，得接 YOLO 检测器（hand_yolov8s 等），那是第二阶段。
	 *
	 * 节点号 200 起，每区域 9 个：Crop / ScaleBy(上) / VAEEncode / KSampler /
	 *   VAEDecode / ImageScale(回原尺寸) / SolidMask / FeatherMask / CompositeMasked。
	 *
	 * ⚠️ 号段别改回 40+：分段编码占 41–48（正段）、51–58（负段）、
	 *    61–67 / 71–77（ConditioningCombine）。40+ 会静默覆盖那些节点，
	 *    表现是「开了分段编码之后局部重绘消失」或「提示词后半段丢了」。
	 *
	 * 三处刻意选择（每处都对应一次实测或一条已有结论）：
	 *   1) model 用 modelSrc（LoRA 链末端），**不接** AnimaLLLiteApply 之后的 modelForSampler。
	 *      控制图是全身构图，套在手上/脚上的裁切里毫无对应关系，会以浅灰描边渗进画面
	 *      （与 §14「乘数别拉高」同一个机制）；顺带省一次 patch 应用。
	 *   2) 步数取主链 45%（8–16）：denoise ≤0.5 的局部重采不需要跑满，多出来的步数只改细节噪点。
	 *   3) 种子沿用主种子：同一张图重复跑，重绘结果一样，才能做 A/B。
	 */
	let detailSrc = finalSrc;
	/**
	 * 检测器分支（Impact Pack + Subpack）：用 YOLO 真检测替代按比例猜。
	 *
	 * `o.detail.detector` 取值：
	 *   "off"（默认）  → 走下面按比例猜的老路，零外部依赖
	 *   "hand"        → bbox/hand_yolov8s.pt
	 *   "face"        → bbox/face_yolov8m.pt
	 *   其它字符串     → 当作模型名直接用
	 *
	 * 节点号 300 起（避开猜坐标的 200+、放大 30–32、LLLite 20–22、分段 41–77）：
	 *   300 UltralyticsDetectorProvider  出 BBOX_DETECTOR
	 *   301 BboxDetectorSEGS             出 SEGS（带 bbox 与 crop_region）
	 *   302 DetailerForEach              对每个 SEGS 单独重采并贴回
	 *   310 ImageScale(放大 detectScale 倍)    ← 只在 detectScale > 1 时建
	 *   311 ImageScale(缩回原尺寸)             ← 同上
	 *
	 * 为什么值得：猜坐标在全身竖图上勉强能用，半身/坐姿/举手过头/趴姿会框偏 ——
	 * 框偏不崩，只是那块被无意义地重画，表现为「手上多出一只手指」或「裙子被糊了一片」。
	 * 检测器按实际 bbox 走，crop_factor 3.0 留出上下文，dilation 让边缘过渡不硬。
	 *
	 * ⚠️ 实测：检测前必须放大，否则召回只有一半。同一张 896×1152 全身图（双手都露在画面里）：
	 *     原尺寸 threshold .5  drop 10 → 1 只（SEGSPreview 只出一张）
	 *     2x     threshold .35 drop 10 → 1 只
	 *     2x     threshold .15 drop 1  → 2 只 ← 全召回
	 *   原因：896 宽下整只手只有约 30×60 px，小于 yolov8s 在该尺度上的可辨尺寸；
	 *   放大到 1792 后手是 60×120，才进得来。drop_size 也得跟着降 ——
	 *   它是绝对像素阈值，10 px 在 1792 宽里会直接把小检测框滤掉。
	 *   代价：detectScale=2 时 DetailerForEach 吃的是放大图，重采样时间约 4x。
	 *   → 要快就 `detector:"hand", detectScale:1, threshold:0.5`，接受只修一只手。
	 *
	 * ⚠️ 放大后 SEGS 的 bbox 坐标是**放大图坐标系**，所以 DetailerForEach 的 image 也必须是
	 *   放大图，最后再缩回去。混用原图会整体错位（框在手上，画的却是胸口）。
	 *
	 * 与猜坐标分支的关系：**互斥**。给了 detector 就不跑猜坐标 —— 两套都跑等于同一块区域
	 * 被重画两遍，第二遍吃的是已经重画过的像素，画质会劣化而不是提升。
	 */
	const _det = String((o.detail && o.detail.detector) || "off");
	const _useDetector = !!o.detail && _det !== "off" && _det !== "";
	if (_useDetector) {
		/*
		 * 要跑几个检测器、分别是什么模型。
		 * "hands"/"both" → 手；"face"/"both" → 脸；其它非空串 → 当作模型名透传（1 个）。
		 * 多个检测器时各自出一条 SEGS，再用 ImpactSEGSConcat 合并。
		 * 合并要求两条 SEGS 的 image shape 一致 —— 这里都吃同一个 _detImg，天然满足。
		 */
		const _dnames = [];
		// "hand" 是单数老写法，早期界面/存档用过，必须继续认；判等时先归一
		if (_det === "hands" || _det === "hand" || _det === "both") _dnames.push("bbox/hand_yolov8s.pt");
		if (_det === "face" || _det === "both") _dnames.push("bbox/face_yolov8m.pt");
		if (!_dnames.length) _dnames.push(_det);
		const _g = Math.min(1024, Math.max(256, Math.round(Number(o.detail.guide) || 768)));
		const _mx = Math.min(2048, Math.max(_g, Math.round(Number(o.detail.maxSize) || 1024)));
		// 检测分辨率倍数：默认 2（实测唯一能两只手全召回的配置），1 表示不放大
		const _ds = Math.min(3, Math.max(1, Number(o.detail.detectScale) || 2));
		// detailSrc 是 finalSrc 的产物，尺寸 = 主图 × hires 倍数（若开了放大）
		const _hsF = (o.hires && o.hires.enabled) ? Math.min(2.5, Math.max(1.05, Number(o.hires.scale) || 1.5)) : 1;
		const _dw = Math.round(o.w * _hsF), _dh = Math.round(o.h * _hsF);
		let _detImg = detailSrc;
		if (_ds > 1) {
			g["310"] = { class_type: "ImageScale", inputs: { image: detailSrc, upscale_method: "lanczos", width: _dw * _ds, height: _dh * _ds, crop: "disabled" } };
			_detImg = ["310", 0];
		}
		/*
		 * 每个检测器一对节点：provider 出 BBOX_DETECTOR，BboxDetectorSEGS 出 SEGS。
		 * 号段保持兼容 —— 第一个永远是 300/301（老存档、老测试都依赖这个），
		 * 第二个起 303/304；合并节点用 305。
		 */
		const _segsRefs = [];
		let _dnShared = NaN;
		_dnames.forEach((_dn, _i) => {
			const _p = _i === 0 ? 300 : 303;
			const _s = _i === 0 ? 301 : 304;
			// 脸和手的默认留白不一样 —— 实测踩出来的：
			//   手用 3.0 是对的，手小、需要手臂和身体做上下文，不然接缝处会画出一截断肢；
			//   脸用 3.0 会把整个头+肩都框进来，等于把"头"当一张图重画一遍，denoise 0.42 下
			//   出来就是整体糊掉（实测 both 模式脸明显比 baseline 软）。脸本身已经是矩形，
			//   1.5 倍留白足够覆盖发际线和下巴，重画范围小一半。
			const _isFace = /face/i.test(_dn);
			const _cropDflt = _isFace ? 1.5 : 3.0;
			// 脸的 denoise 也压低：0.42 属于"半改"，对五官这种高频结构最容易变糊
			const _dnDflt = _isFace ? 0.32 : 0.42;
			g[String(_p)] = { class_type: "UltralyticsDetectorProvider", inputs: { model_name: _dn } };
			g[String(_s)] = {
				class_type: "BboxDetectorSEGS",
				inputs: {
					bbox_detector: [String(_p), 0], image: _detImg,
					// 默认值就是实测最优：0.15 / drop 1 —— 见上方「检测前必须放大」那段
					threshold: Math.min(1, Math.max(0.05, Number(o.detail.threshold) || 0.15)),
					dilation: Math.min(64, Math.max(0, Math.round(Number(o.detail.dilation) || 20))),
					crop_factor: Math.min(10, Math.max(1, Number(o.detail.cropFactor) || _cropDflt)),
					drop_size: Math.max(1, Math.round(Number(o.detail.dropSize) || 1)),
					labels: "all",
				},
			};
			// DetailerForEach 是共用的一个（吃 concat 后的 SEGS），denoise 只能取一个值。
			// 混合模式下按"取小"处理：手的 0.42 降到 0.32 只是修得保守一点，脸被 0.42 打糊是不可逆的。
			if (_i === 0 || _dnDflt < _dnShared) _dnShared = _dnDflt;
			_segsRefs.push([String(_s), 0]);
		});
		// 多个检测器：合并成一条 SEGS 再交给 DetailerForEach。
		// ImpactSEGSConcat 的 doit(**kwargs) 遍历任意多个 segsN，且要求各条 image shape 相同 ——
		// 这里全部吃 _detImg，天然一致；不一致时 Impact 会打 log 并**静默丢掉**那条，不报错。
		let _segsSrc = _segsRefs[0];
		if (_segsRefs.length > 1) {
			const _concatInputs = {};
			_segsRefs.forEach((_r, _i) => { _concatInputs["segs" + (_i + 1)] = _r; });
			g["305"] = { class_type: "ImpactSEGSConcat", inputs: _concatInputs };
			_segsSrc = ["305", 0];
		}
		g["302"] = {
			class_type: "DetailerForEach",
			inputs: {
				image: _detImg, segs: _segsSrc,
				// model 用 modelSrc（LoRA 链末端），与猜坐标分支同理：不接 LLLite 之后的 modelForSampler
				model: modelSrc, clip: clipSrc, vae: vaeSrc,
				guide_size: _g, guide_size_for: true, max_size: _mx,
				seed: o.seed,
				steps: Math.max(6, Math.min(24, Math.round(Number(o.steps) * 0.45))),
				cfg: o.cfg, sampler_name: o.sampler, scheduler: o.scheduler,
				positive: posFinal, negative: negSrc,
				denoise: Math.min(0.85, Math.max(0.1, Number(o.detail.denoise) || (isFinite(_dnShared) ? _dnShared : 0.42))),
				feather: Math.min(64, Math.max(0, Math.round(Number(o.detail.feather) || 5))),
				noise_mask: true, force_inpaint: true,
				// 这两个在 Impact 里标为 required 但默认为空/1：
				//   wildcard —— 通配符替换，空串 = 用原 positive
				//   cycle    —— 撞到 mask 边界时的重试轮数，1 足够
				wildcard: "", cycle: 1,
			},
		};
		finalSrc = ["302", 0];
		if (_ds > 1) {
			g["311"] = { class_type: "ImageScale", inputs: { image: ["302", 0], upscale_method: "lanczos", width: _dw, height: _dh, crop: "disabled" } };
			finalSrc = ["311", 0];
		}
	}
	if (!_useDetector && o.detail && o.detail.mode && o.detail.mode !== "off") {
		const _dm = String(o.detail.mode);
		const _wantHands = _dm === "hands" || _dm === "both";
		const _wantFeet = _dm === "feet" || _dm === "both";
		const _hsF = (o.hires && o.hires.enabled) ? Math.min(2.5, Math.max(1.05, Number(o.hires.scale) || 1.5)) : 1;
		const _DW = Math.max(128, Math.round(Number(o.w) * _hsF));
		const _DH = Math.max(128, Math.round(Number(o.h) * _hsF));
		const _den = Math.min(0.85, Math.max(0.1, Number(o.detail.denoise) || 0.42));
		const _guide = Math.min(1024, Math.max(320, Math.round(Number(o.detail.guide) || 768)));
		// 区域来源：o.detail.regions 优先，没有就用 REGION_DEFAULTS。
		// 写死比例只在全身竖图上成立，半身/坐姿/举手过头/趴姿都会框偏 —— 所以给调用方留覆盖口。
		const _reg = (o.detail.regions && typeof o.detail.regions === "object") ? o.detail.regions : REGION_DEFAULTS;
		const _boxes = [];
		const _push = (list) => {
			for (const r of (list || [])) {
				if (!r) continue;
				// square: 按短边取正方形（手部）；否则直接用 w/h（脚部）
				const ww = r.square
					? Math.round(Math.min(_DW * (Number(r.w) || 0.36), _DH * (Number(r.h) || 0.28)))
					: Math.round(_DW * (Number(r.w) || 0.6));
				const hh = r.square ? ww : Math.round(_DH * (Number(r.h) || 0.22));
				_boxes.push({
					key: String(r.key || ("r" + _boxes.length)),
					x: Math.round(_DW * (Number(r.x) || 0)) - (r.square ? Math.round(ww / 2) : 0),
					y: Math.round(_DH * (Number(r.y) || 0)) - (r.square ? Math.round(hh / 2) : 0),
					w: ww, h: hh,
				});
			}
		};
		if (_wantHands) _push(_reg.hands);
		if (_wantFeet) _push(_reg.feet);
		_boxes.forEach(function (b, i) {
			const cx = Math.max(0, Math.min(Math.max(0, _DW - b.w), b.x));
			const cy = Math.max(0, Math.min(Math.max(0, _DH - b.h), b.y));
			const cw = Math.min(b.w, _DW - cx), ch = Math.min(b.h, _DH - cy);
			if (cw < 32 || ch < 32) return;
			const n = 200 + i * 9;
			const k = Math.max(1, Math.min(4, _guide / Math.min(cw, ch)));
			const fw = Math.round(cw * 0.12), fh = Math.round(ch * 0.12);
			g[String(n)] = { class_type: "ImageCrop", inputs: { image: detailSrc, width: cw, height: ch, x: cx, y: cy } };
			g[String(n + 1)] = { class_type: "ImageScaleBy", inputs: { image: [String(n), 0], upscale_method: "lanczos", scale_by: k } };
			g[String(n + 2)] = { class_type: "VAEEncode", inputs: { pixels: [String(n + 1), 0], vae: vaeSrc } };
			g[String(n + 3)] = {
				class_type: "KSampler",
				inputs: {
					model: modelSrc, positive: posFinal, negative: negSrc, latent_image: [String(n + 2), 0],
					seed: o.seed,
					steps: Math.max(8, Math.min(16, Math.round(Number(o.steps) * 0.45))),
					cfg: o.cfg, sampler_name: o.sampler, scheduler: o.scheduler,
					denoise: _den,
				},
			};
			g[String(n + 4)] = vaeDecodeNode([String(n + 3), 0], vaeSrc, o.vaeTier, o.vaeTile);
			g[String(n + 5)] = { class_type: "ImageScale", inputs: { image: [String(n + 4), 0], upscale_method: "lanczos", width: cw, height: ch, crop: "disabled" } };
			g[String(n + 6)] = { class_type: "SolidMask", inputs: { value: 1, width: cw, height: ch } };
			g[String(n + 7)] = { class_type: "FeatherMask", inputs: { mask: [String(n + 6), 0], left: fw, top: fh, right: fw, bottom: fh } };
			g[String(n + 8)] = { class_type: "ImageCompositeMasked", inputs: { destination: detailSrc, source: [String(n + 5), 0], x: cx, y: cy, resize_source: false, mask: [String(n + 7), 0] } };
			detailSrc = [String(n + 8), 0];
		});
		if (detailSrc !== finalSrc) finalSrc = detailSrc;
	}
	if (o.upscale && o.upscaleModel) {
		g["30"] = { class_type: "UpscaleModelLoader", inputs: { model_name: o.upscaleModel } };
		g["31"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["30", 0], image: finalSrc } };
		finalSrc = ["31", 0];
		// 放大模型是固定的 4x；要 2x/3x 就再等比缩回去
		const f = Number(o.upscaleFactor) || 4;
		if (f !== 4) {
			g["32"] = {
				class_type: "ImageScaleBy",
				inputs: { image: ["31", 0], upscale_method: "lanczos", scale_by: f / 4 },
			};
			finalSrc = ["32", 0];
		}
	}
	g["9"] = { class_type: "SaveImage", inputs: { images: finalSrc, filename_prefix: o.prefix || "dsh_comfy" } };
	return g;
}

function effectiveClipType(modelName, clipType, unetNames) {
	const names = unetNames || [];
	const isUnet = names.indexOf(String(modelName)) >= 0;
	if (isUnet) {
		// 名字确实在 diffusion_models（UNETLoader.unet_name）里 → 必须走 UNETLoader。
		// 2026-11-28 修：原来 clipType 不等于 qwen_image 时原样返回，于是
		// 「底模选 anima-aesthetic」+「clipType 停在 sd15/sdxl」会退回
		// CheckpointLoaderSimple，把一个 3.9 GB 的 DiT 名字当 ckpt_name 提交，
		// ComfyUI 回 400: ckpt_name not in [...]。clipType 已是 UNet 族就照用，
		// 否则落到 qwen_image（本机 diffusion_models 的默认编码器）。
		return isUnetClipType(clipType) ? clipType : "qwen_image";
	}
	if (String(clipType) !== "qwen_image") return clipType;
	return "stable_diffusion";
}

export { promptBudgetOf, longestPromptOf, parseJsonField, loraGroupsOf, comboOptions, looksLikeUpscaler, buildGraph, effectiveClipType, DIT_INCOMPATIBLE, REGION_DEFAULTS };
