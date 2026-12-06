// lib/tools.js — 暴露给 agent 的三个工具：状态、批量下载、去重。
// 下载/去重都走 TaskCenter：和 /douyin-toolkit 面板共用同一份任务状态。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PRESETS, analyzeOne, expandPath, ffmpegStatus } from './dedupe.js'

const OBJECT = { type: 'object', additionalProperties: true }

function text(lines) {
  return [{ type: 'text', text: Array.isArray(lines) ? lines.join('\n') : String(lines) }]
}

function sizeText(bytes) {
  const value = Number(bytes) || 0
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)}GB`
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`
  if (value >= 1024) return `${(value / 1024).toFixed(0)}KB`
  return `${value}B`
}

function titleOf(item) {
  return String(item.title || item.input || item.awemeId || '').split('\n')[0].slice(0, 40)
}

function secondsText(ms) {
  return `${(Number(ms || 0) / 1000).toFixed(1)}s`
}

function appliedText(applied) {
  if (!applied || !Object.keys(applied).length) return '跟随档位'
  return Object.entries(applied)
    .map(([key, value]) => `${key}=${typeof value === 'boolean' ? (value ? '开' : '关') : value}`)
    .join(' · ')
}

const PRESET_ENUM = ['clarity', 'balanced', 'shield']

export function createTools({ config, browser, center, ctx }) {
  const defaultOutputDir = expandPath(config.outputDir) || join(homedir(), 'Downloads', '抖音素材')

  return [
    {
      name: 'douyin_kit_status',
      description:
        '查看「抖音素材工具箱」状态：ffmpeg/Chrome 是否可用、默认下载目录、并发数、去重档位。处理前可先调用确认环境。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: OBJECT,
        render: (_args, value) =>
          text(
            [
              `ffmpeg：${value.ffmpeg.ok ? value.ffmpeg.version : '不可用'}${value.ffmpeg.path ? ` · ${value.ffmpeg.path}` : ''}`,
              `浏览器：${value.chrome.available ? value.chrome.path : '未找到（下载会退化为 540p feed 通道）'}`,
              `默认下载目录：${value.outputDir} · 并发 ${value.concurrency}`,
              `去重档位：${value.presets.map((item) => `${item.id}（${item.label}）`).join(' / ')}`,
              '面板：侧栏「抖音素材工具箱」页面（下载/去重任务、进度、成片对比）',
            ].join('\n'),
          ),
      },
      async execute() {
        return {
          ffmpeg: ffmpegStatus(),
          chrome: { available: browser.available, path: browser.chromePath, headless: browser.headless },
          outputDir: defaultOutputDir,
          concurrency: center.defaultConcurrency,
          presets: PRESETS,
        }
      },
    },

    {
      name: 'douyin_download',
      description:
        '批量下载抖音作品（无水印、尽量最高画质，支持并发与断点续传）：支持作品链接、v.douyin.com 短链、纯作品 ID 或分享文案。逐条返回标题、分辨率、大小和落盘路径；dryRun=true 只解析不下载。任务会同步显示在侧栏面板。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: '作品链接 / 短链 / 作品 ID / 分享文案，一条一条传；最多 50 条',
            items: { type: 'string', description: '单条链接、短链、作品 ID 或分享文案' },
          },
          outputDir: { type: 'string', description: '输出目录（绝对路径或 ~ 开头）；默认用插件配置的下载目录' },
          quality: {
            type: 'string',
            enum: ['best', '1080p', '720p', '540p'],
            description: '画质上限：best 取最高（通常 1080p/2K）；其余为目标短边。默认 best',
          },
          concurrency: { type: 'number', description: '同时下载条数（1-5，默认 3）' },
          skipExisting: { type: 'boolean', description: '同名成品已存在则跳过（默认 false）' },
          dryRun: { type: 'boolean', description: '只解析标题/分辨率/时长，不下载。默认 false' },
        },
        required: ['items'],
        additionalProperties: false,
      },
      output: {
        schema: OBJECT,
        render: (_args, value) => {
          const lines = [`目录：${value.outputDir}（质量：${value.quality} · 并发 ${value.concurrency}${value.dryRun ? ' · 仅解析' : ''}）`]
          for (const item of value.results) {
            if (item.state === 'error') {
              lines.push(`✗ ${item.input}：${item.error}`)
              continue
            }
            if (item.state === 'skipped') {
              lines.push(`↷ ${titleOf(item)}：已存在，跳过 → ${item.path}`)
              continue
            }
            if (item.state === 'canceled') {
              lines.push(`⊘ ${item.input}：已取消`)
              continue
            }
            const head = titleOf(item)
            const detail = [
              item.width && item.height ? `${item.width}x${item.height}` : item.quality || '',
              item.durationSec ? `${Number(item.durationSec).toFixed(1)}s` : '',
              item.sizeBytes ? sizeText(item.sizeBytes) : '',
              item.source === 'feed' ? `feed 540p${item.browserFallback ? `（${item.browserFallback}）` : ''}` : '',
            ]
              .filter(Boolean)
              .join(' · ')
            lines.push(item.path ? `✓ ${head}（${detail}）→ ${item.path}` : `✓ ${head}（${detail}）`)
          }
          const ok = value.results.filter((item) => ['done', 'skipped'].includes(item.state)).length
          lines.push(`共 ${value.results.length} 条，成功 ${ok} 条`)
          return text(lines)
        },
      },
      async execute(args) {
        const items = (Array.isArray(args.items) ? args.items : [])
          .map((item) => String(item || '').trim())
          .filter(Boolean)
          .slice(0, 50)
        if (!items.length) throw new Error('items 至少给一条作品链接、短链或作品 ID')
        const quality = ['best', '1080p', '720p', '540p'].includes(args.quality) ? args.quality : 'best'
        const batch = center.startDownload({
          items,
          outputDir: args.outputDir || '',
          quality,
          concurrency: args.concurrency,
          skipExisting: Boolean(args.skipExisting),
          dryRun: Boolean(args.dryRun),
        })
        ctx.logger?.info?.(`[douyin-toolkit] 下载批次 ${batch.id}：${items.length} 条`)
        const finished = await center.waitDownload(batch.id)
        return {
          outputDir: finished.outputDir,
          quality: finished.quality,
          concurrency: finished.concurrency,
          dryRun: finished.dryRun,
          results: finished.items,
        }
      },
    },

    {
      name: 'video_dedupe',
      description:
        '对本地视频做去重/二创处理（暗水印抑制 + 裁切缩放/镜像/旋转/帧率抖动/噪声等扰动）。三档预设：clarity 最清晰、balanced 推荐、shield 防回捞；params 可覆盖单项扰动。返回成品路径、暗纹分析、实际参数；dryRun=true 只分析暗纹不出片（不进面板队列）。',
      parameters: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            description: '本地视频绝对路径（最多 10 个，逐个串行处理）',
            items: { type: 'string', description: '视频绝对路径' },
          },
          preset: {
            type: 'string',
            enum: PRESET_ENUM,
            description: 'clarity 最清晰（只压暗纹，不动几何）/ balanced 推荐 / shield 防回捞（扰动最强）。默认 balanced',
          },
          outputDir: { type: 'string', description: '成品目录（默认源文件同级的 dedupe/）' },
          seed: { type: 'number', description: '随机种子：同 seed 可复现几何扰动；默认随机' },
          params: {
            type: 'object',
            description: '高级参数覆盖；不传的项跟随档位预设。0 / "none" 表示关闭该项',
            properties: {
              crop: { type: 'number', description: '四周裁切百分比（1-8；0 关闭）' },
              zoom: { type: 'number', description: '周期缩放百分比（1-8；0 关闭）' },
              rotate: { type: 'number', description: '微旋转角度（-3..3 度；0 关闭）' },
              speed: { type: 'number', description: '变速（0.9-1.2，1 不变）' },
              mirror: { type: 'boolean', description: '水平镜像' },
              fpsJitter: { type: 'boolean', description: '帧率 ±0.3% 抖动' },
              audioNoise: { type: 'boolean', description: '叠加极低幅度音频噪声' },
              volume: { type: 'number', description: '音量增益 dB（-10..20）' },
              trimStart: { type: 'number', description: '去头秒数' },
              trimEnd: { type: 'number', description: '去尾秒数' },
              color: { type: 'string', enum: ['none', 'light', 'medium', 'strong'], description: '色彩微调' },
              sharpen: { type: 'string', enum: ['none', 'light', 'medium', 'strong'], description: '锐化' },
              noise: { type: 'string', enum: ['none', 'light', 'medium', 'strong'], description: '画面噪声' },
              resolution: { type: 'string', enum: ['keep', '1080p', '720p', '2k'], description: '统一输出分辨率' },
              hq: { type: 'boolean', description: '画质优先编码' },
              randomize: { type: 'boolean', description: '在档位范围内随机化各参数' },
            },
            additionalProperties: false,
          },
          dryRun: { type: 'boolean', description: '只做暗纹分析，不出片。默认 false' },
          skipDewm: { type: 'boolean', description: '跳过暗水印抑制，只做原创化处理（对照组）。默认 false' },
        },
        required: ['files'],
        additionalProperties: false,
      },
      output: {
        schema: OBJECT,
        render: (_args, value) => {
          const lines = [`去重档位：${value.preset}`]
          for (const item of value.results) {
            if (item.state === 'error') {
              lines.push(`✗ ${item.file}：${item.error}`)
              continue
            }
            if (item.analysis && !item.output) {
              const mark = item.analysis.hasMark
                ? `检出暗纹（占比 ${(Number(item.analysis.markRatio) * 100).toFixed(2)}%）`
                : '未检出静止暗纹'
              lines.push(`分析 ${item.file}：${mark}`)
              continue
            }
            const layers = item.layers && item.layers.length ? item.layers.join('+') : '未做暗纹抑制'
            const elapsed = item.startedAt && item.finishedAt ? secondsText(item.finishedAt - item.startedAt) : ''
            const analysis = item.analysis
              ? item.analysis.hasMark
                ? `暗纹 ${(Number(item.analysis.markRatio) * 100).toFixed(2)}%`
                : '无静止暗纹'
              : ''
            lines.push(
              `✓ ${item.file} → ${item.output}\n   ${item.preset || value.preset} · ${item.width}x${item.height} · ${item.outputDuration}s · ${sizeText(item.outputSize)} · 层 ${layers}${elapsed ? ` · ${elapsed}` : ''}\n   参数：${appliedText(item.applied)}${analysis ? ` · ${analysis}` : ''}${item.seed ? ` · seed ${item.seed}` : ''}`,
            )
          }
          lines.push(`共 ${value.results.length} 个文件`)
          return text(lines)
        },
      },
      async execute(args) {
        const files = (Array.isArray(args.files) ? args.files : [])
          .map((item) => String(item || '').trim())
          .filter(Boolean)
          .slice(0, 10)
        if (!files.length) throw new Error('files 至少给一个本地视频绝对路径')
        const preset = PRESET_ENUM.includes(args.preset) ? args.preset : 'balanced'
        const params = { ...(args.params || {}) }
        if (args.dryRun) {
          const results = []
          for (const file of files) {
            try {
              const analysis = await analyzeOne({ file, preset })
              results.push({ file: analysis.file, state: 'analyzed', analysis: analysis.analysis, output: '' })
            } catch (error) {
              results.push({ file, state: 'error', error: error instanceof Error ? error.message : String(error) })
            }
          }
          return { preset, results }
        }
        const job = center.startDedupe({
          files,
          preset,
          params,
          seed: args.seed,
          outputDir: args.outputDir || '',
          skipDewm: Boolean(args.skipDewm),
        })
        ctx.logger?.info?.(`[douyin-toolkit] 去重任务 ${job.id}：${files.length} 个文件 · ${preset}`)
        const finished = await center.waitDedupe(job.id)
        return { preset, results: finished.items }
      },
    },
  ]
}
