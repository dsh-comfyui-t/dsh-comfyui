import { EXPANDER, errText, jget, jpost } from '../core/api.mjs';
import { clientLog } from '../core/feedback.mjs';
import { lsRead, lsWrite } from '../core/user.mjs';
import { PREVIEW_BACKGROUND_OPTIONS, PvErrorNoticeViewport, editorChannel, normalizePreviewBackground } from '../ui/compat.mjs';
import { InpaintFields, InpaintMaskEditor } from '../ui/inpaint.mjs';
import { React, h } from '../ui/react.mjs';
import { ReferenceImageControl, ReferenceImageEditor } from '../ui/reference-image.mjs';
import { RuntimeDashboard } from '../ui/runtime-status.mjs';
import { Scene3DControl } from '../ui/scene3d.mjs';
import { S } from '../ui/styles.mjs';
import { WORKBENCH_MODULES, defaultWorkbenchLayout, moveWorkbenchModule, normalizeWorkbenchLayout, readWorkbenchLayout, resizeWorkbenchRow } from '../ui/workbench-panel.mjs';
import { mountWorkflowEditor } from '../ui/workflow/window.mjs';

/**
 * pv_lab.js —— 把预览版（dsh-comfyui-console-preview）里老版本没有的实验性能力，
 * 以卡片形式挂进 0.8.1 的「实验性功能」页。
 *
 * 挂的是这几件（对应 pv_*.js，来源见 tools/port_preview_lib.mjs）：
 *   1. 资源与生成进度   pv_runtime_status.js    RuntimeDashboard + /runtime/status|events
 *   2. 局部重绘遮罩     pv_inpaint.js           InpaintFields（扩展 / 边缘过渡 / 遮罩编辑）
 *   3. 3D 场景摆姿      pv_scene3d.js           Scene3DControl + /scene3d/* + 原生窗口
 *   4. 图生图 / 参考图  pv_reference_image.js    ReferenceImageControl + ReferenceImageEditor
 *   5. 原生工作流编辑器 pv_workflow_*.js        mountWorkflowEditor + /workflow/*
 *   6. 工作台布局       pv_workbench_layout.js  行比例 / 模块顺序 / 默认值
 *   7. 预览版通知       pv_compat.js            ERROR_NOTICES 视口
 *
 * 每张卡片外面套 PvSafe：任何一张抛错只坏那一张，不会把整个实验性页打黑。
 */

class PvSafe extends React.Component {
	constructor(props) {
		super(props);
		this.state = { err: '' };
	}
	static getDerivedStateFromError(err) {
		return { err: errText(err) || '渲染失败' };
	}
	componentDidCatch(err, info) {
		try { clientLog('pv_lab ' + (this.props.name || '') + ' 渲染失败', err); } catch (e) { }
	}
	render() {
		if (!this.state.err) return this.props.children;
		return h('div', { style: { fontSize: '12px', color: 'var(--c-bad, #d33)', padding: '6px 2px' } },
			(this.props.name || '该卡片') + '没能渲染：' + this.state.err);
	}
}

/** 侧车特性自检：老侧车由 pv_routes 现算，缺哪项直接列出来。 */
function PvFeatureCheck() {
	const [state, setState] = React.useState({ loading: true, data: null, error: '' });
	React.useEffect(() => {
		const ctl = new AbortController();
		jget(EXPANDER + '/feature-check', 8000, ctl.signal)
			.then((data) => setState({ loading: false, data, error: '' }))
			.catch((e) => setState({ loading: false, data: null, error: errText(e) }));
		return () => ctl.abort();
	}, []);
	const rows = state.data ? Object.keys(state.data).sort() : [];
	return h('div', { style: S.card },
		h('span', { style: S.label }, '预览版实验能力自检'),
		h('span', { style: S.dim }, '下面这些接口是从预览版侧车搬过来的；任何一项显示 0 就说明该模块没装上，对应卡片会自己报错。'),
		state.loading ? h('span', { style: S.dim }, '检查中…') : null,
		state.error ? h('span', { style: { fontSize: '12px', color: 'var(--c-bad, #d33)' } }, '自检失败：' + state.error) : null,
		rows.length
			? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '6px' } },
				rows.map((k) => h('span', {
					key: k,
					style: {
						fontSize: '11.5px', padding: '2px 7px', borderRadius: '999px',
						background: state.data[k] ? 'rgba(120,190,110,.16)' : 'rgba(200,70,70,.16)',
						border: '1px solid ' + (state.data[k] ? 'rgba(120,190,110,.45)' : 'rgba(200,70,70,.45)'),
					},
				}, k + '=' + state.data[k])))
			: null);
}

/* ------------------------------------------------------------ 1. 资源与进度 */
function PvRuntimeCard() {
	const [online, setOnline] = React.useState(null);
	React.useEffect(() => {
		let alive = true;
		jget(EXPANDER + '/comfy/online', 5000).then((v) => { if (alive) setOnline(v); }).catch(() => { });
		return () => { alive = false; };
	}, []);
	return h('div', { style: S.card },
		h('span', { style: S.label }, '资源占用与生成进度（已转正到绘图台顶部）'),
		h('span', { style: S.dim }, '采样器回调直接喂给 /runtime/events（SSE），显示显存 / 内存 / 队列与每一步的进度，不再靠轮询 /history 猜。'
		+ '2026-11-23 起已常驻「生成」页顶部并随任务实时刷新；这张卡保留作对照。'),
		h(PvSafe, { name: '运行时状态' }, h(RuntimeDashboard, {
			jobs: [], theme: null, online: online, onOpenTask: null, onReleaseMemory: null,
		})));
}

/* ------------------------------------------------------------ 2. 局部重绘遮罩 */
/* 实验页卡片的设置也按「上次用的」来（2026-11-24 用户要求：不要每次打开都恢复默认）。
   这些卡片原来全是纯组件内 state，刷新就回到 6px / 8px / 空参考图。 */
function pvLabSaved(key, fallback) {
	try { const v = lsRead()[key]; return (v && typeof v === 'object') ? Object.assign({}, fallback, v) : fallback; } catch (e) { return fallback; }
}
function pvLabSave(key, value) {
	try { const u = lsRead(); u[key] = value; lsWrite(u); } catch (e) { /* 存不进就算了，不影响使用 */ }
}

function PvInpaintCard() {
	const [mask, setMask] = React.useState(() => pvLabSaved('pvLabInpaint', { asset: '', mask: null, grow: 6, feather: 8 }));
	const applyMask = (next) => { setMask(next); pvLabSave('pvLabInpaint', next); };
	const [editor, setEditor] = React.useState(false);
	const [background, setBackground] = React.useState(() => normalizePreviewBackground(
		(() => { try { return lsRead().previewBackground; } catch (e) { return ''; } })()));
	return h('div', { style: S.card },
		h('span', { style: S.label }, '局部重绘 · 遮罩扩展与边缘过渡（预览版字段）'),
		h('span', { style: S.dim }, '预览版在遮罩上多两个参数：向外扩几像素、边缘羽化几像素。老版本的手 / 脚重绘是"按画面比例猜框"，这一组是"你自己画哪就重画哪"。'),
		h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
			h('span', { style: { fontSize: '12px', opacity: .8 } }, '预览底色'),
			h('select', {
				value: background, style: { fontSize: '12px', padding: '3px 6px', borderRadius: '6px' },
				onChange: (e) => {
					const v = normalizePreviewBackground(e.target.value);
					setBackground(v);
					try { const u = lsRead(); u.previewBackground = v; lsWrite(u); } catch (err) { }
				},
			}, PREVIEW_BACKGROUND_OPTIONS.map((o) => h('option', { key: o.value, value: o.value }, o.label)))),
		h(PvSafe, { name: '遮罩字段' }, h(InpaintFields, {
			value: mask, disabled: false,
			onChange: (next) => applyMask(next),
			onEdit: () => setEditor(true),
		})),
		h('span', { style: { fontSize: '12px', opacity: .72, marginTop: '6px' } },
			'扩展 ' + mask.grow + 'px · 边缘 ' + mask.feather + 'px · 遮罩：' + (mask.mask ? '已绘制' : '未绘制（先在这里点「绘制遮罩」）')),
		editor ? h(PvSafe, { name: '遮罩编辑器' }, h(InpaintMaskEditor, {
			value: mask, onClose: () => setEditor(false),
			onChange: (next) => applyMask(next), target: { w: 896, h: 1152 },
		})) : null);
}

/* ------------------------------------------------------------ 3. 3D 场景 */
function PvScene3DCard() {
	const [scene, setScene] = React.useState({ enabled: false });
	const [busy, setBusy] = React.useState(false);
	const [note, setNote] = React.useState('');
	async function openWindow() {
		setBusy(true); setNote('');
		try {
			const r = await jpost(EXPANDER + '/scene3d/window', { channel: editorChannel(), origin: location.origin, scene: '', w: 896, h: 1152, draft: true }, 20000);
			setNote(r && r.url ? '窗口已启动：' + r.url : '窗口请求已发出');
		} catch (e) { setNote('打开失败：' + errText(e)); } finally { setBusy(false); }
	}
	return h('div', { style: S.card },
		h('span', { style: S.label }, '3D 场景摆姿'),
		h('span', { style: S.dim }, '预览版带一个 3D 摆姿窗口：摆好人体 → 截图当条件图 → 走 ControlNet。老版本一直只有提示词，这一块是新增的入口。'),
		h(PvSafe, { name: '3D 控制' }, h(Scene3DControl, {
			value: scene, onChange: (next) => setScene(next), onRemove: () => setScene({ enabled: false }),
			onOpen: openWindow, busy: busy, controlnets: [],
		})),
		h('div', { style: S.row },
			h('button', { style: S.btn2, onClick: openWindow, disabled: busy }, busy ? '启动中…' : '打开 3D 编辑窗口'),
			note ? h('span', { style: S.dim }, note) : null));
}

/* ------------------------------------------------------------ 4. 图生图 / 参考图 */
function PvReferenceCard() {
	const [doc, setDoc] = React.useState(() => pvLabSaved('pvLabReference', { asset: '', editorDocument: '' }));
	const applyDoc = (next) => { setDoc(next); pvLabSave('pvLabReference', next); };
	const [editing, setEditing] = React.useState(false);
	return h('div', { style: S.card },
		h('span', { style: S.label }, '图生图 / 参考图编辑器'),
		h('span', { style: S.dim }, '预览版的参考图编辑器带图层、选区、修补、重上色、液化与尺寸引导；老版本的图生图只是"挂一张图"。下面的入口直接吃预览版那套 /references、/reference-documents、/quick-edit 接口。'),
		h(PvSafe, { name: '参考图控制' }, h(ReferenceImageControl, {
			value: doc, onChange: (next) => applyDoc(next), onRemove: () => applyDoc({ asset: '', editorDocument: '' }),
			theme: null, target: { w: 896, h: 1152 }, inpaint: false,
		})),
		h('div', { style: S.row }, h('button', { style: S.btn2, onClick: () => setEditing((v) => !v) }, editing ? '收起编辑器' : '打开参考图编辑器')),
		editing ? h('div', { style: { marginTop: '8px', height: '520px', position: 'relative' } },
			h(PvSafe, { name: '参考图编辑器' }, h(ReferenceImageEditor, {
				value: doc, target: { w: 896, h: 1152 }, theme: null,
				onClose: () => setEditing(false), onSave: () => setEditing(false), onExit: () => setEditing(false),
				saveLabel: '保存',
			}))) : null);
}

/* ------------------------------------------------------------ 5. 工作流编辑器 */
function PvWorkflowCard() {
	const [note, setNote] = React.useState('');
	return h('div', { style: S.card },
		h('span', { style: S.label }, '原生工作流编辑器'),
		h('span', { style: S.dim }, '预览版把 ComfyUI 那套 LiteGraph 画布搬进独立窗口：拖节点、连线、就地改参数，改完仍然存成 DSH 的工作流格式。老版本只能从工作流 JSON 导入。'),
		h('div', { style: S.row },
			h('button', {
				style: S.btn, onClick: async () => {
					setNote('正在打开…');
					try {
						await mountWorkflowEditor(document.body);
						setNote('编辑器已挂载（右上角关闭）');
					} catch (e) { setNote('打开失败：' + errText(e)); }
				},
			}, '打开工作流编辑器'),
			note ? h('span', { style: S.dim }, note) : null));
}

/* ------------------------------------------------------------ 6. 工作台布局 */
function PvWorkbenchCard() {
	const KEY = 'dsh.workbench.layout';
	const [layout, setLayout] = React.useState(() => {
		try { return readWorkbenchLayout(localStorage, KEY); } catch (e) { return defaultWorkbenchLayout(); }
	});
	const save = (next) => {
		const norm = normalizeWorkbenchLayout(next);
		setLayout(norm);
		try { localStorage.setItem(KEY, JSON.stringify(norm)); } catch (e) { }
	};
	return h('div', { style: S.card },
		h('span', { style: S.label }, '工作台布局（行比例 / 模块顺序）'),
		h('span', { style: S.dim }, '预览版把生成页拆成可拖的模块行：提示词、模型、采样、预览、生成后控制。这里的顺序与行比例跟预览版同构，存 localStorage 的 dsh.workbench.layout。'),
		h('div', { style: { display: 'grid', gap: '6px', marginTop: '8px' } },
			layout.rows.map((row, rowIndex) => h('div', {
				key: row.id, style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', flexWrap: 'wrap' },
			},
				h('span', { style: { opacity: .75, minWidth: '88px' } }, '第 ' + (rowIndex + 1) + ' 行'),
				row.modules.map((id) => h('span', {
					key: id, style: { padding: '2px 8px', borderRadius: '999px', border: '1px solid rgba(127,127,127,.35)' },
				}, WORKBENCH_MODULES[id] || id)),
				h('span', { style: { opacity: .6 } }, '比例 ' + Math.round(row.ratio * 100) + '%'),
				h('button', { style: S.btn2, title: '这一行加宽', onClick: () => save(resizeWorkbenchRow(layout, row.id, Math.min(.9, row.ratio + .05))) }, '＋'),
				h('button', { style: S.btn2, title: '这一行收窄', onClick: () => save(resizeWorkbenchRow(layout, row.id, Math.max(.2, row.ratio - .05))) }, '－'))),
			h('div', { style: S.row },
				h('button', {
					style: S.btn2, onClick: () => {
						const first = layout.rows[0], second = layout.rows[1];
						if (!first || !second) return;
						const id = first.modules[first.modules.length - 1];
						if (!id) return;
						save(moveWorkbenchModule(layout, id, second.id, 'before'));
					},
				}, '把首行末位模块挪到下一行'),
				h('button', { style: S.btn2, onClick: () => save(defaultWorkbenchLayout()) }, '恢复默认'),
				h('span', { style: S.dim }, '布局只在 10722 生效；预览版实例仍用自己那份。'))));
}

/* ------------------------------------------------------------ 汇总 */
function PvLabCards() {
	return h(React.Fragment, null,
		h(PvSafe, { name: '特性自检' }, h(PvFeatureCheck)),
		h(PvSafe, { name: '资源与进度' }, h(PvRuntimeCard)),
		h(PvSafe, { name: '局部重绘' }, h(PvInpaintCard)),
		h(PvSafe, { name: '3D 场景' }, h(PvScene3DCard)),
		h(PvSafe, { name: '参考图' }, h(PvReferenceCard)),
		h(PvSafe, { name: '工作流' }, h(PvWorkflowCard)),
		h(PvSafe, { name: '工作台布局' }, h(PvWorkbenchCard)),
		h(PvSafe, { name: '通知' }, h(PvErrorNoticeViewport)));
}

export { PvLabCards };
