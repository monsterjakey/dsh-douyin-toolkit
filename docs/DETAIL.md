# 抖音素材工具箱（dsh-douyin-toolkit）

把原「超量电商工具箱」里两段自用能力搬到 DSH：**批量下载抖音素材** + **去重引擎**。
只做本地素材处理，不含原软件的账号体系、积分计费、千川上传和任何上报。

## 面板

侧栏「抖音素材工具箱」进入主页面，两个页签：

- **下载**：粘贴多条链接 → 选画质/并发/输出目录 → 实时看每条任务的状态、进度、速度、落盘路径；支持取消、重试失败项、移除记录。
- **去重**：勾选已下载素材（也可手填路径）→ 选档位 → 展开高级参数逐项覆盖 → 看每条任务阶段与进度，完成后可左右并排对比「源片 / 成片」。
- 面板限制与工具一致：一次下载最多 50 条、一次去重最多 10 个文件，超出会提示。

面板与 agent 工具共用同一个任务中心（同一份队列），在对话里发起的下载/去重也会出现在页面上。

## 提供三个工具

### `douyin_download` — 批量下载

- 输入：作品链接、`v.douyin.com` 短链、纯作品 ID，或直接粘贴分享文案（一批最多 50 条）。
- 画质：`best`（默认，通常 1080p/2K）/ `1080p` / `720p` / `540p`。
- 输出：`{输出目录}/标题.mp4`，同名自动加 `_2`；返回标题、作者、分辨率、时长、大小、落盘路径。
- **并发**：`concurrency`（1-5，默认 3）；详情请求在 Chrome 内串行，下载并行。
- **断点续传**：网络中断/取消会保留 `.part`，下次同 URL 从断点继续（HTTP Range）。
- `skipExisting: true` 时同名成品已存在直接跳过。
- `dryRun: true` 只解析元数据、不下载，适合先筛素材。

实现分两条通道：

1. **浏览器通道（首选）**：启动本机 Chrome 的 headless 实例打开作品页，等页面自己发出 `/aweme/v1/web/aweme/detail/` 请求后，从 `performance` 拿到这条已签名 URL，用页面 cookie 在 Node 侧重放，取 `bit_rate` 里最高一档的 `play_addr`（无水印）。只需要本机 Chrome/Chromium/Edge/Brave 之一。
2. **feed 通道（兜底）**：`api.amemv.com` 的 Android feed 接口，免 cookie、无需浏览器，但一般只有 540p，结果里会标 `feed 540p`。

> 这是个人研究用途的无登录抓取：平台风控、接口或画质随时可能变化；不保证长期可用，也不要去碰私密/付费内容。

### `video_dedupe` — 去重引擎

对本地视频做两段处理，输出到 `dedupe/`（可用 `outputDir` 改）：

1. **暗水印抑制（dewm，原样移植）**：抽样中值帧提取「跨帧不动的暗纹」，按档位执行
   - L1 时域模板减法（检测不到暗纹自动跳过，避免误伤）
   - L2 DCT 频域抑制、L3 位平面清零
   - L4 亚像素帧间漂移 + 逐帧不相关噪声
   - L5 粒子满铺（balanced/shield）
2. **原创化处理（processor，精简移植）**：按档位生成裁切/缩放/镜像/微旋/帧率抖动/色彩/锐化/噪声/音频噪声等滤镜链，libx264 重编码（CRF 20；`hq=true` 时 18）。只保留本插件实际启用的分支，三档输出与移植前逐字节一致。

三档：`clarity` 最清晰（只压暗纹）、`balanced` 推荐、`shield` 防回捞（扰动最强）。
`dryRun: true` 只输出暗纹分析（是否检出、占比、模板尺寸）；`skipDewm: true` 只做原创化，便于对照。

`params` 可逐项覆盖档位（0 / `none` 表示关闭该项）：

| 参数 | 范围 | 说明 |
|---|---|---|
| `crop` / `zoom` | 1–8（%） | 四周裁切 / 周期缩放 |
| `rotate` | -3–3（度） | 逐镜微旋 |
| `speed` | 0.9–1.2 | 变速（音画同步） |
| `mirror` | 布尔 | 水平镜像 |
| `fpsJitter` | 布尔 | 帧率 ±0.3% 抖动 |
| `audioNoise` | 布尔 | 极低幅度音频噪声 |
| `noise` / `color` / `sharpen` | none/light/medium/strong | 噪声 / 色彩 / 锐化 |
| `resolution` | keep/1080p/720p/2k | 统一输出尺寸（补边） |
| `volume` | -10–20 dB | 音量增益 |
| `trimStart` / `trimEnd` | 秒 | 去头去尾 |
| `hq` / `randomize` | 布尔 | 画质优先 / 档位内随机化 |

## 环境要求

- 本机 **ffmpeg**：发布包不内置（许可证与体积原因）。开发机可放 `vendor/ffmpeg`，正式使用请系统安装（`brew install ffmpeg` / `apt install ffmpeg`），或在配置里指定 `ffmpegPath`。
- 本机 **Chrome**：仅下载的“高画质通道”需要；找不到时自动退到 feed 540p。
- 不需要登录抖音、不需要任何 API Key。

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `ffmpegPath` | 空 | 空 = vendor/ffmpeg → `FFMPEG` 环境变量 → PATH |
| `chromePath` | 空 | 空 = 自动找 Chrome/Chromium/Edge/Brave |
| `headless` | `true` | 下载用的浏览器是否无头 |
| `noSandbox` | `true` | DSH 沙箱下 Chrome 自带 sandbox 起不来，默认关闭 |
| `outputDir` | 空 | 空 = `~/Downloads/抖音素材` |
| `browserTimeoutSec` | `35` | 单条作品详情等待上限 |

## 已知限制

- 下载质量依赖网页详情接口；平台改版会失效，届时需要按新接口调整 `lib/browser.js` / `lib/douyin.js`。
- 只支持视频作品；图文（`images`）会明确报「暂不支持」。
- 去重是「抑制/干扰」而非「去除干净」，不承诺任何平台过审结果；相关平台条款风险由使用者自担。
- 处理是 CPU 重编码：`balanced` 约 2–3 分钟 / 17 秒 1080p，`shield` 约 3–4 分钟；粒子层按 CRF16 保真，成品体积明显变大。
- 抖音连续开页会触发风控（同一 profile 连开 2 个作品页后，第 3 个常超时）：插件每 2 条自动轮换一个 Chrome profile（共 3 个，缓存在 ~/Library/Caches/dsh-douyin-toolkit/profiles），失败还会重启重试一次；仍失败才退到 feed 540p。



## v0.3 精简说明

- 下载详情只保留一条路径：页面 `performance` 里的签名 URL → Node 重放；不再同时维护 Network 事件捕获。
- 去重引擎删掉从不启用的分支（画中画、贴纸/边框、光效、变调、丢帧、MD5/SHA256 尾、分镜模式），三档预设输出经 sha256 校验与精简前完全一致。
- 面板的表单控件与复制按钮收敛为共用组件，行为不变。
