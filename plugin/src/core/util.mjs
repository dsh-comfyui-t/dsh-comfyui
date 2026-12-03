/**
 * util.mjs —— 生成任务的模块级状态与杂项助手：REG（跨面板任务表）、BG（卡片底图）、
 * _cardBm/_styleBm/bmBadge（卡片角标）、dropFileProps、waitJob。
 * P3e 把 app-util.js 最后 7 段整体搬到这儿：至此 app-util.js 只剩注释，可从清单删掉。
 */
import { COMFY, jget, jpost, errText } from './api.mjs';
import { MSG } from './feedback.mjs';
import { S } from '../ui/styles.mjs';
import { hostPalette } from '../ui/parts.mjs';
import { promptBudgetOf, longestPromptOf } from '../data/graph.mjs';
import { LAST_IMG_KEY, readLastImage, viewUrl } from '../data/last-image.mjs';

const BG = {
	job: readLastImage(),   // {pid, startedAt, status, message, image, error, params} —— 启动时先接上次那张
	listeners: new Set(),
	timer: null,
	emit() {
		this.listeners.forEach((f) => { try { f(); } catch (e) { /* ignore */ } });
	},
	set(patch) {
		this.job = Object.assign({}, this.job || {}, patch);
		this.persistLastImage();
		this.emit();
	},
	/** 出图完成才落盘；跑着的任务不进 localStorage，刷新后不会显示半张空图 */
	persistLastImage() {
		try {
			const j = this.job;
			if (j && j.image && j.status === "done") {
				window.localStorage.setItem(LAST_IMG_KEY, JSON.stringify({
					pid: j.pid, status: "done", message: j.message || "完成 ✓",
					image: j.image, imageInfo: j.imageInfo, output: j.output,
					completedAt: j.completedAt, generationMs: j.generationMs,
				}));
			}
		} catch (e) { /* 隐私模式写不了就算了，不影响本次会话 */ }
	},
	snapshot() { return this.job ? Object.assign({}, this.job) : null; },
	subscribe(f) { this.listeners.add(f); return () => this.listeners.delete(f); },
	clear() {
		this.job = null;
		try { window.localStorage.removeItem(LAST_IMG_KEY); } catch (e) { }
		this.emit();
	},
	/** 已经收尾（出图完成 / 报错）——切走生成页时只清这种，跑着的任务不清 */
	isFinished() {
		const s = this.job && this.job.status;
		return s === "done" || s === "error";
	},

	/** 提交一个任务并开始后台轮询
	 *  extra：附加到 ComfyUI /prompt 的 extra_data（LLLite 条件解析结果放这里，引擎侧按需消费） */
	async run(graph, params, extra) {
		const cur = this.job;
		if (cur && (cur.status === "submitting" || cur.status === "running")) {
			MSG("已有任务在跑（" + (cur.message || cur.status) + "），先取消或等它完成");
			return;
		}
		this.set({
			pid: null, startedAt: Date.now(), status: "submitting",
			message: "提交中…", image: null, error: null, params: params,
		});
		let res;
		try {
			// 提交前先量一次提示词长度：超预算不会报错，只会被编码器静默截断。
			// 这里只提示、不拦 —— 截断后仍可能出可用的图，用户自己决定要不要改。
			const _lp = longestPromptOf(graph);
			const _bud = promptBudgetOf(graph);
			if (_lp.len > _bud) {
				MSG("提示词 " + _lp.len + " 字符，超过这个底模的文本编码器上限（约 " + _bud
					+ " 字符），超出部分会被静默截掉 —— 出图可能和后半段描述无关。"
					+ "换大编码器底模，或把后半段挪到前面。");
			}
			/* 同配方重跑（2026-11-11）
			 *
			 * ComfyUI 按节点输入的哈希做执行缓存：配方 + 种子完全一致时整条链命中
			 * execution_cached，SaveImage 不重新执行，/history 里回的仍是上一次的
			 * 文件名（实测连续五次都是 dsh_comfy_00098_.png）。画布 URL 不变，
			 * 用户看到的就是「点了生成但什么都没发生」。
			 *
			 * 这里只给 SaveImage 换一个本次唯一的 filename_prefix：下游节点输入变了，
			 * 缓存必然失效、一定会落新文件，画布也就跟着刷新。种子语义不动 ——
			 * 画面仍然是同种子同配方的那一张，只把「为什么一样」说清楚。
			 */
			try {
				const _sig = JSON.stringify(graph);
				if (this.lastSig === _sig) {
					const _k = Object.keys(graph).find((k) => graph[k] && graph[k].class_type === "SaveImage");
					if (_k) {
						const _base = String((graph[_k].inputs || {}).filename_prefix || "dsh_comfy");
						graph[_k].inputs.filename_prefix = _base + "_r" + Date.now().toString(36);
						MSG("同配方同种子重跑：上次那张是 ComfyUI 复用缓存的结果。这次已单独命名并重新落盘，画面与上一张相同；想换画面把种子改成随机，或点「随机」再生成");
					}
				}
				this.lastSig = _sig;
			} catch (e) { }
			const body = { prompt: graph, client_id: "dsh-comfyui-console" };
			if (extra) body.extra_data = Object.assign({}, extra);
			res = await jpost(COMFY + "/prompt", body, 30000);
		} catch (e) {
			this.set({ status: "error", message: "提交失败：" + errText(e) });
			return;
		}
		if (!res || !res.prompt_id) {
			this.set({ status: "error", message: "提交失败：" + JSON.stringify(res).slice(0, 300) });
			return;
		}
		this.set({ pid: res.prompt_id, status: "running", message: "已提交，等待…" });
		this.watch(res.prompt_id);
	},

	/** 轮询直到出图/报错；模块级定时器，不随组件卸载而停 */
	watch(pid) {
		if (this.timer) { clearInterval(this.timer); this.timer = null; }
		let idlePolls = 0;
		let inFlight = false;
		const tickOnce = async () => {
			const j = this.job;
			if (!j || j.pid !== pid) { clearInterval(this.timer); this.timer = null; return; }
			if (j.status === "done" || j.status === "error" || j.status === "cancelled") {
				clearInterval(this.timer); this.timer = null; return;
			}
			const mins = ((Date.now() - j.startedAt) / 60000).toFixed(1);
			try {
				const hist = await jget(COMFY + "/history/" + pid, 15000);
				if (!this.job || this.job.pid !== pid) return;   // 等待期间可能已经开了新任务
				// 等待期间也可能已经被取消（cancel() 先写了 status=cancelled）：
				// 这时不能再往下写 message / status，否则「已发送中断请求」会被覆盖回
				// 「仍在生成…」，idlePolls 攒够 3 次还会把状态直接改成 error，
				// 用户看到刚取消的任务变成报错。
				if (this.job.status === "done" || this.job.status === "error" || this.job.status === "cancelled") return;
				const entry = hist && hist[pid];
				if (entry) {
					const st = entry.status || {};
					if (st.status_str === "error") {
						this.set({ status: "error", message: "ComfyUI 报错：" + JSON.stringify(st).slice(0, 500) });
						return;
					}
					const outs = entry.outputs || {};
					for (const k of Object.keys(outs)) {
						const imgs = outs[k].images;
						if (imgs && imgs.length) {
							this.set({ status: "done", doneAt: Date.now(), message: "完成 ✓（用时 " + mins + " 分钟）", image: viewUrl(imgs[0]) });
							return;
						}
					}
				}
				let stillQueued = true;
				try {
					const q = await jget(COMFY + "/queue", 10000);
					const ids = [].concat(q.queue_running || [], q.queue_pending || []).map((x) => x[1]);
					stillQueued = ids.indexOf(pid) >= 0;
				} catch (e) { /* 查不到就当还在跑 */ }

				if (!stillQueued && !entry) {
					idlePolls++;
					if (idlePolls >= 4) {
						this.set({ status: "error", message: "任务已从队列消失但没有产出（用时 " + mins + " 分钟）" });
						return;
					}
				} else {
					idlePolls = 0;
					this.set({ message: "仍在生成… 已 " + mins + " 分钟（内存紧张时会很慢，不是卡死）" });
				}
			} catch (e) { /* 网络抖动，继续 */ }
		};
		// 上一轮还没回来就跳过这一轮：jget 超时 15s 而轮询间隔只有 2s，
		// 不设闸的话 ComfyUI 一忙就会堆出 7 个并发请求，越慢越堵。
		const tick = async () => {
			if (inFlight) return;
			inFlight = true;
			try { await tickOnce(); } finally { inFlight = false; }
		};
		this.timer = setInterval(tick, 2000);
		tick();
	},

	/** 页面重新挂载时：接管 ComfyUI 里正在跑的任务 */
	async adopt() {
		if (this.job && this.job.status === "running") { this.watch(this.job.pid); return true; }
		try {
			const q = await jget(COMFY + "/queue", 8000);
			const run = (q.queue_running || [])[0];
			if (run && run[1]) {
				this.set({ pid: run[1], startedAt: Date.now(), status: "running", message: "接管了一个正在跑的任务…", image: null, error: null });
				this.watch(run[1]);
				return true;
			}
		} catch (e) { /* ignore */ }
		return false;
	},

	async cancel() {
		try { await jpost(COMFY + "/interrupt", {}, 20000); } catch (e) { /* ignore */ }
		this.set({ status: "cancelled", message: "已发送中断请求" });
		if (this.timer) { clearInterval(this.timer); this.timer = null; }
	},
};

function _cardBm(d) {
	// 0.7.130：以前 baseModelsText 只要不是 null 就优先，于是空字符串会把已有数组吃掉
	// （编辑器没带值 → 输入框空 → 保存即清空底模）。改成"非空文本才优先"。
	const txt = (d && d.baseModelsText != null) ? String(d.baseModelsText).trim() : "";
	const arr = (d && Array.isArray(d.baseModels)) ? d.baseModels.join(", ") : "";
	const t = txt || arr;
	return String(t).split(",").map((x) => x.trim()).filter(Boolean);
}

function _styleBm(d) {
	const a = _cardBm(d);
	if (a.length) return a;
	const c = String((d && d.ckpt) || "").trim();
	return c ? [c] : [];
}

function bmBadge(c) {
	const short = (p) => String(p || "").replace(/\\/g, "/").split("/").pop()
		.replace(/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i, "");
	const list = _styleBm(c);
	/** modelFamily 是「模型族」这种粗标（Anima / SDXL / Pony…），纯展示、
	 *  不参与底模校验 —— 内置卡用它，避免把本机具体文件名写死进内置数据 */
	const fam = String((c && (c.modelFamily || c.model)) || "").trim();
	/** 优先级：具体底模 > 模型族 > 未标注。
	 *  具体文件名是用户亲手填的，比内置的族名更准，所以压在上面 */
	if (list.length) {
		const first = short(list[0]) || String(list[0]);
		return {
			text: first + (list.length > 1 ? " +" + (list.length - 1) : ""),
			full: "适配底模：\n" + list.map((x) => short(x) || String(x)).join("\n") + (fam ? "\n（模型族：" + fam + "）" : ""),
			muted: false,
		};
	}
	if (fam) return { text: fam, full: "适配底模：" + fam, muted: false };
	return { text: "未标注底模", full: "这张卡还没填底模。点「编辑」→「底模」补上，之后右上角就会显示模型名。", muted: true };
}

function dropFileProps(accept, onFiles, opts) {
	const o = opts || {};
	const list = (accept || []).map((x) => String(x).toLowerCase().replace(/^\./, ""));
	const okName = (n) => !list.length || list.some((e) => String(n || "").toLowerCase().endsWith("." + e));
	const onlyFiles = (e) => {
		const dt = (e && e.dataTransfer) || {};
		const ty = dt.types ? Array.prototype.slice.call(dt.types) : [];
		return ty.indexOf("Files") >= 0;
	};
	const grab = (e) => {
		const dt = (e && e.dataTransfer) || {};
		const out = [];
		try { if (dt.files && dt.files.length) for (let i = 0; i < dt.files.length; i++) out.push(dt.files[i]); } catch (x) { }
		// 桌面版有时 files 是空的，退回 items 再取一次
		if (!out.length && dt.items) {
			try { for (let i = 0; i < dt.items.length; i++) { const f = dt.items[i].getAsFile && dt.items[i].getAsFile(); if (f) out.push(f); } } catch (x) { }
		}
		return out;
	};
	const hi = (e, on) => {
		try {
			e.currentTarget.style.outline = on ? "2px dashed var(--c-accent)" : (o.outline || "");
			e.currentTarget.style.outlineOffset = on ? "-2px" : "";
		} catch (x) { }
	};
	return {
		onDragOver: (e) => {
			if (!onlyFiles(e)) return;
			e.preventDefault();
			e.stopPropagation();
			try { e.dataTransfer.dropEffect = "copy"; } catch (x) { }
			hi(e, true);
		},
		onDragLeave: (e) => { if (onlyFiles(e)) hi(e, false); },
		onDrop: (e) => {
			if (!onlyFiles(e)) return;
			e.preventDefault();
			e.stopPropagation();
			hi(e, false);
			const all = grab(e);
			if (!all.length) { if (o.onEmpty) o.onEmpty(); return; }
			const good = all.filter((f) => okName(f.name));
			if (!good.length) { if (o.onReject) o.onReject(list); return; }
			onFiles(good, all);
		},
	};
}

const REG = {
	running: false, cancel: false,
	cardId: "", total: 0, cur: 0,
	results: [],          // [{seed, ok(null 待跑 / true / false), image, error}]
	listeners: new Set(),
	emit() { this.listeners.forEach((f) => { try { f(); } catch (e) { /* ignore */ } }); },
	subscribe(f) { this.listeners.add(f); return () => this.listeners.delete(f); },
	reset(cardId, seeds) {
		this.running = true; this.cancel = false;
		this.cardId = cardId || "";
		this.total = (seeds || []).length;
		this.cur = 0;
		this.results = (seeds || []).map((s) => ({ seed: s, ok: null, image: "", error: "" }));
		this.emit();
	},
	/**
	 * 2026-11-28：i 越界时原来直接 this.results[i] = ...，等于给数组挂上非索引属性
	 * 或把 length 拉长成空洞，后面 .map 出来的就是 undefined。
	 * 批量出图一次错位就污染整份结果，这里直接挡住。
	 */
	update(i, patch) { if (!Number.isInteger(i) || i < 0 || i >= this.results.length) return; this.results[i] = Object.assign({}, this.results[i] || {}, patch); this.emit(); },
	stop() { this.cancel = true; this.emit(); },
	done() { this.running = false; this.emit(); },
};

function waitJob(timeoutMs, pid) {
	return new Promise((resolve) => {
		let un = null, tm = null, settled = false;
		const finish = (v) => {
			if (settled) return;
			settled = true;
			if (un) un();
			if (tm) clearTimeout(tm);
			resolve(v);
		};
		const check = () => {
			const j = BG.snapshot();
			if (!j) return;
			if (pid && j.pid !== pid) return;      // 别的任务（比如用户手点生成）不算
			if (j.status === "done") finish({ ok: true, image: j.image || "" });
			else if (j.status === "error" || j.status === "cancelled") finish({ ok: false, error: j.message || j.status });
		};
		un = BG.subscribe(check);
		check();   // BG.run 可能已经失败落到 error，订阅不会补发，先查一次
		if (!settled) tm = setTimeout(() => finish({ ok: false, error: "超时（" + Math.round((timeoutMs || 600000) / 1000) + " 秒未出图）" }), timeoutMs || 600000);
	});
}

export { BG, _cardBm, _styleBm, bmBadge, dropFileProps, REG, waitJob };
