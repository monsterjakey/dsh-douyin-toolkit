// lib/browser.js — 用本机 Chrome 的 headless 实例读取抖音 web 详情接口。
//
// 抖音的 `/aweme/v1/web/aweme/detail/` 由页面里的 Argus SDK 签名，纯 Node 请求会 403。
// 做法只有一步：让页面自己发一次请求（我们只等它出现在 performance 里），
// 然后把这条已签名的 URL 连同页面 cookie 交给 Node 重放，拿回完整 JSON。
//
// 稳定性：每个作品一个独立标签页；同一 profile 连开 2 个作品页后换 profile 重启；
// 失败再重试一次。这些是为了绕开抖音的连续开页风控，不影响输出。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

function cacheRoot() {
  const override = typeof process.env.DOUYIN_KIT_CACHE === 'string' ? process.env.DOUYIN_KIT_CACHE.trim() : ''
  if (override) return override
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'dsh-douyin-toolkit')
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'dsh-douyin-toolkit')
}

const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]

export function resolveChromePath(explicit = '') {
  const configured = typeof explicit === 'string' ? explicit.trim() : ''
  if (configured && existsSync(configured)) return configured
  const env = typeof process.env.CHROME_PATH === 'string' ? process.env.CHROME_PATH.trim() : ''
  if (env && existsSync(env)) return env
  return CHROME_CANDIDATES.find((candidate) => existsSync(candidate)) || ''
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class CdpConnection {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()
    this.closed = false
    ws.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      const pending = message.id && this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(message.error.message || 'CDP 调用失败'))
      else pending.resolve(message.result)
    })
    ws.addEventListener('close', () => {
      this.closed = true
      for (const { reject } of this.pending.values()) reject(new Error('浏览器连接已断开'))
      this.pending.clear()
    })
  }

  send(method, params = {}, sessionId = undefined) {
    if (this.closed) return Promise.reject(new Error('浏览器连接已断开'))
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      } catch (error) {
        this.pending.delete(id)
        reject(error)
      }
    })
  }
}

/** 从 detail JSON 里算一个分数：最高档位的画面高度。 */
function scoreDetailBody(body) {
  let aweme = null
  try {
    aweme = JSON.parse(body || '{}')?.aweme_detail
  } catch {
    aweme = null
  }
  if (!aweme) return null
  const heights = [
    ...(Array.isArray(aweme.video?.bit_rate) ? aweme.video.bit_rate : []).map((gear) => Number(gear.play_addr?.height) || 0),
    Number(aweme.video?.play_addr?.height) || 0,
  ]
  return { aweme, score: Math.max(...heights, 0) }
}

export class DouyinBrowser {
  constructor(options = {}) {
    this.chromePath = resolveChromePath(options.chromePath)
    this.headless = options.headless !== false
    this.noSandbox = options.noSandbox !== false
    this.userAgent = options.userAgent || DEFAULT_UA
    this.profileDirs = [0, 1, 2].map((index) => join(cacheRoot(), 'profiles', `p${index}`))
    this.profileIndex = 0
    this.fixedProfile = Boolean(options.profileDir)
    this.profileDir = options.profileDir || this.profileDirs[0]
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 35_000
    this.child = null
    this.conn = null
    this.loads = 0
    this.loadsSinceProfile = 0
    this.lastNavigateAt = 0
    this.cache = new Map()
  }

  get available() {
    return Boolean(this.chromePath)
  }

  async start() {
    if (this.conn && !this.conn.closed) return
    if (!this.chromePath) {
      const error = new Error('未找到 Chrome/Chromium：请在插件配置里设置 chromePath（或安装 Google Chrome）')
      error.code = 'chrome_missing'
      throw error
    }
    await mkdir(this.profileDir, { recursive: true })
    await rm(join(this.profileDir, 'SingletonLock'), { force: true }).catch(() => {})
    this.loadsSinceProfile = 0

    const args = [
      '--disable-gpu',
      '--disable-crashpad',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--mute-audio',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--lang=zh-CN',
      '--window-size=1280,900',
      `--user-data-dir=${this.profileDir}`,
      '--remote-debugging-port=0',
      `--user-agent=${this.userAgent}`,
      'about:blank',
    ]
    if (this.headless) args.unshift('--headless=new')
    if (this.noSandbox) args.unshift('--no-sandbox')

    this.child = spawn(this.chromePath, args, { stdio: 'ignore' })
    this.child.on('error', () => {})
    const portFile = join(this.profileDir, 'DevToolsActivePort')
    const started = Date.now()
    while (Date.now() - started < 25_000 && this.child.exitCode == null) {
      if (existsSync(portFile)) {
        const text = await readFile(portFile, 'utf8').catch(() => '')
        const port = Number(text.split('\n')[0].trim())
        if (port) {
          this.port = port
          break
        }
      }
      await sleep(100)
    }
    if (!this.port) {
      await this.close()
      throw new Error('Chrome 启动失败（没有拿到调试端口）')
    }

    const version = await fetch(`http://127.0.0.1:${this.port}/json/version`).then((response) => response.json()).catch(() => null)
    if (!version?.webSocketDebuggerUrl) {
      await this.close()
      throw new Error('Chrome 调试端口没有返回 browser WebSocket')
    }
    const ws = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接 Chrome 调试端口超时')), 10_000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 Chrome 调试端口失败')) }, { once: true })
    })
    this.conn = new CdpConnection(ws)
  }

  async ensure() {
    if (!this.conn || this.conn.closed) {
      this.conn = null
      await this.start()
    }
  }

  /** 10 分钟内同一作品只抓一次；失败时由 detailWithRecovery 换 profile 重试。 */
  async detail(awemeId) {
    const cached = this.cache.get(awemeId)
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.value
    const value = await this.loadDetail(awemeId)
    this.cache.set(awemeId, { at: Date.now(), value })
    return value
  }

  async detailWithRecovery(awemeId) {
    try {
      return await this.detail(awemeId)
    } catch (firstError) {
      await this.recycle()
      try {
        return await this.detail(awemeId)
      } catch {
        throw firstError
      }
    }
  }

  async recycle() {
    await this.close()
    if (!this.fixedProfile) {
      this.profileIndex = (this.profileIndex + 1) % this.profileDirs.length
      this.profileDir = this.profileDirs[this.profileIndex]
    }
    await sleep(200)
    await this.start()
  }

  /** 打开作品页 → 等页面自己发出 detail 请求 → 重放该请求拿 JSON。 */
  async loadDetail(awemeId) {
    await this.ensure()
    if (!this.fixedProfile && this.loadsSinceProfile >= 2) await this.recycle()
    const gap = Date.now() - this.lastNavigateAt
    if (gap < 1200) await sleep(1200 - gap)

    const created = await this.conn.send('Target.createTarget', { url: 'about:blank' })
    const targetId = created?.targetId
    if (!targetId) throw new Error('Chrome 创建标签页失败')
    let sessionId = ''
    try {
      const attached = await this.conn.send('Target.attachToTarget', { targetId, flatten: true })
      sessionId = attached?.sessionId || ''
      if (!sessionId) throw new Error('Chrome 附加标签页失败')
      await this.conn.send('Page.enable', {}, sessionId)
      await this.conn.send('Network.enable', {}, sessionId)
      this.lastNavigateAt = Date.now()
      await this.conn.send('Page.navigate', { url: `https://www.douyin.com/video/${encodeURIComponent(awemeId)}` }, sessionId)
      this.loads += 1

      const urls = await this.waitDetailUrls(sessionId)
      if (!urls.length) throw new Error(`等待作品详情超时（${Math.round(this.timeoutMs / 1000)}s）`)
      const bodies = await this.replayDetail(sessionId, urls)
      let best = null
      for (const item of bodies) {
        const scored = scoreDetailBody(item.body)
        if (scored && (!best || scored.score > best.score)) best = { ...item, score: scored.score }
      }
      if (!best) throw new Error('作品详情响应为空')
      this.loadsSinceProfile += 1
      return { status: 200, body: best.body, url: best.url }
    } finally {
      await this.conn.send('Target.closeTarget', { targetId }).catch(() => {})
    }
  }

  /** 轮询 performance，拿到页面已签名的 detail 请求 URL（去重）。 */
  async waitDetailUrls(sessionId) {
    const deadline = Date.now() + this.timeoutMs
    const expression =
      "[...new Set(performance.getEntriesByType('resource').map(e => e.name).filter(u => u.includes('/aweme/v1/web/aweme/detail/')))]"
    while (Date.now() < deadline) {
      if (this.conn.closed) throw new Error('浏览器连接已断开')
      try {
        const result = await this.conn.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
        const urls = Array.isArray(result?.result?.value) ? result.result.value : []
        if (urls.length) return urls
      } catch {
        /* 页面加载中 evaluate 偶发失败，继续等 */
      }
      await sleep(250)
    }
    return []
  }

  /** 用页面已签名的 URL + 当前 cookie 在 Node 侧重放（无 CORS 限制）。 */
  async replayDetail(sessionId, urls) {
    let cookie = ''
    try {
      const result = await this.conn.send('Network.getCookies', { urls }, sessionId)
      cookie = (result?.cookies || []).map((item) => `${item.name}=${item.value}`).join('; ')
    } catch {
      cookie = ''
    }
    const bodies = []
    for (const url of urls.slice(-3)) {
      try {
        const response = await fetch(url, {
          headers: { 'user-agent': this.userAgent, referer: 'https://www.douyin.com/', ...(cookie ? { cookie } : {}) },
        })
        if (response.ok) bodies.push({ url, body: await response.text() })
      } catch {
        /* 单条失败不影响其它候选 */
      }
    }
    return bodies
  }

  async close() {
    try { this.conn?.ws?.close() } catch {}
    this.conn = null
    if (this.child) {
      try { this.child.kill('SIGKILL') } catch {}
      this.child = null
    }
    await rm(join(this.profileDir, 'SingletonLock'), { force: true }).catch(() => {})
  }
}
