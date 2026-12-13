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
  // 页面禁止 iframe，也不能执行模型写的脚本（它会拿到宿主桥）；把模型输出做成 data URL 图片：
  // 图片模式下 SMIL 与 CSS 动画照常播放，脚本不会执行

  const XHTML_NS = 'http://www.w3.org/1999/xhtml'

  function stripUnsafe(root) {
    for (const node of root.querySelectorAll('script, iframe, object, embed, frame, frameset, meta, link, base, form, audio, video, foreignObject'))
      node.remove()
    for (const node of [root, ...root.querySelectorAll('*')]) {
      for (const attr of [...node.attributes]) {
        const name = attr.name.toLowerCase()
        const value = attr.value.trim().toLowerCase()
        if (name.startsWith('on') || ((name === 'href' || name.endsWith(':href') || name === 'src') && !value.startsWith('#') && !value.startsWith('data:image/')))
          node.removeAttributeNode(attr)
      }
    }
  }

  // foreignObject 里不能再嵌 <html>/<body>：html 换成 div[data-html]，body 换成 div[data-body]，
  // 选择器里的 html、body、:root 对应改写；不能让页面样式落到外层 <svg> 上，否则会改变图片尺寸
  function rewriteSelector(selector) {
    return selector
      .replace(/:root\b/gi, '[data-html]')
      .replace(/(^|[\s,>+~(&])html(?=$|[\s,.:#[>+~)])/gi, '$1[data-html]')
      .replace(/(^|[\s,>+~(&])body(?=$|[\s,.:#[>+~)])/gi, '$1[data-body]')
  }

  // 用浏览器的 CSS 解析器只改写选择器，属性值、字符串、@keyframes 名称都不会被误改；
  // 不支持可构造样式表的浏览器退回整段正则改写
  function rewriteCss(css) {
    if (typeof CSSStyleSheet === 'function') {
      try {
        const sheet = new CSSStyleSheet()
        sheet.replaceSync(css)
        const walk = (rules) => {
          for (const rule of rules) {
            if (rule instanceof CSSStyleRule)
              rule.selectorText = rewriteSelector(rule.selectorText)
            if (rule.cssRules && !(rule instanceof CSSKeyframesRule))
              walk(rule.cssRules)
          }
        }
        walk(sheet.cssRules)
        return [...sheet.cssRules].map(rule => rule.cssText).join('\n')
      }
      catch {}
    }
    return css
      .replace(/:root\b/gi, '[data-html]')
      .replace(/(^|[\s,>+~({}/])html(?=[\s,.:#[>+~{)])/gi, '$1[data-html]')
      .replace(/(^|[\s,>+~({}/])body(?=[\s,.:#[>+~{)])/gi, '$1[data-body]')
  }

  // 图片的画布尺寸：优先 viewBox，其次数字 width/height，默认 800×600
  function canvasSize(svg) {
    const box = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number)
    if (box.length === 4 && box[2] > 0 && box[3] > 0)
      return { width: box[2], height: box[3] }
    const width = Number.parseFloat(svg.getAttribute('width'))
    const height = Number.parseFloat(svg.getAttribute('height'))
    if (width > 0 && height > 0 && !/%/.test(svg.getAttribute('width') + svg.getAttribute('height'))) {
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
      return { width, height }
    }
    return { width: 800, height: 600 }
  }

  // 用浏览器宽容的 HTML 解析器读模型输出，取出最大的那张顶层 <svg>，去掉脚本与事件属性；
  // 把 svg 连同它在页面里的祖先链（html/body/外层 div，只保留属性，不带兄弟内容）
  // 放进 foreignObject，页面里依赖外层的 CSS（body 上的变量、.stage .leg 这类选择器）照常生效。
  // 图片模式下 SMIL 与 CSS 动画照常播放，脚本不会执行
  function svgDataUrl(html) {
    try {
      return buildSvgDataUrl(new DOMParser().parseFromString(html, 'text/html'))
    }
    catch {
      return null
    }
  }

  function buildSvgDataUrl(doc) {
    const all = [...doc.querySelectorAll('svg')]
    const candidates = all.filter(node => !node.parentElement || !node.parentElement.closest('svg'))
    if (!candidates.length)
      return null
    const svg = candidates.reduce((best, node) =>
      node.getElementsByTagName('*').length > best.getElementsByTagName('*').length ? node : best)

    // 其他 svg 里的 <defs>/<symbol> 可能被 <use> 或渐变引用，一并带上
    const shared = []
    for (const other of candidates) {
      if (other !== svg)
        shared.push(...other.querySelectorAll('defs, symbol'))
    }
    if (shared.length) {
      const defs = doc.createElementNS(SVG_NS, 'defs')
      for (const node of shared)
        defs.append(node.cloneNode(true))
      svg.insertBefore(defs, svg.firstChild)
    }
    stripUnsafe(svg)

    const { width, height } = canvasSize(svg)
    const css = [...doc.querySelectorAll('style')]
      .filter(node => !svg.contains(node))
      .map(node => node.textContent)
      .join('\n')

    // 祖先链：每层只保留 id/class/style 等属性，强制铺满画布、去掉排版偏移
    // 包括 svg 本身：页面常给 svg 写 transform/max-width 来排版，带进图片会放大、偏移或裁切画面
    const FILL = 'display:block!important;position:static!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;margin:0!important;padding:0!important;border:0!important;transform:none!important;overflow:hidden!important;'
    let inner = svg
    inner.setAttribute('style', `${inner.getAttribute('style') || ''};${FILL}`)
    if (inner.getAttribute('preserveAspectRatio'))
      inner.setAttribute('preserveAspectRatio', inner.getAttribute('preserveAspectRatio').replace(/slice/, 'meet'))
    for (let parent = svg.parentElement; parent && parent !== doc.documentElement; parent = parent.parentElement) {
      const shell = doc.createElementNS(XHTML_NS, parent.localName === 'body' ? 'div' : parent.localName)
      for (const attr of parent.attributes) {
        if (!attr.name.toLowerCase().startsWith('on'))
          shell.setAttribute(attr.name, attr.value)
      }
      if (parent.localName === 'body')
        shell.setAttribute('data-body', '')
      shell.setAttribute('style', `${shell.getAttribute('style') || ''};${FILL}`)
      shell.append(inner)
      inner = shell
    }
    const rewritten = rewriteCss(css)

    const outer = doc.createElementNS(SVG_NS, 'svg')
    outer.setAttribute('viewBox', `0 0 ${width} ${height}`)
    outer.setAttribute('width', String(width))
    outer.setAttribute('height', String(height))
    const object = doc.createElementNS(SVG_NS, 'foreignObject')
    object.setAttribute('width', '100%')
    object.setAttribute('height', '100%')
    const wrap = doc.createElementNS(XHTML_NS, 'div')
    for (const attr of doc.documentElement.attributes) {
      if (!attr.name.toLowerCase().startsWith('on'))
        wrap.setAttribute(attr.name, attr.value)
    }
    wrap.setAttribute('data-html', '')
    wrap.setAttribute('style', `${wrap.getAttribute('style') || ''};${FILL}`)
    const style = doc.createElementNS(XHTML_NS, 'style')
    style.textContent = rewritten
    wrap.append(style, inner)
    object.append(wrap)
    outer.append(object)

    const xml = new XMLSerializer().serializeToString(outer)
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`
  }

  function scriptDriven(html) {
    return /requestanimationframe|setinterval|\.animate\(/i.test(html)
  }

  // ---------- HTML 按需加载 ----------
  // 缓存键为「账号 ID:完成时间」；卡片的最近一次结果与历史中的同一次检测共用缓存

  const HTML_CACHE_LIMIT = 400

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
          state.html.set(job.key, { html: record.html, url: svgDataUrl(record.html), scripted: scriptDriven(record.html) })
        })
        .catch((error) => {
          state.html.set(job.key, { error: error.message })
        })
        .finally(() => {
          state.htmlActive--
          const card = state.cards.get(job.accountId)
          if (card) {
            renderThumb(card, true)
            renderRowHistory(card)
          }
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
          if (card.visible) {
            requestHtml(card.account)
            loadHistory(card.account)
          }
        }
      }, { rootMargin: '400px' })
    : null

  // ---------- 卡片 ----------

  function createCard(account) {
    const root = el('article', 'row')
    root.dataset.accountId = account.accountId
    const box = el('div', 'card')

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

    box.append(head, thumb, actions, status, verdict, foot)

    // 历史结果直接铺在卡片右侧，从新到旧横向排列
    const historyBox = el('div', 'row-history')
    const historyHead = el('div', 'history-head')
    const historyCount = el('span', 'muted')
    historyHead.append(el('span', null, '历史结果'), historyCount)
    const strip = el('div', 'history')
    strip.setAttribute('role', 'list')
    strip.setAttribute('aria-label', '历史结果')
    historyBox.append(historyHead, strip)

    root.append(box, historyBox)
    const card = { root, badge, name, runsText, thumb, view, retry, status, statusLabel, statusTime, verdict, who, stars, lastSuccess, strip, historyCount, account, thumbKey: null, visible: false }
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
    if (cached.scripted)
      card.thumb.append(scriptTag())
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
    if (card.visible)
      loadHistory(account)
    renderRowHistory(card)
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
        if (stripVisibility) {
          for (const item of card.strip.children)
            stripVisibility.unobserve(item)
        }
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
        const card = state.cards.get(account.accountId)
        if (card)
          renderRowHistory(card)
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

  function scriptTag() {
    const tag = el('span', 'script-tag', 'JS')
    tag.title = '动画由脚本驱动：脚本画出的部分（例如随踏板运动的腿）在静态预览里看不到，复制 HTML 到浏览器打开可看完整动画'
    return tag
  }

  // 历史缩略图进入可视区域（含横向滚动区域）才加载
  const stripVisibility = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting)
            continue
          const item = entry.target
          stripVisibility.unobserve(item)
          const accountId = item.dataset.accountId
          const finishedAt = Number(item.dataset.finishedAt)
          requestRun(accountId, finishedAt, false)
        }
      }, { root: null, rootMargin: '200px' })
    : null

  function watchItem(item, accountId, run) {
    if (stripVisibility)
      stripVisibility.observe(item)
    else
      requestRun(accountId, run.finishedAt, false)
  }

  function thumbState(accountId, run) {
    if (!run.success)
      return 'failed'
    if (!run.hasHtml)
      return 'gone'
    const cached = state.html.get(`${accountId}:${run.finishedAt}`)
    if (!cached)
      return 'missing'
    if (cached.loading)
      return 'loading'
    if (cached.error)
      return 'error'
    return cached.url || 'nosvg'
  }

  function createHistoryItem(account, run) {
    const item = el('div', 'history-item')
    item.setAttribute('role', 'listitem')
    item.dataset.accountId = account.accountId
    item.dataset.finishedAt = String(run.finishedAt)

    const open = el('button', 'history-open')
    open.type = 'button'
    open.title = run.success ? `${formatFull(run.finishedAt)}\n点击放大查看` : `${formatFull(run.finishedAt)}\n${run.error || '失败'}`
    open.addEventListener('click', () => openPreview(account.accountId, run.finishedAt))
    const box = el('span', 'history-thumb')
    open.append(box)

    const foot = el('div', 'history-foot')
    const time = el('span', 'history-time', formatClock(run.finishedAt))
    const mark = run.success
      ? el('span', 'history-stars', starText(run.score))
      : el('span', 'history-failed', '失败')
    foot.append(time, mark)
    if (run.success && run.hasHtml) {
      const copy = el('button', 'copy-button small', '复制')
      copy.type = 'button'
      copy.title = '复制这次生成的 HTML，粘贴到 .html 文件里用浏览器打开'
      copy.addEventListener('click', () => copyRun(account.accountId, run.finishedAt, copy))
      foot.append(copy)
    }
    item.append(open, foot)
    return { item, box }
  }

  // 每个账号一行：卡片右侧直接列出历史结果，不用再点进预览
  function renderRowHistory(card) {
    const account = card.account
    const history = state.history.get(account.accountId)
    const runs = history && history.runs
    const strip = card.strip
    card.historyCount.textContent = runs ? `共 ${runs.length} 次` : ''
    if (!runs) {
      strip.dataset.signature = ''
      const text = history && history.error ? `历史读取失败：${history.error}` : '加载历史…'
      if (strip.textContent !== text)
        strip.replaceChildren(el('span', 'muted', text))
      return
    }
    if (!runs.length) {
      strip.dataset.signature = ''
      strip.replaceChildren(el('span', 'muted', '还没有检测记录'))
      return
    }
    const signature = runs.map(run => `${run.finishedAt}${run.success ? 's' : 'f'}${run.hasHtml ? 'h' : ''}${run.score ?? ''}`).join(',')
    if (strip.dataset.signature !== signature) {
      strip.dataset.signature = signature
      if (stripVisibility) {
        for (const old of strip.children)
          stripVisibility.unobserve(old)
      }
      strip.replaceChildren(...runs.map((run) => {
        const { item } = createHistoryItem(account, run)
        if (run.success && run.hasHtml)
          watchItem(item, account.accountId, run)
        return item
      }))
    }
    const selected = state.preview && state.preview.accountId === account.accountId ? state.preview.finishedAt : null
    for (const item of strip.children) {
      const finishedAt = Number(item.dataset.finishedAt)
      const run = runs.find(candidate => candidate.finishedAt === finishedAt)
      if (!run)
        continue
      item.classList.toggle('selected', finishedAt === selected)
      const status = thumbState(account.accountId, run)
      const cached = state.html.get(`${account.accountId}:${run.finishedAt}`)
      const tag = `${status}|${cached && cached.scripted ? 'js' : ''}`
      if (item.dataset.state === tag)
        continue
      item.dataset.state = tag
      const box = item.querySelector('.history-thumb')
      if (status.startsWith('data:')) {
        const img = el('img')
        img.alt = ''
        img.decoding = 'async'
        img.src = status
        box.replaceChildren(img)
        if (cached.scripted)
          box.append(scriptTag())
      }
      else {
        // 缓存被淘汰后重新排队，滚到可视区域时再读
        if (status === 'missing')
          watchItem(item, account.accountId, run)
        const text = { failed: '✗', gone: '已清理', missing: '…', loading: '…', error: '读取失败', nosvg: '无 SVG' }[status] || ''
        box.replaceChildren(el('span', 'placeholder', text))
      }
    }
  }

  // ---------- 复制 HTML ----------
  // 插件页面运行在沙箱 iframe 里，Clipboard API 可能被拒绝，退回 execCommand，再不行就选中源码让管理员手动复制

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text)
        return true
      }
    }
    catch {}
    const area = el('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0'
    document.body.append(area)
    area.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    }
    catch {}
    area.remove()
    return ok
  }

  async function runHtml(accountId, finishedAt) {
    const key = `${accountId}:${finishedAt}`
    const cached = state.html.get(key)
    if (cached && cached.html != null)
      return cached.html
    const record = await api('GET', 'api/run-html', { query: { accountId, finishedAt: String(finishedAt) } })
    // 放进缓存：手动复制的退路要在「源码」里显示这份 HTML
    const current = state.html.get(key)
    if (!current || current.html == null)
      state.html.set(key, { html: record.html, url: svgDataUrl(record.html), scripted: scriptDriven(record.html) })
    return record.html
  }

  function flash(button, text) {
    const original = button.dataset.label || button.textContent
    button.dataset.label = original
    button.textContent = text
    clearTimeout(Number(button.dataset.timer))
    button.dataset.timer = String(setTimeout(() => {
      button.textContent = original
    }, 1600))
  }

  async function copyRun(accountId, finishedAt, button) {
    let html
    try {
      html = await runHtml(accountId, finishedAt)
    }
    catch (error) {
      flash(button, '读取失败')
      showMessage(`读取 HTML 失败：${error.message}`)
      return
    }
    if (await copyText(html)) {
      flash(button, '已复制')
      return
    }
    // 浏览器不允许沙箱页面写剪贴板：打开源码并全选，管理员按 Ctrl+C 即可
    flash(button, '请手动复制')
    openPreview(accountId, finishedAt, 'source')
    requestAnimationFrame(() => selectSource())
  }

  function selectSource() {
    const source = $('preview-source')
    if (source.hidden || !source.textContent)
      return
    const range = document.createRange()
    range.selectNodeContents(source)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    $('preview-note').textContent = '浏览器不允许插件页面直接写剪贴板，源码已全选，请按 Ctrl+C（Mac 为 ⌘+C）复制'
  }

  // ---------- 预览 ----------

  function openPreview(accountId, finishedAt, tab) {
    const card = state.cards.get(accountId)
    if (!card)
      return
    const history = state.history.get(accountId)
    if (history && history.error)
      state.history.delete(accountId)
    state.preview = {
      accountId,
      tab: tab || (state.preview ? state.preview.tab : 'image'),
      finishedAt: finishedAt || null,
    }
    requestHtml(card.account)
    loadHistory(card.account)
    renderPreview()
    for (const other of state.cards.values())
      renderRowHistory(other)
    $('preview').hidden = false
    $('preview').scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function previewRun(account) {
    const preview = state.preview
    const history = state.history.get(account.accountId)
    const runs = history && history.runs
    let run = runs && runs.length
      ? runs.find(candidate => candidate.finishedAt === preview.finishedAt) || runs[0]
      : null
    if (!run && account.lastSuccessAt)
      run = { finishedAt: account.lastSuccessAt, success: true, hasHtml: true, score: account.score, model: account.model, outputTokens: account.outputTokens, reasoningTokens: account.reasoningTokens, durationMs: account.durationMs }
    return { run, history }
  }

  function renderPreview() {
    const preview = state.preview
    if (!preview)
      return
    const card = state.cards.get(preview.accountId)
    if (!card)
      return
    const account = card.account
    const { run, history } = previewRun(account)

    const model = (run && run.model) || account.model
    $('preview-title').textContent = `${account.name || account.accountId}${model ? ` · ${model}` : ''}`
    for (const button of document.querySelectorAll('#preview [data-tab]'))
      button.classList.toggle('active', button.dataset.tab === preview.tab)

    const image = $('preview-image')
    const source = $('preview-source')
    const note = $('preview-note')
    const meta = $('preview-meta')
    const copy = $('preview-copy')
    image.hidden = preview.tab !== 'image'
    source.hidden = preview.tab !== 'source'
    note.textContent = ''
    meta.textContent = ''
    copy.disabled = !(run && run.success && run.hasHtml)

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
    if (source.textContent !== cached.html)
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
    if (cached.url && cached.scripted)
      note.textContent = '该动画由脚本驱动；为安全起见预览不执行脚本，脚本画出的部分（例如随踏板运动的腿）这里看不到。点「复制 HTML」，粘贴成 .html 文件用浏览器打开即可看完整动画'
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
      $('preview').hidden = true
      for (const card of state.cards.values())
        renderRowHistory(card)
    })
    $('preview-copy').addEventListener('click', () => {
      const preview = state.preview
      const card = preview && state.cards.get(preview.accountId)
      if (!card)
        return
      const { run } = previewRun(card.account)
      if (run && run.success && run.hasHtml)
        copyRun(preview.accountId, run.finishedAt, $('preview-copy'))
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
