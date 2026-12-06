// lib/api.js — /douyin-toolkit 前缀下的 HTTP 接口与媒体流
// 接口只给本机面板用：JSON + 视频 Range 流；媒体路径必须先在任务中心登记。
import { createReadStream } from 'node:fs'
import { extname } from 'node:path'

const MAX_JSON = 1024 * 1024

const MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
}

function json(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** 复用 DSH 连接鉴权；loopback（桌面/本机 Web）直接放行。 */
function authorize(ctx, req) {
  const connection = ctx?.get?.('connection')
  if (typeof connection?.requestRejection !== 'function') return true
  if (isLoopback(req.socket?.remoteAddress)) return true
  try {
    return !connection.requestRejection({ headers: req.headers })
  } catch {
    return false
  }
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_JSON) {
      const error = new Error('请求体太大')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (!size) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const error = new Error('请求体不是有效 JSON')
    error.status = 400
    throw error
  }
}

/** 视频/图片流，支持 Range（否则 <video> 拖不动进度条）。 */
async function sendMedia(req, res, center, file) {
  if (!center.isAllowedMedia(file)) return json(res, 404, { error: '文件不在任务产出列表里' })
  let info
  try {
    info = await center.statMedia(file)
  } catch {
    return json(res, 404, { error: '文件不存在' })
  }
  if (!info.isFile()) return json(res, 404, { error: '文件不存在' })
  const mime = MIME[extname(file).toLowerCase()] || 'application/octet-stream'
  res.setHeader('content-type', mime)
  res.setHeader('accept-ranges', 'bytes')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')

  const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, info.size - Number(match[2]))
    const end = match[1] && match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1
    if (start >= info.size || start > end) {
      res.statusCode = 416
      res.setHeader('content-range', `bytes */${info.size}`)
      return res.end()
    }
    res.statusCode = 206
    res.setHeader('content-range', `bytes ${start}-${end}/${info.size}`)
    res.setHeader('content-length', end - start + 1)
    return req.method === 'HEAD' ? res.end() : createReadStream(file, { start, end }).pipe(res)
  }
  res.statusCode = 200
  res.setHeader('content-length', info.size)
  return req.method === 'HEAD' ? res.end() : createReadStream(file).pipe(res)
}

export function createRoutes({ ctx, center, statusProvider }) {
  async function handle(req, res, url) {
    try {
      // 不同 DSH 版本的 prefix handler 签名不一样：有的传第三个参数 url，有的只给 req/res。
      const target = url && typeof url === 'object' && typeof url.pathname === 'string'
        ? url
        : new URL(req.url || '/', 'http://127.0.0.1')
      return await route(req, res, target)
    } catch (error) {
      if (res.headersSent) return
      const status = Number(error && error.status) || 500
      return json(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  async function route(req, res, url) {
    const method = (req.method || 'GET').toUpperCase()
    const path = url.pathname.replace(/^\/douyin-toolkit\/?/, '')
    const parts = path.split('/').filter(Boolean)

    if ((method === 'GET' || method === 'HEAD') && parts[0] === 'media') {
      const file = url.searchParams.get('path') || ''
      return sendMedia(req, res, center, file)
    }

    if ((method === 'GET' || method === 'HEAD') && parts[0] === 'health') {
      return json(res, 200, { ok: true, version: '0.3.0' })
    }

    if (parts[0] !== 'api') return json(res, 404, { error: '接口不存在' })
    if (!authorize(ctx, req)) return json(res, 403, { error: '未授权' })

    const rest = parts.slice(1)
    const body = method === 'POST' || method === 'PUT' ? await readJson(req) : {}

    if (method === 'GET' && rest[0] === 'state') {
      return json(res, 200, { ok: true, config: statusProvider(), ...center.snapshot() })
    }

    if (method === 'POST' && rest[0] === 'downloads' && rest.length === 1) {
      const batch = center.startDownload({
        items: body.items,
        outputDir: body.outputDir || '',
        quality: body.quality || 'best',
        concurrency: body.concurrency,
        skipExisting: Boolean(body.skipExisting),
        dryRun: Boolean(body.dryRun),
      })
      return json(res, 200, { ok: true, batchId: batch.id })
    }
    if (method === 'POST' && rest[0] === 'downloads' && rest[1] === 'cancel') {
      center.cancelDownload(String(body.batchId || ''))
      return json(res, 200, { ok: true })
    }
    if (method === 'POST' && rest[0] === 'downloads' && rest[1] === 'retry') {
      const batch = center.retryDownload(String(body.batchId || ''))
      return json(res, 200, { ok: true, batchId: batch.id })
    }
    if (method === 'POST' && rest[0] === 'downloads' && rest[1] === 'remove') {
      center.removeDownload(String(body.batchId || ''))
      return json(res, 200, { ok: true })
    }

    if (method === 'POST' && rest[0] === 'dedupe' && rest.length === 1) {
      const job = center.startDedupe({
        files: body.files,
        preset: body.preset || 'balanced',
        params: body.params || {},
        outputDir: body.outputDir || '',
        skipDewm: Boolean(body.skipDewm),
      })
      return json(res, 200, { ok: true, jobId: job.id })
    }
    if (method === 'POST' && rest[0] === 'dedupe' && rest[1] === 'cancel') {
      center.cancelDedupe(String(body.jobId || ''))
      return json(res, 200, { ok: true })
    }
    if (method === 'POST' && rest[0] === 'dedupe' && rest[1] === 'remove') {
      center.removeDedupe(String(body.jobId || ''))
      return json(res, 200, { ok: true })
    }

    return json(res, 404, { error: '接口不存在' })
  }

  return { handle }
}
