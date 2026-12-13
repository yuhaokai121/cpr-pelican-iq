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
    previewKey: null,
    pollTimer: 0,
    replay: {
      session: '',
      ready: false,
      disabled: '',
      blocked: new Set(),
      suspect: new Set(),
      queue: [],
      active: null,
      registered: false,
      bytes: 0,
      // 登记请求按顺序发出，后发的不会先到后端
      guardChain: Promise.resolve(),
      // 登记暂时失败的原因，稍后自动重试
      offline: '',
      retryMs: 0,
    },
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
    refresh: () => icon([['path', { d: 'M21 12a9 9 0 0 1-15.5 6.2L3 16' }], ['path', { d: 'M3 12a9 9 0 0 1 15.5-6.2L21 8' }], ['path', { d: 'M21 3v5h-5' }], ['path', { d: 'M3 21v-5h5' }]]),
    clock: () => icon([['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 7v5l3 2' }]]),
    play: () => icon([['polygon', { points: '7 4 20 12 7 20 7 4' }]]),
    copy: () => icon([['rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' }], ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }]]),
  }

  // ---------- 生成结果 → 静态图片 ----------
  // 页面禁止 iframe，也不能执行模型写的脚本（它会拿到宿主桥）；preview.js 把输出里的 SVG 按白名单重建成静态图片，
  // 去掉动画、滤镜与重选择器，元素数、嵌套深度都有上限，避免浏览器画这张图时卡住页面

  function previewOf(html) {
    if (!window.PelicanPreview)
      return { url: null, reason: '预览脚本没有加载' }
    return window.PelicanPreview.fromHtml(html)
  }

  function hasScript(html) {
    return /<script\b/i.test(html)
  }

  // ---------- HTML 按需加载 ----------
  // 缓存键为「账号 ID:完成时间」，一律按完成时间读取，不会因为后台刚跑完新的一次而错位

  const HTML_CACHE_LIMIT = 400

  function requestRun(accountId, finishedAt) {
    const key = `${accountId}:${finishedAt}`
    if (state.html.has(key))
      return
    state.html.set(key, { loading: true })
    // 超出上限时丢弃最早加载的结果，下次用到时重新读取
    for (const [old, value] of state.html) {
      if (state.html.size <= HTML_CACHE_LIMIT)
        break
      if (!value.loading) {
        if (value.replay && value.replay.url)
          state.replay.bytes -= value.replay.url.length
        state.html.delete(old)
      }
    }
    state.htmlQueue.push({ key, accountId, finishedAt })
    pumpHtml()
  }

  function htmlRecord(html) {
    const preview = previewOf(html)
    return { html, url: preview.url, reason: preview.reason, scripted: hasScript(html), replay: null }
  }

  // 有脚本运行后截取的画面时用它，否则用只含静态部分的画面
  function displayUrl(record) {
    return (record.replay && record.replay.url) || record.url
  }

  // ---------- 脚本回放 ----------
  // 模型写的脚本在页面内用 replay.js 的解释器运行约半秒，截取脚本画出的画面放进缩略图与大图。
  // 一次只回放一条，正在看的大图优先；每条开始前在后端登记（回放保险丝），
  // 同一条记录两次都没走完（页面被它卡住或崩溃）就不再自动回放，见后端 ReplayGuard

  const REPLAY_BYTES_LIMIT = 48 * 1024 * 1024
  const REPLAY_PENDING = new Set(['queued', 'running'])

  function replaySession() {
    const bytes = crypto.getRandomValues(new Uint8Array(12))
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  }

  function replayGuard(key) {
    const replay = state.replay
    const call = replay.guardChain.then(async () => {
      const answer = await api('POST', 'api/replay-guard', { body: { session: replay.session, key } })
      replay.blocked = new Set(answer.blocked || [])
      replay.suspect = new Set(answer.suspect || [])
      return answer
    })
    replay.guardChain = call.catch(() => {})
    return call
  }

  const GUARD_RETRY_MIN_MS = 5000
  const GUARD_RETRY_MAX_MS = 120000

  async function bootReplay() {
    const replay = state.replay
    if (!window.PelicanReplay || !window.PelicanPreview) {
      replay.disabled = '回放脚本没有加载'
      return
    }
    replay.session = replaySession()
    await connectReplay()
  }

  // 登记失败时暂停回放、稍后重试；等待中的记录保持「等待」，不标记为失败
  async function connectReplay() {
    const replay = state.replay
    try {
      await replayGuard(null)
      replay.ready = true
      replay.offline = ''
      replay.retryMs = 0
    }
    catch (error) {
      guardOffline(error)
      return
    }
    // 已经载入的记录按新状态重画（排队或标记跳过）
    for (const card of state.cards.values())
      renderRowHistory(card)
    renderPreview()
    // 断开前已经排队的记录
    setTimeout(pumpReplay, 0)
  }

  function guardOffline(error) {
    const replay = state.replay
    const first = !replay.offline
    replay.ready = false
    replay.registered = false
    replay.offline = error.message || String(error)
    replay.retryMs = Math.min(GUARD_RETRY_MAX_MS, replay.retryMs ? replay.retryMs * 2 : GUARD_RETRY_MIN_MS)
    setTimeout(connectReplay, replay.retryMs)
    if (first && state.previewKey)
      renderPreview()
  }

  // 记录载入或被重新显示时排队；force 用于大图里重新回放已释放的结果
  function ensureReplay(key, record, force) {
    const replay = state.replay
    if (!record || !record.scripted || record.html == null)
      return
    if (record.replay && !(force && record.replay.status === 'evicted'))
      return
    if (replay.disabled) {
      record.replay = { status: 'failed', reason: replay.disabled }
      return
    }
    if (!replay.ready)
      return
    if (replay.blocked.has(key)) {
      record.replay = { status: 'skipped' }
      return
    }
    record.replay = { status: 'queued' }
    replay.queue.push(key)
    setTimeout(pumpReplay, 0)
  }

  function nextReplay() {
    const replay = state.replay
    const queue = replay.queue.filter((key) => {
      const record = state.html.get(key)
      return record && record.replay && record.replay.status === 'queued'
    })
    replay.queue = queue
    if (!queue.length)
      return null
    let index = queue.indexOf(state.previewKey)
    if (index < 0)
      index = queue.findIndex(key => !replay.suspect.has(key))
    if (index < 0)
      index = 0
    return queue.splice(index, 1)[0]
  }

  function refreshReplayViews(key) {
    const accountId = key.slice(0, key.lastIndexOf(':'))
    const card = state.cards.get(accountId)
    if (card)
      renderRowHistory(card)
    if (state.previewKey === key)
      renderPreview()
  }

  // 回放结果占内存（每条可达上百 KB），超出总量时释放最早的，缩略图退回静态画面
  function trimReplays(keep) {
    const replay = state.replay
    for (const [key, record] of state.html) {
      if (replay.bytes <= REPLAY_BYTES_LIMIT)
        break
      if (key === keep || key === state.previewKey || !record.replay || !record.replay.url)
        continue
      replay.bytes -= record.replay.url.length
      record.replay = { status: 'evicted' }
      refreshReplayViews(key)
    }
  }

  async function pumpReplay() {
    const replay = state.replay
    if (replay.active || !replay.ready)
      return
    const key = nextReplay()
    if (!key) {
      if (replay.registered) {
        replay.registered = false
        replayGuard(null).catch(() => {})
      }
      return
    }
    const record = state.html.get(key)
    replay.active = key
    record.replay = { status: 'running' }
    refreshReplayViews(key)
    try {
      try {
        await replayGuard(key)
      }
      catch (error) {
        // 没登记上就不运行：放回等待，登记恢复后重新排队
        record.replay = null
        guardOffline(error)
        return
      }
      if (replay.blocked.has(key)) {
        replay.registered = false
        record.replay = { status: 'skipped' }
      }
      else {
        replay.registered = true
        const result = await window.PelicanReplay.replay(record.html, window.PelicanPreview.fromDoc)
        record.replay = result
        if (result.url && state.html.get(key) === record) {
          replay.bytes += result.url.length
          trimReplays(key)
        }
      }
    }
    catch (error) {
      record.replay = { status: 'failed', reason: error.message }
    }
    finally {
      replay.active = null
      refreshReplayViews(key)
      setTimeout(pumpReplay, 0)
    }
  }

  function replayState(record) {
    return record && record.scripted ? (record.replay ? record.replay.status : 'waiting') : ''
  }

  function isLoading(key) {
    const current = state.html.get(key)
    return !current || current.loading === true
  }

  function pumpHtml() {
    while (state.htmlActive < HTML_FETCH_CONCURRENCY && state.htmlQueue.length) {
      const job = state.htmlQueue.shift()
      state.htmlActive++
      api('GET', 'api/run-html', { query: { accountId: job.accountId, finishedAt: String(job.finishedAt) } })
        .then((record) => {
          // 「复制」等可能已经先放进了同一份记录（还可能已经回放），只替换占位
          if (isLoading(job.key))
            state.html.set(job.key, htmlRecord(record.html))
        })
        .catch((error) => {
          if (isLoading(job.key))
            state.html.set(job.key, { error: error.message })
        })
        .finally(() => {
          state.htmlActive--
          const card = state.cards.get(job.accountId)
          if (card)
            renderRowHistory(card)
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
            loadHistory(card.account)
        }
      }, { rootMargin: '400px' })
    : null

  // ---------- 账号行 ----------

  function createCard(account) {
    const root = el('article', 'row')
    root.dataset.accountId = account.accountId

    const head = el('header', 'row-head')
    const badge = el('span', 'badge')
    const title = el('div', 'row-title')
    const name = el('span', 'account-name')
    const sub = el('span', 'row-sub')
    title.append(name, sub)
    const tier = el('span', 'tier-pill')
    const runs = el('span', 'runs')
    runs.title = '累计检测次数'
    const runsText = el('span')
    runs.append(ICONS.clock(), runsText)
    const actions = el('div', 'row-actions')
    const retry = el('button', 'icon-button')
    retry.type = 'button'
    retry.title = '立即重新检测'
    retry.setAttribute('aria-label', '立即重新检测')
    retry.append(ICONS.refresh())
    retry.addEventListener('click', () => runAccounts([card.account.accountId]))
    actions.append(retry)
    head.append(badge, title, tier, runs, actions)

    const meta = el('div', 'row-meta')
    const status = el('span', 'status')
    const statusLabel = el('span', 'label')
    const statusTime = el('span')
    status.append(statusLabel, statusTime)
    const checks = el('span', 'checks')
    const historyCount = el('span', 'count')
    meta.append(status, checks, historyCount)

    const error = el('div', 'verdict error')
    error.hidden = true

    const strip = el('div', 'history')
    strip.setAttribute('role', 'list')
    strip.setAttribute('aria-label', '历史结果')

    root.append(head, meta, error, strip)
    const card = { root, badge, name, sub, tier, runsText, retry, status, statusLabel, statusTime, checks, error, strip, historyCount, account, visible: false }
    if (visibility)
      visibility.observe(root)
    return card
  }

  const STATUS_TEXT = {
    idle: '未检测',
    queued: '排队中',
    running: '生成中',
    success: '本轮成功',
    failed: '本轮失败',
  }

  const CHECK_ITEMS = [['svg', 'SVG'], ['animation', '动画'], ['wheels', '车轮'], ['pelican', '鹈鹕'], ['complete', '完整'], ['substantial', '篇幅']]

  function renderCard(card) {
    const account = card.account
    const plan = planLabel(account)
    card.root.classList.toggle('disabled', !account.enabled)
    card.badge.textContent = plan.text
    card.badge.className = `badge ${plan.cls}`
    const name = account.name || account.accountId
    card.name.textContent = name
    card.name.title = account.accountId
    card.sub.textContent = account.email && account.email !== name ? account.email : ''
    card.runsText.textContent = String(account.runs || 0)

    const score = account.score
    card.tier.className = `tier-pill${score == null ? '' : ` tier-${score}`}`
    card.tier.replaceChildren()
    if (score == null) {
      card.tier.textContent = '未评分'
    }
    else {
      card.tier.append(el('span', null, TIERS[score]), el('span', 'stars', starText(score)))
      card.tier.title = `最近一次成功检测：${score} / 3 星`
    }

    const status = account.enabled ? account.status : 'idle'
    card.status.className = `status ${status}`
    card.statusLabel.textContent = account.enabled ? STATUS_TEXT[status] || status : '账号已停用'
    renderStatusTime(card)
    card.retry.disabled = !account.enabled || status === 'running' || status === 'queued'

    // 检查项全部通过时只显示一句，否则只列出没通过的
    card.checks.replaceChildren()
    if (account.checks && account.lastSuccessAt) {
      const missed = CHECK_ITEMS.filter(([field]) => !account.checks[field])
      if (missed.length)
        card.checks.append(...missed.map(([, label]) => el('span', 'miss', `✗ ${label}`)))
      else
        card.checks.append(el('span', 'ok', '✓ 6 项检查通过'))
      card.checks.title = CHECK_ITEMS.map(([field, label]) => `${account.checks[field] ? '✓' : '✗'} ${label}`).join('  ')
      card.checks.append(el('span', null, `输出 ${formatTokens(account.outputTokens)} · 推理 ${formatTokens(account.reasoningTokens)}`))
      if (account.finishReason && account.finishReason !== 'stop')
        card.checks.append(el('span', 'miss', `结束：${account.finishReason}`))
    }

    const error = status === 'failed' || account.error ? account.error : ''
    card.error.hidden = !error
    card.error.textContent = error || ''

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
        if (state.preview && state.preview.accountId === id)
          closePreview()
        state.cards.delete(id)
      }
    }
    // 展开大图的那一行被筛选掉时先收起大图，面板不能跟着这一行离开文档
    const previewCard = state.preview && state.cards.get(state.preview.accountId)
    if (previewCard && !ordered.includes(previewCard.root))
      closePreview()
    // 只在顺序或成员变化时重排 DOM，避免缩略图重新加载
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

  function thumbTag(kind, record) {
    if (kind === 'latest')
      return el('span', 'thumb-tag latest', '最新')
    const status = replayState(record)
    const reason = record.replay && record.replay.reason
    const look = REPLAY_PENDING.has(status) || status === 'waiting' || status === 'evicted'
      ? 'pending'
      : status === 'drawn' || status === 'none' ? 'ok' : 'warn'
    const tag = el('span', `thumb-tag script ${look}`, 'JS')
    tag.title = {
      waiting: '页面里有脚本：等待在页面内运行脚本，补上脚本画出的部分',
      queued: '页面里有脚本：等待在页面内运行脚本，补上脚本画出的部分',
      running: '页面里有脚本：正在页面内运行脚本，完成后缩略图会补上脚本画出的部分',
      drawn: '页面里有脚本：缩略图是在页面内运行脚本后截取的画面，包含脚本画出的部分；点 ▶ 在新标签页看动画',
      partial: `页面里有脚本，但没有完全运行完${reason ? `（${reason}）` : ''}：缩略图是当时截取的画面，可能不完整；点 ▶ 在新标签页看完整动画`,
      skipped: '这条结果之前两次运行脚本都没有走完（页面可能被它卡住），已停止自动运行：缩略图只有静态部分，点 ▶ 在新标签页播放',
      evicted: '截取的画面已释放以节省内存，打开大图会重新运行脚本',
      none: '页面里的脚本标签没有可运行的内容：缩略图就是完整画面',
    }[status] || `页面内运行脚本没有成功${reason ? `（${reason}）` : ''}：缩略图只有静态部分，点 ▶ 在新标签页播放`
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
          requestRun(item.dataset.accountId, Number(item.dataset.finishedAt))
        }
      }, { root: null, rootMargin: '200px' })
    : null

  function watchItem(item, accountId, run) {
    if (stripVisibility)
      stripVisibility.observe(item)
    else
      requestRun(accountId, run.finishedAt)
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
    return displayUrl(cached) || (REPLAY_PENDING.has(replayState(cached)) ? 'replaying' : 'nosvg')
  }

  function createHistoryItem(account, run) {
    const item = el('div', run.success ? 'history-item' : 'history-item failed')
    item.setAttribute('role', 'listitem')
    item.dataset.accountId = account.accountId
    item.dataset.finishedAt = String(run.finishedAt)

    const open = el('button', 'history-open')
    open.type = 'button'
    open.title = run.success ? `${formatFull(run.finishedAt)}\n点击查看大图` : `${formatFull(run.finishedAt)}\n${run.error || '失败'}`
    open.addEventListener('click', () => togglePreview(account.accountId, run.finishedAt))
    open.append(el('span', 'history-thumb'))

    const foot = el('div', 'history-foot')
    foot.append(el('span', 'history-time', formatClock(run.finishedAt)))
    foot.append(run.success
      ? el('span', 'history-stars', starText(run.score))
      : el('span', 'history-failed', '失败'))
    if (run.success && run.hasHtml) {
      const play = el('button', 'icon-button')
      play.type = 'button'
      play.title = '在新标签页播放完整动画（包括脚本画出的部分）'
      play.setAttribute('aria-label', '在新标签页播放')
      play.append(ICONS.play())
      play.addEventListener('click', () => playRun(account.accountId, run.finishedAt, play))
      foot.append(play)
      const copy = el('button', 'icon-button')
      copy.type = 'button'
      copy.title = '复制 HTML：粘贴到 .html 文件里用浏览器打开，可看完整动画'
      copy.setAttribute('aria-label', '复制 HTML')
      copy.append(ICONS.copy())
      copy.addEventListener('click', () => copyRun(account.accountId, run.finishedAt, copy))
      foot.append(copy)
    }
    item.append(open, foot)
    return item
  }

  // 每个账号一行：直接列出历史结果，不用再点进预览
  function renderRowHistory(card) {
    const account = card.account
    const history = state.history.get(account.accountId)
    const runs = history && history.runs
    const strip = card.strip
    card.historyCount.textContent = runs && runs.length ? `历史 ${runs.length} 次` : ''
    if (!runs || !runs.length) {
      strip.dataset.signature = ''
      const text = !runs
        ? (history && history.error ? `历史读取失败：${history.error}` : '加载历史…')
        : '还没有检测记录'
      if (strip.textContent !== text)
        strip.replaceChildren(el('span', 'muted', text))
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
        const item = createHistoryItem(account, run)
        if (run.success && run.hasHtml)
          watchItem(item, account.accountId, run)
        return item
      }))
    }
    const selected = state.preview && state.preview.accountId === account.accountId ? state.preview.finishedAt : null
    const latestAt = runs.find(run => run.success) ? runs.find(run => run.success).finishedAt : null
    for (const item of strip.children) {
      const finishedAt = Number(item.dataset.finishedAt)
      const run = runs.find(candidate => candidate.finishedAt === finishedAt)
      if (!run)
        continue
      item.classList.toggle('selected', finishedAt === selected)
      const key = `${account.accountId}:${run.finishedAt}`
      const cached = state.html.get(key)
      ensureReplay(key, cached, false)
      const status = thumbState(account.accountId, run)
      const latest = finishedAt === latestAt
      // 状态标记只存短字符串，图片地址本身很长，不放进 DOM 属性；地址变了（静态换成回放结果）也要重画
      const shown = status.startsWith('data:') ? (cached.replay && cached.replay.url === status ? 'replay' : 'img') : status
      const tag = `${shown}|${replayState(cached)}|${latest ? 'new' : ''}`
      if (item.dataset.state === tag)
        continue
      item.dataset.state = tag
      const box = item.querySelector('.history-thumb')
      if (status.startsWith('data:')) {
        const img = el('img')
        img.alt = `${formatFull(run.finishedAt)} 生成的鹈鹕骑车画面`
        img.decoding = 'async'
        img.src = status
        box.replaceChildren(img)
        if (cached.scripted)
          box.append(thumbTag('script', cached))
      }
      else {
        // 缓存被淘汰后重新排队，滚到可视区域时再读
        if (status === 'missing')
          watchItem(item, account.accountId, run)
        const text = status === 'failed'
          ? `✗ ${run.error || '失败'}`
          : { gone: '结果已清理', missing: '…', loading: '…', error: '读取失败', nosvg: (cached && cached.reason) || '没有 SVG', replaying: '运行脚本中…' }[status] || ''
        box.replaceChildren(el('span', 'placeholder', text))
      }
      if (latest)
        box.append(thumbTag('latest'))
    }
  }

  // ---------- 复制 HTML ----------
  // 插件页面运行在沙箱 iframe 里，Clipboard API 会被权限策略拒绝，退回 execCommand，再不行就选中源码让管理员手动复制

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
      state.html.set(key, htmlRecord(record.html))
    return record.html
  }

  // 文字按钮换文字，图标按钮换颜色与提示
  function flash(button, text, ok) {
    clearTimeout(Number(button.dataset.timer))
    if (button.classList.contains('icon-button')) {
      const original = button.dataset.label || button.title
      button.dataset.label = original
      button.title = text
      button.classList.toggle('done', ok)
      button.classList.toggle('fail', !ok)
      button.dataset.timer = String(setTimeout(() => {
        button.title = original
        button.classList.remove('done', 'fail')
      }, 1600))
      return
    }
    const original = button.dataset.label || button.textContent
    button.dataset.label = original
    button.textContent = text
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
      flash(button, '读取失败', false)
      showMessage(`读取 HTML 失败：${error.message}`)
      return
    }
    if (await copyText(html)) {
      flash(button, '已复制', true)
      return
    }
    // 浏览器不允许沙箱页面写剪贴板：打开源码并全选，管理员按 Ctrl+C 即可
    flash(button, '请手动复制', false)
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

  // ---------- 新标签页播放 ----------
  // 向宿主申请一次性回调地址：插件后端把模型的 HTML 放进沙箱内嵌框返回，宿主再加 sandbox 与禁止联网的 CSP，模型脚本能完整运行，但碰不到网关、也不能把标签页跳走。
  // 宿主只允许直接打开 https 地址；http 部署或宿主拒绝时，把一次性链接显示出来让管理员自己打开

  const PLAY_PATH = 'play'
  const PLAY_TICKET_SECONDS = 300

  async function playRun(accountId, finishedAt, button) {
    hidePlayLink()
    if (typeof host.callbackTicket !== 'function') {
      flash(button, '当前网关版本不支持新标签页播放', false)
      showMessage('当前网关版本不支持新标签页播放，请用复制 HTML 的方式查看')
      return
    }
    let link
    try {
      const ticket = await host.callbackTicket({ path: PLAY_PATH, ttlSeconds: PLAY_TICKET_SECONDS })
      const url = new URL(ticket.callbackUrl)
      url.searchParams.set('accountId', accountId)
      url.searchParams.set('finishedAt', String(finishedAt))
      link = url.toString()
    }
    catch (error) {
      flash(button, '生成播放链接失败', false)
      showMessage(`生成播放链接失败：${error.message}`)
      return
    }
    let reason = ''
    if (link.startsWith('https:') && typeof host.openExternal === 'function') {
      try {
        // 宿主会弹出确认框，管理员点「打开」后在新标签页播放
        await host.openExternal(link)
        flash(button, '已打开确认框', true)
        return
      }
      catch (error) {
        reason = error.message
      }
    }
    else if (!link.startsWith('https:')) {
      reason = '网关只允许插件直接打开 https 地址，当前后台是 http 访问'
    }
    flash(button, '请手动打开链接', false)
    openPreview(accountId, finishedAt)
    showPlayLink(link, reason)
  }

  function showPlayLink(link, reason) {
    const box = $('play-link')
    $('play-link-reason').textContent = `${reason ? `${reason}。` : ''}复制下面的一次性链接，粘贴到浏览器地址栏打开（${PLAY_TICKET_SECONDS / 60} 分钟内有效，只能打开一次）`
    $('play-link-url').value = link
    box.hidden = false
    $('play-link-url').select()
  }

  function hidePlayLink() {
    $('play-link').hidden = true
    $('play-link-url').value = ''
  }

  // ---------- 大图 ----------
  // 在被点击的账号行下方就地展开，不跳回页面顶部

  function openPreview(accountId, finishedAt, tab) {
    const card = state.cards.get(accountId)
    if (!card)
      return
    const history = state.history.get(accountId)
    if (history && history.error)
      state.history.delete(accountId)
    const previous = state.preview && state.cards.get(state.preview.accountId)
    if (!state.preview || state.preview.accountId !== accountId || state.preview.finishedAt !== (finishedAt || null))
      hidePlayLink()
    state.preview = {
      accountId,
      tab: tab || (state.preview ? state.preview.tab : 'image'),
      finishedAt: finishedAt || null,
    }
    const panel = $('preview')
    if (panel.parentElement !== card.root)
      card.root.append(panel)
    loadHistory(card.account)
    renderPreview()
    if (previous && previous !== card)
      renderRowHistory(previous)
    renderRowHistory(card)
    panel.hidden = false
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  // 收起时把面板放回账号列表上方：面板留在某一行里的话，那一行被筛选掉或删除时会带着它离开文档，之后就再也找不到它
  function closePreview() {
    const previous = state.preview && state.cards.get(state.preview.accountId)
    state.preview = null
    state.previewKey = null
    hidePlayLink()
    const panel = $('preview')
    panel.hidden = true
    $('grid').before(panel)
    if (previous)
      renderRowHistory(previous)
  }

  // 再点一次已选中的那张就收起
  function togglePreview(accountId, finishedAt) {
    const preview = state.preview
    if (preview && preview.accountId === accountId && preview.finishedAt === finishedAt && !$('preview').hidden)
      closePreview()
    else
      openPreview(accountId, finishedAt)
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
    state.previewKey = null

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
    $('preview-play').disabled = copy.disabled

    if (!run) {
      image.removeAttribute('src')
      source.textContent = '暂无结果'
      note.textContent = history && history.loading ? '加载中…' : '该账号还没有检测结果'
      return
    }
    const model = run.model || account.model
    const parts = [formatFull(run.finishedAt)]
    if (model)
      parts.push(model)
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
    requestRun(account.accountId, run.finishedAt)
    const key = `${account.accountId}:${run.finishedAt}`
    state.previewKey = key
    const cached = state.html.get(key)
    ensureReplay(key, cached, true)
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
    const url = displayUrl(cached)
    const status = replayState(cached)
    if (url) {
      if (image.getAttribute('src') !== url)
        image.src = url
    }
    else {
      image.removeAttribute('src')
      image.hidden = true
      note.textContent = REPLAY_PENDING.has(status) ? '正在页面内运行脚本…' : cached.reason ? `${cached.reason}，请查看源码或在新标签页播放` : '输出中没有可展示的 SVG，请查看源码'
    }
    if (cached.scripted && (url || !REPLAY_PENDING.has(status)))
      note.textContent = replayNote(cached)
  }

  function replayNote(record) {
    const status = replayState(record)
    const reason = record.replay && record.replay.reason
    if (status === 'waiting' && state.replay.offline)
      return `页面里有脚本，但暂时无法登记脚本运行（${state.replay.offline}），稍后自动重试：这里先显示静态部分`
    if (REPLAY_PENDING.has(status) || status === 'waiting' || status === 'evicted')
      return '页面里有脚本：正在页面内运行脚本，稍候这里会补上脚本画出的部分（例如腿）'
    if (status === 'drawn')
      return '页面里有脚本：这里是在页面内运行脚本后截取的静态画面，包含脚本画出的部分。点「新标签页播放」看动画'
    if (status === 'partial')
      return `页面里有脚本，但没有完全运行完${reason ? `（${reason}）` : ''}：这里是当时截取的画面，可能不完整。点「新标签页播放」看完整动画`
    if (status === 'none')
      return '页面里的脚本标签没有可运行的内容：这里就是完整画面'
    if (status === 'skipped')
      return '这条结果之前两次运行脚本都没有走完（页面可能被它卡住），已停止自动运行：这里只有静态部分。点「新标签页播放」看完整动画'
    return `页面里有脚本，但页面内运行没有成功${reason ? `（${reason}）` : ''}：这里只有静态部分。点「新标签页播放」看完整动画`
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
    $('preview-close').addEventListener('click', closePreview)
    $('preview-play').addEventListener('click', () => {
      const preview = state.preview
      const card = preview && state.cards.get(preview.accountId)
      if (!card)
        return
      const { run } = previewRun(card.account)
      if (run && run.success && run.hasHtml)
        playRun(preview.accountId, run.finishedAt, $('preview-play'))
    })
    $('play-link-copy').addEventListener('click', async () => {
      const ok = await copyText($('play-link-url').value)
      flash($('play-link-copy'), ok ? '已复制' : '请手动复制', ok)
      if (!ok)
        $('play-link-url').select()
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
    bootReplay()
  }

  start()
})()
