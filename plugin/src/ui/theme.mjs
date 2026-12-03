/**
 * theme.mjs —— 主题：模式表、四套变量、色值换算、按系统深浅解析最终变量。
 * P3b 从 app-util.js 切出：纯函数，输入输出都是字符串 / 对象，可单测。
 */

const THEME_DEFAULTS = { mode: 'auto', bg: '#ffffff', fg: '#111827' };

const THEME_MODES = [['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色'], ['white', '纯白'], ['black', '纯黑'], ['custom', '自定义']];

const PANEL_CSS = [
	'.dcomfy-panel select, .dcomfy-panel input, .dcomfy-panel textarea { color-scheme: var(--c-scheme, normal); }',
	'.dcomfy-panel select { background: var(--c-panel2); color: var(--c-fg); border-color: var(--c-line); }',
	'.dcomfy-panel select option, .dcomfy-panel select optgroup { background: var(--c-panel2); color: var(--c-fg); }',
	'.dcomfy-panel select option:checked { background: var(--c-accent); color: var(--c-accent-on); }',
	'.dcomfy-panel select:disabled, .dcomfy-panel option:disabled { color: var(--c-fg5); }',
].join('\n');

const THEME_LIGHT = {"--c-fg": "#111827", "--c-fg2": "#374151", "--c-fg3": "#4b5563", "--c-fg4": "#6b7280", "--c-fg5": "#9ca3af", "--c-card": "#ffffff", "--c-panel": "#f8fafc", "--c-panel2": "#f3f4f6", "--c-line": "#e5e7eb", "--c-ink-rgb": "17,24,39", "--c-accent": "#1d4ed8", "--c-accent-bg": "#dbeafe", "--c-accent-bg2": "#eff6ff", "--c-accent-fg": "#1e3a8a", "--c-bad": "#b91c1c", "--c-bad2": "#fca5a5", "--c-bad-bg": "#fee2e2", "--c-warn": "#b45309", "--c-warn2": "#92400e", "--c-warn-bg": "#fffbeb", "--c-ok": "#047857", "--c-accent-on": "#ffffff", "--c-scheme": "light"};

const THEME_DARK = {"--c-fg": "#e8e8ee", "--c-fg2": "#cfd0d8", "--c-fg3": "#b6b7c1", "--c-fg4": "#9a9ba6", "--c-fg5": "#7c7d88", "--c-card": "#24242a", "--c-panel": "#1b1b20", "--c-panel2": "#2d2d34", "--c-line": "#3b3b44", "--c-ink-rgb": "232,232,238", "--c-accent": "#7fb2ff", "--c-accent-bg": "#1d3a5c", "--c-accent-bg2": "#182a3d", "--c-accent-fg": "#aecfff", "--c-bad": "#ff9a9a", "--c-bad2": "#ffb3b3", "--c-bad-bg": "#3d2020", "--c-warn": "#f0b463", "--c-warn2": "#ffc97e", "--c-warn-bg": "#3b2d15", "--c-ok": "#5fd39a", "--c-accent-on": "#10233a", "--c-scheme": "dark"};

const THEME_WHITE = {"--c-fg": "#000000", "--c-fg2": "#1a1a1a", "--c-fg3": "#333333", "--c-fg4": "#555555", "--c-fg5": "#808080", "--c-card": "#ffffff", "--c-panel": "#f7f7f7", "--c-panel2": "#efefef", "--c-line": "#e2e2e2", "--c-ink-rgb": "0,0,0", "--c-accent": "#000000", "--c-accent-bg": "#ececec", "--c-accent-bg2": "#f5f5f5", "--c-accent-fg": "#111111", "--c-bad": "#8a1f1f", "--c-bad2": "#c96a6a", "--c-bad-bg": "#f7e8e8", "--c-warn": "#7a5200", "--c-warn2": "#5c3d00", "--c-warn-bg": "#fbf3e0", "--c-ok": "#12653c", "--c-accent-on": "#ffffff", "--c-scheme": "light"};

const THEME_BLACK = {"--c-fg": "#ffffff", "--c-fg2": "#e6e6e6", "--c-fg3": "#c8c8c8", "--c-fg4": "#a0a0a0", "--c-fg5": "#7a7a7a", "--c-card": "#000000", "--c-panel": "#0a0a0a", "--c-panel2": "#161616", "--c-line": "#2a2a2a", "--c-ink-rgb": "255,255,255", "--c-accent": "#ffffff", "--c-accent-bg": "#2a2a2a", "--c-accent-bg2": "#1c1c1c", "--c-accent-fg": "#ffffff", "--c-bad": "#ff8f8f", "--c-bad2": "#ffb3b3", "--c-bad-bg": "#2a1414", "--c-warn": "#e3b062", "--c-warn2": "#f2c887", "--c-warn-bg": "#2a2210", "--c-ok": "#6ddc9e", "--c-accent-on": "#000000", "--c-scheme": "dark"};

function systemPrefersDark() {
	try {
		return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
	} catch (e) { return false; }
}

function isDarkColor(hex) {
	const s = String(hex || '').replace('#', '');
	const n = s.length === 3 ? s.split('').map(function (c) { return c + c; }).join('') : s;
	if (!/^[0-9a-fA-F]{6}$/.test(n)) return false;
	const r = parseInt(n.slice(0, 2), 16), g = parseInt(n.slice(2, 4), 16), b = parseInt(n.slice(4, 6), 16);
	return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128;
}

function hexToRgbTriplet(hex) {
	const s = String(hex || '').replace('#', '');
	const n = s.length === 3 ? s.split('').map(function (c) { return c + c; }).join('') : s;
	if (!/^[0-9a-fA-F]{6}$/.test(n)) return '127,127,127';
	return parseInt(n.slice(0, 2), 16) + ',' + parseInt(n.slice(2, 4), 16) + ',' + parseInt(n.slice(4, 6), 16);
}

function cVarsFromCC(v) {
	if (!v) return {};
	const text = v['--cc-text'] || '#202630';
	const bg = v['--cc-bg'] || '#f8f9fb';
	const muted = v['--cc-muted'] || text;
	return {
		'--c-fg': text,
		'--c-fg2': text,
		'--c-fg3': muted,
		'--c-fg4': muted,
		'--c-fg5': muted,
		'--c-card': bg,
		'--c-panel': v['--cc-surface'] || bg,
		'--c-panel2': v['--cc-control'] || bg,
		'--c-line': v['--cc-border'] || bg,
		'--c-ink-rgb': hexToRgbTriplet(text),
		'--c-accent': v['--cc-accent'] || '#2568bd',
		'--c-accent-bg': v['--cc-accent-bg'] || '#e2edfc',
		'--c-accent-bg2': v['--cc-accent-bg'] || '#e2edfc',
		'--c-accent-fg': v['--cc-accent-text'] || '#174b8b',
		'--c-accent-on': bg,
		'--c-bad': v['--cc-bad'] || '#b52f3c',
		'--c-bad2': v['--cc-bad'] || '#b52f3c',
		'--c-bad-bg': v['--cc-accent-bg'] || '#e2edfc',
		'--c-warn': v['--cc-warn'] || '#895800',
		'--c-warn2': v['--cc-warn'] || '#895800',
		'--c-warn-bg': v['--cc-control'] || bg,
		'--c-ok': v['--cc-ok'] || '#15754b',
		'--c-scheme': v['--cc-scheme'] || 'light',
	};
}

function ccVarsFromC(v) {
	if (!v) return {};
	const text = v['--c-fg'] || '#202630';
	const bg = v['--c-card'] || '#f8f9fb';
	const muted = v['--c-fg4'] || text;
	return {
		'--cc-bg': bg,
		'--cc-text': text,
		'--cc-muted': muted,
		'--cc-surface': v['--c-panel'] || bg,
		'--cc-control': v['--c-panel2'] || bg,
		'--cc-hover': v['--c-panel2'] || bg,
		'--cc-border': v['--c-line'] || bg,
		'--cc-accent': v['--c-accent'] || '#2568bd',
		'--cc-accent-bg': v['--c-accent-bg'] || '#e2edfc',
		'--cc-accent-text': v['--c-accent-fg'] || '#174b8b',
		'--cc-ok': v['--c-ok'] || '#15754b',
		'--cc-bad': v['--c-bad'] || '#b52f3c',
		'--cc-warn': v['--c-warn'] || '#895800',
		'--cc-preview-outline': text,
		'--cc-scheme': v['--c-scheme'] || 'light',
		colorScheme: v['--c-scheme'] || 'light',
	};
}

function resolveTheme(th, systemDark) {
	const t = Object.assign({}, THEME_DEFAULTS, th || {});
	const mode = t.mode || 'auto';
	let dark = mode === 'dark' || mode === 'black';
	if (mode === 'auto') {
		dark = (typeof systemDark === 'boolean') ? systemDark : systemPrefersDark();
	}
	const base = mode === 'white' ? THEME_WHITE
		: mode === 'black' ? THEME_BLACK
			: (dark ? THEME_DARK : THEME_LIGHT);
	const out = Object.assign({}, base);
	if (mode === 'custom') {
		const bg = t.bg || THEME_DEFAULTS.bg;
		const fg = t.fg || THEME_DEFAULTS.fg;
		out['--c-card'] = bg;
		out['--c-fg'] = fg;
		out['--c-ink-rgb'] = hexToRgbTriplet(fg);
		out['--c-scheme'] = isDarkColor(bg) ? 'dark' : 'light';
		return Object.assign({}, out, {
			background: bg, color: fg, colorScheme: isDarkColor(bg) ? 'dark' : 'light',
		});
	}
	return Object.assign({}, out, {
		background: base['--c-card'], color: base['--c-fg'], colorScheme: dark ? 'dark' : 'light',
	});
}

export { THEME_DEFAULTS, THEME_MODES, PANEL_CSS, THEME_LIGHT, THEME_DARK, THEME_WHITE, THEME_BLACK, systemPrefersDark, isDarkColor, hexToRgbTriplet, cVarsFromCC, ccVarsFromC, resolveTheme };
