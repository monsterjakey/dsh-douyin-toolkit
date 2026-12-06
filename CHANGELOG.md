# Changelog

## v0.3.1 — 2026-12-06

- 改为 MIT 开源许可。
- 版本号同步到 0.3.1（功能与 v0.3.0 完全一致）。

## v0.3.0 — 2026-12-06

- 无损精简：下载详情改为单路径（页面 `performance` 里的签名 URL → Node 重放），移除并行的 Network 事件抓取链路。
- 去重引擎删除从不启用的分支（画中画、贴纸/边框、光效、变调、丢帧、MD5/SHA256 尾、分镜模式、装饰图模块）。
- 面板表单与复制逻辑收敛为共用组件。
- `hq` 只在显式传 `params.hq: true` 时启用 CRF18，修复 clarity 档 + 参数覆盖导致体积暴涨的问题。
- 三档预设默认输出经 sha256 校验与 v0.2.1 完全一致。
- 整理为可发布的插件包：README、LICENSE、`.gitignore`、vendor 说明；发布包不内置 ffmpeg。

## v0.2.1 — 2026-12-06

- 兼容 DSH `webServer` prefix handler 不传 `url` 的调用方式，修复面板“宿主连接中断”。
- 新增 `GET /douyin-toolkit/health`。
- 面板错误横幅显示真实错误信息。

## v0.2.0 — 2026-12-05

- 新增侧栏面板：下载队列、去重队列、源片/成片并排对比、媒体 Range 流。
- 下载支持并发 1–5、断点续传、跳过已存在、重试失败/取消项。
- 去重新增 `params` 高级参数、`seed`、`skipDewm`。
- 下载详情抓取改用每条一个标签页，加入 Chrome profile 轮换与失败恢复。

## v0.1.0 — 2026-12-04

- 首个版本：批量下载（headless Chrome + CDP）、去重引擎（dewm + processor，三档预设）、三个 agent 工具。
