/* 生成控制二级菜单的样式（2026-11-24）。
 * 为什么不直接搬预览版的 .cc-generation-*：那边 UI_CSS 里 145 处 .cc-generation-* 依赖它自己的
 * 网格布局（.cc-post-notebook / .cc-post-cells / .cc-model-dock），旧版面板结构不同，硬搬会互相打架。
 * 这里自起一套 dgc-* 前缀，只用 OverlayModal 已经传进来的 --cc-* 主题变量，谁都不碰谁。
 */
export const DGC_CSS = `
.dgc{display:flex;flex-direction:column;gap:10px;min-height:0;font-size:12.5px}
.dgc-tabs{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--cc-border,rgba(127,127,127,.25))}
.dgc-tab{font:inherit;font-size:12.5px;padding:4px 10px;border-radius:7px;cursor:pointer;color:var(--cc-fg3,inherit);background:transparent;border:1px solid var(--cc-border,rgba(127,127,127,.35))}
.dgc-tab:hover{background:rgba(127,127,127,.12)}
.dgc-tab.on{font-weight:600;color:var(--cc-fg,inherit);border-color:var(--cc-accent,rgba(120,170,255,.75));background:rgba(120,170,255,.14)}
.dgc-sum{margin-left:auto;font-size:12px;opacity:.72;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:46%}
.dgc-body{display:flex;flex-direction:column;gap:10px;min-height:0;max-height:min(62vh,560px);overflow:auto;padding-right:2px}
.dgc-card{border:1px solid var(--cc-border,rgba(127,127,127,.3));border-radius:9px;padding:9px 11px;background:var(--cc-surface,rgba(127,127,127,.06));display:flex;flex-direction:column;gap:8px}
.dgc-card>header{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dgc-card>header strong{font-size:12.5px;font-weight:600}
.dgc-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dgc-label{font-size:12px;opacity:.78;white-space:nowrap}
.dgc-hint{font-size:12px;opacity:.66;line-height:1.5}
.dgc-num{width:64px;font-size:12px;padding:3px 5px;border-radius:6px;border:1px solid var(--cc-border,rgba(127,127,127,.35));background:var(--cc-input,rgba(127,127,127,.1));color:inherit}
.dgc-sel{font-size:12px;padding:3px 6px;border-radius:6px;border:1px solid var(--cc-border,rgba(127,127,127,.35));background:var(--cc-input,rgba(127,127,127,.1));color:inherit;max-width:100%}
.dgc-btn{font:inherit;font-size:12px;padding:4px 9px;border-radius:7px;cursor:pointer;border:1px solid var(--cc-border,rgba(127,127,127,.4));background:transparent;color:inherit}
.dgc-btn:hover{background:rgba(127,127,127,.14)}
.dgc-btn.on{border-color:var(--cc-accent,rgba(120,170,255,.75));background:rgba(120,170,255,.14);font-weight:600}
.dgc-btn.danger{color:var(--c-bad,#d9534f);border-color:rgba(217,83,79,.45)}
.dgc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px;overflow-y:auto;min-height:110px;max-height:min(42vh,340px);padding-right:2px;align-content:start}
.dgc-thumb{padding:0;border:1px solid var(--cc-border,rgba(127,127,127,.3));border-radius:6px;overflow:hidden;background:var(--cc-surface,rgba(127,127,127,.08));cursor:pointer;aspect-ratio:3/4}
.dgc-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.dgc-thumb[aria-current="true"]{border-color:var(--cc-accent,rgba(120,170,255,.85));border-width:2px}
.dgc-lora{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 8px;border-radius:8px;border:1px solid var(--cc-border,rgba(127,127,127,.28))}
.dgc-lora[data-off="true"]{opacity:.5}
.dgc-lora-name{flex:1 1 160px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px}
.dgc-empty{padding:22px 8px;text-align:center;font-size:12.5px;opacity:.62}
.dgc-size{display:flex;align-items:center;gap:6px;font-size:12px;opacity:.78}
.dgc-ref-status{display:flex;gap:10px;align-items:flex-start}
.dgc-ref-thumb{width:86px;height:86px;flex:none;object-fit:contain;border-radius:8px;border:1px solid var(--cc-border,rgba(127,127,127,.35));background:var(--cc-surface,rgba(127,127,127,.08))}
.dgc-ref-meta{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1 1 auto}
.dgc-ref-name{font-size:12px;word-break:break-all;line-height:1.45;padding:2px 6px;border-radius:6px;background:var(--cc-surface,rgba(127,127,127,.1))}
`;
