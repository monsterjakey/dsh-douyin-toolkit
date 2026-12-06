/* dsh-douyin-toolkit — 浏览器半片（单文件、无构建、无 JSX）
 * 侧栏入口「抖音素材工具箱」+ 主区页面：下载队列 / 去重队列 / 成片对比。
 * 数据全部来自 Host 的 /douyin-toolkit/api/* 与 /douyin-toolkit/media。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-douyin-toolkit',
  factory(require) {
    const ReactMod = require('react')
    const React = ReactMod && ReactMod.createElement ? ReactMod : (ReactMod && ReactMod.default) || ReactMod
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const PAGE_ID = 'douyin-toolkit'
    const EXTERNAL_ORDER = 8
    const API = '/douyin-toolkit/api'
    const MEDIA = '/douyin-toolkit/media'

    /* ---------------------------------------------------------------- i18n */
    function getLang() {
      try {
        const raw = (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) || ''
        if (/^zh/i.test(raw)) return 'zh'
        if (raw) return 'en'
        const nav = typeof navigator !== 'undefined' ? navigator.language || '' : ''
        return /^zh/i.test(nav) ? 'zh' : 'zh'
      } catch {
        return 'zh'
      }
    }
    function t(zh, en) {
      return getLang() === 'zh' ? zh : en
    }
    function useLang() {
      const [lang, setLang] = useState(getLang())
      useEffect(() => {
        if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return undefined
        const observer = new MutationObserver(() => setLang(getLang()))
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
        return () => observer.disconnect()
      }, [])
      return lang
    }

    /* ------------------------------------------------------------- helpers */
    function fmtBytes(bytes) {
      const n = Number(bytes) || 0
      if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + 'GB'
      if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB'
      if (n >= 1024) return (n / 1024).toFixed(0) + 'KB'
      return n + 'B'
    }
    function fmtSpeed(bytes) {
      const n = Number(bytes) || 0
      if (!n) return ''
      return fmtBytes(n) + '/s'
    }
    function fmtDuration(seconds) {
      const n = Number(seconds) || 0
      if (!n) return ''
      if (n < 60) return n.toFixed(1) + 's'
      const m = Math.floor(n / 60)
      const s = Math.round(n % 60)
      return m + 'm' + String(s).padStart(2, '0') + 's'
    }
    function fmtTime(ms) {
      if (!ms) return ''
      const date = new Date(ms)
      const pad = (v) => String(v).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }
    function basename(path) {
      const text = String(path || '')
      const index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
      return index >= 0 ? text.slice(index + 1) : text
    }
    async function api(path, options) {
      const opts = options || {}
      const response = await fetch(API + path, {
        method: opts.method || 'GET',
        cache: 'no-store',
        headers: opts.body ? { 'content-type': 'application/json' } : undefined,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      })
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (!response.ok || (data && data.ok === false)) {
        throw new Error((data && (data.error || data.message)) || `HTTP ${response.status}`)
      }
      return data || {}
    }
    function mediaUrl(path) {
      return `${MEDIA}?path=${encodeURIComponent(path)}`
    }
    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        return false
      }
    }

    const STATUS = {
      queued: ['排队中', 'Queued', 'idle'],
      resolving: ['解析中', 'Resolving', 'busy'],
      downloading: ['下载中', 'Downloading', 'busy'],
      analyzing: ['分析中', 'Analyzing', 'busy'],
      washing: ['暗纹抑制', 'Washing', 'busy'],
      encoding: ['原创化', 'Encoding', 'busy'],
      done: ['完成', 'Done', 'ok'],
      skipped: ['已跳过', 'Skipped', 'idle'],
      error: ['失败', 'Failed', 'err'],
      canceled: ['已取消', 'Canceled', 'idle'],
    }

    /* ---------------------------------------------------------------- style */
    const CSS = `
.dtk-root {
  --dtk-bg: var(--dsw-alias-bg-base, #f7f8fa);
  --dtk-card: var(--dsw-alias-bg-layer-2, #ffffff);
  --dtk-line: var(--dsw-alias-border-l2, rgba(15,23,42,.1));
  --dtk-line-strong: var(--dsw-alias-border-l4, rgba(15,23,42,.2));
  --dtk-ink: var(--dsw-alias-label-primary, #0f172a);
  --dtk-ink2: var(--dsw-alias-label-secondary, #475569);
  --dtk-ink3: var(--dsw-alias-label-tertiary, #64748b);
  --dtk-primary: var(--dsw-alias-button-primary-fill, #1f6feb);
  --dtk-primary-hover: var(--dsw-alias-button-primary-hover, #1a5fd0);
  --dtk-on-primary: var(--dsw-alias-label-primary-inverted, #fff);
  --dtk-hover: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.04));
  --dtk-danger: var(--dsw-alias-state-error-primary, var(--dsw-alias-danger, #d92d20));
  --dtk-green: #047857;
  --dtk-green-bg: rgba(16,185,129,.12);
  --dtk-red-bg: rgba(239,68,68,.1);
  --dtk-amber: #b45309;
  --dtk-amber-bg: rgba(245,158,11,.14);
  --dtk-blue-bg: rgba(37,99,235,.1);
  --dtk-radius: var(--dsw-radius-md, 12px);
  --dtk-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  --dtk-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  min-height: 100%;
  padding: 20px 24px 56px;
  background: var(--dtk-bg);
  color: var(--dtk-ink);
  font-family: var(--dtk-font);
  font-size: 13px;
  overflow-y: auto;
}
.dtk-wrap { max-width: 1080px; margin: 0 auto; }
.dtk-header { display: flex; align-items: flex-end; gap: 12px; margin-bottom: 14px; }
.dtk-title { font-size: 20px; font-weight: 700; letter-spacing: -.2px; }
.dtk-sub { color: var(--dtk-ink3); font-size: 12px; }
.dtk-tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--dtk-line); margin-bottom: 16px; }
.dtk-tab { border: 0; background: transparent; padding: 9px 14px; font-size: 13px; color: var(--dtk-ink2); cursor: pointer; border-bottom: 2px solid transparent; font-family: inherit; }
.dtk-tab.active { color: var(--dtk-primary); border-bottom-color: var(--dtk-primary); font-weight: 600; }
.dtk-card { background: var(--dtk-card); border: 1px solid var(--dtk-line); border-radius: var(--dtk-radius); padding: 16px; margin-bottom: 14px; }
.dtk-card h3 { margin: 0 0 12px; font-size: 13px; font-weight: 600; color: var(--dtk-ink); display: flex; gap: 8px; align-items: center; }
.dtk-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px 12px; }
.dtk-grid.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.dtk-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.dtk-field > span { font-size: 11px; color: var(--dtk-ink3); }
.dtk-field .dtk-hint { font-size: 10px; color: var(--dtk-ink3); }
.dtk-root input[type=text], .dtk-root input[type=number], .dtk-root textarea, .dtk-root select {
  width: 100%; box-sizing: border-box; border: 1px solid var(--dtk-line-strong); border-radius: 8px;
  background: var(--dtk-card); color: var(--dtk-ink); padding: 7px 9px; font-size: 12.5px; font-family: inherit; outline: none;
}
.dtk-root input:focus, .dtk-root textarea:focus, .dtk-root select:focus { border-color: var(--dtk-primary); }
.dtk-root input:focus-visible, .dtk-root textarea:focus-visible, .dtk-root select:focus-visible, .dtk-btn:focus-visible { outline: 2px solid var(--dtk-primary); outline-offset: 1px; }
.dtk-root textarea { min-height: 108px; resize: vertical; font-family: var(--dtk-mono); font-size: 12px; line-height: 1.55; }
.dtk-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.dtk-spacer { flex: 1; }
.dtk-btn { border: 1px solid var(--dtk-line-strong); background: var(--dtk-card); color: var(--dtk-ink); border-radius: 8px; padding: 7px 14px; font-size: 12.5px; font-family: inherit; cursor: pointer; }
.dtk-btn:hover { background: var(--dtk-hover); }
.dtk-btn.primary { background: var(--dtk-primary); border-color: var(--dtk-primary); color: var(--dtk-on-primary); }
.dtk-btn.primary:hover { background: var(--dtk-primary-hover); }
.dtk-btn.sm { padding: 4px 9px; font-size: 11.5px; }
.dtk-btn.danger { color: var(--dtk-danger); border-color: var(--dtk-line-strong); }
.dtk-btn:disabled { opacity: .5; cursor: not-allowed; }
.dtk-pill { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
.dtk-pill.idle { background: var(--dtk-hover); color: var(--dtk-ink2); }
.dtk-pill.busy { background: var(--dtk-blue-bg); color: var(--dtk-primary); }
.dtk-pill.ok { background: var(--dtk-green-bg); color: var(--dtk-green); }
.dtk-pill.err { background: var(--dtk-red-bg); color: var(--dtk-danger); }
.dtk-list { border: 1px solid var(--dtk-line); border-radius: 10px; overflow: hidden; }
.dtk-item { padding: 10px 12px; border-bottom: 1px solid var(--dtk-line); display: flex; flex-direction: column; gap: 6px; }
.dtk-item:last-child { border-bottom: 0; }
.dtk-item-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dtk-item-title { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dtk-item-meta { color: var(--dtk-ink3); font-size: 11.5px; display: flex; gap: 10px; flex-wrap: wrap; }
.dtk-path { font-family: var(--dtk-mono); font-size: 11px; color: var(--dtk-ink2); word-break: break-all; }
.dtk-bar { height: 5px; border-radius: 999px; background: var(--dtk-hover); overflow: hidden; }
.dtk-bar > i { display: block; height: 100%; background: var(--dtk-primary); border-radius: 999px; transition: width .35s ease; }
.dtk-empty { color: var(--dtk-ink3); font-size: 12px; padding: 14px 2px; }
.dtk-batch-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
.dtk-batch-head .dtk-sub { font-family: var(--dtk-mono); }
.dtk-preset-card { border: 1px solid var(--dtk-line-strong); border-radius: 10px; padding: 10px 12px; cursor: pointer; flex: 1; min-width: 180px; background: var(--dtk-card); }
.dtk-preset-card.active { border-color: var(--dtk-primary); box-shadow: 0 0 0 2px rgba(37,99,235,.12); }
.dtk-preset-card b { display: block; font-size: 12.5px; margin-bottom: 3px; }
.dtk-preset-card span { font-size: 11px; color: var(--dtk-ink3); line-height: 1.45; display: block; }
.dtk-filelist { max-height: 220px; overflow-y: auto; border: 1px solid var(--dtk-line); border-radius: 9px; }
.dtk-file { display: flex; gap: 8px; align-items: center; padding: 7px 10px; border-bottom: 1px solid var(--dtk-line); font-size: 12px; }
.dtk-file:last-child { border-bottom: 0; }
.dtk-file input { margin: 0; }
.dtk-file .dtk-file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.dtk-cmp { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 8px; }
.dtk-cmp figure { margin: 0; }
.dtk-cmp figcaption { font-size: 11px; color: var(--dtk-ink3); margin-bottom: 4px; }
.dtk-cmp video { width: 100%; border-radius: 8px; background: #000; max-height: 320px; }
.dtk-params { font-size: 11px; color: var(--dtk-ink2); line-height: 1.6; }
.dtk-toggle { border: 0; background: transparent; color: var(--dtk-primary); cursor: pointer; padding: 0; font-size: 12px; font-family: inherit; }
.dtk-toast { position: fixed; right: 22px; bottom: 22px; background: var(--dtk-ink); color: var(--dtk-card); padding: 9px 14px; border-radius: 9px; font-size: 12px; box-shadow: 0 8px 24px rgba(15,23,42,.25); z-index: 60; max-width: 60vw; }
.dtk-note { font-size: 11.5px; color: var(--dtk-ink3); line-height: 1.6; }
@media (max-width: 760px) {
  .dtk-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dtk-cmp { grid-template-columns: 1fr; }
}
`

    /* ------------------------------------------------------------ components */
    function Pill(props) {
      const meta = STATUS[props.state] || [props.state || '—', props.state || '', 'idle']
      return h('span', { className: 'dtk-pill ' + meta[2] }, t(meta[0], meta[1]))
    }

    function Field(props) {
      return h(
        'label',
        { className: 'dtk-field' },
        h('span', null, props.label),
        props.children,
        props.hint ? h('em', { className: 'dtk-hint', style: { fontStyle: 'normal' } }, props.hint) : null,
      )
    }

    function Progress(props) {
      const value = Math.max(0, Math.min(100, Number(props.value) || 0))
      return h('div', { className: 'dtk-bar' }, h('i', { style: { width: value + '%' } }))
    }

    function SelectField(props) {
      return h(
        Field,
        { label: props.label },
        h(
          'select',
          {
            value: props.value == null ? '' : String(props.value),
            onChange: (event) => props.onChange(event.target.value),
          },
          props.options.map(([value, label]) => h('option', { key: value, value }, label)),
        ),
      )
    }

    function CopyButton(props) {
      return h(
        'button',
        {
          className: 'dtk-btn sm',
          onClick: async () => {
            const ok = await copyText(props.text)
            props.onToast(ok ? t('路径已复制', 'Path copied') : t('复制失败（浏览器未授权剪贴板）', 'Copy failed (clipboard blocked)'))
          },
        },
        props.label || t('复制路径', 'Copy path'),
      )
    }

    function ItemMeta(props) {
      const item = props.item
      const bits = []
      if (item.width && item.height) bits.push(`${item.width}x${item.height}`)
      if (item.durationSec) bits.push(fmtDuration(item.durationSec))
      if (item.sizeBytes) bits.push(fmtBytes(item.sizeBytes))
      if (item.total) bits.push(`${fmtBytes(item.received)} / ${fmtBytes(item.total)}`)
      if (item.speed) bits.push(fmtSpeed(item.speed))
      if (item.source === 'feed') bits.push('feed 540p')
      if (item.resumedFrom) bits.push(`${t('续传自', 'resumed from')} ${fmtBytes(item.resumedFrom)}`)
      if (item.browserFallback) bits.push(`${t('降级原因', 'fallback')}: ${item.browserFallback}`)
      return bits.length ? h('div', { className: 'dtk-item-meta' }, bits.map((text) => h('span', { key: text }, text))) : null
    }

    /* ----------------------------------------------------------- download view */
    function DownloadView(props) {
      const { state, busy, onAction, onToast, onRefresh } = props
      const [text, setText] = useState('')
      const [quality, setQuality] = useState('best')
      const [dir, setDir] = useState('')
      const [concurrency, setConcurrency] = useState(3)
      const [skipExisting, setSkipExisting] = useState(false)
      const batches = (state && state.batches) || []

      useEffect(() => {
        if (state && state.config && state.config.concurrency) setConcurrency(state.config.concurrency)
      }, [state && state.config && state.config.concurrency])

      const submit = async () => {
        const all = text
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        if (!all.length) {
          onToast(t('先粘贴至少一条链接或作品 ID', 'Paste at least one link or video ID'))
          return
        }
        if (all.length > 50) onToast(t(`一批最多 50 条，已忽略后 ${all.length - 50} 条`, `50 items max; ${all.length - 50} ignored`))
        const items = all.slice(0, 50)
        try {
          await onAction(() =>
            api('/downloads', { method: 'POST', body: { items, quality, outputDir: dir.trim(), concurrency: Number(concurrency) || 3, skipExisting } }),
          )
          setText('')
          onToast(t('已加入下载队列', 'Added to download queue'))
          onRefresh()
        } catch (error) {
          onToast(error.message)
        }
      }

      return h(
        'div',
        null,
        h(
          'div',
          { className: 'dtk-card' },
          h('h3', null, t('新建下载任务', 'New download batch')),
          h('textarea', {
            value: text,
            placeholder: t('一行一条：作品链接 / v.douyin.com 短链 / 作品 ID / 分享文案', 'One per line: video URL, v.douyin.com short link, video ID, or share text'),
            onChange: (event) => setText(event.target.value),
            spellCheck: false,
          }),
          h(
            'div',
            { className: 'dtk-grid', style: { marginTop: 12 } },
            h(Field, { label: t('画质上限', 'Quality cap') },
              h('select', { value: quality, onChange: (event) => setQuality(event.target.value) },
                h('option', { value: 'best' }, t('最高（1080p/2K）', 'Best (1080p/2K)')),
                h('option', { value: '1080p' }, '1080p'),
                h('option', { value: '720p' }, '720p'),
                h('option', { value: '540p' }, '540p'),
              ),
            ),
            h(Field, { label: t('并发', 'Concurrency') },
              h('input', { type: 'number', min: 1, max: 5, value: concurrency, onChange: (event) => setConcurrency(event.target.value) }),
            ),
            h(Field, { label: t('输出目录（留空用默认）', 'Output dir (empty = default)') },
              h('input', { type: 'text', value: dir, placeholder: state && state.defaultOutputDir ? state.defaultOutputDir : '~/Downloads/抖音素材', onChange: (event) => setDir(event.target.value) }),
            ),
            h(Field, { label: t('已存在同名文件', 'Existing files') },
              h('span', { className: 'dtk-row', style: { fontSize: 12, color: 'var(--dtk-ink2)' } },
                h('input', { type: 'checkbox', checked: skipExisting, onChange: (event) => setSkipExisting(event.target.checked) }),
                t('跳过', 'Skip'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'dtk-row', style: { marginTop: 12 } },
            h('button', { className: 'dtk-btn primary', onClick: submit, disabled: Boolean(busy) }, t('开始下载', 'Start download')),
            h('span', { className: 'dtk-note' },
              t('支持断点续传；同一作品的 .part 断点会接着下。', 'Resumable: a leftover .part continues from its byte offset.'),
            ),
          ),
        ),
        batches.length
          ? batches.map((batch) => h(BatchCard, { key: batch.id, batch, onAction, onToast, onRefresh }))
          : h('div', { className: 'dtk-card dtk-empty' }, t('还没有下载任务。', 'No download batches yet.')),
      )
    }

    function BatchCard(props) {
      const { batch, onAction, onToast, onRefresh } = props
      const counts = useMemo(() => {
        const output = { done: 0, error: 0, canceled: 0, active: 0 }
        for (const item of batch.items) {
          if (item.state === 'done' || item.state === 'skipped') output.done += 1
          else if (item.state === 'error') output.error += 1
          else if (item.state === 'canceled') output.canceled += 1
          else output.active += 1
        }
        return output
      }, [batch.items])

      const act = async (path, body, message) => {
        try {
          await onAction(() => api(path, { method: 'POST', body }))
          if (message) onToast(message)
          onRefresh()
        } catch (error) {
          onToast(error.message)
        }
      }

      return h(
        'div',
        { className: 'dtk-card' },
        h(
          'div',
          { className: 'dtk-batch-head' },
          h('b', null, t('批次', 'Batch'), ' ', h('span', { className: 'dtk-sub' }, batch.id)),
          h(Pill, { state: batch.error ? 'error' : batch.status === 'running' ? 'downloading' : 'done' }),
          batch.dryRun ? h('span', { className: 'dtk-pill idle' }, t('仅解析', 'dry-run')) : null,
          h('span', { className: 'dtk-sub' }, fmtTime(batch.createdAt)),
          h('span', { className: 'dtk-spacer' }),
          h('span', { className: 'dtk-sub' }, `${counts.done}/${batch.items.length} ${t('完成', 'done')}${counts.error ? ` · ${counts.error} ${t('失败', 'failed')}` : ''}${counts.canceled ? ` · ${counts.canceled} ${t('取消', 'canceled')}` : ''}`),
          batch.status === 'running'
            ? h('button', { className: 'dtk-btn sm danger', onClick: () => act('/downloads/cancel', { batchId: batch.id }, t('已取消', 'Canceled')) }, t('取消', 'Cancel'))
            : null,
          counts.error + counts.canceled
            ? h('button', { className: 'dtk-btn sm', onClick: () => act('/downloads/retry', { batchId: batch.id }, t('已重试失败/取消项', 'Retrying failed or canceled items')) }, t('重试失败/取消', 'Retry failed'))
            : null,
          h('button', { className: 'dtk-btn sm', disabled: batch.status === 'running', onClick: () => act('/downloads/remove', { batchId: batch.id }, t('已移除记录', 'Removed')) }, t('移除记录', 'Remove')),
        ),
        h('div', { className: 'dtk-path' }, batch.outputDir),
        batch.error ? h('div', { className: 'dtk-note', style: { color: 'var(--dtk-danger)', marginTop: 4 } }, batch.error) : null,
        h(
          'div',
          { className: 'dtk-list', style: { marginTop: 8 } },
          batch.items.map((item) =>
            h(
              'div',
              { className: 'dtk-item', key: item.id },
              h(
                'div',
                { className: 'dtk-item-head' },
                h(Pill, { state: item.state }),
                h('span', { className: 'dtk-item-title' }, item.title || item.input),
                h('span', { className: 'dtk-spacer' }),
                item.path ? h(CopyButton, { text: item.path, onToast }) : null,
                item.path ? h('a', { className: 'dtk-btn sm', href: mediaUrl(item.path), target: '_blank', rel: 'noreferrer' }, t('预览', 'Preview')) : null,
              ),
              item.state === 'downloading' && item.total ? h(Progress, { value: (item.received / item.total) * 100 }) : null,
              h(ItemMeta, { item }),
              item.error ? h('div', { className: 'dtk-note', style: { color: 'var(--dtk-danger)' } }, item.error) : null,
              item.state === 'canceled' ? h('div', { className: 'dtk-note' }, t('断点已保留，点「重试失败/取消」可续传。', 'Partial file kept; retry to resume.')) : null,
              item.path ? h('div', { className: 'dtk-path' }, item.path) : null,
            ),
          ),
        ),
      )
    }

    /* -------------------------------------------------------------- dedupe view */
    const PARAM_FIELDS = [
      { key: 'crop', type: 'number', label: '裁切 %', en: 'Crop %', min: 0, max: 8, step: 0.5 },
      { key: 'zoom', type: 'number', label: '缩放 %', en: 'Zoom %', min: 0, max: 8, step: 0.5 },
      { key: 'rotate', type: 'number', label: '旋转 °', en: 'Rotate °', min: -3, max: 3, step: 0.5 },
      { key: 'speed', type: 'number', label: '变速', en: 'Speed', min: 0.9, max: 1.2, step: 0.01 },
      { key: 'volume', type: 'number', label: '音量 dB', en: 'Volume dB', min: -10, max: 20, step: 1 },
      { key: 'trimStart', type: 'number', label: '去头 秒', en: 'Trim start s', min: 0, max: 3600, step: 0.1 },
      { key: 'trimEnd', type: 'number', label: '去尾 秒', en: 'Trim end s', min: 0, max: 3600, step: 0.1 },
    ]

    function DedupeView(props) {
      const { state, busy, onAction, onToast, onRefresh } = props
      const config = (state && state.config) || {}
      const [preset, setPreset] = useState('balanced')
      const [selected, setSelected] = useState([])
      const [manual, setManual] = useState('')
      const [extraFiles, setExtraFiles] = useState([])
      const [advanced, setAdvanced] = useState(false)
      const [params, setParams] = useState({})
      const [dir, setDir] = useState('')
      const [seed, setSeed] = useState('')
      const [skipDewm, setSkipDewm] = useState(false)

      const fileOptions = useMemo(() => {
        const seen = new Set()
        const list = []
        for (const batch of (state && state.batches) || []) {
          for (const item of batch.items) {
            if (item.path && !seen.has(item.path)) {
              seen.add(item.path)
              list.push({ path: item.path, title: item.title || basename(item.path), size: item.sizeBytes })
            }
          }
        }
        for (const item of (state && state.dedupes) || []) {
          for (const entry of item.items) {
            if (entry.file && !seen.has(entry.file)) {
              seen.add(entry.file)
              list.push({ path: entry.file, title: basename(entry.file), size: 0 })
            }
          }
        }
        for (const entry of extraFiles) {
          if (!seen.has(entry.path)) {
            seen.add(entry.path)
            list.push(entry)
          }
        }
        return list
      }, [state, extraFiles])

      const toggle = (path) => {
        setSelected((current) => {
          if (current.includes(path)) return current.filter((item) => item !== path)
          if (current.length >= 10) {
            onToast(t('一次最多处理 10 个文件', 'Up to 10 files per job'))
            return current
          }
          return current.concat(path)
        })
      }
      const addManual = () => {
        const value = manual.trim()
        if (!value) return
        setExtraFiles((current) => (current.some((item) => item.path === value) ? current : current.concat({ path: value, title: basename(value), size: 0 })))
        setSelected((current) => (current.includes(value) ? current : current.concat(value)))
        setManual('')
      }

      const setParam = (key, value) => {
        setParams((current) => {
          const next = { ...current }
          if (value === '' || value == null) delete next[key]
          else next[key] = value
          return next
        })
      }

      const submit = async () => {
        if (!selected.length) {
          onToast(t('先勾选要处理的视频', 'Select at least one video'))
          return
        }
        try {
          await onAction(() =>
            api('/dedupe', {
              method: 'POST',
              body: {
                files: selected,
                preset,
                params,
                seed: seed === '' ? undefined : Number(seed),
                skipDewm,
                outputDir: dir.trim(),
              },
            }),
          )
          onToast(t('已加入去重队列', 'Added to dedupe queue'))
          onRefresh()
        } catch (error) {
          onToast(error.message)
        }
      }

      const jobs = (state && state.dedupes) || []

      return h(
        'div',
        null,
        h(
          'div',
          { className: 'dtk-card' },
          h('h3', null, t('选择素材', 'Select files')),
          fileOptions.length
            ? h(
                'div',
                { className: 'dtk-filelist' },
                fileOptions.map((file) =>
                  h(
                    'label',
                    { className: 'dtk-file', key: file.path },
                    h('input', { type: 'checkbox', checked: selected.includes(file.path), onChange: () => toggle(file.path) }),
                    h('span', { className: 'dtk-file-name', title: file.path }, file.title),
                    file.size ? h('span', { className: 'dtk-sub' }, fmtBytes(file.size)) : null,
                  ),
                ),
              )
            : h('div', { className: 'dtk-empty' }, t('下载完成的作品会出现在这里，也可以手动填路径。', 'Finished downloads appear here; you can also add a path manually.')),
          h(
            'div',
            { className: 'dtk-row', style: { marginTop: 10 } },
            h('input', { type: 'text', value: manual, placeholder: t('手动路径：/Users/…/video.mp4', 'Manual path: /Users/…/video.mp4'), onChange: (event) => setManual(event.target.value), style: { flex: 1 } }),
            h('button', { className: 'dtk-btn sm', onClick: addManual }, t('添加', 'Add')),
            h('button', {
              className: 'dtk-btn sm',
              onClick: () => {
                if (fileOptions.length > 10) onToast(t('已全选前 10 个（一次最多 10 个）', 'First 10 selected (max 10)'))
                setSelected(fileOptions.slice(0, 10).map((item) => item.path))
              },
            }, t('全选前 10 个', 'Select 10')),
            h('button', { className: 'dtk-btn sm', onClick: () => setSelected([]) }, t('清空', 'Clear')),
          ),
        ),
        h(
          'div',
          { className: 'dtk-card' },
          h('h3', null, t('去重档位', 'Dedupe preset')),
          h(
            'div',
            { className: 'dtk-row', style: { alignItems: 'stretch' } },
            (config.presets || []).map((item) =>
              h(
                'div',
                {
                  key: item.id,
                  className: 'dtk-preset-card' + (preset === item.id ? ' active' : ''),
                  role: 'radio',
                  'aria-checked': preset === item.id,
                  tabIndex: 0,
                  onClick: () => setPreset(item.id),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      setPreset(item.id)
                    }
                  },
                },
                h('b', null, item.label, ' · ', item.id),
                h('span', null, item.hint),
              ),
            ),
          ),
          h(
            'div',
            { className: 'dtk-row', style: { marginTop: 10 } },
            h('button', { className: 'dtk-toggle', onClick: () => setAdvanced((value) => !value) }, advanced ? t('收起高级参数', 'Hide advanced params') : t('展开高级参数（覆盖档位）', 'Advanced params (override preset)')),
          ),
          advanced
            ? h(
                'div',
                { className: 'dtk-grid', style: { marginTop: 10 } },
                PARAM_FIELDS.map((field) =>
                  h(
                    Field,
                    { key: field.key, label: `${t(field.label, field.en)}（${t('留空跟随档位', 'empty = preset')}）` },
                    h('input', {
                      type: 'number',
                      min: field.min,
                      max: field.max,
                      step: field.step,
                      value: params[field.key] != null ? params[field.key] : '',
                      placeholder: '—',
                      onChange: (event) => setParam(field.key, event.target.value === '' ? '' : Number(event.target.value)),
                    }),
                  ),
                ),
                h(SelectField, {
                  label: t('镜像', 'Mirror'),
                  value: params.mirror == null ? '' : String(params.mirror),
                  onChange: (value) => setParam('mirror', value === '' ? '' : value === 'true'),
                  options: [['', t('跟随档位', 'Preset')], ['true', t('开', 'On')], ['false', t('关', 'Off')]],
                }),
                h(SelectField, {
                  label: t('帧率抖动', 'FPS jitter'),
                  value: params.fpsJitter == null ? '' : String(params.fpsJitter),
                  onChange: (value) => setParam('fpsJitter', value === '' ? '' : value === 'true'),
                  options: [['', t('跟随档位', 'Preset')], ['true', t('开', 'On')], ['false', t('关', 'Off')]],
                }),
                h(SelectField, {
                  label: t('音频噪声', 'Audio noise'),
                  value: params.audioNoise == null ? '' : String(params.audioNoise),
                  onChange: (value) => setParam('audioNoise', value === '' ? '' : value === 'true'),
                  options: [['', t('跟随档位', 'Preset')], ['true', t('开', 'On')], ['false', t('关', 'Off')]],
                }),
                ['noise', 'color', 'sharpen'].map((key) =>
                  h(SelectField, {
                    key,
                    label: t({ noise: '画面噪声', color: '色彩', sharpen: '锐化' }[key], { noise: 'Noise', color: 'Color', sharpen: 'Sharpen' }[key]),
                    value: params[key] || '',
                    onChange: (value) => setParam(key, value),
                    options: [
                      ['', t('跟随档位', 'Preset')],
                      ['light', 'light'],
                      ['medium', 'medium'],
                      ['strong', 'strong'],
                      ['none', t('关闭', 'Off')],
                    ],
                  }),
                ),
                h(
                  Field,
                  { label: t('随机种子（留空随机）', 'Seed (empty = random)') },
                  h('input', { type: 'number', min: 1, value: seed, placeholder: '—', onChange: (event) => setSeed(event.target.value) }),
                ),
                h(SelectField, {
                  label: t('画质优先编码', 'HQ encode'),
                  value: params.hq == null ? '' : String(params.hq),
                  onChange: (value) => setParam('hq', value === '' ? '' : value === 'true'),
                  options: [['', t('跟随档位', 'Preset')], ['true', t('开', 'On')], ['false', t('关', 'Off')]],
                }),
                h(SelectField, {
                  label: t('档位内随机化', 'Randomize'),
                  value: params.randomize == null ? '' : String(params.randomize),
                  onChange: (value) => setParam('randomize', value === '' ? '' : value === 'true'),
                  options: [['', t('跟随档位', 'Preset')], ['true', t('开', 'On')], ['false', t('关', 'Off')]],
                }),
                h(SelectField, {
                  label: t('输出分辨率', 'Resolution'),
                  value: params.resolution || '',
                  onChange: (value) => setParam('resolution', value),
                  options: [
                    ['', t('跟随档位（保持原样）', 'Preset (keep)')],
                    ['keep', t('保持原样', 'Keep')],
                    ['1080p', '1080p'],
                    ['720p', '720p'],
                    ['2k', '2k'],
                  ],
                }),
              )
            : null,
          h(
            'div',
            { className: 'dtk-row', style: { marginTop: 12 } },
            h(Field, { label: t('成品目录（留空用源文件同级 dedupe/）', 'Output dir (empty = ./dedupe next to source)') },
              h('input', { type: 'text', value: dir, placeholder: '', onChange: (event) => setDir(event.target.value), style: { minWidth: 220, flex: 1 } }),
            ),
            h('span', { className: 'dtk-spacer' }),
            h('label', { className: 'dtk-row', style: { fontSize: 12, color: 'var(--dtk-ink2)' } },
              h('input', { type: 'checkbox', checked: skipDewm, onChange: (event) => setSkipDewm(event.target.checked) }),
              t('跳过暗纹抑制（对照）', 'Skip watermark suppression'),
            ),
            h('button', { className: 'dtk-btn primary', onClick: submit, disabled: Boolean(busy) }, t('开始去重', 'Start dedupe')),
          ),
          h('div', { className: 'dtk-note', style: { marginTop: 8 } },
            t('暗水印抑制 + 原创化重编码都在本机 CPU 上跑：17 秒 1080p 素材 balanced 约 2–3 分钟、shield 约 3–4 分钟。', 'Both stages run on local CPU: a 17-second 1080p clip takes about 2–3 min on balanced and 3–4 min on shield.'),
          ),
        ),
        jobs.length
          ? jobs.map((job) => h(DedupeJobCard, { key: job.id, job, onAction, onToast, onRefresh }))
          : h('div', { className: 'dtk-card dtk-empty' }, t('还没有去重任务。', 'No dedupe jobs yet.')),
      )
    }

    function DedupeJobCard(props) {
      const { job, onAction, onToast, onRefresh } = props
      const [openId, setOpenId] = useState('')
      const act = async (path, body, message) => {
        try {
          await onAction(() => api(path, { method: 'POST', body }))
          if (message) onToast(message)
          onRefresh()
        } catch (error) {
          onToast(error.message)
        }
      }
      return h(
        'div',
        { className: 'dtk-card' },
        h(
          'div',
          { className: 'dtk-batch-head' },
          h('b', null, t('去重任务', 'Dedupe job'), ' ', h('span', { className: 'dtk-sub' }, job.id)),
          h(Pill, { state: job.error ? 'error' : job.status === 'running' ? 'washing' : 'done' }),
          job.skipDewm ? h('span', { className: 'dtk-pill idle' }, t('跳过暗纹', 'no dewm')) : null,
          h('span', { className: 'dtk-sub' }, `${job.preset} · ${fmtTime(job.createdAt)}`),
          h('span', { className: 'dtk-spacer' }),
          job.status === 'running'
            ? h('button', { className: 'dtk-btn sm danger', onClick: () => act('/dedupe/cancel', { jobId: job.id }, t('已取消', 'Canceled')) }, t('取消', 'Cancel'))
            : h('button', { className: 'dtk-btn sm', onClick: () => act('/dedupe/remove', { jobId: job.id }, t('已移除记录', 'Removed')) }, t('移除记录', 'Remove')),
        ),
        job.error ? h('div', { className: 'dtk-note', style: { color: 'var(--dtk-danger)', marginTop: 4 } }, job.error) : null,
        h(
          'div',
          { className: 'dtk-list' },
          job.items.map((item) =>
            h(
              'div',
              { className: 'dtk-item', key: item.id },
              h(
                'div',
                { className: 'dtk-item-head' },
                h(Pill, { state: item.state }),
                h('span', { className: 'dtk-item-title', title: item.file }, basename(item.file)),
                h('span', { className: 'dtk-spacer' }),
                item.state === 'done' && item.output
                  ? h('button', { className: 'dtk-toggle', onClick: () => setOpenId(openId === item.id ? '' : item.id) }, openId === item.id ? t('收起对比', 'Hide compare') : t('对比成片', 'Compare'))
                  : null,
              ),
              ['washing', 'encoding'].includes(item.state) ? h(Progress, { value: item.percent || 0 }) : null,
              h(
                'div',
                { className: 'dtk-item-meta' },
                h('span', null, item.phase || ''),
                item.state === 'done' && item.width ? h('span', null, `${item.width}x${item.height}`) : null,
                item.outputDuration ? h('span', null, fmtDuration(item.outputDuration)) : null,
                item.outputSize ? h('span', null, fmtBytes(item.outputSize)) : null,
                item.layers && item.layers.length ? h('span', null, item.layers.join('+')) : null,
                item.analysis && item.analysis.hasMark != null
                  ? h('span', null, item.analysis.hasMark ? t(`暗纹 ${(item.analysis.markRatio * 100).toFixed(2)}%`, `mark ${(item.analysis.markRatio * 100).toFixed(2)}%`) : t('无静止暗纹', 'no static mark'))
                  : null,
              ),
              item.error ? h('div', { className: 'dtk-note', style: { color: 'var(--dtk-danger)' } }, item.error) : null,
              item.state === 'done' && item.output
                ? h('div', { className: 'dtk-params' }, t('实际参数：', 'Applied: '), Object.keys(item.applied || {}).length
                    ? Object.entries(item.applied).map(([key, value]) => `${key}=${typeof value === 'boolean' ? (value ? '开' : '关') : value}`).join(' · ')
                    : t('跟随档位', 'preset') + (item.seed ? ` · seed ${item.seed}` : ''))
                : null,
              item.state === 'done' && item.output
                ? h(
                    'div',
                    { className: 'dtk-row', style: { marginTop: 2 } },
                    h('span', { className: 'dtk-path', style: { flex: 1 } }, item.output),
                    h(CopyButton, { text: item.output, onToast, label: t('复制路径', 'Copy path') }),
                    h('a', { className: 'dtk-btn sm', href: mediaUrl(item.output), target: '_blank', rel: 'noreferrer' }, t('打开', 'Open')),
                  )
                : null,
              openId === item.id && item.state === 'done'
                ? h(
                    'div',
                    { className: 'dtk-cmp' },
                    h('figure', null, h('figcaption', null, t('源片', 'Source')), h('video', { src: mediaUrl(item.file), controls: true, preload: 'metadata' })),
                    h('figure', null, h('figcaption', null, t('成片', 'Output')), h('video', { src: mediaUrl(item.output), controls: true, preload: 'metadata' })),
                  )
                : null,
            ),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ app */
    function App() {
      useLang()
      const [state, setState] = useState(null)
      const [tab, setTab] = useState('download')
      const [toast, setToast] = useState('')
      const [busy, setBusy] = useState(false)
      const [hostError, setHostError] = useState('')
      const failRef = useRef(0)
      const toastTimer = useRef(null)

      const refresh = useCallback(async () => {
        try {
          const data = await api('/state')
          setState(data)
          failRef.current = 0
          setHostError('')
        } catch (error) {
          failRef.current += 1
          if (failRef.current >= 2) setHostError(error instanceof Error ? error.message : String(error))
        }
      }, [])

      useEffect(() => {
        refresh()
        const tick = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          refresh()
        }
        const timer = setInterval(tick, 1500)
        const onVisible = () => {
          if (document.visibilityState === 'visible') refresh()
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [refresh])

      useEffect(() => {
        return () => {
          if (toastTimer.current) clearTimeout(toastTimer.current)
        }
      }, [])

      const showToast = useCallback((message) => {
        setToast(String(message || ''))
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(''), 3200)
      }, [])

      const runAction = useCallback(async (fn) => {
        setBusy(true)
        try {
          return await fn()
        } finally {
          setBusy(false)
        }
      }, [])

      const counts = useMemo(() => {
        if (!state) return { running: 0 }
        const running =
          (state.batches || []).filter((batch) => batch.status === 'running').length +
          (state.dedupes || []).filter((job) => job.status === 'running').length
        return { running }
      }, [state])

      return h(
        'div',
        { className: 'dtk-root' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'dtk-wrap' },
          h(
            'div',
            { className: 'dtk-header' },
            h('div', null,
              h('div', { className: 'dtk-title' }, t('抖音素材工具箱', 'Douyin material toolkit')),
              h('div', { className: 'dtk-sub' },
                state && state.config
                  ? `${t('ffmpeg', 'ffmpeg')} ${state.config.ffmpeg.ok ? state.config.ffmpeg.version : t('不可用', 'missing')} · ${t('浏览器', 'Chrome')} ${state.config.chrome.available ? t('就绪', 'ready') : t('未找到', 'missing')} · ${state.config.concurrency} ${t('并发', 'concurrent')}${counts.running ? ` · ${counts.running} ${t('个任务进行中', 'running')}` : ''}`
                  : t('正在连接宿主…', 'Connecting to host…'),
              ),
              hostError
                ? h('div', { className: 'dtk-note', style: { color: 'var(--dtk-danger)' } },
                    t(`宿主接口异常：${hostError}（自动重试中…）`, `Host API error: ${hostError} (retrying…)`))
                : null,
            ),
          ),
          h(
            'div',
            { className: 'dtk-tabs' },
            h('button', { className: 'dtk-tab' + (tab === 'download' ? ' active' : ''), onClick: () => setTab('download') }, t('下载', 'Download')),
            h('button', { className: 'dtk-tab' + (tab === 'dedupe' ? ' active' : ''), onClick: () => setTab('dedupe') }, t('去重', 'Dedupe')),
          ),
          tab === 'download'
            ? h(DownloadView, { state, busy, onAction: runAction, onToast: showToast, onRefresh: refresh })
            : h(DedupeView, { state, busy, onAction: runAction, onToast: showToast, onRefresh: refresh }),
          toast ? h('div', { className: 'dtk-toast' }, toast) : null,
        ),
      )
    }

    /* --------------------------------------------------------------- sidebar */
    function SidebarIcon(props) {
      const size = (props && props.size) || 16
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }),
        h('path', { d: 'M9 9l6 3.5-6 3.5z' }),
        h('path', { d: 'M17 20v-3m0 0l-1.6 1.6M17 17l1.6 1.6' }),
      )
    }

    /* ------------------------------------------------------------------ apply */
    function apply(ctx) {
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PAGE_ID }, App))

      ctx.effect(() => {
        let dispose = null
        const install = () => {
          if (dispose) {
            try {
              dispose()
            } catch {
              /* ignore */
            }
          }
          dispose = ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PAGE_ID,
                order: EXTERNAL_ORDER,
                label: () => t('抖音素材工具箱', 'Douyin toolkit'),
              },
              SidebarIcon,
            ),
          )
        }
        install()
        if (typeof MutationObserver === 'undefined') return () => dispose && dispose()
        const observer = new MutationObserver(install)
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
        return () => {
          observer.disconnect()
          if (dispose) {
            try {
              dispose()
            } catch {
              /* ignore */
            }
          }
        }
      }, 'douyin-toolkit: sidebar entry')
    }

    return { inject: ['slots'], apply }
  },
})
