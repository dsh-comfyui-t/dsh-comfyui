# 前端架构（0.9.0 线）

> 源码只有一种形态：真正的 ESM（`src/**/*.mjs`）。
> 构建器从 `src/entry.mjs` 出发，按 import 图收集，打成浏览器单文件。
> 产物契约不变：`lib/client.js` 仍是 `window.__ModuleLoader__.load({id, factory})`，
> 宿主加载方式、`require("react")` 外部化、`exports.apply/inject` 一律不动。

## 1. 目录职责

| 路径 | 放什么 | 规则 |
|---|---|---|
| `src/entry.mjs` | 插件入口，导出 `apply` / `inject` | 只做 re-export，不写逻辑 |
| `src/plugin.mjs` | 插件注册：`inject` 声明 + `apply(ctx)` 挂三个槽 | 只依赖 `app.mjs` 与 `ui/styles.mjs` |
| `src/app.mjs` | 错误边界 `TabBoundary` / `RootBoundary`、`ConsoleSafe`、`bootstrap()` | 壳层 |
| `src/core/` | 与框架无关的基础件（store、日志、HTTP、版本、工具） | 不 import `src/pages/**` |
| `src/data/` | 纯数据与纯函数（词库、预设、随机库、工作流、布局引擎、卡片） | **禁止** import React / DOM；Node 可直接 import |
| `src/ui/` | 通用件与样式片段 | 可 import React，但不 import `src/pages/**` |
| `src/pages/` | 页面级模块 | 可 import 上面三者；页与页之间不互相 import（共用件下沉 `src/ui`） |
| `lib/index.js` | **宿主侧**代码（Node ESM），侧车生命周期、Web 路由、Job 绑定 | 改它要重启 `dsh web` |
| `lib/client.js` | **产物**，不要直接编辑 | 改 `src/**` 后 `node tools/build.mjs` |
| `tests/` | Node 门禁测试 | 每次构建后必须全绿 |

**已不存在的东西**：`lib/*.js` 的 legacy 共享作用域、`tools/legacy.json`、
`@legacy` 闭包与注入表。它们随 0.9.0 全量迁移一起删除，见 §5。

## 2. 构建

```powershell
node tools\build.mjs            # 重建 lib/client.js（旧产物备份到 .build-backup/）
node tools\build.mjs --check    # 只比对不写，不一致退 1
node tools\build.mjs --print    # 模块图 + 体积
```

做两件事：

1. **收集**：从 `src/entry.mjs` 出发递归走相对 import，得到模块图。
   只打包**可达**模块——孤儿模块不会进产物，也不会给体积留尸体。
2. **转换**：每个 `.mjs` 包成 `(module, exports, __r)` 闭包；
   相对 import 在生成期烧成绝对键，裸 import（`react`）走宿主 `require`；
   `export` 变成 `exports.X = X`，运行期由 `__r` 惰性求值 + 缓存。

产物身份与入口是 `tools/build.mjs` 顶部的两个常量（`PLUGIN_ID` / `ENTRY`），
不再单独养一份清单文件。

## 3. 门禁（每次改完都跑）

一条命令：

```powershell
node tests\run-all.mjs
```

| 测试 | 保证什么 |
|---|---|
| `tools/build.mjs --check` | 产物与源码一致（"改了源码忘了重建"变红灯） |
| `tests/legacy-equiv.mjs` | 契约（`apply`/`inject`/React 外部化）+ **防丢失**：原 14 个 legacy 文件的特征行仍在产物中、13 个迁移模块全部打包、死代码仍未被引用、体积守卫 |
| `tests/smoke.mjs` | 产物能在 Node 里装载：模块图全解开、`apply/inject` 可调用、React 仍外部化 |
| `tests/data-modules.mjs` | `src/data/*.mjs` 内容断言（词库 289 条、SEG 8 段、随机库 10 组 899 项…） |
| `tests/workbench-layout.mjs` | 工作台布局纯函数：归一化 / 改比例 / 移动 / 对调 / 脏数据 |
| `tests/graph.mjs` | 出图链路 34 条：模型族 / latent 节点 / 两条链 / 缺件报错 / LoRA 串链 / combo 三形态 |
| `tests/components.mjs` | 假 React 真渲染 10 个组件，专抓"漏 import → ReferenceError" |
| `tests/smoke_pv_cards.mjs` | pv 系列组件挂载 |
| `tests/cards.mjs` | 卡片数据层：中文字段 / 特征锁 / conditioning / 内置卡 / 兜底空值 |
| `tests/registry.mjs` | 模型配置归一化 / 路径重映射 / 尺寸 8 倍数 / 分支条件与端口 / 输出筛选 |
| `tests/core-store.mjs` | store 切片 + 回调槽语义 |
| `tests/user-store.mjs` | 存档迁移 / 坏档兜底 / 钩子，词库视图隐藏与自定义分类 |

`tests/harness.mjs` 是给装载类测试用的无浏览器装载器（window/document/React/ResizeObserver 全打桩）。

## 4. 模块地图

| 层 | 模块 | 说明 |
|---|---|---|
| 契约 | `entry` `plugin` `app` | `apply`/`inject`、槽注册、错误边界与 `ConsoleSafe` |
| core | `version` `feedback` `api` `user` `store` `util` `host-bridge` | `CLIENT_VER` 唯一真源；`REG`/`BG`/`waitJob`；侧车拉起 |
| data | `dict` `presets` `graph` `models` `cards` `branch` `last-image` `card-state` `randomlib` `workflow` `library` | 卡片、词库、出图链路、分支状态；全都不认识组件 |
| ui | `styles` `css` `parts` `kit` `theme` `dictcard` `workbench` `workbench-layout` `workbench-panel` `compat` `gen-control` `reference-image` `inpaint` `scene3d` `runtime-status` `workflow/{window,browser,native}` | `S`/`UI_CSS`/小件/选择器/主题/工作台/参考图/3D/工作流窗 |
| pages | `console` `preview` `tutorial` `lab` `models/{index,registry}` | 五个页面 + 在线模型库 |
| vendor | `litegraph` | 第三方画布库 |

**页与页不互相 import**：`console` / `preview` / `tutorial` / `lab` 之间的共用件必须在 `src/ui/`。
它们此前同属一个 13 文件强连通块，迁移时按「共用件下沉 + 单向依赖」拆开。

## 5. 0.9.0 迁移记要（为什么结构变成现在这样）

迁移前是一套「共享作用域拼接」：14 个 `lib/*.js` 被当作一个函数体的片段按序拼成
`@legacy` 闭包，文件之间靠**顶层变量直接可见**互相引用，`tools/legacy.json`
再用 `imports` 表把已迁出的 `src/` 模块反向注入回去。

它带来的三个实际麻烦：

1. **文件不能独立成立。** 实测发现 `app-console.js` 与 `app-library.js` 是
   **同一个函数被切成两半**——`function Console(){` 在 `app-console.js` 第 1 行，
   它的闭合 `}` 在 `app-library.js` 第 2847 行。单独 `node --check` 任一文件都会报错
   （`Unexpected end of input` / `Illegal return statement`），只有拼起来才合法。
2. **引用关系无法静态判定。** 谁用了谁的符号只能靠正则猜，`out`/`s`/`on` 这类
   局部变量会被误判成导出，所以当年必须手工维护 `SURFACE` 表。
3. **死代码不会退场。** `pv_workflow_canvas.js` 所有符号都只在自己文件内自用，
   从未被任何模块引用，但因为「无脑全量拼接」它一直躺在产物里白占约 20 KB。

迁移做的三件事：

- 按真实作用域把 14 个文件转成 13 个 ESM 模块（`console` 合并了被切开的两半；
  `app-library` 尾部的 `inject`/`PANEL_ID`/`apply` 属于插件注册层，单独成 `src/plugin.mjs`）；
- 每个模块显式 `import` / `export`，正文逐字节不动——所以可以用特征行探针验证「没丢代码」；
- 构建器改成按 import 图收集，孤儿模块自然不打包。

**验证口径**：`tests/legacy-equiv.mjs` 从归档的原始文件里抽 78 条最长特征行，
逐条确认仍在产物中；并断言 13 个迁移模块全部出现在产物里。两个方向都堵住，
才不会出现「文件没了但门禁全绿」。

## 6. 加一页

1. 新建 `src/pages/<name>/index.mjs`，导出组件；
2. 需要数据就 `import { … } from '../../data/x.mjs'`，需要通用件就 `import … from '../../ui/x.mjs'`；
3. 在 `src/pages/console.mjs` 或对应页面里挂上入口；
4. `node tools\build.mjs` + `node tests\run-all.mjs` + 浏览器硬刷新。

**注意**：新模块必须从 `entry`（或其下游）可达，否则不会进产物。
**禁止**：页与页互相 import；`src/data/**` 里 import React / DOM。

## 7. 改完怎么生效

| 改了什么 | 怎么生效 |
|---|---|
| `src/**/*.mjs`（前端） | `node tools/build.mjs` → 浏览器硬刷新（**不用重启 dsh**） |
| `lib/index.js`（宿主侧） | 重启 `dsh web` |
| `py/**`（侧车） | 重启 8202 侧车；或在面板里停/启一次 |
| `tools/**`、`tests/**` | 立即生效（下次运行时） |
