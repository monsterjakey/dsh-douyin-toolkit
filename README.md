# dsh-douyin-toolkit · 抖音素材工具箱

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：**批量下载抖音作品**（无水印、最高画质、并发 + 断点续传）+ **本地去重引擎**（暗水印抑制 + 三档预设）+ **侧栏面板**（下载队列 / 去重队列 / 源片与成片对比）。

> 仅限个人学习、研究用途。请自行遵守抖音/巨量引擎的平台条款与版权规定；由此产生的账号或法律风险由使用者承担。

## 功能

### 批量下载

- 输入：作品链接、`v.douyin.com` 短链、纯作品 ID，或直接粘贴分享文案（单批最多 50 条）。
- 画质：`best`（通常 1080p/2K）/ `1080p` / `720p` / `540p`；按短边识别，竖屏不会被误判。
- 并发 1–5（默认 3）；详情请求串行、下载并行。
- 断点续传：`.part` + HTTP Range；取消/中断保留断点，重试继续。
- `skipExisting` 跳过同名成品；结果带标题、作者、分辨率、时长、大小、落盘路径。

### 去重引擎

- 暗水印抑制（L1 时域模板减法 / L2 DCT / L3 位平面 / L4 漂移+噪声 / L5 粒子），无暗纹自动跳过 L1。
- 原创化：裁切、缩放、镜像、微旋、帧率抖动、色彩、锐化、噪声、音频噪声。
- 三档预设：`clarity`（最清晰）/ `balanced`（推荐）/ `shield`（防回捞）。
- 高级参数逐项覆盖（`params`），支持同 seed 复现。
- `dryRun` 只做暗纹分析，不出片。

### 面板

侧栏「抖音素材工具箱」：下载队列实时进度、取消/重试/移除；去重任务阶段进度；完成后左右并排播放源片与成片（Range 流），复制成片路径。面板与 agent 工具共用同一个任务中心。

## 环境要求

| 依赖 | 用途 | 说明 |
|---|---|---|
| DeepSeek Harness | 运行插件 | 桌面版 0.2.2-rc 及以上（含插件系统） |
| Google Chrome / Chromium / Edge / Brave | 高画质下载 | 任选其一；用于让页面自己请求带签名的详情接口 |
| ffmpeg | 去重 | **发布包不内置**；`brew install ffmpeg` / `apt install ffmpeg`，或在插件配置里设置 `ffmpegPath` |

平台：macOS / Linux。Windows 尚未适配（Chrome 与 ffmpeg 路径、进程管理需另行处理）。

## 安装

### 方式一：Release 压缩包（推荐）

1. 下载 Release 中的 `dsh-douyin-toolkit-0.3.1.tgz`；
2. 解压：`tar -xzf dsh-douyin-toolkit-0.3.1.tgz`，得到 `package/` 目录；
3. 打开 DSH → **Plugins** → **Add plugin**，选择 `package/` 目录；
4. 启用后刷新页面，侧栏出现「抖音素材工具箱」，对话里也会出现三个工具。

### 方式二：源码目录

```bash
git clone https://github.com/monsterjakey/dsh-douyin-toolkit.git
```

然后用 **Plugins → Add plugin** 选择仓库目录。开发时修改文件后，在插件行上禁用再启用即可热加载 Host 代码；Client 页面代码需要刷新页面。

## 使用

对话里由 agent 调用：

```text
douyin_download  items=[链接1, 短链2, 作品ID3]  quality="best"  concurrency=3
video_dedupe     files=["/path/a.mp4"]  preset="balanced"  params={"crop":2}
douyin_kit_status
```

或直接用侧栏面板操作。下载默认目录 `~/Downloads/抖音素材`；去重成品默认在源文件同级的 `dedupe/`。

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `ffmpegPath` | 空 | 空 = `vendor/ffmpeg` → `FFMPEG` 环境变量 → PATH |
| `chromePath` | 空 | 空 = 自动探测 Chrome/Chromium/Edge/Brave |
| `headless` | `true` | 下载用浏览器是否无头 |
| `noSandbox` | `true` | 某些沙箱环境下 Chrome 自带 sandbox 起不来 |
| `outputDir` | 空 | 空 = `~/Downloads/抖音素材` |
| `profileDir` | 空 | 空 = 自动使用 `~/Library/Caches/dsh-douyin-toolkit/profiles`（3 个轮换） |
| `browserTimeoutSec` | `35` | 单条作品详情等待上限 |
| `concurrency` | `3` | 默认下载并发 |

## 已知限制

- 抖音接口/风控会变；批量越大越容易触发连续开页限制（插件会自动轮换 Chrome profile 并重试，仍失败则退到 540p 的 feed 通道）。
- 只支持视频作品，图文作品会明确报错。
- 去重是 CPU 重编码：17 秒 1080p 素材 balanced 约 2–3 分钟、shield 约 3–4 分钟，体积明显增大。
- 任务状态只在内存中，重启 DSH 会清空队列（磁盘文件保留）。
- 面板 UI 目前只在 macOS 上人工验证过；其他平台如遇布局问题欢迎提 Issue。

## 目录结构

```
index.js              Host 入口：装配、路由、工具注册
client.js             Client 页面：侧栏入口 + 双页签面板
lib/tools.js          agent 工具定义与结果渲染
lib/tasks.js          任务中心（下载/去重状态机、媒体白名单）
lib/browser.js        headless Chrome + CDP + 详情重放
lib/douyin.js         链接解析、画质选择、断点续传下载
lib/dedupe.js         去重编排、参数覆盖、进度
lib/engine/           dewm/grain/presets/processor + ffmpeg 运行时
lib/api.js            HTTP 接口 + Range 媒体流
docs/DETAIL.md        设计与限制说明
```

## License

[MIT License](LICENSE) © 2026 monsterjakey。可自由使用、修改、分发，保留版权与许可声明即可。

ffmpeg 等外部依赖遵循其自身许可证（常见构建为 GPL/LGPL），本仓库不包含这些二进制。
