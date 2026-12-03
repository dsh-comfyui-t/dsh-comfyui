/**
 * parts.mjs —— 零散 UI 小件：图标、色板、任务动作行。P3a 从 app-branch / app-registry / app-tutorial 切出。
 * 这些件谁都用、自己不依赖别的页面 —— 先抽出来，页面才能互不牵连。
 */
import React from 'react';
const h = React.createElement;
import { S } from './styles.mjs';

/** 图标形状表：提到模块作用域，组件每次渲染只查表，
 *  不再重建 46 个 svg 元素对象（它在列表/按钮/角标里被调用成百上千次）。 */
const shapes = {
        preview: [h("path", {key:1,d:"M4 7h16l-4-4 M20 17H4l4 4 M20 7l-4 4 M4 17l4-4"})],
        language: [h("path", {key:1,d:"m4 20 8-16 8 16 M7 14h10"})],
        pencil: [h("path", {key:1,d:"m15 5 4 4 M4 20l4.5-1 11-11a2.83 2.83 0 0 0-4-4l-11 11L4 20z"})],
        chat: [h("path", {key:1,d:"M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8A8.5 8.5 0 0 1 12.5 3H13a8.48 8.48 0 0 1 8 8v.5z"})],
        x: [h("path", {key:1,d:"M18 6 6 18 M6 6l12 12"})],
        trash: [h("path",{key:1,d:"M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7"})],
        undo: [h("path", {key:1,d:"M9 14 4 9l5-5 M4 9h10a6 6 0 0 1 0 12h-2"})],
        redo: [h("path", {key:1,d:"m15 14 5-5-5-5 M20 9H10a6 6 0 0 0 0 12h2"})],
        pin: [h("path", {key:1,d:"m16 3 5 5-4 1-3 5-4-4 5-3z M10 10l-4 4 M8 16l-5 5 M6 12l6 6"})],
        spinner: [h("path", {key:1,d:"M21 12a9 9 0 1 1-6.22-8.56"})],
        stop: [h("rect", {key:1,x:5,y:5,width:14,height:14,rx:1.5})],
        grip: [h("path", {key:1,d:"M7 8h10 M7 12h10 M7 16h10"})],
        resizeVertical: [h("path", {key:1,d:"M12 3v18 M8 7l4-4 4 4 M8 17l4 4 4-4"})],
        layout: [h("rect", {key:1,x:3,y:3,width:7,height:7,rx:1}),h("rect", {key:2,x:14,y:3,width:7,height:7,rx:1}),h("rect", {key:3,x:3,y:14,width:7,height:7,rx:1}),h("rect", {key:4,x:14,y:14,width:7,height:7,rx:1})],
        folder: [h("path", {key:1,d:"M3 7h7l2 2h9v10H3z M3 7V5h7l2 2"})],
        external: [h("path", {key:1,d:"M14 3h7v7 M21 3l-9 9 M18 13v7H4V6h7"})],
        search: [h("circle", {key:1,cx:11,cy:11,r:7}),h("path", {key:2,d:"m20 20-4-4"})],
        chevronRight: [h("path", {key:1,d:"m9 18 6-6-6-6"})],
        chevronLeft: [h("path", {key:1,d:"m15 18-6-6 6-6"})],
        chevronDown: [h("path", {key:1,d:"m6 9 6 6 6-6"})],
        plus: [h("path", {key:1,d:"M12 5v14 M5 12h14"})],
        sliders: [h("path", {key:1,d:"M4 21v-7 M4 10V3 M12 21v-9 M12 8V3 M20 21v-5 M20 12V3"}),h("path", {key:2,d:"M1 14h6 M9 8h6 M17 16h6"})],
        image: [h("rect", {key:1,x:3,y:3,width:18,height:18,rx:2}),h("circle", {key:2,cx:8.5,cy:8.5,r:1.5}),h("path", {key:3,d:"m21 15-5-5L5 21"})],
        link: [h("path", {key:1,d:"M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1 M14 11a5 5 0 0 0-7.1-.1l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"})],
        file: [h("path", {key:1,d:"M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"}),h("path", {key:2,d:"M14 2v6h6"})],
        refresh: [h("path",{key:1,d:"M20 11a8 8 0 1 0-2.3 6 M20 4v7h-7 M4 13a8 8 0 1 0 2.3-6 M4 20v-7h7"})],
        sort: [h("path",{key:1,d:"M4 7h16 M7 12h10 M10 17h4"})],
        swapSize: [h("path", {key:1,d:"M8 3 4 7l4 4 M4 7h15 M16 21l4-4-4-4 M20 17H5"})],
        // 0.7.165：历史页批量删除模式的勾选标记
        check: [h("path", {key:1,d:"M4 12.5l5 5L20 6.5"})],
        square: [h("rect", {key:1,x:4,y:4,width:16,height:16,rx:3})],
        checkSquare: [h("rect", {key:1,x:4,y:4,width:16,height:16,rx:3}),h("path", {key:2,d:"M8.5 12.2l2.6 2.6 4.6-5"})],
    }

function PromptIcon({name, size = 16}) {
    return h("svg", {width:size,height:size,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",
        strokeWidth:2,strokeLinecap:"round",strokeLinejoin:"round", "aria-hidden":"true",focusable:"false"},
        ...(shapes[name] || shapes.x));
}

function hostPalette(root) {
    if (!root || typeof window === "undefined" || !window.getComputedStyle) return {};
    const fg = rgbOf(window.getComputedStyle(root.parentElement || root).color);
    let bg = null;
    for (let n = root; n && n.nodeType === 1; n = n.parentElement) {
        const c = rgbOf(window.getComputedStyle(n).backgroundColor);
        if (c && c.a >= .95) { bg = c; break; }
    }
    const dark = bg ? luminance(bg) < .18 : fg ? luminance(fg) > .45
        : !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    if (!bg) bg = dark ? {r: 24, g: 27, b: 33} : {r: 248, g: 249, b: 251};
    const ink = (fg && contrastRatio(fg, bg) >= 4.5) ? fg
        : dark ? {r: 236, g: 239, b: 244} : {r: 32, g: 38, b: 48};
    const white = {r:255,g:255,b:255}, black = {r:0,g:0,b:0};
    const lift = dark ? white : black;
    return {
        "--cc-bg": mixHex(bg, bg, 0),
        "--cc-text": mixHex(ink, ink, 0),
        "--cc-muted": mixHex(ink, bg, .37),
        "--cc-surface": mixHex(bg, lift, dark ? .075 : .025),
        "--cc-control": mixHex(bg, lift, dark ? .12 : .035),
        "--cc-hover": mixHex(bg, lift, dark ? .18 : .075),
        "--cc-border": mixHex(bg, ink, dark ? .24 : .19),
        "--cc-accent": dark ? "#8ab7ff" : "#2568bd",
        "--cc-accent-bg": dark ? "#243a56" : "#e2edfc",
        "--cc-accent-text": dark ? "#e7f0ff" : "#174b8b",
        "--cc-ok": dark ? "#75d7a5" : "#15754b",
        "--cc-bad": dark ? "#ff9298" : "#b52f3c",
        "--cc-warn": dark ? "#f2c477" : "#895800",
        "--cc-preview-outline": dark ? "#ffffff" : "#111111",
        "--cc-scheme": dark ? "dark" : "light",
        colorScheme: dark ? "dark" : "light",
    };
}

function TaskAction({busy=false,stopping=false,label,busyLabel,onStart,onStop,disabled=false,style=S.btn2}) {
    return h("span",{className:"cc-task-action"},
        h("button",{type:"button",className:"cc-task-primary",style,disabled:disabled||busy||stopping,onClick:onStart,"aria-busy":busy||stopping},
            busy||stopping?h("span",{className:"cc-icon-spinner","aria-hidden":"true"},h(PromptIcon,{name:"spinner",size:13})):null,
            h("span",{className:"cc-task-label"},stopping?"正在停止…":busy?(busyLabel||label):label)),
        busy||stopping?h("button",{type:"button",className:"cc-task-stop",style:S.btn2,disabled:stopping||!onStop,onClick:onStop,"aria-label":"停止"+label},
            h(PromptIcon,{name:"stop",size:13}),h("span",null,"停止")):null);
}

function rgbOf(value) {
    const m = String(value || "").match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d*\.?\d+))?/i);
    if (!m) return null;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

function luminance(c) {
    if (!c) return 0;
    const linear = (v) => { const n = v / 255; return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4; };
    return .2126 * linear(c.r) + .7152 * linear(c.g) + .0722 * linear(c.b);
}

function contrastRatio(a, b) {
    const x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}

function mixHex(a, b, ratio) {
    const n = (x, y) => Math.round(x * (1 - ratio) + y * ratio).toString(16).padStart(2, "0");
    return "#" + n(a.r, b.r) + n(a.g, b.g) + n(a.b, b.b);
}

export { PromptIcon, hostPalette, TaskAction, rgbOf, luminance, contrastRatio, mixHex };
