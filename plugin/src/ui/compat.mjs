/**
 * 预览兼容层：背景选项归一化、错误提示文案。
 *
 * 顶层导出：PREVIEW_BACKGROUND_OPTIONS, normalizePreviewBackground, ERROR_NOTICES, errorNoticeText, notifyError, notifySuccess, notifyStatusError, useErrorState, useStatusState, useReadErrorNotice, requireSidecarFeature, editorChannel, sidecarRetrySafe, sidecarRetryPause, sidecarFetch, requireComfyOnline, notifyComfyOffline, PvErrorNoticeViewport
 */
import { React, h } from './react.mjs';
import { EXPANDER, errText, jget } from '../core/api.mjs';
import { S } from './styles.mjs';
import { redactLogText } from '../data/branch.mjs';
/**
 * pv_compat.js —— 承托从预览版（dsh-comfyui-console-preview）搬来的实验性模块的兼容层。
 *
 * 预览版的 pv_*.js 里引用了它自己 app.js 上的一批小工具：错误通知、状态 hook、
 * 侧车特性检查、SSE/重试 fetch、预览底色归一化。老版本（0.8.1）没有这些名字，
 * 这里按预览版语义补齐；能复用老版本已有的（errText / jget / jpost / EXPANDER /
 * lsRead / instanceHeaders）就直接复用，不重复实现。
 *
 * 只补齐名字，不改预览版模块本身——这样上游再更新时，重跑 tools/port_preview_lib.mjs
 * 就能整段换新，不用重新改这批组件。
 */

/* ---------------------------------------------------------------- 预览底色 */
export const PREVIEW_BACKGROUND_OPTIONS = [
	{ value: 'checker', label: '棋盘格' },
	{ value: 'dark', label: '深色' },
	{ value: 'light', label: '浅色' },
];

export function normalizePreviewBackground(value) {
	return PREVIEW_BACKGROUND_OPTIONS.some((option) => option.value === value) ? value : 'checker';
}

/* ---------------------------------------------------------------- 错误通知队列 */
/** 预览版 ERROR_NOTICES 的最小实现：push / dismiss / recent / subscribe。 */
export const ERROR_NOTICES = (() => {
	const items = [];
	const listeners = new Set();
	const recent = new Map();
	let seq = 0;
	const emit = () => listeners.forEach((fn) => { try { fn(items.slice()); } catch (e) { } });
	return {
		recent,
		push(text, options) {
			const opts = options || {};
			const key = opts.key || text;
			if (opts.cooldown && recent.has(key) && Date.now() - recent.get(key) < opts.cooldown) return null;
			recent.set(key, Date.now());
			const id = ++seq;
			items.push({
				id, text: String(text), detail: String(text),
				title: opts.title || '操作失败',
				severity: opts.severity || 'error',
				actionLabel: opts.actionLabel || '', onAction: opts.onAction,
				persistent: !!opts.persistent, count: 1,
			});
			emit();
			return id;
		},
		dismiss(id) {
			const i = items.findIndex((x) => x.id === id);
			if (i >= 0) items.splice(i, 1);
			emit();
		},
		clear() { items.length = 0; emit(); },
		list() { return items.slice(); },
		subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
	};
})();

/** 预览版把异常归一成一句人话；这里保留最关键的三条分支。 */
export function errorNoticeText(error) {
	const text = errText(error);
	if (!text) return '';
	if (/^(?:AbortError|The (?:user aborted a request|operation was aborted)|操作已取消)/i.test(text)) return '';
	if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(text)) {
		return '无法连接服务。请确认 Sidecar 正在运行；需要生成或读取节点时，还需启动并连接 ComfyUI。';
	}
	return redactLogText(text);
}

export function notifyError(error, options) {
	const text = errorNoticeText(error);
	return text ? ERROR_NOTICES.push(text, options) : null;
}

export function notifySuccess(detail, options) {
	const opts = options || {};
	const text = redactLogText(String(detail || '').trim());
	return text ? ERROR_NOTICES.push(text, Object.assign({}, opts, { title: opts.title || '操作成功', severity: 'success' })) : null;
}

export function notifyStatusError(value) {
	if (typeof value !== 'string') return;
	if (!/(失败|错误|无效|无法|未提交|未保存|未找到|缺少|不支持|不匹配|不可用|离线|请先|请.*(?:选择|配置|填写|导入|绘制|更新|重试|检查)|尚未设置|先给|过大|超出|不能|超时|断开)/.test(value)) return;
	const severity = /^(?:请|先给|尚未)/.test(value) ? 'warn' : 'error';
	notifyError(value, { severity, title: severity === 'warn' ? '需要完成设置' : '操作失败', cooldown: 3000 });
}

/* ---------------------------------------------------------------- 状态 hook */
export function useErrorState(initial) {
	const [value, setValue] = React.useState(initial === undefined ? '' : initial);
	const update = (next, options) => {
		setValue(next);
		if (options && options.silent) return null;
		if (typeof next === 'string' && next) return notifyError(next, options);
		return null;
	};
	return [value, React.useCallback ? React.useCallback(update, [setValue]) : update];
}

export function useStatusState(initial) {
	const [value, setValue] = React.useState(initial === undefined ? '' : initial);
	const update = (next, options) => {
		setValue(next);
		if (options && options.silent) return;
		notifyStatusError(next);
	};
	return [value, React.useCallback ? React.useCallback(update, [setValue]) : update];
}

/** 每个挂载的编辑器各自持有读取错误提示；回调不跨会话。 */
export function useReadErrorNotice(setError, title, onRetry) {
	const scope = React.useRef({});
	const notice = React.useRef(null);
	const clear = () => {
		if (notice.current !== null) { ERROR_NOTICES.dismiss(notice.current); notice.current = null; }
		ERROR_NOTICES.recent.delete(scope.current);
	};
	React.useEffect(() => clear, []);
	const report = (error) => {
		clear();
		notice.current = setError(errText(error), {
			title, actionLabel: '重试读取', key: scope.current,
			cooldown: 0, persistent: true, onAction: onRetry,
		});
	};
	return [report, clear];
}

/* ---------------------------------------------------------------- 侧车访问 */
export async function requireSidecarFeature(key, version, label) {
	const health = await jget(EXPANDER + '/feature-check', 8000);
	if (!Number.isInteger(health && health[key]) || health[key] < version) {
		throw Error(label + '接口尚未更新，请更新完整插件并重启 DSH / Sidecar');
	}
	return health;
}

export function editorChannel() {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
	const buf = crypto.getRandomValues(new Uint8Array(16));
	return Array.from(buf, (v) => v.toString(16).padStart(2, '0')).join('');
}

export function sidecarRetrySafe(url, options) {
	if (typeof url !== 'string' || url.indexOf(EXPANDER + '/') !== 0) return false;
	const method = String((options && options.method) || 'GET').toUpperCase();
	const path = url.split('?')[0];
	return method === 'GET' || (method === 'POST' && (path === EXPANDER + '/references' || path === EXPANDER + '/reference-documents'));
}

export function sidecarRetryPause(ms, signal) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { signal && signal.removeEventListener && signal.removeEventListener('abort', abort); resolve(); }, ms);
		const abort = () => {
			clearTimeout(timer);
			signal && signal.removeEventListener && signal.removeEventListener('abort', abort);
			reject((signal && signal.reason) || new DOMException('操作已取消', 'AbortError'));
		};
		if (signal && signal.aborted) abort();
		else if (signal && signal.addEventListener) signal.addEventListener('abort', abort, { once: true });
	});
}

export async function sidecarFetch(url, options) {
	const opts = options || {};
	const attempts = sidecarRetrySafe(url, opts) ? 3 : 1;
	for (let attempt = 0; attempt < attempts; attempt++) {
		try { return await fetch(url, opts); } catch (error) {
			const network = (error && error.name === 'TypeError') || /Failed to fetch|NetworkError|Load failed|fetch failed/i.test(errText(error));
			if ((opts.signal && opts.signal.aborted) || (error && error.name === 'AbortError') || !network || attempt === attempts - 1) throw error;
			await sidecarRetryPause(150 * (attempt + 1), opts.signal);
		}
	}
}

export async function requireComfyOnline(action, signal) {
	const state = await jget(EXPANDER + '/comfy/online', 5000, signal);
	if (!state.running) throw Error((action || '此操作') + '需要启动并连接 ComfyUI，请点击“连接 ComfyUI”后重试。');
	return state;
}

export function notifyComfyOffline(action) {
	notifyError((action || '此操作') + '需要启动并连接 ComfyUI，请点击绘图台右上方的“连接 ComfyUI”后重试。',
		{ title: 'ComfyUI 未连接', key: 'comfy-offline', cooldown: 0 });
}

/* ---------------------------------------------------------------- 通知渲染 */
export function PvErrorNoticeViewport() {
	const [list, setList] = React.useState(() => ERROR_NOTICES.list());
	React.useEffect(() => ERROR_NOTICES.subscribe(setList), []);
	React.useEffect(() => {
		if (!list.length) return;
		const timer = setTimeout(() => ERROR_NOTICES.dismiss(list[0].id), list[0].persistent ? 60000 : 9000);
		return () => clearTimeout(timer);
	}, [list.length ? list[0].id : 0]);
	if (!list.length) return null;
	return h('div', { style: { position: 'fixed', right: '14px', bottom: '14px', zIndex: 9999, display: 'grid', gap: '6px', maxWidth: '340px' } },
		list.map((notice) => h('div', {
			key: notice.id,
			style: {
				padding: '8px 10px', borderRadius: '8px', fontSize: '12.5px', lineHeight: 1.5,
				background: notice.severity === 'error' ? 'rgba(200,70,70,.14)' : notice.severity === 'success' ? 'rgba(120,190,110,.14)' : 'rgba(210,170,70,.14)',
				border: '1px solid ' + (notice.severity === 'error' ? 'rgba(200,70,70,.5)' : notice.severity === 'success' ? 'rgba(120,190,110,.5)' : 'rgba(210,170,70,.5)'),
			},
		},
			h('div', { style: { fontWeight: 600, marginBottom: '2px' } }, notice.title || '提示'),
			h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, notice.text),
			notice.actionLabel && typeof notice.onAction === 'function'
				? h('button', { style: S.btn2, onClick: () => { ERROR_NOTICES.dismiss(notice.id); notice.onAction(); } }, notice.actionLabel)
				: null)));
}
