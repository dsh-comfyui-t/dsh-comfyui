/**
 * React 与 hyperscript 工厂 —— 插件内所有 UI 模块的公共基座。
 *
 * 任何 UI 模块都这样拿：`import { h, React } from '../ui/react.mjs'`。
 * 不要各自 `require('react')`，否则一份界面里会出现多个 React 运行时。
 *
 * 宿主侧只提供 `require("react")`，React 本身不打进产物；
 * build.mjs 对裸 import 走宿主 require（见 tools/build.mjs）。
 */
import React from 'react';

export const h = React.createElement;
export { React };
