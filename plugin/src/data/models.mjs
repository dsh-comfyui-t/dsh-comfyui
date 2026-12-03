/**
 * models.mjs —— 模型链默认值、UNet 族的 clip 类型与 latent 节点选择。
 * P3b 从 app.js 切出：纯数据 + 纯函数，出图逻辑和 UI 都靠它。
 */

const MODEL_DEFAULTS = {
	clip: "qwen_3_06b_base.safetensors",
	clipType: "qwen_image",
	vae: "qwen_image_vae.safetensors",
	unet: "anima-aesthetic-v1.1.safetensors",
	loras: [],
};

const UNET_LATENT_NODE = {
	qwen_image: "EmptyLatentImage",
	moss_image: "EmptyFlux2LatentImage",
};

function latentNodeFor(clipType, override) {
	if (override) return String(override);
	return UNET_LATENT_NODE[String(clipType || "")] || "EmptyLatentImage";
}

const UNET_CLIP_TYPES = ["qwen_image", "moss_image"];

function isUnetClipType(t) {
	return UNET_CLIP_TYPES.indexOf(String(t || "")) >= 0;
}

export { MODEL_DEFAULTS, UNET_LATENT_NODE, latentNodeFor, UNET_CLIP_TYPES, isUnetClipType };
