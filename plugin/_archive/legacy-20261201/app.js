/**
 * DSH × Comfy Cards Next —— 界面主体（legacy 闭包的一部分）
 *
 * 本文件不能单独运行：它和其它 lib/*.js 一起被当作 `@legacy` 闭包拼进 client.js。
 * 构建：
 *     node tools/build.mjs            （在包根 plugin/ 下执行）
 *     node tools/build.mjs --check    （只比对是否同步）
 *
 * 依赖（由 tools/legacy.json 的 imports 注入，来自 src/ 的各模块）：
 *     词库 LIB / 预设 SEED_PRESETS / 存档 USER / 请求 jget,jpost / 样式 S / 出图 buildGraph …
 */

/* 2026-11-28 C 档：React 与 h 已抽到 src/ui/react.mjs，由 tools/legacy.json 的 imports 注入到本作用域。
   原位置是 const React = require("react"); const h = React.createElement;
   抽出的目的是让其它模块能脱离本文件独立迁移，不要再写回来。 */
/* ================= 自检与崩溃取证（模块级） ================= */
let LAST_TAB_INFO = "";
let LAST_ERR = "";
let LAST_CRASH = "";
try { LAST_CRASH = localStorage.getItem("comfyui.lastCrash") || ""; } catch (e0) {}

function tabTextLen(n) {
	if (n === null || n === undefined || n === false) return 0;
	if (typeof n === "string" || typeof n === "number") return String(n).length;
	if (Array.isArray(n)) return n.reduce((a, x) => a + tabTextLen(x), 0);
	if (typeof n !== "object") return 0;
	return tabTextLen(n.kids) + (n.props && typeof n.props.placeholder === "string" ? n.props.placeholder.length : 0);
}

function __noteCrash(where, err) {
	var msg = String((err && err.stack) || err || "?");
	if (msg.length > 300) msg = msg.slice(0, 300);
	LAST_CRASH = where + "：" + msg;
	try { localStorage.setItem("comfyui.lastCrash", LAST_CRASH); } catch (e1) {}
}


const __BoundaryBase = (React && React.Component) ? React.Component : (class { constructor(p) { this.props = p || {}; } render() { return this.props.children; } });

/** 单页边界：某个标签页崩了只显示一行红字 */
class TabBoundary extends __BoundaryBase {
	constructor(props) { super(props); this.state = { err: null }; }
	static getDerivedStateFromError(e) { return { err: e }; }
	componentDidCatch(e) { __noteCrash("TabBoundary", e); }
	render() {
		if (this.state && this.state.err) {
			var m = String((this.state.err && this.state.err.message) || this.state.err);
			return h("div", { style: Object.assign({}, S.bad, { minHeight: "120px" }) }, "这个页面崩了：" + m + "（把这句发给我）");
		}
		return this.props.children;
	}
}

/** 根边界：连 Console 自己崩了也只留字，不整页白 */
class RootBoundary extends __BoundaryBase {
	constructor(props) { super(props); this.state = { err: null }; }
	static getDerivedStateFromError(e) { return { err: e }; }
	componentDidCatch(e) { __noteCrash("RootBoundary", e); }
	render() {
		if (this.state && this.state.err) {
			var m = String((this.state.err && this.state.err.message) || this.state.err);
			return h("div", { style: { position: "fixed", inset: 0, zIndex: 2147483001, background: "var(--c-card)", color: "var(--c-bad)", font: "13px/1.6 system-ui", padding: "16px", overflow: "auto" } },
				"Comfy Cards Next 整体崩了：" + m + " —— 这行字请发给我（上次崩溃：" + LAST_CRASH + "）");
		}
		return this.props.children;
	}
}

/** 卡包档位的中文名：导出与导入共用同一套说法 */
const PACK_MODE_CN = { baked: "完整导出", hybrid: "快速导出", recipe: "配方导出" };

const RES_PRESETS = [
  ["竖 832×1216", 832, 1216],   // ⚠️ 这个尺寸会画成两个人，见 docs/生成经验.md #2
  ["竖 896×1152", 896, 1152],
  ["竖 1024×1408", 1024, 1408],
  ["竖 768×1344", 768, 1344],
  ["方 1024×1024", 1024, 1024],
  ["竖 1152×1344", 1152, 1344],
  ["横 1216×832", 1216, 832],
  ["横 1344×768", 1344, 768],
  ["横 1152×896", 1152, 896],
];

function ConsoleSafe(props) { return h(RootBoundary, null, h(Console, props)); }


/** 端口/地址可覆盖（换机器、改过 config.json 的 comfyPort / sidecarPort 时用）：
 *   1) window.__DSH_CUI__ = { comfyUrl, sidecarUrl }   —— 宿主注入优先
 *   2) localStorage "dsh-comfyui-console/ports" = {"comfy":"http://…","sidecar":"http://…"}
 *   3) 都没有就用本机默认 8188 / 8199
 */
/**
 * 侧车握手头（不是密钥）。作用：让侧车请求变成"非简单请求"，强制浏览器先发 CORS 预检；
 * 侧车 ACAO 只回显白名单 Origin，别的站点预检必败 → 恶意页面连请求都发不出去。
 * 详见 plugin/docs/生成经验.md #8。
 */

/** 侧车请求头。浏览器端只要 client 头 + 本机 Origin 就过闸，不发 token
 *  （见 _auth_ok 的注释）。dictionaryRequest 历史上一路调 instanceHeaders()，
 *  但那个函数在某次合并里丢了 —— 词库搜索/补全/迁移一调就是 ReferenceError。
 *  这里补回唯一定义，跟 CONSOLE_HEADERS 保持同一份真相。 */
/** 只给侧车加：jpost/jget 也被 ComfyUI 复用，无差别加会改动 ComfyUI 的请求语义 */

/** 模块级函数（写盘/存档/后台任务）也要能提示，Console 渲染时把 setMsg 挂进来 */
/** 生成页的「连接设置」按钮要打开 A 线那套弹窗：弹窗状态 setShowConn 在 PreviewConsole 里，
 *  跨组件拿不到，所以照 MSG_SINK 的样子开一个钩子。弹窗走 OverlayModal（portal 到 body），
 *  pvhost 被 display:none 收起来时也照样显示。 */
/** 生成页那块底模卡要复用 A 线模型库（选模型 → 详情面板 → 「使用」），
 *  但 openModelLibrary 是 PreviewConsole 的闭包，跨组件拿不到，开一个钩子：
 *  OPEN_MODEL_PICKER_SINK(kind, currentName) 打开弹窗；选完由 A 线反向回调 MODEL_PICKED_SINK(name)
 *  把名字写回生成页自己的 ckpt（两边是两套 state，靠 USER.last 只共享初值，必须显式回传）。 */
/** 0.7.130：清掉「当前挂着的角色卡插入状态」——lockCards（生图时按锁剔词的）+ INSERTED（卡片蓝框、
 *  再点解除）。历史页「套用此图生成设置」跨组件拿不到 Console 闭包里的 lockCards：
 *  套用了新提示词却留着上一张角色卡的禁词锁，出图时 stabilizePrompt 会拿旧锁把新词剔掉，
 *  表现就是「同样的提示词，换一张卡再出图构图就不对」。 */

/** 画布出图点击放大：Console 经此钩子打开 PreviewConsole 的 OutputInspector（2026-11-10） */
/** 自动适配的取证通道。
 *
 *  为什么不只用 MSG：setMsg 是 PreviewConsole 的 state，模型库弹窗关掉后它那条提示行
 *  不一定还挂在视口里，用户很容易「什么都看不到」。这里同时打控制台并留一份到
 *  localStorage，事后可以：
 *      localStorage.getItem('dsh-adapt-log')
 *  直接读出完整的判定轨迹，不用盯着界面猜。 */
/** 存档结构版本：字段改名/改语义时 +1，并在 STATE_MIGRATIONS 里补一条迁移。老数据一律保留。 */
/** 把 localStorage 老档升到 STATE_VERSION；返回 {state, from, migrated} */


/** 用户数据：自定义预设 + 自定义词条 + 上次用的参数 */
// USER / saveUser / lsRead / lsWrite / migrateState 已迁到 src/core/user.mjs。
// 那边不认识 UI 与词库落盘，所以在这里把两件副作用挂回去：
//   onWriteFail → 老 saveUser 里的「存档写不进去」提示
//   afterSave   → 老 saveUser 里的 dictFlushSoon()（词库改动即时落盘）
setUserHooks({
	onWriteFail: () => { try { MSG("本地存档写不进去（localStorage 满或被禁用），这次改动没保存"); } catch (e) { } },
	afterSave: () => { try { dictFlushSoon(); } catch (e) { /* ignore */ } },
});
/** 默认模型链：Anima 系（公开模型）；LoRA 默认不挂，自己选 */

/**
 * UNet 族 → 该族要求的空 latent 节点。
 *
 * ⚠️ 2026-10-31：原来 buildGraph 无条件用 EmptyLatentImage（4 通道 latent）。
 *    MOSS-Image 在 FLUX.2 latent space 里跑，要用 EmptyFlux2LatentImage —— 这个节点名
 *    取自本仓 presets.js 里现成的 `moss-sft` / `moss-base` 条目（那边的 `latent` 字段
 *    就是 EmptyFlux2LatentImage），不是猜的。用 EmptyLatentImage 会在 KSampler 接
 *    latent 时通道不匹配。qwen_image（Anima）沿用 4 通道不变。
 */

/**
 * 哪些「编码器类型」代表底模取自 diffusion_models（走 UNETLoader）而不是 checkpoints。
 *
 * ⚠️ 2026-10-31：原来这两条链的判据写死成 `clipType === "qwen_image"`，等于把
 *    「这个底模是不是 UNet 型（单文件 DiT + 外挂文本编码器）」错等价成「是不是 qwen_image」。
 *    MOSS-Image 正是 UNet 型（moss_image_* 放 diffusion_models，Qwen3.5-9B 作外挂 TE，
 *    FLUX.2 VAE 单独加载），选它时会掉进 CheckpointLoaderSimple 分支，表现是
 *    「底模不在 checkpoints 里」或 ComfyUI 回 400。
 *
 * 加新模型族只需往这个数组补一行。CLIPLoader 的合法 type 值本身是从
 * ComfyUI `/object_info/CLIPLoader` 动态枚举的，这里只负责「走哪条链」。
 */




/** 老卡里的胶囊备注可能只剩英文（n === t）：开机补一次中文，不动用户自己写过的备注 */
// 2026-10-21 搬到模块顶部（原来在文件尾部）。
//
// 原因是一个**只在有角色卡时才触发**的崩：
//   healUserZh() 在模块加载时立即执行 -> zhFillParts() -> zhOf() -> 读 CARD_ZH
//   而 CARD_ZH 是 const，原来声明在调用点之后 ->
//   ReferenceError: Cannot access 'CARD_ZH' before initialization
//   typeof 守卫拦不住：zhFillParts 是函数声明，会提升，typeof 恒为 "function"。
//
// 依赖顺序：CARD_ZH -> zhOf -> zhFillParts -> cardFromJson，别打乱。
// ⚠️ CARD_ZH 是 const，有 TDZ —— 必须留在 healUserZh() 调用之前。

/** 常见标签的中文备注（没命中就显示英文本身） */

/** 取中文备注：整串优先，其次最长命中，都没有就空 */

/** 从 .json 导入角色卡（兼容单卡 / 数组 / {cards:[]}） */
/** 导入 JSON 里的一条卡 → 内部记录（纯函数：守住 name/tags 必有，其余缺省补齐）
 *  guard / locks / lora 必须原样带过来，否则「卡随分发走」就丢了特征锁和 LoRA */
/** 补齐胶囊中文备注：n 为空或等于英文本身时，用 CARD_ZH 查一次；查不到就保留原值 */

// 0.7.77：cardFromJson 在**模块顶层**，而 joinCardParts / splitCardTags / normPart / condForSave
// 都在内层作用域里 —— 以前只要 tags 为空（导出时没写 tags、只有 parts 的卡包就是这样）
// 就会抛 ReferenceError，整条导入链路静默死掉：「导入瞬间结束、绘图台里没有、消息卡在正在解析」。
// 这里给它一份自带的顶层实现，不再依赖内层函数。
healUserZh();
/** 记住「上次用的那一套」：底模/编码器/编码器类型/VAE/LoRA/宽高/步数/CFG/采样器/调度器/文件名前缀 */

/**
 * 把预置预设（SEED_PRESETS，来自官方预设的派生）补进去。
 * 只在**不存在**时补，不覆盖用户改过或同名的版本。
 * neg 为 null 的条目用官方那条负面提示词填上。
 */
ensureSeeds();   // 补预置预设，返回值无人用


/** 全部图库 = 内置分类 + 用户自定义分类 */

/** 生成页胶囊视图里「带中文备注」新加的词落到这个词库分类（自建，可改名/删除） */

/** 新卡片的落盘分类：全部→自加词，自建→自己，内置→最后一个源分类 */



/** 胶囊词性：pos=永远进正向 / neg=永远进负面 / 没记＝按正向算（插入时进正向） */

/** 写/清一颗胶囊的词性（不是 pos/neg 就清掉） */

/** 英文标签 → 中文名（取词库卡片的 cn；一个卡片的 en 有多段就每段都映射）。
 *  胶囊视图用它决定显示中文还是英文，口径与角色卡一致。 */

/** 胶囊中文备注：用户手填的优先，其次退回词库词条的中文名 */

/** 写/删一颗胶囊的中文备注（空串＝清掉，回到词库中文名） */

/** ===== 词库分类：路径工具（'A/B' 层级，像文件夹） ===== */
/** 建树：根节点 {name,path,children,count} */

/** 拖拽中的分类（模块级：重渲染不丢） */

/** 返回 dict.js 里的原键（含已被移走的内置分类）；不是内置就返回空串 */
/** 全库搜索：中文名或英文标签包含关键词即命中；空查询返回 null */
/** 内置角色卡：一张演示卡（公开插件不带任何私人角色；删掉它、照它新建自己的即可） */
/** 内置卡 + 本地卡；同 id 的本地卡覆盖内置（equals 可改内置卡） */

/** 磁盘角色卡（0.7.47）：侧车 /cards 已经扫好 cardsDir，前端启动与手动重扫时拉一次。
 *  规则（2026-10-22 用户报告定的口径）：
 *    · 磁盘来的卡打 fromDisk + file 标记，同一张以磁盘为准（磁盘是底稿）
 *    · 界面上手工建 / 手工导入的卡（没有 fromDisk）同名时保护，不覆盖，只计入「保护跳过」
 *    · 磁盘文件删了 → 对应的 fromDisk 卡从面板移除
 *  之前 0.7.46 前端一次都没调过 /cards，磁盘卡等于死文件（报告 2026-10-22）。 */


/** 0.7.58：把前端异常写到侧车 client-err.log（排障不用靠人抄屏） */

/** 0.7.52：在资源管理器里定位卡文件；没有落盘文件就打开那类卡片的目录 */
/** 0.7.70：LoRA 目录管理（列表 / 导入 / 删除），走侧车 /loras*，删除是搬 _trash 不是硬删 */


/** 导入一支 LoRA，四种来源：
 *   1) 网站直链 —— 粘 https://… （Civitai 的 /api/download/models/<id> 直链也行，要登录就在后面加空白+token）
 *   2) 本机路径 —— 单个 .safetensors / .pt / .ckpt
 *   3) 压缩包   —— .zip（里面挑出所有权重，图/说明忽略）
 *   4) 文件夹   —— 传下载文件夹，列出里面的权重与 zip 让你挑
 *   留空则上传刚才选中的文件（浏览器拿不到本机路径时用这条）。
 */




/** 把 /cards 的结果并进 USER.cards → {changed, added, updated, skipped, removed, msg} */

/** 拉一次 /cards。force=true（手动按钮）一定提示结果；否则空结果安静重试 6 次 */

/** 0.7.60：风格卡 / 词库也走「目录即真相」——同步以磁盘为准，目录里删了文件，面板上就消失。
 *  反方向由 dirWrite 写回，所以两边不会漂。角色卡沿用 mergeDiskCards（0.7.47 起已是这个口径）。 */

/** 0.7.64：清空某一类卡目录——侧车整包搬进 _清空备份-<时间戳>，可逆；随后清空面板 */


/** 风格卡合并：磁盘为准；内置 3 张写在代码里（builtin），不参与文件比对 */

/** 词库卡片里的词条：兼容 [[cn,en]] / [{cn,en}] / ["词"] */

/** 词库合并：磁盘为准，但只删「上次在盘上、这次被删掉」的分类——本地新词绝不会被同步清空。
 *  规则：
 *    1) 盘上有的分类 → 用盘上的内容
 *    2) 上次在盘上（USER.dictFiles 记着）、这次没了 → 真被删了，从面板去掉
 *    3) 只在面板里、盘上还没有 → 保留，并立刻写进 词库\<分类>.json
 */

/** 词库反方向：把 USER.frags 全量写回 词库/<分类>.json（防抖，避免每敲一个字写一次） */

/** 目录为空、面板里有卡时：先把面板的卡落盘，再同步——否则「目录即真相」会把本地卡清空 */



/** 内置风格卡：把官方预设的 EMBBED 段单独做成卡片，方便一键换画风（2026-10-18） */
/** 风格卡的 LoRA 链：兼容旧字段 lora/loraW；缺省为空数组 */
/** 卡片上显示用的短名：去掉 .safetensors 与 _comfyui */
/** 卡片上的 LoRA 摘要（没有就返回空串，调用方据此不渲染） */


