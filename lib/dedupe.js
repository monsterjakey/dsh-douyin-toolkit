// lib/dedupe.js — 去重引擎（dewm 暗水印抑制 + 原创化处理），从原 Electron 软件移植。
//
// 管线（与原理一致）：
//   1) dewm.analyze 抽样中值帧 → 判断是否存在跨帧静止暗纹（决定 L1 是否启用）
//   2) dewm.wash   L1 时域模板减法 / L2 DCT / L3 位平面 / L4 亚像素漂移+噪声 / L5 粒子
//   3) processor.build  按档位生成几何/色彩/音频扰动滤镜图
//   4) ffmpeg 重编码出片（libx264，crf 20）
// 三档：clarity（最清晰）/ balanced（推荐）/ shield（防回捞）。
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'

const require = createRequire(import.meta.url)
const presets = require('./engine/presets.cjs')
const processor = require('./engine/processor.cjs')
const dewm = require('./engine/dewm.cjs')
const ffmpeg = require('./engine/ffmpeg.cjs')

export const PRESETS = presets.list()

export function setFfmpegPath(value) {
  ffmpeg.setFfmpegPath(value)
}

export function ffmpegStatus() {
  const bin = ffmpeg.resolveBin()
  return { ok: bin.ok, path: bin.path, version: bin.version }
}

export function expandPath(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  if (text === '~') return homedir()
  if (text.startsWith('~/')) return join(homedir(), text.slice(2))
  return text
}

function randomSeed() {
  return Math.floor(Math.random() * 2147483000) + 1
}

function assertPreset(preset) {
  const id = String(preset || 'balanced')
  if (!presets.ORDER.includes(id)) throw new Error(`未知档位 ${id}，可选：${presets.ORDER.join(' / ')}`)
  return id
}

function clampNumber(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.min(max, Math.max(min, n))
}

/**
 * 把工具/UI 传的高级参数映射进 processor 的 orig 字段。
 * 语义：0 或 'none' 表示关闭该扰动；未传表示跟随档位预设。
 * 返回实际生效的值（便于 UI 回显）。
 */
function applyOverrides(proc, params) {
  const o = { ...(proc.orig || {}) }
  const applied = {}
  const p = params || {}
  const has = (key) => p[key] !== undefined && p[key] !== null && p[key] !== ''

  if (has('crop')) {
    const value = clampNumber(p.crop, 0, 8)
    if (value != null) {
      if (value <= 0) {
        delete o.crop
        o.origCrop = false
      } else {
        o.crop = value / 100
        o.origCrop = true
      }
      applied.crop = value
    }
  }
  if (has('zoom')) {
    const value = clampNumber(p.zoom, 0, 8)
    if (value != null) {
      if (value <= 0) {
        delete o.zoom
        o.origZoom = false
      } else {
        o.zoom = value / 100
        o.origZoom = true
      }
      applied.zoom = value
    }
  }
  if (has('rotate')) {
    const value = clampNumber(p.rotate, -3, 3)
    if (value != null) {
      o.rotate = value
      o.origRotate = value !== 0
      applied.rotate = value
    }
  }
  if (has('speed')) {
    const value = clampNumber(p.speed, 0.9, 1.2)
    if (value != null) {
      o.speed = value
      applied.speed = value
    }
  }
  if (has('mirror')) {
    o.mirror = Boolean(p.mirror)
    applied.mirror = o.mirror
  }
  if (has('fpsJitter')) {
    o.origFpsJitter = Boolean(p.fpsJitter)
    applied.fpsJitter = o.origFpsJitter
  }
  if (has('audioNoise')) {
    o.audioNoise = Boolean(p.audioNoise)
    applied.audioNoise = o.audioNoise
  }
  if (has('hq')) {
    o.hq = Boolean(p.hq)
    applied.hq = o.hq
  }
  if (has('volume')) {
    const value = clampNumber(p.volume, -10, 20)
    if (value != null) {
      o.volume = value
      applied.volume = value
    }
  }
  if (has('trimStart')) {
    const value = clampNumber(p.trimStart, 0, 3600)
    if (value != null) {
      o.trimStart = value
      applied.trimStart = value
    }
  }
  if (has('trimEnd')) {
    const value = clampNumber(p.trimEnd, 0, 3600)
    if (value != null) {
      o.trimEnd = value
      applied.trimEnd = value
    }
  }
  for (const key of ['color', 'sharpen', 'noise']) {
    if (!has(key)) continue
    const value = String(p[key])
    const field = key[0].toUpperCase() + key.slice(1)
    if (value === 'none' || value === 'off') {
      delete o[key]
      o[`orig${field}`] = false
      delete o[`orig${field}Val`]
      applied[key] = 'none'
    } else if (['light', 'medium', 'strong'].includes(value)) {
      o[key] = value
      o[`orig${field}`] = true
      applied[key] = value
    }
  }
  if (has('resolution')) {
    const value = String(p.resolution)
    if (['1080p', '720p', '2k'].includes(value)) {
      proc.resolution = value
      applied.resolution = value
    } else if (value === 'keep') {
      delete proc.resolution
      applied.resolution = 'keep'
    }
  }
  if (has('randomize')) {
    o.randomize = Boolean(p.randomize)
    applied.randomize = o.randomize
  }
  proc.orig = o
  return applied
}

function uniqueOutput(dir, base) {
  const first = join(dir, `${base}.mp4`)
  if (!existsSync(first)) return first
  for (let index = 2; index < 500; index++) {
    const candidate = join(dir, `${base}_${index}.mp4`)
    if (!existsSync(candidate)) return candidate
  }
  return join(dir, `${base}_${Date.now()}.mp4`)
}

/** 只做暗纹分析：判断素材有没有跨帧静止暗纹（干跑，不出片）。 */
export async function analyzeOne({ file, preset = 'balanced', signal = null }) {
  const id = assertPreset(preset)
  const source = expandPath(file)
  if (!existsSync(source)) throw new Error('文件不存在：' + source)
  const meta = await ffmpeg.probe(source, signal)
  const { level, opts } = presets.dewmOpts(id)
  const merged = { ...dewm.LEVELS[level], ...(opts || {}) }
  const analysis = await dewm.analyze(source, meta, merged, signal)
  return {
    file: source,
    preset: id,
    width: meta.width,
    height: meta.height,
    durationSec: Number(meta.duration.toFixed(3)),
    hasAudio: meta.hasAudio,
    analysis: {
      hasMark: Boolean(analysis.hasMark),
      markRatio: analysis.markRatio,
      hpEnergy: analysis.hpEnergy,
      mad: analysis.mad,
      sampleCount: analysis.sampleCount,
      templateSize: `${analysis.w}x${analysis.h}`,
    },
  }
}

/**
 * 处理单个视频。
 * @param {object} options
 * @param {string} options.file 源视频绝对路径
 * @param {string} [options.outputDir] 输出目录（默认源文件同级 dedupe/）
 * @param {string} [options.preset] clarity|balanced|shield
 * @param {number} [options.seed] 随机种子（同 seed 可复现几何扰动）
 * @param {boolean} [options.skipDewm] 跳过暗水印抑制，只做原创化（研究对照用）
 */
export async function dedupeOne({ file, outputDir = '', preset = 'balanced', seed = 0, skipDewm = false, params = {}, onPhase = null, onProgress = null, signal = null }) {
  const id = assertPreset(preset)
  const source = expandPath(file)
  if (!existsSync(source)) throw new Error('文件不存在：' + source)
  const seedValue = Number.isFinite(Number(seed)) && Number(seed) > 0 ? Number(seed) : randomSeed()
  const started = Date.now()

  const sourceMeta = await ffmpeg.probe(source, signal)
  const proc = presets.toProc(id)
  // 预设里的 crop 是「百分比」（balanced 1 / shield 3），而 processor.parameters 见到
  // 显式 orig.crop 会按「小数比例」×100，这里先统一成比例，再叠加用户覆盖参数。
  if (proc.orig && proc.orig.crop != null) proc.orig.crop = Number(proc.orig.crop) / 100
  const applied = applyOverrides(proc, params)
  const planParams = presets.dewmOpts(id)
  const outDir = outputDir ? expandPath(outputDir) : join(dirname(source), 'dedupe')
  await mkdir(outDir, { recursive: true })
  const outPath = uniqueOutput(outDir, `${parse(source).name}_${id}`)

  const tmpDir = await mkdtemp(join(tmpdir(), 'douyin-dedupe-'))
  const washed = join(tmpDir, 'washed.mp4')
  try {
    let working = source
    let wash = null
    if (!skipDewm) {
      onPhase && onPhase('暗水印抑制中', { stage: 'wash', percent: 0 })
      const washDuration = Math.max(0.1, sourceMeta.duration)
      wash = await dewm.wash(
        source,
        washed,
        {
          level: planParams.level,
          opts: planParams.opts,
          seed: seedValue,
      applied,
          onProgress: (seconds) => {
            if (onProgress) onProgress('wash', Math.min(0.99, seconds / washDuration))
          },
        },
        signal,
      )
      if (wash?.output && existsSync(wash.output)) working = wash.output
    }

    const workingMeta = await ffmpeg.probe(working, signal)
    const plan = processor.build(proc, workingMeta, seedValue)
    onPhase && onPhase('原创化处理中')

    const hasFilterAudio = String(plan.graph || '').includes('[a]')
    if (plan.filters) {
      const args = ['-y', '-i', working]
      for (const input of plan.inputs || []) {
        if (input.image) args.push('-i', input.image)
        else if (input.lavfi) args.push('-f', 'lavfi', '-t', String(input.duration), '-i', input.lavfi)
      }
      args.push('-filter_complex', plan.graph, '-map', '[v]')
      if (hasFilterAudio) args.push('-map', '[a]')
      else if (workingMeta.hasAudio) args.push('-map', '0:a?', '-c:a', 'copy')
      // 只有用户显式 params.hq=true 才用 CRF18；档位自带的 hq 标记不再隐式改变编码，
      // 否则 clarity + 任一参数覆盖会突然从 CRF20 跳到 CRF18（成品体积成倍变化）。
      const crf = params && params.hq === true ? '18' : '20'
      args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', crf, '-pix_fmt', 'yuv420p')
      args.push('-t', String(plan.duration), '-map_metadata', '-1', outPath)
      await ffmpeg.run(
        args,
        (seconds) => {
          if (onProgress && plan.duration > 0) onProgress('encode', Math.min(0.99, seconds / plan.duration))
        },
        signal,
      )
    } else {
      await copyFile(working, outPath)
    }

    const outMeta = await ffmpeg.probe(outPath, signal)
    return {
      ok: true,
      preset: id,
      presetLabel: presets.get(id).label,
      source: {
        path: source,
        width: sourceMeta.width,
        height: sourceMeta.height,
        durationSec: Number(sourceMeta.duration.toFixed(3)),
        sizeBytes: sourceMeta.size,
      },
      output: {
        path: outPath,
        width: outMeta.width,
        height: outMeta.height,
        durationSec: Number(outMeta.duration.toFixed(3)),
        sizeBytes: outMeta.size,
        bitrate: outMeta.bitrate,
      },
      seed: seedValue,
      applied,
      dewm: wash
        ? {
            level: wash.level,
            layers: wash.layers,
            analysis: wash.analysis,
            params: wash.params,
            elapsedMs: wash.elapsedMs,
          }
        : null,
      plan: {
        filters: Boolean(plan.filters),
        parameters: {
          crop: plan.parameters?.crop ?? null,
          zoom: plan.parameters?.zoom ?? null,
          mirror: Boolean(plan.parameters?.mirror),
          rotate: plan.parameters?.rotate ?? null,
          fpsJitter: plan.parameters?.fpsJitter ?? null,
          speed: plan.parameters?.speed ?? null,
          color: plan.parameters?.color ?? null,
          sharpen: plan.parameters?.sharpen ?? null,
          noise: plan.parameters?.noise ?? null,
          audioNoise: Boolean(plan.parameters?.audioNoise),
        },
      },
      elapsedMs: Date.now() - started,
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

