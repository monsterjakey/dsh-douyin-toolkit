# dsh-douyin-toolkit v0.3.0

DeepSeek Harness 插件：抖音素材批量下载 + 去重引擎 + 侧栏面板。

## 这个版本

- 无损精简：下载详情只保留一条抓取路径；去重引擎移除未启用分支，三档预设输出与上一版逐字节一致。
- 修复 `hq` 隐式改变 clarity 编码的问题（现在只有显式 `params.hq: true` 才用 CRF18）。
- 整理为可直接安装的插件包。

## 安装

1. 下载本 Release 的 `dsh-douyin-toolkit-0.3.0.tgz`；
2. `tar -xzf dsh-douyin-toolkit-0.3.0.tgz`；
3. DSH → Plugins → Add plugin → 选择解压出的 `package/`；
4. 刷新页面，侧栏出现「抖音素材工具箱」。

## 依赖

- DeepSeek Harness 0.2.2-rc+
- Chrome / Chromium / Edge / Brave（高画质下载）
- ffmpeg（去重；本包不内置，`brew install ffmpeg` 或配置 `ffmpegPath`）

## 注意

仅限个人学习研究。请遵守平台条款与版权规定，风险自担。
