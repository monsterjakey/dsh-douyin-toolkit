# ffmpeg 说明

本目录**不包含** ffmpeg 二进制，发布包与仓库都不会上传它（体积大、且涉及第三方许可证）。

插件按以下顺序查找 ffmpeg：

1. 插件配置 `ffmpegPath`
2. 环境变量 `DOUYIN_KIT_FFMPEG` 或 `FFMPEG`
3. 本目录下的 `vendor/ffmpeg`（仅开发机本地使用，已被 `.gitignore` 忽略）
4. 常见安装位置（`/opt/homebrew/bin/ffmpeg`、`/usr/local/bin/ffmpeg`、`/usr/bin/ffmpeg`）
5. PATH 中的 `ffmpeg`

macOS：`brew install ffmpeg`  
Debian/Ubuntu：`sudo apt install ffmpeg`

如果已有自定义构建，在插件配置里填绝对路径即可。
