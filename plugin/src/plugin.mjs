import { ConsoleSafe } from './app.mjs';
import { PanelIcon } from './ui/styles.mjs';


const inject = ["slots"];
const PANEL_ID = "comfyui";

function apply(ctx) {
	ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
		name: "sidebar.panellist", id: PANEL_ID, order: 100, label: "ComfyUI 绘图",
	}, PanelIcon));
	ctx.slots.inject("main", () => ctx.slots.register({
		name: "main", key: PANEL_ID,
	}, ConsoleSafe));
	ctx.slots.inject("settings.plugins.tab", () => ctx.slots.register({
		name: "settings.plugins.tab", id: "comfyui-console", order: 90, label: "ComfyUI 绘图",
	}, ConsoleSafe));
}

// apply / inject 是插件契约（宿主按名字取），必须都导出。
// 生成器只会自动导出「被其它模块引用」的符号，inject 没人引用于是漏了，
// 这里显式补上 —— 迁移脚本 migrate-final.py 的 EXPORT_FORCE 表要同步记住这一点。
export { apply, inject };
