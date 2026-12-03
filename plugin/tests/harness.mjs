/**
 * 无浏览器装载器：把 lib/client.js 在 Node 里跑起来，返回插件模块的 exports。
 * 用途——在没有浏览器自动化的前提下，至少验证：模块图能全解开、顶层代码不炸、apply/inject 契约在。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);

export function makeEnv() {
	const noop = () => { };
	const listeners = {};
	const makeEl = () => ({
		style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
		appendChild: noop, removeChild: noop, insertBefore: noop, setAttribute: noop, removeAttribute: noop,
		addEventListener: noop, removeEventListener: noop, getBoundingClientRect: () => ({ width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600 }),
		contains: () => false, closest: () => null, querySelector: () => null, querySelectorAll: () => [], focus: noop, click: noop,
	});
	const document = {
		head: makeEl(), body: makeEl(), documentElement: makeEl(),
		createElement: makeEl, createTextNode: () => ({}), querySelector: () => null, querySelectorAll: () => [],
		getElementById: () => null, addEventListener: noop, removeEventListener: noop,
		createComment: () => ({}), style: {},
	};
	const g = {
		document,
		navigator: { userAgent: 'node-harness', language: 'zh-CN' },
		location: { href: 'http://127.0.0.1:10726/', origin: 'http://127.0.0.1:10726', protocol: 'http:', host: '127.0.0.1:10726', pathname: '/' },
		addEventListener: (k, f) => { (listeners[k] = listeners[k] || []).push(f); },
		removeEventListener: noop,
		matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop }),
		localStorage: { _m: new Map(), getItem(k) { return this._m.has(k) ? this._m.get(k) : null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } },
		requestAnimationFrame: (f) => setTimeout(f, 0),
		cancelAnimationFrame: noop,
		setTimeout, clearTimeout, setInterval, clearInterval,
		getComputedStyle: () => ({ getPropertyValue: () => '' }),
		ResizeObserver: class { observe() { } unobserve() { } disconnect() { } },
		IntersectionObserver: class { observe() { } unobserve() { } disconnect() { } },
		fetch: async () => ({ ok: false, status: 0, json: async () => ({}), text: async () => '' }),
		console,
	};
	g.window = g;
	g.globalThis = g;
	return g;
}

export function makeReact() {
	let hookIndex = 0;
	const states = [];
	const R = {
		Fragment: Symbol('Fragment'),
		createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
		useState: (init) => {
			const i = hookIndex++;
			if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
			return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
		},
		useRef: (v) => ({ current: v }),
		useEffect: () => { hookIndex++; },
		useLayoutEffect: () => { hookIndex++; },
		useMemo: (f) => f(),
		useCallback: (f) => f,
		useContext: () => ({}),
		createContext: (v) => ({ _v: v, Provider: null, Consumer: null }),
		useReducer: (r, init) => [init, () => { }],
		memo: (c) => c,
		forwardRef: (c) => c,
		Children: { toArray: (c) => (Array.isArray(c) ? c : [c]).flat().filter((x) => x !== null && x !== undefined) },
	};
	// legacy 里的老式类组件（如 pv_lab 的 PvSafe 错误边界）要能 extends React.Component。
	// 只给装载期需要的最小语义：props / state / setState + 空生命周期，不做真实调度。
	class Component {
		constructor(props) { this.props = props || {}; this.state = {}; }
		setState(updater, cb) {
			const next = typeof updater === 'function' ? updater(this.state, this.props) : updater;
			this.state = Object.assign({}, this.state, next);
			if (typeof cb === 'function') cb();
		}
		forceUpdate(cb) { if (typeof cb === 'function') cb(); }
		render() { return null; }
		componentDidMount() { }
		componentDidUpdate() { }
		componentWillUnmount() { }
		shouldComponentUpdate() { return true; }
		static getDerivedStateFromError() { return null; }
		static getDerivedStateFromProps() { return null; }
	}
	R.Component = Component;
	R.PureComponent = Component;
	return R;
}

/** 装载产物，返回 { exports, factory, requireCalls }。 */
export function loadPlugin() {
	const src = fs.readFileSync(path.join(PKG, 'lib', 'client.js'), 'utf8');
	const env = makeEnv();
	const React = makeReact();
	const requireCalls = [];
	let loaded = null;
	const sandbox = { window: env, document: env.document, React, console, setTimeout, clearTimeout, setInterval, clearInterval };
	env.__ModuleLoader__ = { load: (m) => { loaded = m; } };
	sandbox.window.__ModuleLoader__ = env.__ModuleLoader__;
	const requireStub = (name) => {
		requireCalls.push(name);
		if (name === 'react') return React;
		if (name === 'react-dom') return { createPortal: (x) => x, render: () => { }, createRoot: () => ({ render: () => { }, unmount: () => { } }) };
		if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { }, unmount: () => { } }) };
		throw new Error('harness 未提供的依赖：' + name);
	};
	const fn = new Function('window', 'document', 'React', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'localStorage', 'navigator', 'location', src);
	fn(env, env.document, React, console, setTimeout, clearTimeout, setInterval, clearInterval, env.localStorage, env.navigator, env.location);
	if (!loaded) throw new Error('产物没有调用 window.__ModuleLoader__.load');
	const exports = loaded.factory(requireStub);
	return { exports, meta: loaded, requireCalls };
}
