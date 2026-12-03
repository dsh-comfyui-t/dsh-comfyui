/**
 * ui/regional-colors.mjs —— 局部重绘的区域配色
 *
 * 从 ui/scene3d.mjs 拆出来：reference-image.mjs 要用它，scene3d.mjs 又要
 * reference-image.mjs 的编辑器件，两边成环（环上拿到 undefined 即 React #130）。
 * 纯常量、零依赖，单独一行也算一个模块，换来的是有向无环。
 */
export const REGIONAL_COLORS = ['#ffffff', '#ff3b30', '#34c759', '#007aff', '#ffcc00', '#ff2d95', '#00d4c8', '#a855f7'];
