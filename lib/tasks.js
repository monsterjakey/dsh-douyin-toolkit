// lib/tasks.js — 下载/去重任务中心（UI 与 agent 工具共用同一份状态）
//
// 职责：
//  - 批量下载：并发、断点续传、跳过已存在，逐条状态/进度回推
//  - 去重：串行处理，阶段（暗纹抑制 / 原创化）+ ffmpeg 进度回推
//  - 媒体白名单：只有本中心产出的文件可以被 /media 读取（拒绝任意路径）
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { downloadBatch } from './douyin.js'
import { dedupeOne, expandPath } from './dedupe.js'

const MAX_KEPT = 20

function now() {
  return Date.now()
}

function recomputeStatus(items) {
  const active = items.some((item) => ['queued', 'resolving', 'downloading', 'analyzing', 'washing', 'encoding'].includes(item.state))
  return active ? 'running' : 'done'
}

export class TaskCenter {
  constructor({ config = {}, browser = null, logger = null } = {}) {
    this.config = config
    this.browser = browser
    this.logger = logger
    this.batches = new Map()
    this.dedupes = new Map()
    this.mediaAllow = new Set()
    this.defaultOutputDir =
      expandPath(config.outputDir) || join(homedir(), 'Downloads', '抖音素材')
    this.defaultConcurrency = Number(config.concurrency) > 0 ? Number(config.concurrency) : 3
  }

  /* ---------------------------------------------------------------- 下载 */

  startDownload({ items, outputDir, quality = 'best', concurrency, skipExisting = false, dryRun = false }) {
    const list = (Array.isArray(items) ? items : []).map((item) => String(item || '').trim()).filter(Boolean).slice(0, 50)
    if (!list.length) throw new Error('至少给一条作品链接、短链或作品 ID')
    const batch = {
      id: `dl_${randomUUID().slice(0, 8)}`,
      createdAt: now(),
      updatedAt: now(),
      outputDir: outputDir ? expandPath(outputDir) : this.defaultOutputDir,
      quality,
      dryRun: Boolean(dryRun),
      skipExisting: Boolean(skipExisting),
      concurrency: Math.min(5, Math.max(1, Number(concurrency) || this.defaultConcurrency)),
      status: 'running',
      items: list.map((input, index) => ({ id: `t${index + 1}`, input, state: 'queued', received: 0, total: 0, speed: 0 })),
      controller: new AbortController(),
    }
    this.batches.set(batch.id, batch)
    this.prune(this.batches)
    this.runDownload(batch).catch((error) => {
      batch.status = 'done'
      batch.error = error instanceof Error ? error.message : String(error)
      for (const item of batch.items) {
        if (!['done', 'error', 'skipped', 'canceled'].includes(item.state)) {
          item.state = 'error'
          item.error = item.error || batch.error
        }
      }
      this.logger?.error?.(`[douyin-toolkit] 下载批次失败：${batch.error}`)
    })
    return batch
  }

  async runDownload(batch) {
    const byId = new Map(batch.items.map((item) => [item.id, item]))
    await downloadBatch({
      items: batch.items.map((item) => item.input),
      outputDir: batch.outputDir,
      quality: batch.quality,
      dryRun: batch.dryRun,
      skipExisting: batch.skipExisting,
      concurrency: batch.concurrency,
      browser: this.browser,
      signal: batch.controller.signal,
      logger: this.logger,
      onTask: (task) => {
        const target = byId.get(task.id)
        if (!target) return
        Object.assign(target, task)
        batch.updatedAt = now()
        if (target.path) this.registerMedia(target.path)
      },
    })
    batch.status = recomputeStatus(batch.items)
    batch.updatedAt = now()
  }

  cancelDownload(batchId) {
    const batch = this.batches.get(batchId)
    if (!batch) throw new Error('批次不存在')
    batch.controller.abort()
    batch.status = 'done'
    for (const item of batch.items) {
      if (['queued', 'resolving', 'downloading'].includes(item.state)) item.state = 'canceled'
    }
    return batch
  }

  retryDownload(batchId) {
    const batch = this.batches.get(batchId)
    if (!batch) throw new Error('批次不存在')
    const inputs = batch.items.filter((item) => item.state === 'error' || item.state === 'canceled').map((item) => item.input)
    if (!inputs.length) throw new Error('这个批次没有失败的任务')
    return this.startDownload({
      items: inputs,
      outputDir: batch.outputDir,
      quality: batch.quality,
      concurrency: batch.concurrency,
      skipExisting: batch.skipExisting,
      dryRun: batch.dryRun,
    })
  }

  removeDownload(batchId) {
    const batch = this.batches.get(batchId)
    if (batch && batch.status === 'running') this.cancelDownload(batchId)
    this.batches.delete(batchId)
  }

  /* ---------------------------------------------------------------- 去重 */

  startDedupe({ files, preset = 'balanced', params = {}, seed = 0, outputDir = '', skipDewm = false }) {
    const list = (Array.isArray(files) ? files : []).map((file) => expandPath(file)).filter(Boolean).slice(0, 10)
    if (!list.length) throw new Error('至少给一个本地视频路径')
    const job = {
      id: `dd_${randomUUID().slice(0, 8)}`,
      createdAt: now(),
      updatedAt: now(),
      preset,
      params: params || {},
      seed: Number(seed) || 0,
      skipDewm: Boolean(skipDewm),
      outputDir: outputDir ? expandPath(outputDir) : '',
      status: 'running',
      items: list.map((file, index) => ({
        id: `d${index + 1}`,
        file,
        state: 'queued',
        phase: '排队中',
        percent: 0,
      })),
      controller: new AbortController(),
    }
    this.dedupes.set(job.id, job)
    this.prune(this.dedupes)
    this.runDedupe(job).catch((error) => {
      job.status = 'done'
      job.error = error instanceof Error ? error.message : String(error)
      for (const item of job.items) {
        if (!['done', 'error', 'canceled'].includes(item.state)) {
          item.state = 'error'
          item.error = item.error || job.error
        }
      }
      this.logger?.error?.(`[douyin-toolkit] 去重任务失败：${job.error}`)
    })
    return job
  }

  async runDedupe(job) {
    for (const item of job.items) {
      if (job.controller.signal.aborted) {
        item.state = 'canceled'
        item.phase = '已取消'
        continue
      }
      item.state = 'washing'
      item.phase = '暗水印抑制中'
      item.startedAt = now()
      this.registerMedia(item.file)
      job.updatedAt = now()
      try {
        const result = await dedupeOne({
          file: item.file,
          preset: job.preset,
          params: job.params,
          seed: job.seed,
          outputDir: job.outputDir,
          skipDewm: job.skipDewm,
          signal: job.controller.signal,
          onPhase: (phase, detail) => {
            item.phase = phase
            if (phase.includes('原创化')) item.state = 'encoding'
            if (detail?.stage === 'wash') {
              item.state = 'washing'
              item.phase = '暗水印抑制中'
            }
            job.updatedAt = now()
          },
          onProgress: (stage, fraction) => {
            const base = stage === 'wash' ? 0 : 35
            const span = stage === 'wash' ? 35 : 65
            item.percent = Math.min(99, Math.round(base + span * fraction))
            job.updatedAt = now()
          },
        })
        item.state = 'done'
        item.phase = '完成'
        item.percent = 100
        item.output = result.output.path
        item.outputSize = result.output.sizeBytes
        item.outputDuration = result.output.durationSec
        item.analysis = result.dewm?.analysis || null
        item.layers = result.dewm?.layers || []
        item.applied = result.applied || {}
        item.seed = result.seed
        item.width = result.output.width
        item.height = result.output.height
        this.registerMedia(result.output.path)
      } catch (error) {
        item.state = job.controller.signal.aborted ? 'canceled' : 'error'
        item.phase = item.state === 'canceled' ? '已取消' : '失败'
        item.error = error instanceof Error ? error.message : String(error)
      }
      item.finishedAt = now()
      job.updatedAt = now()
    }
    job.status = recomputeStatus(job.items)
    job.updatedAt = now()
  }

  cancelDedupe(jobId) {
    const job = this.dedupes.get(jobId)
    if (!job) throw new Error('去重任务不存在')
    job.controller.abort()
    job.status = 'done'
    return job
  }

  removeDedupe(jobId) {
    this.dedupes.delete(jobId)
  }

  /* ---------------------------------------------------------------- 共用 */

  registerMedia(file) {
    if (typeof file === 'string' && file.startsWith('/')) this.mediaAllow.add(file)
  }

  isAllowedMedia(file) {
    return this.mediaAllow.has(file) && existsSync(file)
  }

  prune(map) {
    if (map.size <= MAX_KEPT) return
    const finished = [...map.values()].filter((entry) => entry.status !== 'running').sort((a, b) => a.createdAt - b.createdAt)
    while (map.size > MAX_KEPT && finished.length) map.delete(finished.shift().id)
  }

  snapshot() {
    const publicBatch = (batch) => ({
      id: batch.id,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      outputDir: batch.outputDir,
      quality: batch.quality,
      dryRun: batch.dryRun,
      skipExisting: batch.skipExisting,
      concurrency: batch.concurrency,
      status: batch.status,
      error: batch.error || '',
      items: batch.items,
    })
    const publicJob = (job) => ({
      id: job.id,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      preset: job.preset,
      params: job.params,
      outputDir: job.outputDir,
      skipDewm: job.skipDewm,
      status: job.status,
      error: job.error || '',
      items: job.items,
    })
    return {
      batches: [...this.batches.values()].sort((a, b) => b.createdAt - a.createdAt).map(publicBatch),
      dedupes: [...this.dedupes.values()].sort((a, b) => b.createdAt - a.createdAt).map(publicJob),
      defaultOutputDir: this.defaultOutputDir,
      concurrency: this.defaultConcurrency,
    }
  }

  async waitDownload(batchId, { timeoutMs = 30 * 60 * 1000 } = {}) {
    const batch = this.batches.get(batchId)
    if (!batch) throw new Error('批次不存在')
    const started = now()
    while (batch.status === 'running') {
      if (now() - started > timeoutMs) throw new Error('等待下载超时（仍可稍后在面板查看）')
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    return batch
  }

  async waitDedupe(jobId, { timeoutMs = 60 * 60 * 1000 } = {}) {
    const job = this.dedupes.get(jobId)
    if (!job) throw new Error('去重任务不存在')
    const started = now()
    while (job.status === 'running') {
      if (now() - started > timeoutMs) throw new Error('等待去重超时（仍可稍后在面板查看）')
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    return job
  }

  /** 给媒体接口做 stat 用（避免 api.js 直接依赖 fs/promises）。 */
  async statMedia(file) {
    return stat(file)
  }
}
