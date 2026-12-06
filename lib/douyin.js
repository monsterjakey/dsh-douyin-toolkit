// lib/douyin.js — 抖音作品解析与批量下载（无登录、无水印、尽量最高画质）
//
// 两条通道：
//  A. 浏览器通道（首选）：headless Chrome 打开作品页，截获 web detail 接口，
//     能拿到 1080p/2K 档 play_addr.url_list（无水印源片档）。
//  B. feed 通道（兜底）：api.amemv.com 的 Android feed 接口，不要 cookie，
//     但一般只有 540p；浏览器不可用时仍能出片。
import { createWriteStream, existsSync, statSync } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { DouyinBrowser } from './browser.js'

const UA_WEB =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
const UA_APP =
  'com.ss.android.ugc.aweme/255000 (Linux; U; Android 13; zh_CN; Pixel 6; Build/TQ3A.230805.001; Cronet/TTNetVersion:9f0e2f5c 2024-10-12)'

const VIDEO_ID_RE = [
  /(?:www\.)?douyin\.com\/(?:video|note)\/(\d{15,25})/i,
  /(?:www\.)?iesdouyin\.com\/share\/(?:video|note)\/(\d{15,25})/i,
  /modal_id=(\d{15,25})/i,
  /(?:aweme_id|item_ids?)=(\d{15,25})/i,
]

const SHORT_URL_RE = /https?:\/\/v\.douyin\.com\/[A-Za-z0-9_-]+\/?/i

export function extractAwemeId(text) {
  const value = String(text || '').trim()
  for (const pattern of VIDEO_ID_RE) {
    const match = value.match(pattern)
    if (match) return match[1]
  }
  if (/^\d{15,25}$/.test(value)) return value
  return ''
}

function looksLikeUrl(text) {
  return /^https?:\/\//i.test(String(text || '').trim())
}

/** 短链 → 作品 ID：跟随 302，从最终 URL 里取。 */
export async function resolveShortLink(url, { timeoutMs = 15_000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let current = url
    for (let hop = 0; hop < 6; hop++) {
      const response = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'user-agent': UA_WEB, accept: 'text/html,*/*' },
      })
      const id = extractAwemeId(response.headers.get('location') || '')
      if (id) return id
      const location = response.headers.get('location')
      if (!location) {
        const idFromCurrent = extractAwemeId(current)
        return idFromCurrent || ''
      }
      current = new URL(location, current).toString()
      const idFromUrl = extractAwemeId(current)
      if (idFromUrl) return idFromUrl
    }
    return extractAwemeId(current)
  } finally {
    clearTimeout(timer)
  }
}

/** 把一条输入（链接 / 短链 / 纯 ID / 分享文案）解析成作品 ID。 */
export async function parseTarget(input) {
  const text = String(input || '').trim()
  if (!text) throw new Error('空输入')
  const direct = extractAwemeId(text)
  if (direct) return direct
  const shortUrl = text.match(SHORT_URL_RE)
  if (shortUrl) {
    const id = await resolveShortLink(shortUrl[0])
    if (id) return id
    throw new Error('短链解析失败（可能已失效或需要登录）')
  }
  if (looksLikeUrl(text)) throw new Error('链接里没有找到作品 ID（支持 video/note/分享短链）')
  throw new Error('无法识别：请粘贴作品链接、v.douyin.com 短链、分享文案或纯数字作品 ID')
}

/** 兜底：Android feed 接口（免 cookie，画质通常 540p）。 */
export async function fetchAwemeViaFeed(awemeId, { timeoutMs = 20_000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const url =
      `https://api.amemv.com/aweme/v1/feed/?aweme_id=${encodeURIComponent(awemeId)}` +
      '&version_code=25.5.0&app_name=aweme&channel=googleplay&device_platform=android&device_brand=Google&device_model=Pixel_6'
    const response = await fetch(url, { signal: controller.signal, headers: { 'user-agent': UA_APP } })
    const json = await response.json()
    const aweme = json?.aweme_list?.[0]
    if (!aweme) throw new Error(`feed 接口没有返回作品（status_code=${json?.status_code ?? '?'}）`)
    return aweme
  } finally {
    clearTimeout(timer)
  }
}

function qualityLimit(quality) {
  const table = { '1080p': 1080, '720p': 720, '540p': 540 }
  return table[String(quality || 'best')] || 0
}

/** 从 aweme 里挑最高画质、无水印的播放地址。 */
export function pickBestPlay(aweme, quality = 'best') {
  const video = aweme?.video || {}
  const limit = qualityLimit(quality)
  const candidates = []
  const push = (addr, bitrate = 0) => {
    if (!addr || !Array.isArray(addr.url_list) || !addr.url_list.length) return
    const url = addr.url_list[0]
    if (!/^https?:/i.test(String(url))) return
    candidates.push({
      url,
      width: Number(addr.width) || 0,
      height: Number(addr.height) || 0,
      bitrate: Number(bitrate || addr.bit_rate || 0) || 0,
    })
  }
  for (const gear of Array.isArray(video.bit_rate) ? video.bit_rate : []) {
    push(gear.play_addr, gear.bit_rate)
    push(gear.play_addr_h264, gear.bit_rate)
  }
  push(video.play_addr_h264)
  push(video.play_addr)
  push(video.play_addr_265)
  if (!candidates.length) throw new Error('作品没有可下载的视频地址')

  // 画质档按「短边」判断：1080p 竖屏是 1080x1920，短边仍是 1080。
  const shortSide = (item) => Math.min(item.width || item.height, item.height || item.width)
  const usable = limit
    ? candidates.filter((item) => {
        const side = shortSide(item)
        return side > 0 && side <= limit * 1.15
      })
    : candidates
  const pool = usable.length ? usable : candidates
  const longSide = (item) => Math.max(item.width, item.height)
  pool.sort((a, b) => longSide(b) - longSide(a) || shortSide(b) - shortSide(a) || b.bitrate - a.bitrate)
  return pool[0]
}

export function sanitizeName(value, fallback) {
  let name = String(value || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  name = name.replace(/^[. ]+|[. ]+$/g, '')
  if (!name) name = String(fallback || 'video')
  return name.slice(0, 80)
}

/**
 * 下载到 dest：支持断点续传（.part + Range），完成后改名；带进度与中断。
 * 网络中断/取消时保留 .part，下次同 URL 任务自动从断点续传。
 */
export async function downloadFile(url, dest, { signal, onProgress } = {}) {
  await mkdir(dirname(dest), { recursive: true })
  const part = `${dest}.part`
  let existing = 0
  try {
    existing = (await stat(part)).size
  } catch {
    existing = 0
  }

  const headers = {
    'user-agent': UA_WEB,
    referer: 'https://www.douyin.com/',
    accept: 'video/mp4,video/*;q=0.9,*/*;q=0.8',
  }
  if (existing > 0) headers.range = `bytes=${existing}-`

  const response = await fetch(url, { signal, redirect: 'follow', headers })
  if (!response.ok) {
    // 4xx 说明链接过期/风控，断点文件没有复用价值
    if (response.status >= 400 && response.status < 500) await rm(part, { force: true }).catch(() => {})
    throw new Error(`下载失败 HTTP ${response.status}`)
  }

  let start = 0
  if (existing > 0 && response.status === 206) {
    const matched = /^bytes\s+(\d+)-/i.exec(response.headers.get('content-range') || '')
    start = matched ? Number(matched[1]) : existing
    if (start !== existing) start = 0 // 服务器给的起点不同，只能重下
  }
  const length = Number(response.headers.get('content-length')) || 0
  const total = start + length
  const stream = createWriteStream(part, { flags: start > 0 ? 'a' : 'w' })
  let received = start
  let lastTick = 0
  let lastBytes = start
  let lastTime = Date.now()
  try {
    if (response.body) {
      for await (const chunk of Readable.fromWeb(response.body)) {
        received += chunk.length
        if (!stream.write(chunk)) await new Promise((resolve) => stream.once('drain', resolve))
        const now = Date.now()
        if (onProgress && now - lastTick > 500) {
          const speed = Math.max(0, ((received - lastBytes) * 1000) / Math.max(1, now - lastTime))
          lastTick = now
          lastBytes = received
          lastTime = now
          onProgress({ received, total, speed, resumedFrom: start })
        }
      }
    }
    await new Promise((resolve, reject) => stream.end((error) => (error ? reject(error) : resolve())))
    const size = (await stat(part)).size
    if (total && size < total * 0.98) throw new Error(`文件不完整（${size}/${total} 字节），已保留断点`)
    await rename(part, dest)
    return { path: dest, size, contentType: response.headers.get('content-type') || '', resumedFrom: start }
  } catch (error) {
    stream.destroy()
    if (signal?.aborted) throw new Error('已取消下载（断点已保留）')
    throw error
  }
}

/** 简单并发池。 */
export async function mapPool(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(Math.max(1, limit), Math.max(1, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++
      try {
        results[index] = await worker(items[index], index)
      } catch (error) {
        results[index] = { error: error instanceof Error ? error.message : String(error) }
      }
    }
  })
  await Promise.all(runners)
  return results
}

function uniquePath(dir, base, reserved) {
  const candidates = [join(dir, `${base}.mp4`)]
  for (let index = 2; index < 500; index++) candidates.push(join(dir, `${base}_${index}.mp4`))
  for (const candidate of candidates) {
    if (existsSync(candidate) || (reserved && reserved.has(candidate))) continue
    if (reserved) reserved.add(candidate)
    return candidate
  }
  const fallback = join(dir, `${base}_${Date.now()}.mp4`)
  if (reserved) reserved.add(fallback)
  return fallback
}

function sizeOf(file) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

/**
 * 下载一批作品（并发解析/下载，支持断点续传与跳过已存在）。
 * onTask(task) 会在状态每次变化以及下载进度节流时被调用（给 UI 用）。
 */
export async function downloadBatch({
  items,
  outputDir,
  quality = 'best',
  dryRun = false,
  browser = null,
  concurrency = 3,
  skipExisting = false,
  onTask = null,
  signal = null,
  logger = null,
}) {
  const tasks = items.map((input, index) => ({ id: `t${index + 1}`, index, input, state: 'queued' }))
  const reserved = new Set()
  const emit = (task, patch) => {
    Object.assign(task, patch)
    if (!onTask) return
    try {
      onTask({
        id: task.id,
        input: task.input,
        awemeId: task.awemeId || '',
        title: task.title || '',
        author: task.author || '',
        state: task.state,
        received: task.received || 0,
        total: task.total || 0,
        speed: task.speed || 0,
        path: task.path || '',
        sizeBytes: task.sizeBytes || 0,
        width: task.width || 0,
        height: task.height || 0,
        durationSec: task.durationSec || 0,
        source: task.source || '',
        browserFallback: task.browserFallback || '',
        resumedFrom: task.resumedFrom || 0,
        error: task.error || '',
      })
    } catch {
      /* UI 回调异常不影响下载 */
    }
  }

  const browserAvailable = Boolean(browser && browser.available)
  // 详情请求必须串行（同一 Chrome 实例、同一时间只开一个作品标签页）
  let chain = Promise.resolve()
  const serial = (fn) => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }

  // 1) 解析短链/链接
  await mapPool(tasks, 3, async (task) => {
    if (signal?.aborted) {
      emit(task, { state: 'canceled' })
      return
    }
    emit(task, { state: 'resolving' })
    try {
      task.awemeId = await parseTarget(task.input)
      emit(task, { awemeId: task.awemeId })
    } catch (error) {
      emit(task, { state: 'error', error: error instanceof Error ? error.message : String(error) })
    }
  })

  // 2) 取详情 + 下载（并发 N）
  const worker = async (task) => {
    if (task.state === 'error' || task.state === 'canceled') return
    if (signal?.aborted) {
      emit(task, { state: 'canceled' })
      return
    }
    try {
      let aweme = null
      let source = ''
      let browserError = ''
      if (browserAvailable) {
        try {
          const detail = await serial(() => (typeof browser.detailWithRecovery === 'function' ? browser.detailWithRecovery(task.awemeId) : browser.detail(task.awemeId)))
          if (detail.status !== 200) throw new Error(`详情接口 HTTP ${detail.status}`)
          const json = JSON.parse(detail.body || '{}')
          aweme = json?.aweme_detail
          if (!aweme) {
            const reason = json?.filter_detail?.detail_msg || json?.status_msg || json?.status_code
            throw new Error(`没有拿到作品详情${reason ? `（${reason}）` : ''}（可能已删除、私密或需登录）`)
          }
          source = 'web'
        } catch (error) {
          browserError = error instanceof Error ? error.message : String(error)
          logger?.warn?.(`[douyin] ${task.awemeId} 浏览器通道失败：${browserError}`)
        }
      }
      if (!aweme) {
        aweme = await fetchAwemeViaFeed(task.awemeId)
        source = 'feed'
      }
      if (Array.isArray(aweme.images) && aweme.images.length) {
        throw new Error('图文作品暂不支持（当前只下载视频）')
      }
      const play = pickBestPlay(aweme, quality)
      task.title = String(aweme.desc || '').slice(0, 200)
      task.author = aweme.author?.nickname || ''
      task.durationSec = Number(aweme.video?.duration || 0) / 1000
      task.width = play.width
      task.height = play.height
      task.source = source
      task.browserFallback = source === 'feed' ? browserError : ''
      emit(task, { state: 'downloading', quality: `${play.width}x${play.height}` })

      if (dryRun) {
        emit(task, { state: 'done' })
        return
      }

      await mkdir(outputDir, { recursive: true })
      const title = sanitizeName(task.title, task.awemeId)
      if (skipExisting) {
        const existing = join(outputDir, `${title}.mp4`)
        if (existsSync(existing)) {
          emit(task, { state: 'skipped', path: existing, sizeBytes: sizeOf(existing) })
          return
        }
      }
      const dest = uniquePath(outputDir, title, reserved)
      let lastEmit = 0
      const downloaded = await downloadFile(play.url, dest, {
        signal,
        onProgress: (progress) => {
          const now = Date.now()
          task.received = progress.received
          task.total = progress.total
          task.speed = progress.speed
          if (progress.resumedFrom) task.resumedFrom = progress.resumedFrom
          if (now - lastEmit > 700) {
            lastEmit = now
            emit(task, { state: 'downloading' })
          }
        },
      })
      emit(task, {
        state: 'done',
        path: downloaded.path,
        sizeBytes: downloaded.size,
        received: downloaded.size,
        total: downloaded.size,
        resumedFrom: downloaded.resumedFrom || 0,
      })
    } catch (error) {
      if (signal?.aborted) emit(task, { state: 'canceled' })
      else emit(task, { state: 'error', error: error instanceof Error ? error.message : String(error) })
    }
  }

  await mapPool(tasks, Math.min(Math.max(1, concurrency), tasks.length), worker)

  return tasks.map((task) => ({
    input: task.input,
    awemeId: task.awemeId || undefined,
    title: task.title || '',
    author: task.author || '',
    durationSec: task.durationSec || 0,
    width: task.width || 0,
    height: task.height || 0,
    quality: task.width && task.height ? `${task.width}x${task.height}` : '',
    source: task.source || '',
    browserFallback: task.browserFallback || '',
    state: task.state,
    ok: task.state === 'done' || task.state === 'skipped',
    path: task.path || '',
    sizeBytes: task.sizeBytes || 0,
    error: task.error || '',
  }))
}
