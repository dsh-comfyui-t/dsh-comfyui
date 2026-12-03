/**
 * ui/workflow/shared.mjs —— 原生/浏览器两侧都要用的判定
 *
 * nativeWorkflowType 原本住在 native.mjs，而 browser.mjs 需要它；
 * native.mjs 又需要 browser.mjs 的节点目录与浏览面板，形成
 * native <-> browser 的环。函数本体不依赖任何一侧的 UI，搬出来即断。
 */

export function nativeWorkflowType(definition){return Array.isArray(definition?.[0])||definition?.[0]==='COMBO'?'STRING':String(definition?.[0]||'*');}
