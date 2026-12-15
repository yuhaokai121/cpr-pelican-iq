'use strict'

;(function () {
  const host = window.codexProxyPlugin
  const $ = id => document.getElementById(id)
  const decoder = new TextDecoder()

  const POLL_BUSY_MS = 4000
  const POLL_IDLE_MS = 15000
  const FETCH_CONCURRENCY = 4
  const OUTPUT_CACHE_LIMIT = 240
  const PLAY_PATH = 'play'
  const PLAY_TICKET_SECONDS = 300
  const LIVE_PREF = 'pelican-iq.live'

  const state = {
    loaded: false,
    settings: null,
    settingsDirty: false,
    keys: [],
    provision: null,
    accounts: [],
    serverOffset: 0,
    lastRoundAt: null,
    nativeOk: true,
    roundNote: null,
    filter: 'all',
    search: '',
    cards: new Map(),
    outputs: new Map(),
    outputQueue: [],
    outputActive: 0,
    statics: new Map(),
    visualPosted: new Set(),
    pollTimer: 0,
    modelsFor: '',
    live: {
      enabled: readPref(),
      visible: new Set(),
      frames: new Map(),
      starting: null,
      startTimer: 0,
      session: randomHex(12),
      blocked: new Set(),
      guardChain: Promise.resolve(),
      observer: null,
    },
    detail: {
      accountId: null,
      view: 'live',
      runs: [],
      selected: null,
      frame: null,
    },
  }

  // ---------- 工具 ----------

  function readPref() {
    try {
      return localStorage.getItem(LIVE_PREF) !== 'off'
    }
    catch {
      return true
    }
  }

  function writePref(value) {
    try {
      localStorage.setItem(LIVE_PREF, value ? 'on' : 'off')
    }
    catch {}
  }

  function randomHex(bytes) {
    return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), byte => byte.toString(16).padStart(2, '0')).join('')
  }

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

  function serverNow() {
    return Date.now() + state.serverOffset
  }

  function formatSeconds(ms) {
    return `${(Math.max(0, ms) / 1000).toFixed(1)} 秒`
  }

  function pad(value) {
    return String(value).padStart(2, '0')
  }

  function formatClock(ms) {
    if (!ms)
      return '—'
    const date = new Date(ms)
    const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
    return date.toDateString() === new Date().toDateString() ? time : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`
  }

  function formatAgo(ms) {
    if (!ms)
      return ''
    const minutes = Math.round((serverNow() - ms) / 60000)
    if (minutes < 1)
      return '刚刚'
    if (minutes < 60)
      return `${minutes} 分钟前`
    if (minutes < 48 * 60)
      return `${Math.round(minutes / 60)} 小时前`
    return `${Math.round(minutes / 1440)} 天前`
  }

  function formatTokens(value) {
    if (value == null)
      return '—'
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value)
  }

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
    eye: () => icon([['path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' }], ['circle', { cx: '12', cy: '12', r: '3' }]]),
    play: () => icon([['polygon', { points: '7 4 20 12 7 20 7 4' }]]),
  }

  const GRADES = {
    3: { text: '满血', stars: '★★★', cls: 'g3' },
    2: { text: '正常', stars: '★★☆', cls: 'g2' },
    1: { text: '疑似降智', stars: '★☆☆', cls: 'g1' },
    0: { text: '降智', stars: '☆☆☆', cls: 'g0' },
  }

  function planLabel(account) {
    const plan = ((account.native && account.native.plan) || account.planType || '').toLowerCase()
    if (!plan)
      return { text: /api/i.test(account.authenticationKind || '') ? 'API' : '—', cls: 'api' }
    return { text: plan.charAt(0).toUpperCase() + plan.slice(1), cls: plan.replace(/[^a-z]/g, '') }
  }

  function shortName(account) {
    const name = account.name || account.email || account.accountId
    if (/^acct_[0-9a-f]{16,}$/i.test(name))
      return `${name.slice(0, 9)}…${name.slice(-4)}`
    return name
  }

  function runKey(accountId, finishedAt) {
    return `${accountId}:${finishedAt}`
  }

  function latestPelicanKey(account) {
    return account.pelican ? runKey(account.accountId, account.pelican.finishedAt) : null
  }

  // ---------- 模型输出（HTML / 解答原文）按需加载 ----------

  function requestOutput(accountId, finishedAt) {
    const key = runKey(accountId, finishedAt)
    const cached = state.outputs.get(key)
    if (cached)
      return cached
    const record = { loading: true, html: null, error: null, waiters: [] }
    state.outputs.set(key, record)
    for (const [old, value] of state.outputs) {
      if (state.outputs.size <= OUTPUT_CACHE_LIMIT)
        break
      if (!value.loading && old !== key) {
        state.outputs.delete(old)
        state.statics.delete(old)
      }
    }
    state.outputQueue.push({ key, accountId, finishedAt })
    pumpOutputs()
    return record
  }

  function whenOutput(accountId, finishedAt) {
    const record = requestOutput(accountId, finishedAt)
    if (!record.loading)
      return Promise.resolve(record)
    return new Promise(resolve => record.waiters.push(resolve))
  }

  function pumpOutputs() {
    while (state.outputActive < FETCH_CONCURRENCY && state.outputQueue.length) {
      const job = state.outputQueue.shift()
      state.outputActive++
      api('GET', 'api/run-html', { query: { accountId: job.accountId, finishedAt: String(job.finishedAt) } })
        .then((data) => {
          const record = state.outputs.get(job.key)
          if (record)
            record.html = data.html || ''
        })
        .catch((error) => {
          const record = state.outputs.get(job.key)
          if (record)
            record.error = error.message
        })
        .finally(() => {
          state.outputActive--
          const record = state.outputs.get(job.key)
          if (record) {
            record.loading = false
            for (const resolve of record.waiters.splice(0))
              resolve(record)
          }
          refreshPreviews()
          pumpOutputs()
        })
    }
  }

  function staticOf(key, html) {
    let preview = state.statics.get(key)
    if (!preview) {
      preview = window.PelicanPreview ? window.PelicanPreview.fromHtml(html) : { url: null, reason: '预览脚本没有加载' }
      state.statics.set(key, preview)
    }
    return preview
  }

  // ---------- 实时播放 ----------
  // 只播可见卡片的最新一次鹈鹕题，最多同时播「同时播放的动画」个；滚出视野的立即停掉、换回静态图。
  // 一次只启动一个：启动前在后台登记（保险丝），框内脚本报告「已运行」后撤销登记再启动下一个。
  // 页面被某个动画卡死或崩溃时，登记留在后台；同一条两次没走完就不再自动播放，只显示静态图。

  function liveLimit() {
    const limit = state.settings ? Number(state.settings.livePreviews) : 12
    return state.live.enabled ? Math.max(0, Math.min(60, Number.isFinite(limit) ? limit : 12)) : 0
  }

  function guard(key) {
    const call = state.live.guardChain.then(async () => {
      const answer = await api('POST', 'api/replay-guard', { body: { session: state.live.session, key } })
      state.live.blocked = new Set(answer.blocked || [])
      return answer
    })
    state.live.guardChain = call.catch(() => {})
    return call
  }

  function wantedLive() {
    const limit = liveLimit()
    const wanted = []
    if (!limit)
      return wanted
    for (const card of document.querySelectorAll('#grid .card')) {
      if (wanted.length >= limit)
        break
      const id = card.dataset.id
      if (!state.live.visible.has(id))
        continue
      const account = state.accounts.find(item => item.accountId === id)
      const key = account && latestPelicanKey(account)
      if (!key || state.live.blocked.has(key))
        continue
      const output = state.outputs.get(key)
      if (!output || output.loading || !output.html)
        continue
      wanted.push({ id, key, account, html: output.html })
    }
    return wanted
  }

  function scheduleLive() {
    const wanted = wantedLive()
    const wantedIds = new Set(wanted.map(item => item.id))
    for (const [id, live] of state.live.frames) {
      const item = wanted.find(entry => entry.id === id)
      if (!wantedIds.has(id) || !item || item.key !== live.key)
        stopLive(id)
    }
    if (state.live.starting)
      return
    const next = wanted.find(item => !state.live.frames.has(item.id))
    if (next)
      startLive(next)
  }

  function stopLive(id) {
    const live = state.live.frames.get(id)
    if (!live)
      return
    live.frame.remove()
    state.live.frames.delete(id)
    if (state.live.starting === live) {
      state.live.starting = null
      clearTimeout(state.live.startTimer)
      guard(null).catch(() => {})
    }
    const card = state.cards.get(id)
    if (card)
      card.preview.classList.remove('is-live')
  }

  async function startLive(item) {
    const card = state.cards.get(item.id)
    if (!card)
      return
    const analyze = !(item.account.pelican && item.account.pelican.visual) && !state.visualPosted.has(item.key)
    const { frame, token } = window.PelicanLive.createFrame(item.html, analyze)
    const live = { id: item.id, key: item.key, frame, token, analyze, alive: false }
    state.live.starting = live
    try {
      const answer = await guard(item.key)
      if ((answer.blocked || []).includes(item.key)) {
        state.live.starting = null
        renderCard(item.account)
        scheduleLive()
        return
      }
    }
    catch {
      // 后台暂时连不上：不登记也照常播放，保险丝下次再生效
    }
    if (state.live.starting !== live)
      return
    state.live.frames.set(item.id, live)
    card.stage.replaceChildren(frame)
    card.preview.classList.add('is-live')
    fitFrames()
    // 8 秒内没报到（多半是模型脚本没跑起来）也继续下一个
    state.live.startTimer = setTimeout(() => liveAlive(live), 8000)
  }

  function liveAlive(live) {
    if (live.alive)
      return
    live.alive = true
    if (state.live.starting === live) {
      clearTimeout(state.live.startTimer)
      state.live.starting = null
      guard(null).catch(() => {})
      setTimeout(scheduleLive, 120)
    }
  }

  function onMessage(event) {
    const data = event.data
    if (!data || typeof data !== 'object' || typeof data.pelicanLive !== 'string')
      return
    let live = null
    for (const candidate of state.live.frames.values()) {
      if (candidate.frame.contentWindow === event.source && candidate.token === data.pelicanLive) {
        live = candidate
        break
      }
    }
    const detailLive = state.detail.frame
    if (!live && detailLive && detailLive.frame.contentWindow === event.source && detailLive.token === data.pelicanLive)
      live = detailLive
    if (!live)
      return
    if (data.type === 'alive') {
      if (live !== detailLive)
        liveAlive(live)
      return
    }
    if (data.type === 'verdict' && live.analyze && data.data && typeof data.data === 'object')
      postVisual(live.key, data.data)
  }

  async function postVisual(key, raw) {
    if (state.visualPosted.has(key))
      return
    state.visualPosted.add(key)
    const split = key.lastIndexOf(':')
    const accountId = key.slice(0, split)
    const finishedAt = Number(key.slice(split + 1))
    const number = value => (typeof value === 'number' && Number.isFinite(value) ? value : null)
    const body = {
      accountId,
      finishedAt,
      wheelsFound: Math.max(0, Math.min(2, Number(raw.wheelsFound) || 0)),
      wheelsDetached: raw.wheelsDetached === true,
      staticScene: raw.staticScene === true,
      drift: number(raw.drift),
      offscreen: number(raw.offscreen),
      note: typeof raw.note === 'string' ? raw.note.slice(0, 120) : null,
    }
    try {
      await api('POST', 'api/visual', { body })
      schedulePoll(800)
    }
    catch {
      state.visualPosted.delete(key)
    }
  }

  let fitPending = 0
  function fitFrames() {
    if (fitPending)
      return
    fitPending = requestAnimationFrame(() => {
      fitPending = 0
      for (const live of state.live.frames.values()) {
        const stage = live.frame.parentElement
        if (stage)
          live.frame.style.transform = `scale(${stage.clientWidth / window.PelicanLive.VIEW_W})`
      }
      const detailLive = state.detail.frame
      if (detailLive && detailLive.frame.parentElement)
        detailLive.frame.style.transform = `scale(${detailLive.frame.parentElement.clientWidth / window.PelicanLive.VIEW_W})`
    })
  }

  // ---------- 卡片 ----------

  function statusLine(account) {
    const now = serverNow()
    const kind = account.runningKind === 'candy' ? '糖果题' : '鹈鹕题'
    if (!account.enabled)
      return { cls: 'off', text: '账号已停用', time: '' }
    switch (account.status) {
      case 'running':
        return { cls: 'running', text: `本轮生成中（${kind}）`, time: account.startedAt ? formatSeconds(now - account.startedAt) : '' }
      case 'queued':
        return { cls: 'queued', text: '排队中', time: '' }
      case 'success':
        return { cls: 'ok', text: `本轮成功（${account.lastKind === 'candy' ? '糖果题' : '鹈鹕题'}）`, time: account.durationMs != null ? formatSeconds(account.durationMs) : '' }
      case 'failed': {
        const map = {
          unavailable: ['skip', '账号暂不可用'],
          transient: ['warn', '临时故障'],
          timeout: ['warn', '超时'],
          auth: ['bad', '凭据异常'],
        }
        const [cls, text] = map[account.errorKind] || ['bad', '本轮失败']
        // 定时检测关着时不会自动重试，不能写「几点重试」
        const retry = account.retryAt && state.settings && state.settings.enabled ? `，${formatClock(account.retryAt)} 重试` : ''
        return { cls, text: text + retry, time: account.durationMs != null ? formatSeconds(account.durationMs) : '' }
      }
      default:
        return { cls: 'idle', text: '还没检测', time: '' }
    }
  }

  function candyLine(account) {
    const candy = account.candy
    if (!candy)
      return null
    const answer = candy.answer != null ? `答 ${candy.answer}` : '没找到答案'
    return {
      cls: candy.passed ? 'pass' : 'fail',
      text: `${candy.passed ? '通过' : '未通过'}（${answer}）`,
      time: formatClock(candy.finishedAt),
      marks: account.candyRecent || [],
    }
  }

  function pelicanLine(account) {
    const pelican = account.pelican
    if (!pelican)
      return null
    const grade = GRADES[pelican.score] || GRADES[0]
    let note
    if (pelican.visual && pelican.visual.wheelsDetached)
      note = '实测车轮脱离'
    else if (pelican.issues && pelican.issues.length)
      note = pelican.issues[0]
    else if (pelican.visual && pelican.visual.staticScene)
      note = '画面不动'
    else if (pelican.visual)
      note = '动画复核正常'
    else
      note = '待动画复核'
    return { cls: grade.cls, stars: grade.stars, note, time: formatClock(pelican.finishedAt) }
  }

  function quotaChips(account) {
    const windows = (account.native && account.native.windows) || []
    return windows.slice(0, 3).map((window) => {
      const label = /5\s*小时|5h/i.test(window.label) ? '5h' : /周/.test(window.label) ? '周' : window.label.replace(/额度$/, '')
      const used = window.used == null ? null : Math.round(window.used)
      const limited = window.limit != null && used != null && used >= window.limit
      return {
        text: `${label} ${used == null ? '—' : `${used}%`}${window.limit != null ? ` / ${window.limit}%` : ''}`,
        cls: limited || (used != null && used >= 100) ? 'hot' : used != null && used >= 80 ? 'warm' : '',
        used: used == null ? 0 : Math.min(100, used),
        title: `${window.label}：已用 ${used == null ? '未知' : `${used}%`}${window.limit != null ? `，达到 ${window.limit}% 自动暂停` : ''}${window.resetAt ? `，${formatClock(Date.parse(window.resetAt))} 重置` : ''}`,
      }
    })
  }

  function buildCard(id) {
    const root = el('article', 'card')
    root.dataset.id = id
    const head = el('header', 'card-head')
    const plan = el('span', 'plan')
    const name = el('span', 'card-name')
    const runs = el('span', 'card-runs')
    runs.title = '累计检测次数'
    head.append(plan, name, runs)

    const preview = el('div', 'preview')
    const stage = el('div', 'stage')
    const overlay = el('div', 'overlay')
    preview.append(stage, overlay)
    preview.addEventListener('click', () => openDetail(id))

    const tools = el('div', 'card-tools')
    const view = el('button', 'icon-button')
    view.type = 'button'
    view.title = '查看详情与历史'
    view.append(ICONS.eye())
    view.addEventListener('click', () => openDetail(id))
    const rerun = el('button', 'icon-button')
    rerun.type = 'button'
    rerun.title = '立即检测（在用的画鹈鹕，空闲的做糖果题）'
    rerun.append(ICONS.refresh())
    rerun.addEventListener('click', () => queueRun([id], 'auto', rerun))
    const badges = el('span', 'badges')
    tools.append(view, rerun, badges)

    const status = el('div', 'row status')
    const candy = el('div', 'row candy')
    const pelican = el('div', 'row pelican')
    const quota = el('div', 'row quota')
    const grade = el('div', 'row grade')
    const foot = el('div', 'row foot')
    root.append(head, preview, tools, status, candy, pelican, quota, grade, foot)
    const card = { root, plan, name, runs, preview, stage, overlay, badges, status, candy, pelican, quota, grade, foot, shownKey: null }
    state.cards.set(id, card)
    if (state.live.observer)
      state.live.observer.observe(preview)
    return card
  }

  function renderCard(account) {
    const card = state.cards.get(account.accountId) || buildCard(account.accountId)
    const plan = planLabel(account)
    card.plan.textContent = plan.text
    card.plan.className = `plan ${plan.cls}`
    card.name.textContent = shortName(account)
    card.name.title = [account.name, account.email, account.accountId].filter(Boolean).join('\n')
    card.runs.replaceChildren(ICONS.clock(), document.createTextNode(String(account.runs || 0)))
    card.root.classList.toggle('disabled', !account.enabled)

    card.badges.replaceChildren()
    if (account.active) {
      const badge = el('span', 'badge active', '在用')
      badge.title = `最近一次客户请求：${formatClock(account.lastActivityAt)}（${formatAgo(account.lastActivityAt)}）`
      card.badges.append(badge)
    }
    if (account.skipReason) {
      const badge = el('span', 'badge paused', account.skipReason.replace(/[，,].*$/, ''))
      badge.title = `${account.skipReason}（定时检测跳过这个账号）`
      card.badges.append(badge)
    }

    const status = statusLine(account)
    card.status.replaceChildren(el('span', `dot ${status.cls}`), el('span', 'status-text', status.text), el('span', 'status-time', status.time))
    card.status.title = account.error || ''

    const candy = candyLine(account)
    card.candy.replaceChildren(el('span', 'label', '糖果题'))
    if (candy) {
      card.candy.append(el('span', `value ${candy.cls}`, candy.text))
      const marks = el('span', 'marks')
      for (const mark of candy.marks.slice(-6)) {
        const dot = el('i', mark.passed ? 'mark pass' : 'mark fail')
        dot.title = `${formatClock(mark.at)} ${mark.passed ? '答对' : '答错'}${mark.answer != null ? `（答 ${mark.answer}）` : ''}`
        marks.append(dot)
      }
      card.candy.append(marks)
    }
    else {
      card.candy.append(el('span', 'value muted', '还没做'))
    }

    const pelican = pelicanLine(account)
    card.pelican.replaceChildren(el('span', 'label', '鹈鹕题'))
    if (pelican) {
      card.pelican.append(el('span', `stars ${pelican.cls}`, pelican.stars), el('span', 'note', pelican.note))
      card.pelican.title = (account.pelican.issues || []).join('\n') + (account.pelican.visual && account.pelican.visual.note ? `\n动画复核：${account.pelican.visual.note}` : '')
    }
    else {
      card.pelican.append(el('span', 'value muted', '还没画'))
      card.pelican.title = ''
    }

    card.quota.replaceChildren()
    const chips = quotaChips(account)
    if (!chips.length)
      card.quota.append(el('span', 'muted', '额度：还没有读数'))
    for (const chip of chips) {
      const node = el('span', `quota-chip ${chip.cls}`)
      node.title = chip.title
      const bar = el('i', 'bar')
      bar.style.width = `${chip.used}%`
      node.append(bar, el('span', 'quota-text', chip.text))
      card.quota.append(node)
    }

    const grade = account.grade != null ? GRADES[account.grade] : null
    const group = account.native && account.native.groups && account.native.groups.length ? account.native.groups[0] : ''
    card.grade.replaceChildren(
      el('span', 'grade-text', `${group ? `${group} - ` : ''}${grade ? grade.text : '未判定'}`),
      el('span', `stars ${grade ? grade.cls : ''}`, grade ? grade.stars : ''),
    )
    card.grade.title = account.gradeReason ? `依据：${account.gradeReason}` : ''

    const lastOk = [account.pelican && account.pelican.finishedAt, account.candy && account.candy.finishedAt].filter(Boolean)
    card.foot.replaceChildren(el('span', 'muted', lastOk.length ? `最近成功 ${formatClock(Math.max(...lastOk))}` : '最近成功 —'))
    if (account.error && account.status === 'failed') {
      const error = el('span', 'error', account.error)
      error.title = account.error
      card.foot.append(error)
    }

    renderPreview(account, card)
    return card
  }

  function renderPreview(account, card) {
    const key = latestPelicanKey(account)
    const live = state.live.frames.get(account.accountId)
    if (live && live.key === key)
      return
    card.overlay.replaceChildren()
    if (!key) {
      card.shownKey = null
      card.stage.replaceChildren(candyPanel(account))
      return
    }
    if (account.pelican.visual && account.pelican.visual.wheelsDetached)
      card.overlay.append(el('span', 'tag bad', '车轮脱离'))
    else if (account.pelican.issues && account.pelican.issues.length)
      card.overlay.append(el('span', 'tag warn', '动作有问题'))
    if (state.live.blocked.has(key))
      card.overlay.append(el('span', 'tag', '已停用自动播放'))
    if (!state.live.visible.has(account.accountId)) {
      if (card.shownKey !== key) {
        card.shownKey = null
        card.stage.replaceChildren(el('div', 'placeholder', '…'))
      }
      return
    }
    const output = requestOutput(account.accountId, account.pelican.finishedAt)
    if (output.loading) {
      card.stage.replaceChildren(el('div', 'placeholder', '载入中…'))
      return
    }
    if (output.error || !output.html) {
      card.stage.replaceChildren(el('div', 'placeholder error', output.error || '这次的输出已不在保留范围内'))
      return
    }
    if (card.shownKey === key && card.stage.firstChild && card.stage.firstChild.tagName === 'IMG')
      return
    const preview = staticOf(key, output.html)
    if (preview.url) {
      const image = el('img', 'thumb')
      image.alt = ''
      image.decoding = 'async'
      image.src = preview.url
      card.stage.replaceChildren(image)
    }
    else {
      card.stage.replaceChildren(el('div', 'placeholder', preview.reason || '没有可显示的画面'))
    }
    card.shownKey = key
  }

  function candyPanel(account) {
    const panel = el('div', 'candy-panel')
    const candy = account.candy
    if (!candy) {
      panel.append(el('div', 'candy-big muted', '?'), el('div', 'candy-sub', account.status === 'running' ? '检测中…' : '还没有检测结果'))
      return panel
    }
    panel.classList.add(candy.passed ? 'pass' : 'fail')
    panel.append(
      el('div', 'candy-big', candy.answer != null ? candy.answer : '—'),
      el('div', 'candy-sub', `糖果题${candy.passed ? '答对了' : '答错了'} · ${formatClock(candy.finishedAt)}`),
    )
    const marks = el('div', 'candy-marks')
    for (const mark of (account.candyRecent || []).slice(-8)) {
      const chip = el('span', mark.passed ? 'cm pass' : 'cm fail', mark.answer != null ? mark.answer : '?')
      chip.title = `${formatClock(mark.at)} ${mark.passed ? '答对' : '答错'}`
      marks.append(chip)
    }
    panel.append(marks)
    return panel
  }

  function refreshPreviews() {
    for (const account of state.accounts) {
      const card = state.cards.get(account.accountId)
      if (card)
        renderPreview(account, card)
    }
    scheduleLive()
  }

  // ---------- 统计、筛选 ----------

  function matchesFilter(account) {
    const search = state.search.trim().toLowerCase()
    if (search && ![account.name, account.email, account.accountId].some(value => value && value.toLowerCase().includes(search)))
      return false
    switch (state.filter) {
      case 'good':
        return account.grade === 3
      case 'bad':
        return account.grade === 0 || account.grade === 1
      case 'failed':
        return account.status === 'failed' && account.errorKind !== 'unavailable'
      case 'active':
        return account.active
      case 'skipped':
        return Boolean(account.skipReason) || account.errorKind === 'unavailable'
      case 'running':
        return account.status === 'running' || account.status === 'queued'
      default:
        return true
    }
  }

  function renderStats() {
    const count = predicate => state.accounts.filter(predicate).length
    const items = [
      ['账号', state.accounts.length, ''],
      ['满血', count(a => a.grade === 3), 'g3'],
      ['正常', count(a => a.grade === 2), 'g2'],
      ['疑似', count(a => a.grade === 1), 'g1'],
      ['降智', count(a => a.grade === 0), 'g0'],
      ['失败', count(a => a.status === 'failed' && a.errorKind !== 'unavailable'), 'bad'],
      ['在用', count(a => a.active), 'active'],
      ['暂停', count(a => Boolean(a.skipReason)), 'skip'],
    ]
    $('stats').replaceChildren(...items.map(([label, value, cls]) => {
      const item = el('span', `stat ${cls}`)
      item.append(el('span', 'stat-label', label), el('b', null, String(value)))
      return item
    }))
  }

  function renderGrid() {
    const grid = $('grid')
    const ordered = [...state.accounts].sort((a, b) => {
      const rank = account => (account.enabled ? 0 : 2) + (account.skipReason ? 1 : 0)
      return rank(a) - rank(b) || (b.active === a.active ? 0 : b.active ? 1 : -1) || shortName(a).localeCompare(shortName(b), 'zh-CN')
    })
    const shown = []
    for (const account of ordered) {
      const card = renderCard(account)
      if (matchesFilter(account))
        shown.push(card.root)
    }
    for (const [id, card] of state.cards) {
      if (!state.accounts.some(account => account.accountId === id)) {
        stopLive(id)
        if (state.live.observer)
          state.live.observer.unobserve(card.preview)
        card.root.remove()
        state.cards.delete(id)
      }
    }
    const current = [...grid.children]
    if (current.length !== shown.length || current.some((node, index) => node !== shown[index]))
      grid.replaceChildren(...shown)
    if (!state.accounts.length)
      grid.replaceChildren(el('p', 'empty', '还没有 OpenAI 账号。到「账号管理」接入账号后，这里会自动出现卡片并开始检测。'))
    else if (!shown.length)
      grid.replaceChildren(el('p', 'empty', '没有符合筛选条件的账号'))
    fitFrames()
    scheduleLive()
  }

  function renderRound() {
    const settings = state.settings || {}
    const parts = []
    parts.push(`上次轮询 ${state.lastRoundAt ? formatClock(state.lastRoundAt) : '—'}`)
    const keyId = settings.clientKeyId || (state.provision && state.provision.keyId)
    const key = state.keys.find(item => item.id === keyId)
    parts.push(`执行 Key：${key ? key.name : (state.provision && state.provision.keyName) || '未就绪'}`)
    parts.push(`模型：${settings.model || '未选择（有账号后自动选）'}`)
    if (!state.nativeOk)
      parts.push('⚠ 读不到后台账号状态，暂按全部可用处理')
    if (state.roundNote)
      parts.push(`⚠ ${state.roundNote}`)
    $('round').textContent = parts.join(' · ')

    const window = settings.activeWindowMinutes || 10
    const pieces = []
    pieces.push(settings.activePelicanMinutes > 0
      ? `最近 ${window} 分钟内有客户请求的账号（在用），每 ${settings.activePelicanMinutes} 分钟画一次鹈鹕`
      : `在用账号（最近 ${window} 分钟内有客户请求）不画鹈鹕`)
    pieces.push(settings.idleCandyMinutes > 0 ? `空闲账号每 ${settings.idleCandyMinutes} 分钟做一次糖果题` : '空闲账号不做糖果题')
    if (settings.idlePelicanMinutes > 0)
      pieces.push(`空闲账号每 ${settings.idlePelicanMinutes} 分钟画一次鹈鹕`)
    $('schedule-note').textContent = `检测频率：${pieces.join('；')}。糖果题答错会在 1 分钟后复测，连续两次答错判降智；`
      + `额度用完、达到限额或限流的账号暂停检测，恢复后自动继续。${settings.enabled === false ? '（定时检测已关闭，只执行手动检测）' : ''}`
  }

  // ---------- 设置 ----------

  const NUMBER_FIELDS = ['concurrency', 'timeoutSeconds', 'candyTimeoutSeconds', 'historyLimit', 'activeWindowMinutes', 'activePelicanMinutes', 'idleCandyMinutes', 'idlePelicanMinutes', 'retryMinutes', 'livePreviews']
  const TEXT_FIELDS = ['model', 'reasoningEffort', 'candyReasoningEffort', 'candyAnswer', 'prompt', 'candyPrompt']

  function fillSettings() {
    const settings = state.settings
    if (!settings || state.settingsDirty)
      return
    $('enabled').checked = Boolean(settings.enabled)
    for (const field of NUMBER_FIELDS)
      $(field).value = settings[field] ?? ''
    for (const field of TEXT_FIELDS)
      $(field).value = settings[field] ?? ''
    renderKeys()
    $('settings-brief').textContent = `${settings.enabled ? '定时检测开' : '定时检测关'} · 并发 ${settings.concurrency} · ${settings.model || '模型未选'}`
  }

  function renderKeys() {
    const select = $('clientKeyId')
    const current = state.settingsDirty ? select.value : (state.settings && state.settings.clientKeyId) || ''
    const options = [el('option', null, `插件专用 Key（自动创建${state.provision && state.provision.keyName ? `：${state.provision.keyName}` : ''}）`)]
    options[0].value = ''
    for (const key of state.keys) {
      if (state.provision && key.id === state.provision.keyId)
        continue
      const option = el('option', null, `${key.name}${key.enabled ? '' : '（已停用）'}`)
      option.value = key.id
      options.push(option)
    }
    select.replaceChildren(...options)
    select.value = current
    $('key-hint').textContent = '默认用插件自动创建的专用 Key：只绑定插件自建的「智商检测（插件）」分组（自动包含全部 OpenAI 账号），检测用量记在这个 Key 下，不影响客户的 Key。'
      + '每次检测都是一次真实请求，会消耗账号额度。'
    loadModels()
  }

  async function loadModels() {
    const keyId = $('clientKeyId').value
    const tag = keyId || 'provision'
    if (state.modelsFor === tag)
      return
    state.modelsFor = tag
    try {
      const data = await api('GET', 'api/models', { query: keyId ? { clientKeyId: keyId } : {} })
      $('model-options').replaceChildren(...(data.models || []).map((model) => {
        const option = el('option')
        option.value = model
        return option
      }))
    }
    catch {
      $('model-options').replaceChildren()
    }
  }

  async function saveSettings() {
    const body = { enabled: $('enabled').checked, clientKeyId: $('clientKeyId').value }
    for (const field of NUMBER_FIELDS)
      body[field] = Number($(field).value)
    for (const field of TEXT_FIELDS)
      body[field] = $(field).value
    const status = $('settings-status')
    status.textContent = '保存中…'
    try {
      const data = await api('POST', 'api/settings', { body })
      state.settings = data.settings
      state.settingsDirty = false
      status.textContent = '已保存'
      fillSettings()
      renderRound()
      refreshPreviews()
    }
    catch (error) {
      status.textContent = `保存失败：${error.message}`
    }
  }

  // ---------- 手动检测 ----------

  async function queueRun(accountIds, kind, button) {
    try {
      await api('POST', 'api/run', { body: accountIds === 'all' ? { all: true, kind } : { accountIds, kind } })
      if (button)
        flash(button, '已加入队列，约 30 秒内开始', true)
      schedulePoll(600)
    }
    catch (error) {
      showMessage(`加入检测队列失败：${error.message}`)
    }
  }

  function flash(button, text, ok) {
    button.title = text
    button.classList.add(ok ? 'flash-ok' : 'flash-bad')
    setTimeout(() => button.classList.remove('flash-ok', 'flash-bad'), 1500)
  }

  function showMessage(text) {
    const box = $('message')
    box.textContent = text
    box.hidden = !text
  }

  // ---------- 详情 ----------

  async function openDetail(id) {
    const account = state.accounts.find(item => item.accountId === id)
    if (!account)
      return
    state.detail.accountId = id
    state.detail.runs = []
    state.detail.selected = null
    const plan = planLabel(account)
    $('detail-plan').textContent = plan.text
    $('detail-plan').className = `plan ${plan.cls}`
    $('detail-title').textContent = account.name || account.accountId
    $('detail-email').textContent = account.email || ''
    $('detail-history').replaceChildren(el('li', 'muted', '载入中…'))
    $('detail-stage').replaceChildren()
    $('detail-meta').textContent = ''
    $('play-link').hidden = true
    $('detail').hidden = false
    document.body.classList.add('detail-open')
    try {
      const data = await api('GET', 'api/history', { query: { accountId: id } })
      if (state.detail.accountId !== id)
        return
      state.detail.runs = data.runs || []
      renderHistory()
      const first = state.detail.runs.find(run => run.success && run.kind === 'pelican' && run.hasHtml) || state.detail.runs[0]
      if (first)
        selectRun(first)
      else
        $('detail-stage').replaceChildren(el('div', 'placeholder', '还没有检测记录'))
    }
    catch (error) {
      $('detail-history').replaceChildren(el('li', 'error', `读取历史失败：${error.message}`))
    }
  }

  function closeDetail() {
    stopDetailFrame()
    state.detail.accountId = null
    $('detail').hidden = true
    document.body.classList.remove('detail-open')
  }

  function stopDetailFrame() {
    if (state.detail.frame) {
      state.detail.frame.frame.remove()
      state.detail.frame = null
    }
  }

  function runSummary(run) {
    if (!run.success) {
      const map = { unavailable: '账号暂不可用', transient: '临时故障', timeout: '超时', auth: '凭据异常' }
      return { cls: 'bad', text: map[run.errorKind] || '失败' }
    }
    if (run.kind === 'candy')
      return { cls: run.passed ? 'g3' : 'g0', text: `${run.passed ? '答对' : '答错'} ${run.answer != null ? `（${run.answer}）` : ''}` }
    const grade = GRADES[run.score] || GRADES[0]
    return { cls: grade.cls, text: `${grade.stars} ${grade.text}` }
  }

  function renderHistory() {
    const list = $('detail-history')
    if (!state.detail.runs.length) {
      list.replaceChildren(el('li', 'muted', '还没有检测记录'))
      return
    }
    list.replaceChildren(...state.detail.runs.map((run) => {
      const item = el('li', 'history-item')
      if (state.detail.selected && state.detail.selected.finishedAt === run.finishedAt)
        item.classList.add('selected')
      const summary = runSummary(run)
      item.append(
        el('span', `kind ${run.kind}`, run.kind === 'candy' ? '糖果' : '鹈鹕'),
        el('span', 'time', formatClock(run.finishedAt)),
        el('span', `result ${summary.cls}`, summary.text),
        el('span', 'muted', `${formatSeconds(run.durationMs)} · 推理 ${formatTokens(run.reasoningTokens)}`),
      )
      item.title = run.error || (run.issues || []).join('\n') || (run.visual && run.visual.note) || ''
      item.addEventListener('click', () => selectRun(run))
      return item
    }))
  }

  async function selectRun(run) {
    state.detail.selected = run
    renderHistory()
    stopDetailFrame()
    const id = state.detail.accountId
    const meta = []
    meta.push(`${run.kind === 'candy' ? '糖果题' : '鹈鹕题'} · ${formatClock(run.finishedAt)} · 用时 ${formatSeconds(run.durationMs)}`)
    if (run.model)
      meta.push(`模型 ${run.model}`)
    meta.push(`输出 ${formatTokens(run.outputTokens)} · 推理 ${formatTokens(run.reasoningTokens)}`)
    if (run.finishReason && run.finishReason !== 'stop')
      meta.push(`结束原因 ${run.finishReason}`)
    if (run.issues && run.issues.length)
      meta.push(`问题：${run.issues.join('；')}`)
    if (run.visual && run.visual.note)
      meta.push(`动画复核：${run.visual.note}${run.visual.wheelsDetached ? '（判定车轮脱离）' : ''}`)
    if (run.error)
      meta.push(run.error)
    $('detail-meta').textContent = meta.join('　')
    $('detail-play').disabled = !(run.kind === 'pelican' && run.hasHtml)
    $('detail-copy').disabled = !run.hasHtml
    for (const button of document.querySelectorAll('.detail-tabs .chip'))
      button.hidden = run.kind === 'candy' && button.dataset.view !== 'source'
    const view = run.kind === 'candy' ? 'source' : state.detail.view
    setDetailTab(view)
    const stage = $('detail-stage')
    if (!run.hasHtml) {
      stage.replaceChildren(el('div', 'placeholder', run.success ? '这次的输出已不在保留范围内' : (run.error || '这次检测失败了')))
      return
    }
    stage.replaceChildren(el('div', 'placeholder', '载入中…'))
    const output = await whenOutput(id, run.finishedAt)
    if (state.detail.selected !== run)
      return
    if (output.error || !output.html) {
      stage.replaceChildren(el('div', 'placeholder error', output.error || '这次的输出已不在保留范围内'))
      return
    }
    showDetailView(run, output.html, view)
  }

  function setDetailTab(view) {
    for (const button of document.querySelectorAll('.detail-tabs .chip'))
      button.classList.toggle('active', button.dataset.view === view)
  }

  function showDetailView(run, html, view) {
    const stage = $('detail-stage')
    stopDetailFrame()
    stage.className = `detail-stage view-${view}`
    if (view === 'source' || run.kind === 'candy') {
      const pre = el('pre', 'source', html)
      stage.replaceChildren(pre)
      return
    }
    if (view === 'static') {
      const preview = staticOf(runKey(state.detail.accountId, run.finishedAt), html)
      stage.replaceChildren(preview.url ? Object.assign(el('img', 'thumb'), { src: preview.url, alt: '' }) : el('div', 'placeholder', preview.reason || '没有可显示的画面'))
      return
    }
    const key = runKey(state.detail.accountId, run.finishedAt)
    const analyze = !run.visual && !state.visualPosted.has(key)
    const { frame, token } = window.PelicanLive.createFrame(html, analyze)
    state.detail.frame = { key, frame, token, analyze }
    const box = el('div', 'detail-frame')
    box.append(frame)
    stage.replaceChildren(box)
    fitFrames()
  }

  async function copyOutput(button) {
    const run = state.detail.selected
    if (!run)
      return
    const output = await whenOutput(state.detail.accountId, run.finishedAt)
    try {
      await navigator.clipboard.writeText(output.html || '')
      flash(button, '已复制', true)
    }
    catch {
      showDetailView(run, output.html || '', 'source')
      setDetailTab('source')
      const pre = $('detail-stage').querySelector('pre')
      if (pre) {
        const range = document.createRange()
        range.selectNodeContents(pre)
        const selection = window.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
      }
      flash(button, '浏览器不允许写剪贴板，已全选，按 Ctrl+C 复制', false)
    }
  }

  async function playRun(button) {
    const run = state.detail.selected
    if (!run)
      return
    $('play-link').hidden = true
    if (typeof host.callbackTicket !== 'function') {
      flash(button, '当前网关版本不支持新标签页播放', false)
      return
    }
    let link
    try {
      const ticket = await host.callbackTicket({ path: PLAY_PATH, ttlSeconds: PLAY_TICKET_SECONDS })
      const url = new URL(ticket.callbackUrl)
      url.searchParams.set('accountId', state.detail.accountId)
      url.searchParams.set('finishedAt', String(run.finishedAt))
      link = url.toString()
    }
    catch (error) {
      flash(button, `生成播放链接失败：${error.message}`, false)
      return
    }
    let reason = ''
    if (link.startsWith('https:') && typeof host.openExternal === 'function') {
      try {
        await host.openExternal(link)
        flash(button, '已打开确认框', true)
        return
      }
      catch (error) {
        reason = error.message
      }
    }
    else if (!link.startsWith('https:')) {
      reason = '网关只允许插件直接打开 https 地址'
    }
    $('play-link-reason').textContent = `${reason ? `${reason}。` : ''}复制下面的一次性链接，粘贴到浏览器地址栏打开（${PLAY_TICKET_SECONDS / 60} 分钟内有效，只能打开一次）`
    $('play-link-url').value = link
    $('play-link').hidden = false
  }

  // ---------- 轮询 ----------

  function schedulePoll(delay) {
    clearTimeout(state.pollTimer)
    state.pollTimer = setTimeout(poll, delay)
  }

  async function poll() {
    let busy = false
    try {
      const data = await api('GET', 'api/overview')
      state.serverOffset = (data.now || Date.now()) - Date.now()
      state.settings = data.settings
      state.keys = data.keys || []
      state.provision = data.provision || null
      state.accounts = data.accounts || []
      state.lastRoundAt = data.lastRoundAt
      state.nativeOk = data.nativeOk !== false
      state.roundNote = data.roundNote || null
      busy = state.accounts.some(account => account.status === 'running' || account.status === 'queued')
      if (!state.loaded) {
        state.loaded = true
        fillSettings()
        if (!state.settings.model || !state.settings.enabled)
          $('settings-panel').open = true
      }
      else if (!state.settingsDirty) {
        fillSettings()
      }
      showMessage('')
      renderStats()
      renderRound()
      renderGrid()
    }
    catch (error) {
      showMessage(`读取检测状态失败：${error.message}`)
    }
    schedulePoll(busy ? POLL_BUSY_MS : POLL_IDLE_MS)
  }

  // 生成中的计时每秒刷新
  setInterval(() => {
    for (const account of state.accounts) {
      if (account.status !== 'running')
        continue
      const card = state.cards.get(account.accountId)
      if (!card)
        continue
      const time = card.status.querySelector('.status-time')
      if (time && account.startedAt)
        time.textContent = formatSeconds(serverNow() - account.startedAt)
    }
  }, 1000)

  // ---------- 启动 ----------

  function boot() {
    applyTheme()
    window.addEventListener('codex-proxy-themechange', applyTheme)
    window.addEventListener('message', onMessage)
    window.addEventListener('resize', fitFrames)
    if ('IntersectionObserver' in window) {
      state.live.observer = new IntersectionObserver((entries) => {
        let changed = false
        for (const entry of entries) {
          const card = entry.target.closest('.card')
          if (!card)
            continue
          const id = card.dataset.id
          if (entry.isIntersecting && !state.live.visible.has(id)) {
            state.live.visible.add(id)
            changed = true
          }
          else if (!entry.isIntersecting && state.live.visible.has(id)) {
            state.live.visible.delete(id)
            stopLive(id)
            changed = true
          }
        }
        if (changed)
          refreshPreviews()
      }, { rootMargin: '120px 0px' })
    }
    else {
      state.live.visible = { has: () => true, add() {}, delete() {} }
    }
    if (typeof ResizeObserver === 'function')
      new ResizeObserver(fitFrames).observe($('grid'))

    $('live-toggle').textContent = state.live.enabled ? '暂停动画' : '播放动画'
    $('live-toggle').addEventListener('click', () => {
      state.live.enabled = !state.live.enabled
      writePref(state.live.enabled)
      $('live-toggle').textContent = state.live.enabled ? '暂停动画' : '播放动画'
      if (!state.live.enabled) {
        for (const id of [...state.live.frames.keys()])
          stopLive(id)
      }
      refreshPreviews()
    })
    $('run-all').addEventListener('click', event => queueRun('all', 'auto', event.currentTarget))
    $('save').addEventListener('click', saveSettings)
    $('clientKeyId').addEventListener('change', () => {
      state.settingsDirty = true
      loadModels()
    })
    for (const id of ['enabled', ...NUMBER_FIELDS, ...TEXT_FIELDS])
      $(id).addEventListener('input', () => { state.settingsDirty = true })
    for (const chip of document.querySelectorAll('.toolbar .chip')) {
      chip.addEventListener('click', () => {
        state.filter = chip.dataset.filter
        for (const other of document.querySelectorAll('.toolbar .chip'))
          other.classList.toggle('active', other === chip)
        renderGrid()
      })
    }
    $('search').addEventListener('input', () => {
      state.search = $('search').value
      renderGrid()
    })
    for (const node of document.querySelectorAll('#detail [data-close]'))
      node.addEventListener('click', closeDetail)
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !$('detail').hidden)
        closeDetail()
    })
    for (const chip of document.querySelectorAll('.detail-tabs .chip')) {
      chip.addEventListener('click', async () => {
        const run = state.detail.selected
        if (!run || !run.hasHtml)
          return
        state.detail.view = chip.dataset.view
        setDetailTab(chip.dataset.view)
        const output = await whenOutput(state.detail.accountId, run.finishedAt)
        if (state.detail.selected === run && output.html)
          showDetailView(run, output.html, chip.dataset.view)
      })
    }
    $('detail-pelican').addEventListener('click', event => state.detail.accountId && queueRun([state.detail.accountId], 'pelican', event.currentTarget))
    $('detail-candy').addEventListener('click', event => state.detail.accountId && queueRun([state.detail.accountId], 'candy', event.currentTarget))
    $('detail-copy').addEventListener('click', event => copyOutput(event.currentTarget))
    $('detail-play').addEventListener('click', event => playRun(event.currentTarget))
    $('play-link-copy').addEventListener('click', async (event) => {
      try {
        await navigator.clipboard.writeText($('play-link-url').value)
        flash(event.currentTarget, '已复制', true)
      }
      catch {
        $('play-link-url').select()
      }
    })
    poll()
  }

  if (!host) {
    document.body.textContent = '请在网关管理后台的插件页面中打开'
    return
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', boot)
  else
    boot()
})()
