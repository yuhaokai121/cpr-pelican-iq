'use strict'

;(function () {
  const host = window.codexProxyPlugin
  const $ = id => document.getElementById(id)
  const decoder = new TextDecoder()

  const POLL_ACTIVE_MS = 3000
  const POLL_IDLE_MS = 15000
  const HTML_FETCH_CONCURRENCY = 4

  const state = {
    accounts: [],
    keys: [],
    settings: null,
    settingsLoaded: false,
    serverOffset: 0,
    lastRoundAt: null,
    filter: 'all',
    cards: new Map(),
    html: new Map(),
    history: new Map(),
    htmlQueue: [],
    htmlActive: 0,
    preview: null,
    pollTimer: 0,
  }

  // ---------- 宿主桥 ----------

  async function api(method, path, options) {
    const request = { method, path }
    if (options && options.query)
      request.query = new URLSearchParams(options.query).toString()
    if (options && options.body !== undefined) {
      request.contentType = 'application/json'
      request.body = JSON.stringify(options.body)
    }
    const reply = await host.request(request)
    const text = decoder.decode(reply.body)
    let data = {}
    if (text) {
      try {
        data = JSON.parse(text)
      }
      catch {
        data = { error: text.slice(0, 200) }
      }
    }
    if (reply.status >= 400)
      throw new Error(data.error || `HTTP ${reply.status}`)
    return data
  }

  function applyTheme() {
    document.documentElement.dataset.theme = host && host.theme === 'dark' ? 'dark' : 'light'
  }

  // ---------- 工具 ----------

  function serverNow() {
    return Date.now() + state.serverOffset
  }

  function formatSeconds(ms) {
    return `${(Math.max(0, ms) / 1000).toFixed(1)} 秒`
  }

  function formatClock(ms) {
    if (!ms)
      return '—'
    const date = new Date(ms)
    const pad = value => String(value).padStart(2, '0')
    const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
    const today = new Date()
    if (date.toDateString() === today.toDateString())
      return time
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`
  }

  function formatTokens(value) {
    if (value == null)
      return '—'
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value)
  }

  function planLabel(account) {
    const plan = (account.planType || '').toLowerCase()
    if (!plan)
      return { text: account.authenticationKind === 'api_key' ? 'API' : '未知', cls: 'api' }
    return { text: plan.charAt(0).toUpperCase() + plan.slice(1), cls: plan }
  }

  const TIERS = ['降智', '疑似降智', '正常', '满血']

  function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className)
      node.className = className
    if (text != null)
      node.textContent = text
    return node
  }

  const SVG_NS = 'http://www.w3.org/2000/svg'
  function icon(paths) {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('width', '18')
    svg.setAttribute('height', '18')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '2')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    for (const [name, attrs] of paths) {
      const node = document.createElementNS(SVG_NS, name)
      for (const [key, value] of Object.entries(attrs))
        node.setAttribute(key, value)
      svg.append(node)
    }
    return svg
  }
  const ICONS = {
    eye: () => icon([['path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' }], ['circle', { cx: '12', cy: '12', r: '3' }]]),
    refresh: () => icon([['path', { d: 'M21 12a9 9 0 0 1-15.5 6.2L3 16' }], ['path', { d: 'M3 12a9 9 0 0 1 15.5-6.2L21 8' }], ['path', { d: 'M21 3v5h-5' }], ['path', { d: 'M3 21v-5h5' }]]),
    clock: () => icon([['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 7v5l3 2' }]]),
  }

  // ---------- 生成结果 → 可安全展示的 SVG 图片 ----------
  // 页面禁止 iframe；把模型输出中的 <svg> 连同页面 <style> 做成 data URL 图片：
  // 图片模式下 SMIL 与 CSS 动画照常播放，脚本不会执行

  // 用浏览器宽容的 HTML 解析器读模型输出（容忍 HTML 实体、未加引号的属性、脚本里的 && 和 < 等），
  // 取出最大的那张顶层 <svg>，去掉脚本与事件属性，再用 XMLSerializer 生成合法的独立 SVG
  function svgDataUrl(html) {
    let doc
    try {
      doc = new DOMParser().parseFromString(html, 'text/html')
    }
    catch {
      return null
    }
    const candidates = [...doc.querySelectorAll('svg')].filter(node => !node.parentElement || !node.parentElement.closest('svg'))
    if (!candidates.length)
      return null
    const svg = candidates.reduce((best, node) =>
      node.getElementsByTagName('*').length > best.getElementsByTagName('*').length ? node : best)

    for (const node of svg.querySelectorAll('script, foreignObject, iframe, object, embed'))
      node.remove()
    for (const node of [svg, ...svg.querySelectorAll('*')]) {
      for (const attr of [...node.attributes]) {
        const name = attr.name.toLowerCase()
        const value = attr.value.trim().toLowerCase()
        if (name.startsWith('on') || ((name === 'href' || name.endsWith(':href')) && value.startsWith('javascript:')))
          node.removeAttributeNode(attr)
      }
    }

    // 页面里 <svg> 外面的 <style> 也带进来，CSS 动画才能生效
    const css = [...doc.querySelectorAll('style')]
      .filter(node => !svg.contains(node))
      .map(node => node.textContent)
      .join('\n')
    if (css.trim()) {
      const style = doc.createElementNS(SVG_NS, 'style')
      style.textContent = css
      svg.insertBefore(style, svg.firstChild)
    }

    // 没有尺寸信息时补一个 viewBox，避免 <img> 里渲染成 0×0 或被裁切
    if (!svg.hasAttribute('viewBox')) {
      const width = Number.parseFloat(svg.getAttribute('width'))
      const height = Number.parseFloat(svg.getAttribute('height'))
      if (width > 0 && height > 0)
        svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
    }

    const xml = new XMLSerializer().serializeToString(svg)
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`
  }

  function scriptDriven(html) {
    return /requestanimationframe|setinterval|\.animate\(/i.test(html)
  }

  // ---------- HTML 按需加载 ----------
  // 缓存键为「账号 ID:完成时间」；卡片的最近一次结果与历史中的同一次检测共用缓存

  const HTML_CACHE_LIMIT = 300

  function htmlKey(account) {
    return `${account.accountId}:${account.lastSuccessAt || 0}`
  }

  function requestHtml(account) {
    if (account.lastSuccessAt)
      requestRun(account.accountId, account.lastSuccessAt, true)
  }

  function requestRun(accountId, finishedAt, latest) {
    const key = `${accountId}:${finishedAt}`
    if (state.html.has(key))
      return
    state.html.set(key, { loading: true })
    // 超出上限时丢弃最早加载的结果，下次用到时重新读取
    for (const [old, value] of state.html) {
      if (state.html.size <= HTML_CACHE_LIMIT)
        break
      if (!value.loading)
        state.html.delete(old)
    }
    state.htmlQueue.push({ key, accountId, finishedAt, latest })
    pumpHtml()
  }

  function pumpHtml() {
    while (state.htmlActive < HTML_FETCH_CONCURRENCY && state.htmlQueue.length) {
      const job = state.htmlQueue.shift()
      state.htmlActive++
      const request = job.latest
        ? api('GET', 'api/html', { query: { accountId: job.accountId } })
        : api('GET', 'api/run-html', { query: { accountId: job.accountId, finishedAt: String(job.finishedAt) } })
      request
        .then((record) => {
          state.html.set(job.key, { html: record.html, url: svgDataUrl(record.html) })
        })
        .catch((error) => {
          state.html.set(job.key, { error: error.message })
        })
        .finally(() => {
          state.htmlActive--
          const card = state.cards.get(job.accountId)
          if (card)
            renderThumb(card, true)
          if (state.preview && state.preview.accountId === job.accountId)
            renderPreview()
          pumpHtml()
        })
    }
  }

  const visibility = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const card = state.cards.get(entry.target.dataset.accountId)
          if (!card)
            continue
          card.visible = entry.isIntersecting
          if (card.visible)
            requestHtml(card.account)
        }
      }, { rootMargin: '400px' })
    : null

  // ---------- 卡片 ----------

  function createCard(account) {
    const root = el('article', 'card')
    root.dataset.accountId = account.accountId

    const head = el('div', 'card-head')
    const badge = el('span', 'badge')
    const name = el('span', 'account-name')
    const runs = el('span', 'runs')
    runs.title = '累计检测次数'
    const runsText = el('span')
    runs.append(ICONS.clock(), runsText)
    head.append(badge, name, runs)

    const thumb = el('button', 'thumb')
    thumb.type = 'button'
    thumb.setAttribute('aria-label', '预览动画')
    thumb.addEventListener('click', () => openPreview(card.account.accountId))

    const actions = el('div', 'card-actions')
    const view = el('button', 'icon-button')
    view.type = 'button'
    view.title = '预览与历史'
    view.setAttribute('aria-label', '预览与历史')
    view.append(ICONS.eye())
    view.addEventListener('click', () => openPreview(card.account.accountId))
    const retry = el('button', 'icon-button')
    retry.type = 'button'
    retry.title = '立即重新检测'
    retry.setAttribute('aria-label', '立即重新检测')
    retry.append(ICONS.refresh())
    retry.addEventListener('click', () => runAccounts([card.account.accountId]))
    actions.append(view, retry)

    const status = el('div', 'status')
    const statusLabel = el('span', 'label')
    const statusTime = el('span', 'muted')
    status.append(statusLabel, statusTime)

    const verdict = el('div', 'verdict')

    const foot = el('div', 'card-foot')
    const tier = el('div', 'tier')
    const who = el('span', 'who')
    const stars = el('span', 'stars')
    tier.append(who, stars)
    const lastSuccess = el('div')
    foot.append(tier, lastSuccess)

    root.append(head, thumb, actions, status, verdict, foot)
    const card = { root, badge, name, runsText, thumb, view, retry, status, statusLabel, statusTime, verdict, who, stars, lastSuccess, account, thumbKey: null }
    if (visibility)
      visibility.observe(root)
    return card
  }

  function renderThumb(card, force) {
    const account = card.account
    const key = account.lastSuccessAt ? htmlKey(account) : 'none'
    const cached = state.html.get(key)
    const signature = `${key}|${cached ? (cached.loading ? 'l' : cached.url ? 'u' : 'e') : 'n'}`
    if (!force && card.thumbKey === signature)
      return
    card.thumbKey = signature
    card.thumb.replaceChildren()
    if (!account.lastSuccessAt) {
      card.thumb.append(el('span', 'placeholder', account.status === 'running' ? '生成中…' : '暂无结果'))
      return
    }
    if (!cached) {
      card.thumb.append(el('span', 'placeholder', '加载中…'))
      if (!visibility || card.visible)
        requestHtml(account)
      return
    }
    if (cached.loading) {
      card.thumb.append(el('span', 'placeholder', '加载中…'))
      return
    }
    if (cached.error) {
      card.thumb.append(el('span', 'placeholder', `读取失败：${cached.error}`))
      return
    }
    if (!cached.url) {
      card.thumb.append(el('span', 'placeholder', '输出中没有 SVG'))
      return
    }
    const img = el('img')
    img.alt = `${account.name} 生成的鹈鹕骑车动画`
    img.decoding = 'async'
    img.src = cached.url
    img.addEventListener('error', () => {
      card.thumb.replaceChildren(el('span', 'placeholder', 'SVG 无法单独渲染，可在预览中查看源码'))
    })
    card.thumb.append(img)
  }

  const STATUS_TEXT = {
    idle: '未检测',
    queued: '排队中',
    running: '本轮生成中',
    success: '本轮成功',
    failed: '本轮失败',
  }

  function renderCard(card) {
    const account = card.account
    const plan = planLabel(account)
    card.root.classList.toggle('disabled', !account.enabled)
    card.badge.textContent = plan.text
    card.badge.className = `badge ${plan.cls}`
    card.name.textContent = account.name || account.accountId
    card.name.title = account.email || account.name || ''
    card.runsText.textContent = String(account.runs || 0)

    const status = account.enabled ? account.status : 'idle'
    card.status.className = `status ${status}`
    card.statusLabel.textContent = account.enabled ? STATUS_TEXT[status] || status : '账号已停用'
    renderStatusTime(card)
    card.retry.disabled = !account.enabled || status === 'running' || status === 'queued'

    card.verdict.replaceChildren()
    card.verdict.className = 'verdict'
    if (status === 'failed' && account.error) {
      card.verdict.classList.add('error')
      card.verdict.textContent = account.error
    }
    else if (account.checks && account.lastSuccessAt) {
      const checks = el('div', 'checks')
      const items = [['svg', 'SVG'], ['animation', '动画'], ['wheels', '车轮'], ['pelican', '鹈鹕'], ['complete', '完整'], ['substantial', '篇幅']]
      for (const [field, label] of items) {
        const ok = Boolean(account.checks[field])
        checks.append(el('span', ok ? '' : 'miss', `${ok ? '✓' : '✗'} ${label}`))
      }
      checks.append(el('span', 'muted', `输出 ${formatTokens(account.outputTokens)} · 推理 ${formatTokens(account.reasoningTokens)}`))
      if (account.finishReason && account.finishReason !== 'stop')
        checks.append(el('span', 'miss', `结束：${account.finishReason}`))
      card.verdict.append(checks)
      if (account.error)
        card.verdict.append(el('div', 'miss', account.error))
    }

    const score = account.score
    const who = account.email || account.name || account.accountId
    card.who.textContent = score == null ? who : `${who} - ${TIERS[score]}`
    card.stars.replaceChildren()
    if (score != null) {
      for (let index = 0; index < 3; index++)
        card.stars.append(el('span', index < score ? '' : 'off', '★'))
      card.stars.title = `${score} / 3`
    }
    card.lastSuccess.textContent = `最近成功 ${formatClock(account.lastSuccessAt)}`
    renderThumb(card, false)
  }

  function renderStatusTime(card) {
    const account = card.account
    if (account.status === 'running' && account.startedAt)
      card.statusTime.textContent = formatSeconds(serverNow() - account.startedAt)
    else if ((account.status === 'success' || account.status === 'failed') && account.durationMs != null)
      card.statusTime.textContent = formatSeconds(account.durationMs)
    else
      card.statusTime.textContent = ''
  }

  function matchesFilter(account) {
    switch (state.filter) {
      case 'good': return account.score === 3
      case 'bad': return account.score != null && account.score <= 1
      case 'failed': return account.status === 'failed'
      case 'running': return account.status === 'running' || account.status === 'queued'
      default: return true
    }
  }

  function renderGrid() {
    const grid = $('grid')
    const seen = new Set()
    const ordered = []
    for (const account of state.accounts) {
      seen.add(account.accountId)
      let card = state.cards.get(account.accountId)
      if (!card) {
        card = createCard(account)
        state.cards.set(account.accountId, card)
      }
      card.account = account
      renderCard(card)
      if (matchesFilter(account))
        ordered.push(card.root)
    }
    for (const [id, card] of state.cards) {
      if (!seen.has(id)) {
        if (visibility)
          visibility.unobserve(card.root)
        state.cards.delete(id)
      }
    }
    // 只在顺序或成员变化时重排 DOM，避免缩略图动画被重置
    const current = [...grid.children]
    const same = current.length === ordered.length && current.every((node, index) => node === ordered[index])
    if (!same) {
      if (ordered.length)
        grid.replaceChildren(...ordered)
      else
        grid.replaceChildren(el('p', 'empty', state.accounts.length ? '没有符合筛选条件的账号' : '宿主中还没有 OpenAI 账号'))
    }
    renderStats()
  }

  function renderStats() {
    const accounts = state.accounts
    const count = predicate => accounts.filter(predicate).length
    const stats = $('stats')
    stats.replaceChildren()
    const add = (label, value) => {
      const item = el('span', null, label)
      item.append(el('b', null, String(value)))
      stats.append(item)
    }
    add('账号', accounts.length)
    add('满血', count(account => account.score === 3))
    add('正常', count(account => account.score === 2))
    add('降智', count(account => account.score != null && account.score <= 1))
    add('失败', count(account => account.status === 'failed'))
    $('round').textContent = state.lastRoundAt ? `上次轮询 ${formatClock(state.lastRoundAt)}` : '等待首次轮询'
  }

  // ---------- 预览 ----------

  function openPreview(accountId) {
    const card = state.cards.get(accountId)
    if (!card)
      return
    state.preview = { accountId, tab: state.preview ? state.preview.tab : 'image', finishedAt: null }
    const history = state.history.get(accountId)
    if (history && history.error)
      state.history.delete(accountId)
    requestHtml(card.account)
    renderPreview()
    $('preview').hidden = false
    $('preview').scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // ---------- 历史 ----------

  function historySignature(account) {
    return `${account.runs || 0}:${account.lastSuccessAt || 0}:${account.finishedAt || 0}`
  }

  function loadHistory(account) {
    const signature = historySignature(account)
    const current = state.history.get(account.accountId)
    // 失败后不自动重试，账号有新结果或重新打开预览时再读
    if (current && (current.loading || current.signature === signature))
      return
    state.history.set(account.accountId, { signature, loading: true, runs: current && current.runs })
    api('GET', 'api/history', { query: { accountId: account.accountId } })
      .then((data) => {
        state.history.set(account.accountId, { signature, runs: data.runs || [] })
      })
      .catch((error) => {
        state.history.set(account.accountId, { signature, error: error.message, runs: current && current.runs })
      })
      .finally(() => {
        if (state.preview && state.preview.accountId === account.accountId)
          renderPreview()
      })
  }

  function formatFull(ms) {
    const date = new Date(ms)
    const pad = value => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  }

  function starText(score) {
    return score == null ? '' : '★'.repeat(score) + '☆'.repeat(3 - score)
  }

  // 历史缩略图进入可视区域才加载
  const stripVisibility = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting || !state.preview)
            continue
          const finishedAt = Number(entry.target.dataset.finishedAt)
          requestRun(state.preview.accountId, finishedAt, false)
          stripVisibility.unobserve(entry.target)
        }
      }, { root: null, rootMargin: '200px' })
    : null

  function thumbState(accountId, run) {
    if (!run.success)
      return 'failed'
    if (!run.hasHtml)
      return 'gone'
    const cached = state.html.get(`${accountId}:${run.finishedAt}`)
    if (!cached || cached.loading)
      return 'loading'
    if (cached.error)
      return 'error'
    return cached.url || 'nosvg'
  }

  function renderHistory(account, runs, selectedAt) {
    const strip = $('preview-history')
    const count = $('preview-count')
    count.textContent = runs ? `共 ${runs.length} 次` : ''
    if (!runs) {
      strip.dataset.signature = ''
      strip.replaceChildren(el('span', 'muted', '加载历史…'))
      return
    }
    if (!runs.length) {
      strip.dataset.signature = ''
      strip.replaceChildren(el('span', 'muted', '还没有检测记录'))
      return
    }
    const signature = `${account.accountId}|${runs.map(run => `${run.finishedAt}${run.hasHtml ? 'h' : ''}`).join(',')}`
    if (strip.dataset.signature !== signature) {
      strip.dataset.signature = signature
      if (stripVisibility)
        stripVisibility.disconnect()
      const items = runs.map((run) => {
        const item = el('button', 'history-item')
        item.type = 'button'
        item.dataset.finishedAt = String(run.finishedAt)
        item.title = run.success ? formatFull(run.finishedAt) : `${formatFull(run.finishedAt)}\n${run.error || '失败'}`
        const box = el('span', 'history-thumb')
        const time = el('span', 'history-time', formatClock(run.finishedAt))
        const mark = run.success
          ? el('span', 'history-stars', starText(run.score))
          : el('span', 'history-failed', '失败')
        item.append(box, time, mark)
        item.addEventListener('click', () => {
          if (!state.preview)
            return
          state.preview.finishedAt = run.finishedAt
          renderPreview()
        })
        if (run.success && run.hasHtml) {
          if (stripVisibility)
            stripVisibility.observe(item)
          else
            requestRun(account.accountId, run.finishedAt, false)
        }
        return item
      })
      strip.replaceChildren(...items)
    }
    for (const item of strip.children) {
      const run = runs.find(candidate => String(candidate.finishedAt) === item.dataset.finishedAt)
      if (!run)
        continue
      item.classList.toggle('selected', run.finishedAt === selectedAt)
      const status = thumbState(account.accountId, run)
      if (item.dataset.state === status)
        continue
      item.dataset.state = status
      const box = item.firstChild
      if (status.startsWith('data:')) {
        const img = el('img')
        img.alt = ''
        img.decoding = 'async'
        img.src = status
        box.replaceChildren(img)
      }
      else {
        const text = { failed: '✗', gone: '已清理', loading: '…', error: '读取失败', nosvg: '无 SVG' }[status] || ''
        box.replaceChildren(el('span', 'placeholder', text))
      }
    }
  }

  // ---------- 预览 ----------

  function renderPreview() {
    const preview = state.preview
    if (!preview)
      return
    const card = state.cards.get(preview.accountId)
    if (!card)
      return
    const account = card.account
    loadHistory(account)
    const history = state.history.get(account.accountId)
    const runs = history && history.runs
    let run = runs && runs.length
      ? runs.find(candidate => candidate.finishedAt === preview.finishedAt) || runs[0]
      : null
    if (!run && account.lastSuccessAt)
      run = { finishedAt: account.lastSuccessAt, success: true, hasHtml: true, score: account.score, model: account.model, outputTokens: account.outputTokens, reasoningTokens: account.reasoningTokens, durationMs: account.durationMs }
    renderHistory(account, runs, run && run.finishedAt)

    const model = (run && run.model) || account.model
    $('preview-title').textContent = `${account.name || account.accountId}${model ? ` · ${model}` : ''}`
    for (const button of document.querySelectorAll('#preview [data-tab]'))
      button.classList.toggle('active', button.dataset.tab === preview.tab)

    const image = $('preview-image')
    const source = $('preview-source')
    const note = $('preview-note')
    const meta = $('preview-meta')
    image.hidden = preview.tab !== 'image'
    source.hidden = preview.tab !== 'source'
    note.textContent = ''
    meta.textContent = ''

    if (!run) {
      image.removeAttribute('src')
      source.textContent = '暂无结果'
      note.textContent = history && history.loading ? '加载中…' : '该账号还没有检测结果'
      return
    }
    const parts = [formatFull(run.finishedAt)]
    if (run.success && run.score != null)
      parts.push(`${TIERS[run.score]} ${starText(run.score)}`)
    if (run.durationMs)
      parts.push(`用时 ${formatSeconds(run.durationMs)}`)
    if (run.outputTokens != null)
      parts.push(`输出 ${formatTokens(run.outputTokens)} · 推理 ${formatTokens(run.reasoningTokens)}`)
    if (run.finishReason && run.finishReason !== 'stop')
      parts.push(`结束：${run.finishReason}`)
    meta.textContent = parts.join(' · ')

    if (!run.success) {
      image.removeAttribute('src')
      image.hidden = true
      source.textContent = ''
      note.textContent = `本次失败：${run.error || '未知错误'}`
      return
    }
    if (!run.hasHtml) {
      image.removeAttribute('src')
      image.hidden = true
      source.textContent = ''
      note.textContent = run.error || '这次检测的结果已被清理，只保留了评分'
      return
    }
    const latest = run.finishedAt === account.lastSuccessAt
    requestRun(account.accountId, run.finishedAt, latest)
    const cached = state.html.get(`${account.accountId}:${run.finishedAt}`)
    if (!cached || cached.loading) {
      image.removeAttribute('src')
      source.textContent = '加载中…'
      note.textContent = '加载中…'
      return
    }
    if (cached.error) {
      image.removeAttribute('src')
      source.textContent = ''
      note.textContent = `读取失败：${cached.error}`
      return
    }
    source.textContent = cached.html
    if (cached.url) {
      if (image.getAttribute('src') !== cached.url)
        image.src = cached.url
    }
    else {
      image.removeAttribute('src')
      image.hidden = true
      note.textContent = '输出中没有可展示的 SVG，请查看源码'
    }
    if (cached.url && scriptDriven(cached.html))
      note.textContent = '该动画由脚本驱动；为安全起见预览不执行脚本，只显示静态画面或 CSS/SMIL 动画部分'
  }


  // ---------- 设置 ----------

  function fillSettings(settings) {
    $('enabled').checked = settings.enabled
    $('model').value = settings.model
    $('reasoningEffort').value = settings.reasoningEffort
    $('intervalMinutes').value = settings.intervalMinutes
    $('concurrency').value = settings.concurrency
    $('timeoutSeconds').value = settings.timeoutSeconds
    $('historyLimit').value = settings.historyLimit
    $('prompt').value = settings.prompt
    fillKeys(settings.clientKeyId)
  }

  function fillKeys(selected) {
    const select = $('clientKeyId')
    select.replaceChildren(el('option', null, '请选择 Key'))
    select.firstChild.value = ''
    for (const key of state.keys) {
      const option = el('option', null, key.enabled ? key.name : `${key.name}（已停用）`)
      option.value = key.id
      select.append(option)
    }
    select.value = selected || ''
    if (selected)
      loadModels(selected)
  }

  async function loadModels(clientKeyId) {
    const list = $('model-options')
    list.replaceChildren()
    if (!clientKeyId)
      return
    try {
      const data = await api('GET', 'api/models', { query: { clientKeyId } })
      for (const model of data.models) {
        const option = el('option')
        option.value = model
        list.append(option)
      }
    }
    catch (error) {
      $('settings-status').textContent = `模型列表读取失败：${error.message}`
    }
  }

  function readSettings() {
    return {
      enabled: $('enabled').checked,
      clientKeyId: $('clientKeyId').value,
      model: $('model').value.trim(),
      reasoningEffort: $('reasoningEffort').value,
      intervalMinutes: Number($('intervalMinutes').value),
      concurrency: Number($('concurrency').value),
      timeoutSeconds: Number($('timeoutSeconds').value),
      historyLimit: Number($('historyLimit').value),
      prompt: $('prompt').value,
    }
  }

  async function saveSettings() {
    const button = $('save')
    const status = $('settings-status')
    button.disabled = true
    status.textContent = '保存中…'
    try {
      const data = await api('POST', 'api/settings', { body: readSettings() })
      state.settings = data.settings
      status.textContent = data.settings.enabled ? '已保存，约 30 秒内开始检测到期账号' : '已保存（定时检测未启用）'
    }
    catch (error) {
      status.textContent = error.message
    }
    finally {
      button.disabled = false
    }
  }

  // ---------- 检测与轮询 ----------

  async function runAccounts(accountIds) {
    if (!state.settings || !state.settings.clientKeyId || !state.settings.model) {
      showMessage('请先在检测设置中选择 Key 和模型并保存')
      return
    }
    try {
      await api('POST', 'api/run', { body: accountIds ? { accountIds } : { all: true } })
      for (const account of state.accounts) {
        if (account.enabled && account.status !== 'running' && (!accountIds || accountIds.includes(account.accountId)))
          account.status = 'queued'
      }
      renderGrid()
      schedulePoll(POLL_ACTIVE_MS)
    }
    catch (error) {
      showMessage(error.message)
    }
  }

  function showMessage(text) {
    const message = $('message')
    message.textContent = text
    message.hidden = !text
  }

  async function refresh() {
    try {
      const data = await api('GET', 'api/overview')
      state.serverOffset = data.now - Date.now()
      state.accounts = data.accounts
      state.keys = data.keys
      state.lastRoundAt = data.lastRoundAt
      state.settings = data.settings
      if (!state.settingsLoaded) {
        state.settingsLoaded = true
        fillSettings(data.settings)
      }
      showMessage('')
      renderGrid()
      renderPreview()
    }
    catch (error) {
      showMessage(`读取失败：${error.message}`)
    }
    const active = state.accounts.some(account => account.status === 'running' || account.status === 'queued')
    schedulePoll(active ? POLL_ACTIVE_MS : POLL_IDLE_MS)
  }

  function schedulePoll(delay) {
    clearTimeout(state.pollTimer)
    state.pollTimer = setTimeout(refresh, delay)
  }

  // 生成中的卡片每秒刷新已用时间
  setInterval(() => {
    for (const card of state.cards.values()) {
      if (card.account.status === 'running')
        renderStatusTime(card)
    }
  }, 1000)

  // ---------- 启动 ----------

  function start() {
    if (!host || host.version !== 2) {
      showMessage('请从网关的插件管理页面打开')
      return
    }
    applyTheme()
    window.addEventListener('codex-proxy-themechange', applyTheme)
    $('save').addEventListener('click', saveSettings)
    $('clientKeyId').addEventListener('change', event => loadModels(event.target.value))
    $('run-all').addEventListener('click', () => runAccounts(null))
    $('preview-close').addEventListener('click', () => {
      state.preview = null
      if (stripVisibility)
        stripVisibility.disconnect()
      $('preview').hidden = true
    })
    for (const button of document.querySelectorAll('#preview [data-tab]')) {
      button.addEventListener('click', () => {
        if (state.preview) {
          state.preview.tab = button.dataset.tab
          renderPreview()
        }
      })
    }
    for (const button of document.querySelectorAll('.toolbar [data-filter]')) {
      button.addEventListener('click', () => {
        state.filter = button.dataset.filter
        for (const other of document.querySelectorAll('.toolbar [data-filter]'))
          other.classList.toggle('active', other === button)
        renderGrid()
      })
    }
    refresh()
  }

  start()
})()
