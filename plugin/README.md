# Comfy Cards Next（dsh-comfy-cards-next）

> 2026-11-03 起正式更名为 **Comfy Cards Next**；旧包名 `dsh-comfyui-console` 停用。
> 包内标识保持不变（localStorage 键、侧车 `service` 名、计划任务 `dsh-comfyui-console-cleanup`），
> 所以已装用户的设置、词库、历史任务都不会因为改名而丢。

DSH 里的 ComfyUI 前端：底模切换、LoRA 多选、提示词扩展、**角色卡 / 风格卡**、LLLite 身份控制、卡包导入导出。

## 新版本提示

在 `config.json` 里填一行 GitHub 仓库全名，插件启动 6 秒后会去问一次有没有新版本：

```json
"updateRepo": "owner/repo"
```

有新版就写在页签上方的状态条里，「实验性功能」页还能看更新说明和 Release 链接。**只提示，不下载不替换** —— 升级仍走 `tools/update.ps1` 或 `dsh plugin`。
没网/走代理时用 `"updateProxy": "http://127.0.0.1:7890"`；不想让插件自动查就 `"updateCheck": false`。

界面分七个页签：**生成 / 风格卡 / 角色卡 / 词库 / 历史 / 预设 / 实验性功能**。最后一个只放只读诊断（侧车与 ComfyUI 体检、诊断包下载、端口缓存清理），不进主流程。

插件只负责"界面 + 编排 + 侧车"，**不含模型**。模型与卡走另外两条分发线（见第 6 节）。

## 1. 环境要求

| 项 | 要求 |
|---|---|
| DSH | 宿主版本不低于 `package.json` 里的 `dsh.minHost`（当前 `0.2.0-rc.2`），且能加载 Cordis 插件（`@deepseek-ai/cordis ^0.5.3`） |
| Node | 随 DSH 自带的版本即可 |
| Python | 3.10+。核心路径**只用标准库**（侧车不依赖 torch）；`Pillow` 强烈建议装（缩略图与卡包封面），`psutil` / `PyYAML` / `ctranslate2` 按需 —— 详见 `requirements.txt`。侧车按职责拆成 9 个模块：`expander.py` 只剩 HTTP 分发，其余见 `sidecar_*.py`（state / util / routes / llm / comfy / config / cards / pack / auth） |
| ComfyUI | 便携版（带 `python_embeded\python.exe`）或普通 clone（带 `main.py`），需有 Anima 节点族 |
| 模型 | 底模 `anima-aesthetic-v1.1`（角色）/ `anima-base-v1.0`（画风）+ `qwen_3_06b_base.safetensors` + `qwen_image_vae.safetensors` |

## 2. 安装

```powershell
# 1) 放进 DSH 主目录
Copy-Item -Recurse . "$env:USERPROFILE\.dsh\plugins\dsh-comfy-cards-next"

# 2) 生成 config.json（自动探测 ComfyUI 与 Python）
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.dsh\plugins\dsh-comfy-cards-next\plugin\install.ps1"

# 3) 在 profile 的 composition 里加一行
#    - insert:
#        - id: comfyui-console
#          name: 'dsh-comfy-cards-next'
#    或：dsh plugin --profile <profile> add "dsh-comfy-cards-next"

# 4) 重启 dsh web 进程（插件代码按进程缓存，刷新页面不够）
# 5) 验证侧车
Invoke-RestMethod http://127.0.0.1:8202/health
```

`install.ps1` 参数：`-ComfyRoot`、`-PythonExe`、`-CardsDir`、`-WorkDir`、`-OutputDir`、`-ComfyPort 8188`、`-SidecarPort 8202`、`-AllowLan`、`-Force`。
没传的项会去常见位置探测；`config.json` 已存在时加 `-Force` 才覆盖。
**首次装载时若没有 `config.json`，插件会按 `config.example.json` 自动生成一份**（填探测到的 comfyRoot/pythonExe/workDir，`cardsDir`/`outputDir` 留给你确认）。

### 2.1 卸载（连残留一起带走）

插件在包外写过四样东西，直接删包会留下它们。`tools/uninstall.ps1` 负责收尾，`package.json` 的 `preuninstall` 已经挂上（`-Auto` 非交互）。

```powershell
# 卸载前手动跑一遍最稳妥（dsh plugin remove 不保证触发 npm 生命周期脚本）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\uninstall.ps1 -DryRun   # 先看要删什么
powershell -NoProfile -ExecutionPolicy Bypass -File tools\uninstall.ps1           # 真删
```

| 处理 | 对象 |
| :-- | :-- |
| 停进程 | 跑 `py\expander.py` 的 pythonw 侧车 |
| 删 | 计划任务 `dsh-comfyui-console-cleanup` |
| 删 | `<comfyMain>\custom_nodes\dsh_post_controls`（装进 ComfyUI 的桥接节点） |
| 先备份再删 | `%LOCALAPPDATA%\DSH\ComfyUIConsole\` → 词库 `tags.sqlite3` 先拷到 `<备份目录>\comfyui-词库备份-<时间戳>\`，校验大小一致才删原目录 |
| 删 | `<comfyRoot>\comfyui-console-data\`（旧版 `console.db` 与 work 日志） |
| 删 | 包内 `work\`（侧车令牌、运行日志） |

**不碰**：角色卡、LoRA、出图目录、ComfyUI 本体与它的工作流、`custom_nodes` 里别人的节点。

开关：`-KeepData`（保留词库与旧数据目录，只清代码侧）、`-DryRun`（只打印）、`-BackupDir <路径>`（改备份落点）、`-TestRoot <目录>`（把全部目标重定向到临时目录演练）、`-FailOnError`（失败时退 1；默认退 0，否则 npm 会中止整次卸载反而删不掉）。

## 3. config.json 字段

| 键 | 含义 | 备注 |
|---|---|---|
| `comfyRoot` | ComfyUI 根目录（`main.py` 或 `python_embeded` 所在） | 可以用 junction 指过去 |
| `pythonExe` | 跑 `expander.py` 的解释器 | 会自动换成同目录的 `pythonw.exe`（不弹黑框）；找不到退回 `python.exe` |
| `workDir` | 日志与缓存（`host-plugin.log`、`sidecar.out/err.log`） | 缺省 = 插件目录 |
| `cardsDir` | 角色卡 JSON 目录，侧车 `/cards` 扫它 | **只在根层扫 `.json`，不递归** |
| `outputDir` | 出图目录 | ComfyUI 的输出目录 |
| `comfyPort` / `sidecarPort` | 端口 | 默认 8188 / 8202 |
| `extraComfyArgs` | 拉起 ComfyUI 时附加的参数 | 8 GB 卡用的那组默认值 |
| `allowLan` | 是否允许**私网段**页面访问侧车 | 默认 `false`；仅放行 10./192.168./172.16-31. |

`credsFile` 只在需要代理下载时才填，留空即可。

## 4. 端口与进程

- **ComfyUI 8188**：按需启动（页面按钮 → `POST /comfy/start`）。
- **侧车 8202**：常驻，插件装载后 4 秒自动拉起；已在跑就跳过。
- 侧车只有标准库依赖，`/health` 能立刻验证。
- 起不来先看 `workDir\host-plugin.log`，再看 `sidecar.err.log`。

## 5. 局域网使用

默认侧车只接受本机页面（`127.0.0.1 / localhost / [::1]`）。从别的机器访问 DSH 页面（`http://192.168.x.x:10722`）时，
浏览器会把该地址作为 `Origin` 发过来，**默认会被 403 拒绝**。要开就给 `config.json` 加 `"allowLan": true` 并重启 dsh web
（或在 `install.ps1` 时加 `-AllowLan`）。只放行私网段，公网地址始终拒绝；服务端脚本/curl 不带 Origin，不受影响。

## 5.1 鉴权与请求体上限（0.7.x 线起重写）

侧车（127.0.0.1:8202）能花 API key（`/expand`）、写卡（`/cards/write`）、停服务（`/comfy/stop`），所以设两道**叠闸**：

| 调用者 | 判据 | 结果 |
|---|---|---|
| 面板（浏览器） | `Origin` 在白名单内 **且** 带 `X-Console-Client: 1` | 放行 |
| 其它网站的页面 | 预检被 ACAO 拒（ACAO 只回显白名单 Origin，不是 `*`） | **请求发不出去** |
| 本机脚本 / curl / 其它软件 | 必须带 `X-Console-Token` | 缺或错 → `401` |
| `OPTIONS`、`/health`、`/version` | 白名单 | 放行 |

为什么两道都要：

- `Origin` 是**客户端可控的请求头**，单看它挡不住任何本机进程（加一行 `Origin: http://127.0.0.1` 就过）。
- 但浏览器**不能**随意设自定义头：带 `X-Console-Client` 的请求必须先过 CORS 预检，而预检的放行权在服务端的 ACAO——
  只回显白名单 Origin 时，`evil.com` 的预检必然失败，浏览器于是根本不会发真实请求。
- 脚本侧没这层保护，所以用 token 抬门槛：**要读盘才能拿到 token**。

**残余风险（如实）**：本机任意进程可以同时伪造 `Origin` 与 `X-Console-Client`。本地进程隔离只能靠 OS 账户权限，
不在本插件能力范围；token 的真实作用是"挡住不读盘的顺手调用"，不是防有权限的本机程序。

token 三级来源：`config.json` 的 `sidecarToken` → `<workDir>\sidecar-token.txt` → 都没有则生成 32 字节 `token_urlsafe` 并落盘。

```powershell
# 脚本调用示例
curl.exe -H "X-Console-Token: <token>" -X POST http://127.0.0.1:8202/expand -d '{}'
```

临时关掉鉴权：`config.json` 里 `"requireToken": false`（仅调试用）。`GET /version` 返回 `tokenRequired` 与 `limits` 便于自查。

请求体上限分档：`MAX_BODY` 8 MB（普通 JSON）、`MAX_BODY_UPLOAD` 256 MB（`/stylecards/unpack`、`/cards/import`、`/cards/selfcontained`）。
超限直接 `413`，**不读请求体**。

> 生成侧的坑与真因见 [`docs/生成经验.md`](docs/生成经验.md)——改 `app.js` / 侧车之前先读它。


## 6. 模型与卡不在这里

| 资产 | 怎么来 |
|---|---|
| 底模三件套 | 自己下（Anima 模型页 / 团队内部盘），放 `ComfyUI\models\{diffusion_models,text_encoders,vae}` |
| 角色 / 画风 LoRA | 放 `ComfyUI\models\loras\`；**放入后必须重启 ComfyUI**（启动时扫描并缓存） |
| LLLite 权重 | 放 `ComfyUI\models\model_patches\`，并在 `cardsDir\lllite-index.json` 登记 |
| 角色卡 / 风格卡 | 分发走 `.dslcard` 全量卡包：拖进页面即解包，LoRA + LLLite 权重 + 控制图一起落地 |

卡包里带不走的只有底模三件套与插件本体，这两样对上表即可。

## 7. 改代码后怎么生效

```powershell
# 界面（src/ 是源码，lib/client.js 是生成物；浏览器只加载后者）
node plugin\tools\build.mjs                 # 从 src/ 的 ESM 打成一个 client.js
node plugin\tools\build.mjs --check         # 只比对是否同步
# 侧车（py/）改完重启 8202
Get-NetTCPConnection -LocalPort 8202 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
# 插件本体（lib/index.js）改完重启 dsh web 进程
```

## 8. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 页面在，但一切接口都失败 | 侧车没起来 | 看 `host-plugin.log`；确认 `pythonExe` 能跑、8202 没被占 |
| `403 forbidden origin` | 从非本机地址访问页面且 `allowLan` 为 false | 见第 5 节 |
| 侧车起来了但 ComfyUI 相关全炸 | `comfyRoot` 指错，或 ComfyUI 没启动 | 页面点启动；确认 `main.py` / `python_embeded` 在 |
| 提交直接 **HTTP 400**，ComfyUI 日志写 `Value not in list: unet_name` | 底模分两条链：编码器类型 `qwen_image`（Anima）走 `UNETLoader` 读 **diffusion_models**，其余走 `CheckpointLoaderSimple` 读 **checkpoints**；把 checkpoint 投给 Anima 分支必被拦 | 面板已内建拦截：底模下拉按当前编码器类型只列对应目录，失配标红并拒绝提交。手改过 config 或换过 ComfyUI 时，核对两个目录各有什么 |
| LoRA 显示 `value_not_in_list` | 放进 loras 后没重启 ComfyUI | 重启 ComfyUI；`lora_name` 带 `.safetensors` |
| 改了 `app.js` 界面没变 | 浏览器只加载 `client.js` | 跑 `node tools/build.mjs``，刷新；仍不变就重启 dsh web |
| 角色卡保存后盘上多一张 | 面板按 `id` 匹配，卡里没有 `id` | 升级到这个版本后重新保存一次，会补齐 `id` |

### ComfyUI 在跑，面板却说「连不上」

提示文字现在会区分两种情况，先看是哪种：

- **「ComfyUI 未运行」** —— 服务确实没起。点右上「启动 ComfyUI」。
- **「ComfyUI 在线，但页面被跨域拒绝」** —— 服务起着，是 ComfyUI 拒绝了这个页面的跨端口请求。

第二种的成因：ComfyUI 的 `create_origin_only_middleware` 会比对 `Host` 与 `Origin` 的端口，不一致就回 403；而那个 403 不经过 CORS 中间件、不带 `Access-Control-Allow-Origin`，浏览器一律报 `TypeError: Failed to fetch`。所以「连不上」其实是「连上了被拒」，去手动跑 `main.py` 也没用——它同样不带 CORS。

**不必改 ComfyUI 源码**：点右上「重启 ComfyUI」，让插件接管启动即可。插件拉起 ComfyUI 时本来就带 `--enable-cors-header *`，跨域自动通。

坚持用绘世启动器或自己的 bat 启动，就得自己在启动参数里加 `--enable-cors-header=*`——**用等号形式**，别写成空格分隔，`nargs='?'` 有可能把下一个参数当成 origin 值吃掉。

排查三步（PowerShell）：

```powershell
# ① 8188 有没有人听
Get-NetTCPConnection -LocalPort 8188 -State Listen
# ② 带 Origin 能不能通（ACAO 为空 = 跨域被拒）
(Invoke-WebRequest http://127.0.0.1:8188/system_stats -Headers @{Origin='http://127.0.0.1:10722'} -UseBasicParsing).Headers['Access-Control-Allow-Origin']
# ③ 侧车怎么看（running / cors 两个字段）
Invoke-RestMethod http://127.0.0.1:8202/comfy/online
```

区分口诀：**带 Origin 403 + 控制台刷 `non matching host and origin` = 跨域；不带 Origin 也失败 = 服务没起。**

## 8.5 工作流支路：二次采样 / 图生图 / 分段编码（0.8.x 线）

「实验性功能」页新增一张「工作流支路」卡，三个开关都在那里。**默认全关，关着的时候发出去的工作流与 0.8 线逐节点一致**，不开的人完全不受影响。

放在实验性页而不是生成页，是因为这三条动的是**工作流节点结构**而不是提示词——用熟了再决定要不要提到主界面。状态是 Console 级的，改完切到「生成」页直接生效，不用刷新。

| 开关 | 节点 | 干什么 | 代价 |
|---|---|---|---|
| 二次采样 | 33 `LatentUpscaleBy` → 34 `KSampler` → 35 `VAEDecode` | latent 放大后再采一遍 | 约慢一倍 |
| 图生图 | 36 `LoadImage` → 37 `VAEEncode` → 主采样 `denoise<1` | 二级面板：从历史挑 / 上传自己的图 | 换 latent 源，不再用空 latent |
| 分段编码 | 41.. / 51.. 各段 `CLIPTextEncode` + 61.. / 71.. `ConditioningCombine` | 提示词按空行切开分别编码 | 节点数随段数增加 |

### 二次采样（hires fix）

和「出图后放大」是两件事，别混：

- **出图后放大**（30/31/32）= ESRGAN 插值，细节是猜的，但快
- **二次采样**（33/34/35）= latent 放大后重跑采样，纹理是**重新生成**的，慢一倍

三条硬约束写在代码注释里，改这块之前先看：

1. 第二遍必须接**同一条 model 链**（含 LoRA、LLLite），换链 = 画风断层
2. 正负条件用同一组，否则构图会漂
3. `denoise` 高了改构图、低了没效果，**0.35~0.55 是可测区间，默认 0.45**

实测（1024×1408 出图 → ×1.5 → 1536×2112，同 seed，Asim 的 Anima 链）：

| denoise | 结果 |
|---|---|
| 0.35 | 最贴原图，细节提升有限 |
| 0.45 | 蕾丝花纹、鞋面编织、发丝分层明显变清晰 |
| 0.55 | 细节最足，但服装材质开始被重新解读 |

**注意**：二次采样会改材质解读——实测针织开衫在 0.45 下被重读成蕾丝镂空。这是这类做法的固有特性，不是 bug。要严格保形就把 denoise 压到 0.3 以下，或者干脆不开。

### 图生图

点「选参考图…」弹二级面板，两个来源：

| 来源 | 怎么走 |
|---|---|
| 从历史选 | 侧车 `GET /outputs?limit=48` 扫 `outputDir`，缩略图走 `/outputs/thumb`，点一张就选中 |
| 上传自己的图 | `<input type="file">` → `FileReader` 读成 dataURL → 侧车解 base64 |

两条路最终都落到同一个地方：`POST /comfy/stage-init` → 复制到 `ComfyUI/input/dsh_init/<名>.png`，返回 `LoadImage` 认的相对路径。

**为什么不直接给绝对路径**：`LoadImage` 只认自己 `input` 目录里的短名，给外面的绝对路径一律 400。所以必须有这一步铺图。

`/comfy/stage-init` 的安全边界：给 `path` 时校验它必须落在 `config.json` 的 `outputDir` 之内（否则这个口子就成了读本机任意文件的通道，已实测越界被拒）；给 `b64` 时文件名做 `[^A-Za-z0-9._-]` 清洗、上限 48 MB。

`denoise` 越低越贴原图（0.6 默认，0.3 以下基本只改质地）。

这条路补的是能力缺口——原来 `denoise` 写死 `1.0`，整条链只有文生图，改图 / 局部重绘 / 风格迁移都做不了。

### 分段编码

提示词按**空行**切开，每段独立 `CLIPTextEncode`，再用 `ConditioningCombine` 串起来。

治的是**静默截断**：单节点塞整条时，超过编码器上限（Anima 的 Qwen3 约 6000 字符，SDXL 只有 600）会从尾部砍掉，`COMPOSITION:` 段一没了构图就全乱。分段之后截断只影响最后一段。

六段式预设（`EMBBED / SUBJECT / ENVIRONMENT / CLOTHINGS / COMPOSITION`）本来就是按 `\n\n` 写的，天然适配。段数上限 8，超了把剩下的并进最后一段。

### 为什么不做「随便手写工作流」

面板里那个「工作流」文本框是**解析回填**用的（`parseWorkflow`：把别人的图读成参数，存成预设），不是提交入口。

不开放裸节点图的原因：卡片机制（LoRA 链、LLLite 注入、提示词预算检查、seed 四模式）全部挂在 `buildGraph` 上，一旦允许存任意图，这些机制会被绕开——出问题没法定位于是哪张卡、哪条支路。所以走的是「可选支路 + 开关」而不是「自由节点」：表达力不如手写，但每张图都可解释。

要做更复杂的事（自定义采样器、DetailDaemon、CFG++），加一条支路比开放自由编辑划算。

## 9. 更新（不要重装）

更新 = **只换代码**，不需要 `dsh plugin remove/add`，不需要改 composition，不丢 `config.json`、`workDir`、`cardsDir`、`outputDir`。

### 9.1 三条更新路径

| 场景 | 做法 |
|---|---|
| 手里有新版目录 / zip / `npm pack` 的 tgz | `.\\tools\\update.ps1 -Source <路径>`（推荐） |
| 新版解到了另一个目录 | 把 profile 里的 junction 指过去：`profiles/<p>/node_modules/dsh-comfy-cards-next` → 新目录，再重启 |
| 发布到 registry | `dsh plugin --profile <p> add dsh-comfy-cards-next@<ver>`，pnpm 直接换目录，依赖名不变 |

`update.ps1` 会：校验包名与版本 → 备份旧 `lib/` `expander.py` `package.json` 到 `.bak-update-<时间戳>/` → 替换 `lib/ tools/ expander.py routes.json cordis.patch.yml install.ps1 README.md CHANGELOG.md config.example.json` 与其它根级 `*.json` → `node --check` + `py_compile` + `dsh --dump-config` → 提示重启。`-DryRun` 只看计划，`-Force` 允许同版本覆盖。

### 9.2 版本与配置版本是两件事

- `package.json` 的 `version`：插件代码版本
- `package.json` 的 `dsh.configVersion`：**配置结构**版本。插件升级时若新增/改名配置键，就把它 +1
- 启动时 `lib/index.js` 会读 `config.json` 的 `configVersion`，落后就**就地迁移**：只补缺失键、不删用户键、不认识的键原样保留，写回一次，幂等。所以配置永远不需要你手动改
- 不想被迁移的键：写在 `config.json` 里任意自定义键即可，迁移和 `_cfg_set()` 都会原样保留（`/version` 的 `unknownConfigKeys` 会列出来）

### 9.3 怎么确认"跑的是哪一版、要不要重启"

```powershell
Invoke-RestMethod http://127.0.0.1:8202/version | Select loaded,disk,stale,configVersion,pid
```

- `loaded`：本进程装载时的版本（模块缓存里那份）
- `disk`：磁盘 `package.json` 现在的版本
- `stale: true` → 包已经换过，但进程还是旧代码，**重启 dsh web** 才生效
- 面板右上底栏也会显示 `vX.Y.Z`，`stale` 时旁边会出现红色「需重启」

ESM 缓存是**按进程**的，所以页面刷新不够；也不要给插件名加 `?rev=N` 当缓存键（会把名字当文件路径、`ERR_MODULE_NOT_FOUND`）。

### 9.4 回滚

`update.ps1` 备份在 `.bak-update-<时间戳>/`（含 `lib/`、`expander.py`、`package.json`）。把它们拷回去，再重启。

## 10. 包名与改名

当前包名是 `dsh-comfy-cards-next`（v0.9.0，已去掉 `private`、带 `files` 白名单与 `dsh` 更新元数据，可 `npm pack` / 拷目录安装）。

再改名要**同时**动五处，漏一处就装载失败：

1. `plugin/package.json` 的 `name`
2. `plugin/lib/index.js` 的 `export const name`
3. `plugin/cordis.patch.yml` 的 `insert.name`
4. `plugin/lib/client.js` 包装头里的 `id:`（由 `tools/build.mjs` 顶部的 `PLUGIN_ID` 常量生成，改 id 请改常量后重跑构建）
5. profile 侧：`profiles/<p>/package.json` 的 `dependencies` 键与 `dsh.profile.bundles` 数组、
   `node_modules/<name>` 的 junction、`node_modules/.package-map.json` 的依赖键、两个 lock 文件的键

改完用 `dsh --profile <p> --dump-config` 复核组合里出现新名、退出码 0，再重启 dsh web。
