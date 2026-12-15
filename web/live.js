'use strict'

// 在卡片里实时播放模型生成的页面。
// - 每个动画放进 sandbox="allow-scripts" 的内嵌框（srcdoc）：和插件页面不同源，拿不到宿主桥、登录状态和网关接口；
//   内嵌框继承插件页面的 CSP（禁止联网、禁止跳转），框内再加一层更严的 CSP。
// - 框内先于模型脚本注入一小段探针：把最大的那个 <svg> 缩放到填满画框；需要时量车轮
//   （每 80 毫秒量一次两个车轮的中心，约 3 秒），算出车轮间距的变化、两轮连线的转动角度、车轮跑出画面的比例，
//   以及画面到底动没动，用 postMessage 交回插件页面，由页面写回后台作为「动画复核」结果。
// - 探针的结果只用于给这一次检测打分；模型脚本能伪造的只是它自己的分数。
;(function () {
  const VIEW_W = 800
  const VIEW_H = 500
  const FRAME_CSP = [
    'default-src \'none\'',
    'script-src \'unsafe-inline\'',
    'style-src \'unsafe-inline\'',
    'img-src data: blob:',
    'font-src data:',
    'media-src data: blob:',
    'connect-src \'none\'',
    'frame-src \'none\'',
    'child-src \'none\'',
    'worker-src \'none\'',
    'form-action \'none\'',
    'base-uri \'none\'',
  ].join('; ')

  // 这个函数会被转成源码注入内嵌框，不能引用外部变量
  function probe(TOKEN, ANALYZE) {
    var parentWindow = window.parent
    function send(type, data) {
      try {
        parentWindow.postMessage({ pelicanLive: TOKEN, type: type, data: data || null }, '*')
      }
      catch (error) {}
    }
    try {
      window.alert = function () {}
      window.confirm = function () { return false }
      window.prompt = function () { return null }
      window.open = function () { return null }
    }
    catch (error) {}

    function mainSvg() {
      var list = document.getElementsByTagName('svg')
      var best = null
      var area = 0
      for (var i = 0; i < list.length; i++) {
        if (list[i].ownerSVGElement)
          continue
        var rect = list[i].getBoundingClientRect()
        var size = rect.width * rect.height
        if (size > area) {
          area = size
          best = list[i]
        }
      }
      return best
    }

    function fit() {
      var root = document.documentElement
      root.style.transform = ''
      var svg = mainSvg()
      if (!svg)
        return
      var rect = svg.getBoundingClientRect()
      if (rect.width < 4 || rect.height < 4)
        return
      var width = window.innerWidth
      var height = window.innerHeight
      var scale = Math.min(width / rect.width, height / rect.height) * 0.98
      var tx = (width - rect.width * scale) / 2 - rect.left * scale
      var ty = (height - rect.height * scale) / 2 - rect.top * scale
      root.style.transformOrigin = '0 0'
      root.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')'
    }

    var WHEEL = /wheel|tire|tyre|轮/i
    function label(element) {
      var cls = element.getAttribute && element.getAttribute('class')
      return (element.id || '') + ' ' + (typeof cls === 'string' ? cls : '')
    }
    function center(element) {
      var rect = element.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, w: rect.width, h: rect.height }
    }

    function findWheels(svg) {
      var box = svg.getBoundingClientRect()
      var largest = box.width * 0.6
      var named = []
      var all = svg.querySelectorAll('*')
      for (var i = 0; i < all.length && i < 6000; i++) {
        var element = all[i]
        if (!WHEEL.test(label(element)))
          continue
        var parent = element.parentNode
        var nested = false
        while (parent && parent !== svg) {
          if (parent.nodeType === 1 && WHEEL.test(label(parent)) && !/wheels/i.test(label(parent))) {
            nested = true
            break
          }
          parent = parent.parentNode
        }
        if (nested)
          continue
        var c = center(element)
        if (c.w < 4 || c.h < 4 || c.w > largest)
          continue
        named.push({ element: element, size: c.w * c.h })
      }
      named.sort(function (a, b) { return b.size - a.size })
      if (named.length >= 2 && named[1].size > named[0].size * 0.3)
        return [named[0].element, named[1].element]
      var circles = svg.querySelectorAll('circle, ellipse')
      var list = []
      for (var j = 0; j < circles.length && j < 6000; j++) {
        var cc = center(circles[j])
        if (cc.w < box.width * 0.05 || cc.w > largest)
          continue
        list.push({ element: circles[j], size: cc.w, c: cc })
      }
      list.sort(function (a, b) { return b.size - a.size })
      for (var a = 0; a < list.length; a++) {
        for (var b = a + 1; b < list.length && b < a + 10; b++) {
          var first = list[a]
          var second = list[b]
          if (second.size < first.size * 0.6)
            break
          var gap = Math.hypot(first.c.x - second.c.x, first.c.y - second.c.y)
          if (gap > first.size && Math.abs(first.c.y - second.c.y) < first.size)
            return [first.element, second.element]
        }
      }
      return named.length ? [named[0].element] : []
    }

    function boxes(svg) {
      var all = svg.querySelectorAll('*')
      var step = Math.max(1, Math.floor(all.length / 80))
      var parts = []
      for (var i = 0; i < all.length; i += step) {
        var rect = all[i].getBoundingClientRect()
        parts.push(Math.round(rect.left) + ',' + Math.round(rect.top) + ',' + Math.round(rect.width) + ',' + Math.round(rect.height))
      }
      return parts.join(';')
    }
    function attributes(svg) {
      var all = svg.querySelectorAll('*')
      var parts = []
      for (var i = 0; i < all.length && i < 500; i++) {
        var element = all[i]
        parts.push([
          element.getAttribute('transform') || '',
          (element.style && element.style.transform) || '',
          element.getAttribute('cx') || '',
          element.getAttribute('cy') || '',
          element.getAttribute('x') || '',
          element.getAttribute('y') || '',
          (element.getAttribute('d') || '').slice(0, 48),
          (element.getAttribute('points') || '').slice(0, 48),
        ].join('|'))
      }
      return parts.join(';')
    }

    function outside(point, rect) {
      var mx = rect.width * 0.05
      var my = rect.height * 0.05
      return point.x < rect.left - mx || point.x > rect.right + mx || point.y < rect.top - my || point.y > rect.bottom + my
    }

    function finish(svg, wheels, samples, moved) {
      var declarative = false
      try {
        declarative = (typeof document.getAnimations === 'function' && document.getAnimations().length > 0)
          || svg.querySelector('animate, animateTransform, animateMotion, set') !== null
      }
      catch (error) {}
      var result = {
        wheelsFound: Math.min(2, wheels.length),
        wheelsDetached: false,
        staticScene: !moved && !declarative,
        drift: null,
        offscreen: null,
        note: null,
      }
      if (wheels.length >= 2 && samples.length >= 5) {
        var distances = []
        var angles = []
        var off = 0
        for (var i = 0; i < samples.length; i++) {
          var a = samples[i].w[0]
          var b = samples[i].w[1]
          distances.push(Math.hypot(a.x - b.x, a.y - b.y))
          angles.push(Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI)
          if (outside(a, samples[i].s) || outside(b, samples[i].s))
            off++
        }
        var mean = distances.reduce(function (x, y) { return x + y }, 0) / distances.length
        var drift = mean > 0 ? (Math.max.apply(null, distances) - Math.min.apply(null, distances)) / mean : 0
        var tilt = 0
        for (var k = 0; k < angles.length; k++) {
          var diff = Math.abs(((angles[k] - angles[0] + 540) % 360) - 180)
          if (diff > tilt)
            tilt = diff
        }
        var offRatio = off / samples.length
        result.drift = Math.round(drift * 1000) / 10
        result.offscreen = Math.round(offRatio * 1000) / 10
        result.wheelsDetached = drift > 0.15 || tilt > 25 || offRatio > 0.2
        result.note = '车轮间距变化 ' + result.drift + '%，两轮连线转动 ' + Math.round(tilt) + '°，出画面 ' + result.offscreen + '%'
      }
      else if (wheels.length === 1 && samples.length >= 5) {
        var gone = 0
        for (var m = 0; m < samples.length; m++) {
          if (outside(samples[m].w[0], samples[m].s))
            gone++
        }
        result.offscreen = Math.round(gone / samples.length * 1000) / 10
        result.wheelsDetached = gone / samples.length > 0.3
        result.note = '只找到一个车轮，出画面 ' + result.offscreen + '%'
      }
      else {
        result.note = '没找到车轮'
      }
      send('verdict', result)
    }

    function analyze() {
      var svg = mainSvg()
      if (!svg) {
        send('verdict', { wheelsFound: 0, wheelsDetached: false, staticScene: false, note: '没有找到 SVG' })
        return
      }
      var wheels = findWheels(svg)
      var firstBoxes = boxes(svg)
      var firstAttributes = attributes(svg)
      var moved = false
      var samples = []
      var count = 0
      var timer = setInterval(function () {
        count++
        try {
          if (wheels.length)
            samples.push({ s: svg.getBoundingClientRect(), w: wheels.map(center) })
          if (!moved && (boxes(svg) !== firstBoxes || attributes(svg) !== firstAttributes))
            moved = true
        }
        catch (error) {}
        if (count >= 38) {
          clearInterval(timer)
          finish(svg, wheels, samples, moved)
        }
      }, 80)
    }

    var ready = false
    function start() {
      if (ready)
        return
      ready = true
      try {
        fit()
      }
      catch (error) {}
      setTimeout(function () { try { fit() } catch (error) {} }, 400)
      setTimeout(function () { try { fit() } catch (error) {} }, 1500)
      send('alive')
      if (ANALYZE)
        setTimeout(analyze, 1500)
    }
    if (document.readyState === 'complete')
      setTimeout(start, 0)
    else
      window.addEventListener('load', start)
    setTimeout(start, 4000)
  }

  function token() {
    const bytes = crypto.getRandomValues(new Uint8Array(12))
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  }

  /** 生成内嵌框的 srcdoc：在模型页面的 <head> 最前面放 CSP、基础样式和探针 */
  function srcdoc(html, frameToken, analyze) {
    const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`
      + '<style>html,body{margin:0!important;overflow:hidden!important}html{background:#fff}</style>'
      + `<script>(${probe.toString()})(${JSON.stringify(frameToken)},${analyze ? 'true' : 'false'})</script>`
    const source = String(html || '')
    let match = /<head\b[^>]*>/i.exec(source)
    if (match)
      return source.slice(0, match.index + match[0].length) + head + source.slice(match.index + match[0].length)
    match = /<html\b[^>]*>/i.exec(source)
    if (match)
      return `${source.slice(0, match.index + match[0].length)}<head>${head}</head>${source.slice(match.index + match[0].length)}`
    return `<!doctype html><html><head>${head}</head><body>${source}</body></html>`
  }

  /** 新建一个播放框（还没放进页面） */
  function createFrame(html, analyze) {
    const frameToken = token()
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.setAttribute('referrerpolicy', 'no-referrer')
    frame.setAttribute('scrolling', 'no')
    frame.setAttribute('tabindex', '-1')
    frame.setAttribute('aria-hidden', 'true')
    frame.setAttribute('loading', 'eager')
    frame.title = '模型生成的动画'
    frame.className = 'live-frame'
    frame.width = String(VIEW_W)
    frame.height = String(VIEW_H)
    frame.srcdoc = srcdoc(html, frameToken, analyze)
    return { frame, token: frameToken }
  }

  window.PelicanLive = Object.freeze({ VIEW_W, VIEW_H, createFrame, srcdoc })
})()
