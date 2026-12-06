// dsh-douyin-toolkit — 抖音素材工具箱（Host 半片）
//   1) 批量下载抖音作品（headless Chrome 截获 web 详情接口 → 最高画质无水印档，支持并发/断点续传/跳过已存在）
//   2) 去重引擎（暗水印抑制 dewm + 原创化处理 processor，三档预设 + 高级参数覆盖）
//   3) /douyin-toolkit 页面（client.js）通过 HTTP 接口共用同一个任务中心
import { DouyinBrowser } from './lib/browser.js'
import { createRoutes } from './lib/api.js'
import { createTools } from './lib/tools.js'
import { TaskCenter } from './lib/tasks.js'
import { PRESETS, expandPath, ffmpegStatus, setFfmpegPath } from './lib/dedupe.js'

export const name = 'douyin-toolkit'

/** tools 注册 agent 工具；webServer 提供面板接口。 */
export const inject = ['tools', 'webServer']

export async function apply(ctx, config = {}) {
  setFfmpegPath(config.ffmpegPath || '')

  const browser = new DouyinBrowser({
    chromePath: config.chromePath || '',
    headless: config.headless !== false,
    noSandbox: config.noSandbox !== false,
    profileDir: expandPath(config.profileDir) || '',
    timeoutMs: (Number(config.browserTimeoutSec) > 0 ? Number(config.browserTimeoutSec) : 35) * 1000,
  })

  const center = new TaskCenter({ config, browser, logger: ctx.logger })
  const statusProvider = () => ({
    version: '0.3.0',
    ffmpeg: ffmpegStatus(),
    chrome: { available: browser.available, path: browser.chromePath, headless: browser.headless },
    presets: PRESETS,
    defaultOutputDir: center.defaultOutputDir,
    concurrency: center.defaultConcurrency,
  })

  for (const tool of createTools({ config, browser, center, ctx })) {
    ctx.tools.register(tool)
  }

  const routes = createRoutes({ ctx, center, statusProvider })
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: '/douyin-toolkit', handler: routes.handle }),
    'douyin-toolkit: /douyin-toolkit routes',
  )

  ctx.effect(
    () => () => {
      browser.close().catch(() => {})
    },
    'douyin-toolkit: headless chrome session',
  )

  ctx.logger?.info?.(
    `[douyin-toolkit] ready · v0.3.0 · chrome=${browser.available ? browser.chromePath : '未找到'} · headless=${browser.headless} · concurrency=${center.defaultConcurrency}`,
  )
}
