/**
 * styles.mjs —— 全站共享的内联样式表 S（纯数据）与侧栏图标。P2 从 app-util.js 切出。
 * S 是纯对象：改样式不用碰组件；需要新样式在这里加键。
 */
import React from 'react';
const h = React.createElement;

const S = {
	wrap: { padding: "14px 18px 48px", display: "flex", flexDirection: "column", gap: "11px", minHeight: 0, height: "100%", overflowY: "auto", boxSizing: "border-box", background: "var(--c-card)", color: "var(--c-fg)", colorScheme: "light", borderRadius: "10px" },
	row: { display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "flex-end" },
	field: { display: "flex", flexDirection: "column", gap: "4px" },
	label: { fontSize: "12px", opacity: 0.72 },
	sel: { background: "var(--c-panel2)", color: "var(--c-fg)", border: "1px solid var(--c-line)", borderRadius: "6px", padding: "5px 8px", fontSize: "13px", minWidth: "140px", colorScheme: "var(--c-scheme, normal)" },
	inp: { background: "rgba(127,127,127,.14)", color: "inherit", border: "1px solid rgba(127,127,127,.3)", borderRadius: "6px", padding: "5px 8px", fontSize: "13px", width: "88px" },
	ta: { background: "rgba(127,127,127,.12)", color: "inherit", border: "1px solid rgba(127,127,127,.3)", borderRadius: "6px", padding: "8px", fontSize: "12.5px", fontFamily: "ui-monospace,Consolas,monospace", lineHeight: 1.5, resize: "vertical", width: "100%", boxSizing: "border-box" },
	btn: { background: "rgba(90,160,235,.22)", color: "inherit", border: "1px solid rgba(90,160,235,.5)", borderRadius: "6px", padding: "6px 14px", fontSize: "13px", cursor: "pointer" },
	btn2: { background: "rgba(127,127,127,.14)", color: "inherit", border: "1px solid rgba(127,127,127,.35)", borderRadius: "6px", padding: "4px 9px", fontSize: "12px", cursor: "pointer" },
	// 分段控件（视角三档）：三段连体，只有两端圆角，选中填主色
	seg: { display: "inline-flex", border: "1px solid var(--c-line)", borderRadius: "7px", overflow: "hidden", flexShrink: 0 },
	segItem: { padding: "4px 13px", fontSize: "12.5px", cursor: "pointer", border: "none",
	           borderRight: "1px solid var(--c-line)", background: "var(--c-panel2)", color: "var(--c-fg2)" },
	segOn: { background: "var(--c-accent)", color: "var(--c-accent-on)", fontWeight: 600 },
	chip: { background: "rgba(127,127,127,.14)", border: "1px solid rgba(127,127,127,.28)", borderRadius: "999px", padding: "2px 9px", fontSize: "12px", cursor: "pointer" },
	card: { border: "1px solid rgba(127,127,127,.25)", borderRadius: "8px", padding: "10px 12px", display: "flex", flexDirection: "column", gap: "8px" },
	ok: { color: "var(--c-ok)" }, bad: { color: "var(--c-bad)" }, warn: { color: "var(--c-warn)" },
	dim: { opacity: 0.65, fontSize: "12px" },
	scrollBox: { display: "flex", flexWrap: "wrap", gap: "5px", maxHeight: "130px", overflowY: "auto" },
	tab: { padding: "5px 14px", fontSize: "13px", cursor: "pointer", borderBottom: "2px solid transparent" },
	tabOn: { borderBottomColor: "rgba(90,160,235,.9)", opacity: 1 },
	tabOff: { opacity: 0.55 },
};

function PanelIcon(props) {
	const size = (props && props.size) || 20;
	const active = !!(props && props.active);
	return h("svg", {
		width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
		style: { display: "block", opacity: active ? 1 : 0.72 },
	},
		h("rect", { x: 3, y: 5, width: 18, height: 14, rx: 2.2, strokeWidth: 1.7 }),
		h("path", { d: "M5 16.4l4.2-4.2 3 3 2.4-2.4 4.4 4.2", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" }),
		h("path", { d: "M17.2 3.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z", strokeWidth: 1.3, strokeLinejoin: "round" }));
}

export { S, PanelIcon };
