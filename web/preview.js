'use strict'

// 模型输出 → 可以安全显示的静态 SVG 图片。
//
// 浏览器画 SVG 图片时（Firefox 在页面主线程上画），模型写的某些结构能让它画很久甚至卡死页面：
// 层层引用的 <use>（元素数按层数翻倍）、:has() / :is() 这类重选择器、大卷积核与长串滤镜、
// 成千上万个遮罩或半透明图层、极细的虚线、上千色标的渐变、解码后几百兆的内嵌位图；
// HTML 嵌套过深时浏览器解析本身也要好几秒。
// 所以不把模型的 SVG 与 CSS 原样交给浏览器，而是：
// 1. 解析前线性扫一遍 HTML，估算嵌套深度，过深的不解析
// 2. 按白名单重建一份 SVG：只留画图用得到的元素、属性与样式，去掉动画、滤镜、标记、虚线、位图与脚本；
//    opacity 换成 fill-opacity 与 stroke-opacity（不再整组离屏合成），渐变色标数有上限
// 3. 按 <use> 与 url(#id) 引用展开后统计元素数、遮罩与图案等离屏图层、文字字数、路径数据量，超限就不显示
// 4. CSS 只留普通样式规则，去掉 :has() 等重选择器，规则条数有上限
// 阈值处的最坏情况在 Chrome 与 Firefox 里 800×600 下实测约 0.1 秒
;(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const XHTML_NS = 'http://www.w3.org/1999/xhtml'
  const XLINK_NS = 'http://www.w3.org/1999/xlink'

  const LIMITS = Object.freeze({
    htmlDepth: 128,
    htmlAttributes: 1000,
    depth: 64,
    shells: 8,
    elements: 1500,
    // 下面几项按引用展开后计
    rendered: 2000,
    gradients: 64,
    layers: 32,
    glyphs: 10000,
    pathData: 600000,
    stops: 32,
    text: 5000,
    rules: 400,
    selectors: 800,
    css: 64 * 1024,
    url: 2 * 1024 * 1024,
    // 读取源文档时访问的节点总数（含跳过的注释、非 SVG 元素与祖先链）
    visits: 200000,
  })

  class TooComplex extends Error {}

  // ---------- 读取源文档 ----------
  // 回放后的文档由模型脚本改过：节点上的实例属性可能被改写（例如让 nextSibling 指向自己造成死循环），
  // document 本身的属性与方法也可能被替换。这里一律用加载时保存的原型 getter 与方法读取；
  // 复制出的节点建在加载时创建的私有文档里，脚本拿不到它们

  const apply = Reflect.apply
  const getPrototypeOf = Object.getPrototypeOf
  const describe = Object.getOwnPropertyDescriptor
  function lookup(proto, key, part) {
    for (let current = proto; current; current = getPrototypeOf(current)) {
      const descriptor = describe(current, key)
      if (descriptor)
        return descriptor[part]
    }
    throw new Error(`缺少 ${key}`)
  }
  const reader = (proto, key) => {
    const getter = lookup(proto, key, 'get')
    return node => apply(getter, node, [])
  }
  const method = (proto, key) => {
    const fn = lookup(proto, key, 'value')
    return (node, ...args) => apply(fn, node, args)
  }
  const DOM = Object.freeze({
    firstChild: reader(Node.prototype, 'firstChild'),
    nextSibling: reader(Node.prototype, 'nextSibling'),
    nodeType: reader(Node.prototype, 'nodeType'),
    parentElement: reader(Node.prototype, 'parentElement'),
    textContent: reader(Node.prototype, 'textContent'),
    contains: method(Node.prototype, 'contains'),
    data: reader(CharacterData.prototype, 'data'),
    namespaceURI: reader(Element.prototype, 'namespaceURI'),
    localName: reader(Element.prototype, 'localName'),
    attributes: reader(Element.prototype, 'attributes'),
    getAttribute: method(Element.prototype, 'getAttribute'),
    closest: method(Element.prototype, 'closest'),
    querySelectorAll: method(Element.prototype, 'querySelectorAll'),
    elementsByTagName: method(Element.prototype, 'getElementsByTagName'),
    documentElement: reader(Document.prototype, 'documentElement'),
    docElementsByTagName: method(Document.prototype, 'getElementsByTagName'),
    docElementsByTagNameNS: method(Document.prototype, 'getElementsByTagNameNS'),
    mapLength: reader(NamedNodeMap.prototype, 'length'),
    mapItem: method(NamedNodeMap.prototype, 'item'),
    attrNamespaceURI: reader(Attr.prototype, 'namespaceURI'),
    attrLocalName: reader(Attr.prototype, 'localName'),
    attrName: reader(Attr.prototype, 'name'),
    attrValue: reader(Attr.prototype, 'value'),
    collectionLength: reader(HTMLCollection.prototype, 'length'),
    collectionItem: method(HTMLCollection.prototype, 'item'),
    listLength: reader(NodeList.prototype, 'length'),
    listItem: method(NodeList.prototype, 'item'),
  })
  const OWN = document.implementation.createHTMLDocument('')
  const Serializer = XMLSerializer
  const Parser = DOMParser
  const SheetConstructor = typeof CSSStyleSheet === 'function' ? CSSStyleSheet : null
  const encode = encodeURIComponent

  function visit(budget) {
    if (++budget.visits > LIMITS.visits)
      throw new TooComplex('页面节点过多')
  }

  // 源文档里的属性读取：缺省为 null
  function sourceAttribute(element, name) {
    return DOM.getAttribute(element, name)
  }

  // ---------- HTML 结构预检 ----------
  // HTML 解析器每处理一个标签都要查看打开元素栈，嵌套越深越慢（深度过 512 后明显变成平方级）。
  // 这里用一个线性的近似树构建器估算解析时打开元素栈的最大深度：
  // 结束标签只在真实解析器也会关闭时才出栈；未关闭的格式标签（b、i、a…）会被解析器重新打开，一并计入；
  // 表格会补出 tbody、tr，按 3 层算。估算只会偏大，宁可误判复杂也不放过真正深的

  const VOID = new Set(['area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame', 'hr', 'image', 'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
  const RAW_TEXT = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'textarea', 'title'])
  const FORMATTING = new Set(['a', 'b', 'big', 'code', 'em', 'font', 'i', 'nobr', 's', 'small', 'strike', 'strong', 'tt', 'u'])
  const BREAKOUT = new Set(['b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt', 'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li', 'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's', 'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var'])
  const SCOPE = new Set(['applet', 'caption', 'html', 'table', 'td', 'th', 'marquee', 'object', 'template'])
  const FOREIGN_SCOPE = new Set(['foreignobject', 'desc', 'title', 'mi', 'mo', 'mn', 'ms', 'mtext', 'annotation-xml'])
  const SPECIAL = new Set(['address', 'applet', 'area', 'article', 'aside', 'base', 'basefont', 'bgsound', 'blockquote', 'body', 'br', 'button', 'caption', 'center', 'col', 'colgroup', 'dd', 'details', 'dir', 'div', 'dl', 'dt', 'embed', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'iframe', 'img', 'input', 'keygen', 'li', 'link', 'listing', 'main', 'marquee', 'menu', 'meta', 'nav', 'noembed', 'noframes', 'noscript', 'object', 'ol', 'p', 'param', 'plaintext', 'pre', 'script', 'search', 'section', 'select', 'source', 'style', 'summary', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'title', 'tr', 'track', 'ul', 'wbr', 'xmp'])
  // 遇到这些开始标签时，解析器会先关掉还开着的 <p>
  const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'header', 'hgroup', 'main', 'menu', 'nav', 'ol', 'p', 'search', 'section', 'summary', 'ul', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'listing', 'form', 'hr', 'table', 'xmp', 'li', 'dd', 'dt', 'plaintext'])
  const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

  function isNameStart(code) {
    return (code >= 97 && code <= 122) || (code >= 65 && code <= 90)
  }

  function isSpace(code) {
    return code === 32 || code === 9 || code === 10 || code === 12 || code === 13
  }

  // limits.context：片段插进 svg / math 元素时传 'svg' / 'math'，这时的片段按外部内容解析，自闭合的 <x/> 不增加嵌套
  function checkHtml(text, limits) {
    const maxDepth = (limits && limits.depth) || LIMITS.htmlDepth
    const maxAttributes = (limits && limits.attributes) || LIMITS.htmlAttributes
    const context = limits && (limits.context === 'svg' || limits.context === 'math') ? limits.context : ''
    const source = String(text)
    const length = source.length
    const stack = []
    const formatting = []
    let tables = 0
    let deepest = 0
    let tags = 0
    let index = 0

    const fail = reason => ({ ok: false, reason, depth: deepest, tags })
    const top = () => stack[stack.length - 1]
    const foreign = () => {
      const node = top()
      if (!node)
        return context !== ''
      return node.ns !== 'html' && !FOREIGN_SCOPE.has(node.name)
    }
    const pop = () => {
      const node = stack.pop()
      if (node.name === 'table' && node.ns === 'html')
        tables--
    }
    const push = (name, ns) => {
      stack.push({ name, ns })
      if (name === 'table' && ns === 'html')
        tables++
      const depth = stack.length + tables * 2 + formatting.length + 3
      if (depth > deepest)
        deepest = depth
    }
    // 在作用域内找到同名 HTML 元素才出栈（与解析器一致，碰到作用域边界就放弃）
    const closeInScope = (name, boundary) => {
      for (let at = stack.length - 1; at >= 0; at--) {
        const node = stack[at]
        if (node.ns === 'html' && node.name === name) {
          while (stack.length > at)
            pop()
          return true
        }
        if (node.ns === 'html' ? boundary.has(node.name) : FOREIGN_SCOPE.has(node.name))
          return false
      }
      return false
    }
    const dropFormatting = (name) => {
      for (let at = formatting.length - 1; at >= 0; at--) {
        if (formatting[at] === name) {
          formatting.splice(at, 1)
          return
        }
      }
    }

    while (index < length) {
      const open = source.indexOf('<', index)
      if (open < 0)
        break
      index = open + 1
      const next = source.charCodeAt(index)
      // 注释、<!DOCTYPE>、<?…>：跳过
      if (next === 33) {
        if (source.startsWith('!--', index)) {
          const end = source.indexOf('-->', index + 3)
          index = end < 0 ? length : end + 3
        }
        else {
          const end = source.indexOf('>', index)
          index = end < 0 ? length : end + 1
        }
        continue
      }
      if (next === 63) {
        const end = source.indexOf('>', index)
        index = end < 0 ? length : end + 1
        continue
      }
      const closing = next === 47
      if (closing)
        index++
      if (!isNameStart(source.charCodeAt(index))) {
        if (closing) {
          const end = source.indexOf('>', index)
          index = end < 0 ? length : end + 1
        }
        continue
      }
      // 标签名与属性
      let nameEnd = index
      while (nameEnd < length) {
        const code = source.charCodeAt(nameEnd)
        if (isSpace(code) || code === 47 || code === 62)
          break
        nameEnd++
      }
      const name = source.slice(index, nameEnd).toLowerCase()
      index = nameEnd
      let attributes = 0
      let selfClosing = false
      let fontStyled = false
      for (;;) {
        while (index < length && (isSpace(source.charCodeAt(index)) || source.charCodeAt(index) === 47)) {
          selfClosing = source.charCodeAt(index) === 47
          index++
        }
        if (index >= length)
          break
        if (source.charCodeAt(index) === 62) {
          index++
          break
        }
        selfClosing = false
        const attrStart = index
        while (index < length) {
          const code = source.charCodeAt(index)
          if (isSpace(code) || code === 47 || code === 62 || (code === 61 && index > attrStart))
            break
          index++
        }
        const attrName = source.slice(attrStart, index).toLowerCase()
        if (attrName === 'color' || attrName === 'face' || attrName === 'size')
          fontStyled = true
        attributes++
        while (index < length && isSpace(source.charCodeAt(index)))
          index++
        if (source.charCodeAt(index) === 61) {
          index++
          while (index < length && isSpace(source.charCodeAt(index)))
            index++
          const quote = source.charCodeAt(index)
          if (quote === 34 || quote === 39) {
            const end = source.indexOf(quote === 34 ? '"' : '\'', index + 1)
            index = end < 0 ? length : end + 1
          }
          else {
            while (index < length) {
              const code = source.charCodeAt(index)
              if (isSpace(code) || code === 62)
                break
              index++
            }
          }
        }
      }
      if (attributes > maxAttributes)
        return fail('单个标签的属性过多')
      tags++

      if (closing) {
        if (foreign()) {
          let handled = false
          for (let at = stack.length - 1; at >= 0; at--) {
            const node = stack[at]
            if (node.ns === 'html')
              break
            if (node.name === name) {
              while (stack.length > at)
                pop()
              handled = true
              break
            }
          }
          if (handled)
            continue
        }
        if (FORMATTING.has(name)) {
          if (closeInScope(name, SCOPE))
            dropFormatting(name)
        }
        else if (SPECIAL.has(name)) {
          closeInScope(name, name === 'li' ? new Set([...SCOPE, 'ol', 'ul']) : SCOPE)
        }
        else {
          closeInScope(name, SPECIAL)
        }
        continue
      }

      // 外部内容（svg / math）里的开始标签
      if (foreign() && !(BREAKOUT.has(name) && (name !== 'font' || fontStyled))) {
        if (!selfClosing)
          push(name, top() ? top().ns : context)
        continue
      }
      if (foreign()) {
        while (stack.length && foreign())
          pop()
      }

      // HTML 规则
      if (name === 'svg' || name === 'math') {
        if (!selfClosing)
          push(name, name)
        continue
      }
      if (name === 'plaintext')
        break
      if (CLOSES_P.has(name))
        closeInScope('p', new Set([...SCOPE, 'button']))
      if (HEADINGS.has(name) && top() && top().ns === 'html' && HEADINGS.has(top().name))
        pop()
      if (name === 'li')
        closeInScope('li', new Set([...SCOPE, 'ol', 'ul']))
      if (name === 'dd' || name === 'dt') {
        closeInScope('dd', SCOPE)
        closeInScope('dt', SCOPE)
      }
      if ((name === 'option' || name === 'optgroup') && top() && top().name === 'option')
        pop()
      if (name === 'td' || name === 'th' || name === 'tr') {
        closeInScope('td', new Set(['html', 'table', 'template']))
        closeInScope('th', new Set(['html', 'table', 'template']))
        if (name === 'tr')
          closeInScope('tr', new Set(['html', 'table', 'template']))
      }
      if ((name === 'a' || name === 'nobr' || name === 'button') && closeInScope(name, SCOPE))
        dropFormatting(name)
      if (VOID.has(name))
        continue
      push(name, 'html')
      if (FORMATTING.has(name)) {
        formatting.push(name)
        const depth = stack.length + tables * 2 + formatting.length + 3
        if (depth > deepest)
          deepest = depth
      }
      if (deepest > maxDepth)
        return fail('嵌套过深')
      // 原始文本元素：内容不按标签解析，直接跳到对应的结束标签
      if (RAW_TEXT.has(name)) {
        const lower = `</${name}`
        let at = index
        for (;;) {
          const found = source.indexOf('</', at)
          if (found < 0) {
            at = length
            break
          }
          if (source.slice(found, found + lower.length).toLowerCase() === lower) {
            const after = source.charCodeAt(found + lower.length)
            if (Number.isNaN(after) || isSpace(after) || after === 47 || after === 62) {
              at = found
              break
            }
          }
          at = found + 2
        }
        index = at
      }
    }
    if (deepest > maxDepth)
      return fail('嵌套过深')
    return { ok: true, reason: '', depth: deepest, tags }
  }

  // ---------- CSS ----------

  // 按顶层分隔符切开（跳过括号、方括号与引号里的内容）
  function splitTopLevel(text, separator) {
    const parts = []
    let depth = 0
    let quote = 0
    let start = 0
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index)
      if (quote) {
        if (code === 92)
          index++
        else if (code === quote)
          quote = 0
        continue
      }
      if (code === 34 || code === 39)
        quote = code
      else if (code === 40 || code === 91)
        depth++
      else if (code === 41 || code === 93)
        depth = Math.max(0, depth - 1)
      else if (depth === 0 && text[index] === separator) {
        parts.push(text.slice(start, index))
        start = index + 1
      }
    }
    parts.push(text.slice(start))
    return parts
  }

  const PSEUDO_CLASSES = new Set(['root', 'first-child', 'last-child', 'only-child', 'first-of-type', 'last-of-type', 'only-of-type', 'empty', 'link', 'any-link', 'hover', 'active', 'focus', 'defined'])
  const NTH = new Set(['nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type'])
  const NTH_ARGUMENT = /^\s*(?:odd|even|[-+]?\d*n(?:\s*[-+]\s*\d+)?|[-+]?\d+)\s*$/i
  const SIMPLE_ARGUMENT = /^[\w\-.#*[\]="' ]*$/

  // html / body / :root 换成外层包装元素上的标记属性（图片里不能再有真正的 html、body）
  function rewriteSelector(selector) {
    return selector
      .replace(/:root\b/gi, '[data-html]')
      .replace(/(^|[\s,>+~(&])html(?=$|[\s,.:#[>+~)])/gi, '$1[data-html]')
      .replace(/(^|[\s,>+~(&])body(?=$|[\s,.:#[>+~)])/gi, '$1[data-body]')
  }

  // 只放行匹配代价可控的选择器：不含 :has() / :is() 等函数式伪类、伪元素、兄弟通配组合符 ~、
  // 子串匹配的属性选择器（*= 与 ~=），复合选择器不超过 8 段
  function cleanSelector(selector) {
    const text = selector.trim()
    if (!text || text.length > 300)
      return null
    let compounds = 1
    let index = 0
    while (index < text.length) {
      const char = text[index]
      if (char === '[') {
        const end = text.indexOf(']', index)
        if (end < 0)
          return null
        const inner = text.slice(index + 1, end)
        if (/[*~]=/.test(inner) || inner.length > 100 || /[[(]/.test(inner))
          return null
        index = end + 1
        continue
      }
      if (char === '"' || char === '\'' || char === '\\' || char === '{' || char === '}' || char === '@')
        return null
      if (char === ':') {
        if (text[index + 1] === ':')
          return null
        const match = /^[\w-]+/.exec(text.slice(index + 1))
        if (!match)
          return null
        const name = match[0].toLowerCase()
        index += 1 + match[0].length
        if (text[index] === '(') {
          const end = text.indexOf(')', index)
          if (end < 0)
            return null
          const argument = text.slice(index + 1, end)
          if (argument.includes('('))
            return null
          if (NTH.has(name)) {
            if (!NTH_ARGUMENT.test(argument))
              return null
          }
          else if (name === 'not') {
            if (!SIMPLE_ARGUMENT.test(argument) || /[\s,>+~]/.test(argument.trim()) || /[*~]=/.test(argument))
              return null
          }
          else {
            return null
          }
          index = end + 1
          continue
        }
        if (!PSEUDO_CLASSES.has(name))
          return null
        continue
      }
      if (char === '~')
        return null
      if (char === '>' || char === '+' || /\s/.test(char)) {
        let end = index
        while (end < text.length && /[\s>+]/.test(text[end]))
          end++
        if (end < text.length)
          compounds++
        index = end
        continue
      }
      index++
    }
    if (compounds > 8)
      return null
    return rewriteSelector(text)
  }

  const CSS_PROPERTIES = new Set([
    'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin',
    'stroke-miterlimit', 'opacity', 'color', 'display', 'visibility',
    'transform', 'transform-origin', 'transform-box', 'translate', 'rotate', 'scale', 'stop-color', 'stop-opacity',
    'clip-path', 'clip-rule', 'font', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant', 'font-stretch',
    'line-height', 'letter-spacing', 'word-spacing', 'text-anchor', 'dominant-baseline', 'alignment-baseline',
    'baseline-shift', 'text-decoration', 'text-transform', 'writing-mode', 'white-space', 'paint-order', 'vector-effect',
    'shape-rendering', 'text-rendering', 'image-rendering', 'color-interpolation', 'd', 'r', 'cx', 'cy', 'rx', 'ry', 'x', 'y',
    'width', 'height', 'background', 'background-color', 'background-image', 'background-position', 'background-position-x',
    'background-position-y', 'background-size', 'background-repeat', 'background-clip', 'background-origin', 'overflow',
    'overflow-x', 'overflow-y',
  ])
  const BAD_VALUE = /url\(\s*(?!['"]?#)|image-set\(|element\(|paint\(|cross-fade\(|expression\(|-moz-element|attr\(/i

  // opacity 会让整个元素（组）先画到离屏图层再合成，成百上千个就很慢；改成填充与描边各自的透明度，
  // 同一组声明里已经写了 fill-opacity / stroke-opacity 的，能相乘就相乘
  function splitOpacity(value, fill, stroke) {
    const number = text => (/^\s*[\d.]+(?:e[-+]?\d+)?\s*$/i.test(text) ? Number(text) : Number.NaN)
    const base = number(value)
    const combine = (own) => {
      if (own === undefined)
        return value
      const product = base * number(own)
      return Number.isFinite(product) ? String(Math.round(product * 1000) / 1000) : own
    }
    return { fill: combine(fill), stroke: combine(stroke) }
  }

  // 声明白名单：去掉动画、过渡、滤镜、阴影、遮罩、虚线等；url() 只允许引用页内的 #id；
  // 自定义属性的值里最多引用一个 var()，防止变量层层翻倍展开
  function cleanDeclarations(cssText, references) {
    const out = []
    const kept = new Map()
    for (const part of splitTopLevel(cssText, ';')) {
      const colon = part.indexOf(':')
      if (colon < 0)
        continue
      const name = part.slice(0, colon).trim()
      let value = part.slice(colon + 1).trim()
      if (!name || !value)
        continue
      const lower = name.toLowerCase()
      if (lower.startsWith('--')) {
        if (value.length > 300 || (value.match(/var\(/gi) || []).length > 1 || BAD_VALUE.test(value) || /url\(/i.test(value))
          continue
      }
      else {
        if (!CSS_PROPERTIES.has(lower) || (lower === 'clip-path' && references && references.sheet))
          continue
        if (value.length > (lower === 'd' ? 20000 : 1000) || BAD_VALUE.test(value))
          continue
        // 每个渐变都要按像素算一遍，一条声明里最多 4 个
        if ((value.match(/gradient\(/gi) || []).length > 4)
          continue
        if (/url\(/i.test(value)) {
          if (!references || !allowedReferences(value, references, lower))
            continue
        }
      }
      if (/[{}<]/.test(value))
        continue
      value = value.replace(/!\s*important\s*$/i, ' !important')
      if (lower === 'opacity' || lower === 'fill-opacity' || lower === 'stroke-opacity') {
        kept.set(lower, value)
        continue
      }
      out.push(`${name}: ${value}`)
    }
    if (kept.has('opacity')) {
      const split = splitOpacity(kept.get('opacity'), kept.get('fill-opacity'), kept.get('stroke-opacity'))
      kept.set('fill-opacity', split.fill)
      kept.set('stroke-opacity', split.stroke)
    }
    for (const name of ['fill-opacity', 'stroke-opacity']) {
      if (kept.has(name))
        out.push(`${name}: ${kept.get(name)}`)
    }
    return out.join('; ')
  }

  // url(#id)：样式表里只能指向渐变（每个元素都可能匹配，图案、遮罩会按元素数放大绘制量）；
  // 元素自己的属性与 style 可以指向渐变、剪切路径、遮罩与图案，展开代价另算
  function allowedReferences(value, references, property) {
    const pattern = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/gi
    let match
    let found = false
    while ((match = pattern.exec(value))) {
      found = true
      const kind = references.kinds.get(match[1])
      if (!kind)
        return false
      if (references.sheet ? !/Gradient$/.test(kind) : !/Gradient$|^(?:clipPath|mask|pattern)$/.test(kind))
        return false
      if (property === 'clip-path' && kind !== 'clipPath')
        return false
    }
    return found
  }

  let parserSheet = null
  function parseSheet(text) {
    if (!SheetConstructor)
      return null
    if (!parserSheet)
      parserSheet = new SheetConstructor()
    try {
      parserSheet.replaceSync(text)
      return parserSheet
    }
    catch {
      return null
    }
  }

  // 一段内联 style：借浏览器的 CSS 解析器规范化（去掉注释、补全转义），再按白名单过滤
  function cleanInlineStyle(text, references) {
    if (!text || text.length > 4000)
      return ''
    const sheet = parseSheet(`*{${text}}`)
    const rule = sheet && sheet.cssRules[0]
    if (!rule || !rule.style)
      return ''
    return cleanDeclarations(rule.style.cssText, references)
  }

  // 返回 { css, gradientSelectors }：后者是用渐变填充的规则的选择器，用来统计它们匹配到多少元素
  function cleanSheet(text, references) {
    const empty = { css: '', gradientSelectors: [] }
    if (!text.trim())
      return empty
    if (text.length > LIMITS.css * 2)
      text = text.slice(0, LIMITS.css * 2)
    const sheet = parseSheet(text)
    if (!sheet)
      return empty
    const gradientSelectors = []
    const budget = { rules: 0, selectors: 0 }
    const sheetRefs = { kinds: references.kinds, sheet: true }
    const walk = (rules) => {
      const out = []
      for (const rule of rules) {
        if (budget.rules >= LIMITS.rules || budget.selectors >= LIMITS.selectors)
          break
        if (typeof CSSStyleRule === 'function' && rule instanceof CSSStyleRule) {
          const selectors = []
          for (const selector of splitTopLevel(rule.selectorText, ',')) {
            const cleaned = cleanSelector(selector)
            if (cleaned && budget.selectors < LIMITS.selectors) {
              selectors.push(cleaned)
              budget.selectors++
            }
          }
          const declarations = cleanDeclarations(rule.style.cssText, sheetRefs)
          if (selectors.length && declarations) {
            out.push(`${selectors.join(', ')} { ${declarations} }`)
            budget.rules++
            if (/url\(/i.test(declarations))
              gradientSelectors.push(selectors.join(', '))
          }
        }
        else if (typeof CSSMediaRule === 'function' && rule instanceof CSSMediaRule) {
          const inner = walk(rule.cssRules)
          if (inner.length && !/[{};]/.test(rule.conditionText || rule.media.mediaText))
            out.push(`@media ${rule.conditionText || rule.media.mediaText} {\n${inner.join('\n')}\n}`)
        }
        else if (typeof CSSSupportsRule === 'function' && rule instanceof CSSSupportsRule) {
          const inner = walk(rule.cssRules)
          if (inner.length && !/[{};]/.test(rule.conditionText))
            out.push(`@supports ${rule.conditionText} {\n${inner.join('\n')}\n}`)
        }
        else if (typeof CSSLayerBlockRule === 'function' && rule instanceof CSSLayerBlockRule) {
          out.push(...walk(rule.cssRules))
        }
      }
      return out
    }
    const css = walk(sheet.cssRules).join('\n')
    return css.length > LIMITS.css ? empty : { css, gradientSelectors }
  }

  // ---------- 重建 SVG ----------

  // 不含 image（内嵌位图解码后可能有几百兆）；textPath 沿长路径排字很慢，当普通 tspan 画
  const ELEMENTS = new Set([
    'svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
    'text', 'tspan', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern',
  ])
  const RENAME = new Map([['a', 'g'], ['switch', 'g'], ['textPath', 'tspan']])
  const TEXT_PARENTS = new Set(['text', 'tspan'])
  const HREF_ELEMENTS = new Set(['use', 'linearGradient', 'radialGradient', 'pattern'])
  const ATTRIBUTES = new Set([
    'id', 'class', 'style', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'fr', 'width', 'height',
    'd', 'points', 'viewBox', 'preserveAspectRatio', 'transform', 'gradientTransform', 'gradientUnits',
    'patternUnits', 'patternContentUnits', 'patternTransform', 'spreadMethod', 'offset', 'clipPathUnits', 'maskUnits',
    'maskContentUnits', 'dx', 'dy', 'rotate', 'textLength', 'lengthAdjust', 'startOffset', 'method', 'spacing', 'side',
    'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin',
    'stroke-miterlimit', 'opacity', 'stop-color', 'stop-opacity', 'color',
    'display', 'visibility', 'clip-path', 'clip-rule', 'mask', 'font-family', 'font-size', 'font-weight', 'font-style',
    'font-variant', 'font-stretch', 'text-anchor', 'dominant-baseline', 'alignment-baseline', 'baseline-shift',
    'letter-spacing', 'word-spacing', 'text-decoration', 'writing-mode', 'paint-order', 'vector-effect', 'shape-rendering',
    'text-rendering', 'image-rendering', 'overflow', 'transform-origin', 'transform-box', 'href',
  ])

  // 第一遍：按白名单复制元素树（style 与带 url() 的属性先记下，等知道各个 id 指向什么元素后再清理）
  function copyElement(element, budget, styled, depth) {
    if (DOM.nodeType(element) !== 1 || DOM.namespaceURI(element) !== SVG_NS)
      return null
    const localName = DOM.localName(element)
    const name = RENAME.get(localName) || localName
    if (!ELEMENTS.has(name))
      return null
    if (depth >= LIMITS.depth)
      throw new TooComplex('画面嵌套过深')
    if (++budget.elements > LIMITS.elements)
      throw new TooComplex('画面元素过多')
    const copy = OWN.createElementNS(SVG_NS, name)
    return copyAttributes(element, copy, styled, budget) ? copy : null
  }

  // source 在源文档里，target 是私有文档里的副本
  function copyChildren(source, target, budget, styled, depth) {
    const stack = [[source, target, depth]]
    while (stack.length) {
      const [from, to, level] = stack.pop()
      for (let child = DOM.firstChild(from); child; child = DOM.nextSibling(child)) {
        visit(budget)
        if (DOM.nodeType(child) === 3) {
          if (TEXT_PARENTS.has(to.localName) && budget.text < LIMITS.text) {
            const data = DOM.data(child).slice(0, LIMITS.text - budget.text)
            budget.text += data.length
            to.append(OWN.createTextNode(data))
          }
          continue
        }
        if (/Gradient$/.test(to.localName) && to.childElementCount >= LIMITS.stops)
          continue
        const copy = copyElement(child, budget, styled, level)
        if (!copy)
          continue
        to.append(copy)
        stack.push([child, copy, level + 1])
      }
    }
  }

  function copyAttributes(from, to, styled, budget) {
    const opacity = {}
    const attributes = DOM.attributes(from)
    const count = DOM.mapLength(attributes)
    for (let index = 0; index < count; index++) {
      visit(budget)
      const attr = DOM.mapItem(attributes, index)
      if (!attr)
        break
      const name = DOM.attrNamespaceURI(attr) === XLINK_NS ? DOM.attrLocalName(attr) : DOM.attrName(attr)
      if (!ATTRIBUTES.has(name))
        continue
      const value = DOM.attrValue(attr)
      if (value.length > (name === 'd' || name === 'points' ? 100000 : name === 'href' ? 300000 : 2000))
        continue
      if (name === 'href') {
        if (!HREF_ELEMENTS.has(to.localName) || !/^#[^\s#]{1,100}$/.test(value))
          continue
      }
      else if (name === 'style') {
        styled.push([to, value])
        continue
      }
      else if ((name === 'class' && value.length > 200) || (name === 'id' && value.length > 100)) {
        continue
      }
      else if (/url\(/i.test(value) || BAD_VALUE.test(value)) {
        // 属性里的 url(#id) 等清理 style 时一并检查
        styled.push([to, null, name, value])
        continue
      }
      if (name === 'opacity' || name === 'fill-opacity' || name === 'stroke-opacity') {
        opacity[name] = value
        continue
      }
      to.setAttribute(name, value)
    }
    if (opacity.opacity !== undefined) {
      const split = splitOpacity(opacity.opacity, opacity['fill-opacity'], opacity['stroke-opacity'])
      opacity['fill-opacity'] = split.fill
      opacity['stroke-opacity'] = split.stroke
    }
    for (const name of ['fill-opacity', 'stroke-opacity']) {
      if (opacity[name] !== undefined)
        to.setAttribute(name, opacity[name])
    }
    if (to.localName === 'use' && !to.hasAttribute('href'))
      return false
    return true
  }

  function elementsOf(root) {
    return [root, ...root.getElementsByTagName('*')]
  }

  // 第二遍：清理 style 与带 url() 的属性；再计算展开后的绘制量
  function finishTree(root, styled) {
    const kinds = new Map()
    const byId = new Map()
    for (const element of elementsOf(root)) {
      const id = element.getAttribute('id')
      if (id && !byId.has(id)) {
        byId.set(id, element)
        kinds.set(id, element.localName)
      }
    }
    const references = { kinds, sheet: false }
    for (const [element, style, name, value] of styled) {
      if (style !== null) {
        const cleaned = cleanInlineStyle(style, references)
        if (cleaned)
          element.setAttribute('style', cleaned)
      }
      else if (allowedReferences(value, references, name)) {
        element.setAttribute(name, value)
      }
    }
    references.byId = byId
    return references
  }

  // <use> 与 url(#id) 引用的内容每引用一次就要再画一遍：按引用展开后统计绘制量，任何一项超限就不显示；循环引用不显示。
  // Firefox 在主线程上画，铺满 800×600 画布时：纯色图形约 0.1 毫秒，渐变填充约 2 毫秒，
  // 遮罩、图案、剪切路径要先画离屏图层，约 4–20 毫秒。渐变按处计；遮罩、图案、剪切路径每处按 4 计，
  // 样式里用基本形状（circle() 等）的剪切按 1 计
  const COSTS = ['rendered', 'gradients', 'layers', 'glyphs', 'pathData']
  const COST_REASON = {
    rendered: '画面引用展开后元素过多',
    gradients: '画面里用渐变填充的图形过多',
    layers: '画面里的遮罩、图案或剪切过多',
    glyphs: '画面里的文字过多',
    pathData: '画面里的路径数据过多',
  }
  const LAYER_WEIGHT = { mask: 4, pattern: 4, clipPath: 4 }
  const TEMPLATES = new Set(['defs', 'symbol', 'clipPath', 'mask', 'pattern', 'linearGradient', 'radialGradient'])
  const URL_REFERENCE = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/gi

  const SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text'])
  const PAINT_URL = /(?:^|;)\s*(?:fill|stroke)\s*:[^;]*url\(/i

  // sheetGradients：样式表里用渐变填充的规则匹配到的元素；inherited：外层容器已经用渐变填充（fill 会继承）
  function checkRendered(root, byId, sheetGradients, inherited) {
    const sizes = [new Map(), new Map()]
    const active = new Set()
    let visits = 0
    const paintsGradient = element => sheetGradients.has(element)
      || /url\(/i.test(element.getAttribute('fill') || '')
      || /url\(/i.test(element.getAttribute('stroke') || '')
      || PAINT_URL.test(element.getAttribute('style') || '')
    const own = (element, gradient) => {
      const cost = [1, gradient && SHAPES.has(element.localName) ? 1 : 0, 0, 0, 0]
      for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3)
          cost[3] += child.data.length
      }
      cost[4] = (element.getAttribute('d') || '').length + (element.getAttribute('points') || '').length
      // 不引用 clipPath 的剪切（circle()、path() 这类基本形状）也要裁剪一次
      const clip = element.getAttribute('clip-path') || ''
      if (/clip-path\s*:\s*(?!none|url)[a-z]/i.test(element.getAttribute('style') || '') || /^\s*(?!none|url)[a-z]/i.test(clip))
        cost[2] += 1
      return cost
    }
    // 引用目标：<use> 与图案通过 href 继承的内容，以及 fill / stroke / clip-path / mask 里指向图案、遮罩、剪切路径的 url(#id)
    const referenced = (element) => {
      const out = []
      const href = element.getAttribute('href')
      if (href)
        out.push([href.slice(1), 0])
      for (const name of ['fill', 'stroke', 'clip-path', 'mask', 'style']) {
        const value = element.getAttribute(name)
        if (!value || !/url\(/i.test(value))
          continue
        URL_REFERENCE.lastIndex = 0
        let match
        while ((match = URL_REFERENCE.exec(value))) {
          const target = byId.get(match[1])
          if (target)
            out.push([match[1], LAYER_WEIGHT[target.localName] || 0])
        }
      }
      return out
    }
    const add = (total, cost) => {
      for (let index = 0; index < COSTS.length; index++) {
        total[index] += cost[index]
        if (total[index] > LIMITS[COSTS[index]])
          throw new TooComplex(COST_REASON[COSTS[index]])
      }
    }
    const size = (element, inheritedGradient) => {
      const gradient = inheritedGradient || paintsGradient(element)
      const memo = sizes[gradient ? 1 : 0]
      if (memo.has(element))
        return memo.get(element)
      if (active.has(element))
        throw new TooComplex('画面里有循环引用')
      if (++visits > 200000)
        throw new TooComplex('画面引用过多')
      active.add(element)
      const total = own(element, gradient)
      for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
        // defs、symbol、遮罩、图案等只在被引用时才画，按引用处计
        if (!TEMPLATES.has(child.localName))
          add(total, size(child, gradient))
      }
      for (const [id, layer] of referenced(element)) {
        const target = byId.get(id)
        // 渐变只取色标，不画里面的图形
        if (!target || /Gradient$/.test(target.localName))
          continue
        add(total, [0, 0, layer, 0, 0])
        // <use> 引用的内容继承 <use> 的填充；图案、遮罩、剪切路径的内容不继承
        add(total, size(target, element.localName === 'use' && gradient))
      }
      active.delete(element)
      memo.set(element, total)
      return total
    }
    size(root, inherited)
  }

  // ---------- 拼成图片 ----------

  // 画布尺寸：优先 viewBox，其次数字 width/height，默认 800×600
  function canvasSize(svg) {
    const box = (sourceAttribute(svg, 'viewBox') || '').trim().split(/[\s,]+/).map(Number)
    if (box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0)
      return { width: box[2], height: box[3], viewBox: box.join(' ') }
    const widthText = sourceAttribute(svg, 'width')
    const heightText = sourceAttribute(svg, 'height')
    const width = Number.parseFloat(widthText)
    const height = Number.parseFloat(heightText)
    if (width > 0 && height > 0 && !/%/.test(`${widthText}${heightText}`))
      return { width, height, viewBox: `0 0 ${width} ${height}` }
    return { width: 800, height: 600, viewBox: null }
  }

  // 包装元素强制铺满画布：页面给 svg 与外层容器写的排版样式不能改变图片尺寸
  const FILL = 'display:block!important;position:static!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;margin:0!important;padding:0!important;border:0!important;transform:none!important;overflow:hidden!important;'
  const SHELL_ATTRIBUTES = ['id', 'class', 'style', 'lang', 'dir']
  // 外层容器保留常见的块级标签名，页面里 main svg、.scene section 这类选择器照常生效
  const SHELL_TAGS = new Set(['div', 'section', 'main', 'article', 'figure', 'header', 'footer', 'aside', 'nav', 'center', 'span', 'p'])

  // source 为源文档里的元素，null 时得到空容器
  function shellFrom(source, references, localName) {
    const shell = OWN.createElementNS(XHTML_NS, localName)
    for (const name of SHELL_ATTRIBUTES) {
      const value = source ? sourceAttribute(source, name) : null
      if (value === null || value.length > 2000)
        continue
      if (name === 'style') {
        const cleaned = cleanInlineStyle(value, references)
        if (cleaned)
          shell.setAttribute('style', cleaned)
      }
      else if (name !== 'id' || value.length <= 100) {
        shell.setAttribute(name, name === 'class' ? value.slice(0, 200) : value)
      }
    }
    shell.setAttribute('style', `${shell.getAttribute('style') || ''};${FILL}`)
    return shell
  }

  function topLevelSvgs(doc, budget) {
    const out = []
    const all = DOM.docElementsByTagNameNS(doc, SVG_NS, 'svg')
    const count = Math.min(DOM.collectionLength(all), 2000)
    for (let index = 0; index < count; index++) {
      const node = DOM.collectionItem(all, index)
      if (!node)
        break
      let parent = DOM.parentElement(node)
      let nested = false
      for (let depth = 0; parent && depth < 4096; depth++) {
        visit(budget)
        if (DOM.namespaceURI(parent) === SVG_NS && DOM.localName(parent) === 'svg') {
          nested = true
          break
        }
        parent = DOM.parentElement(parent)
      }
      if (!nested)
        out.push(node)
      if (out.length > 200)
        break
    }
    return out
  }

  function fromDoc(doc) {
    try {
      return { url: build(doc), reason: '' }
    }
    catch (error) {
      if (error instanceof TooComplex)
        return { url: null, reason: error.message }
      return { url: null, reason: `无法生成预览：${error && error.message}` }
    }
  }

  function descendantCount(element) {
    return DOM.collectionLength(DOM.elementsByTagName(element, '*'))
  }

  function build(doc) {
    const budget = { elements: 0, text: 0, visits: 0 }
    const candidates = topLevelSvgs(doc, budget)
    if (!candidates.length)
      return null
    let svg = candidates[0]
    let most = descendantCount(svg)
    for (let index = 1; index < candidates.length; index++) {
      const count = descendantCount(candidates[index])
      if (count > most) {
        svg = candidates[index]
        most = count
      }
    }

    const styled = []
    const root = OWN.createElementNS(SVG_NS, 'svg')
    copyChildren(svg, root, budget, styled, 1)
    // 其他 svg 里的 <defs>/<symbol> 可能被 <use> 或渐变引用，一并带上（嵌在别的 defs 里的不重复带）
    const defs = OWN.createElementNS(SVG_NS, 'defs')
    let sharedCount = 0
    for (const other of candidates) {
      if (other === svg)
        continue
      const shared = DOM.querySelectorAll(other, 'defs, symbol')
      const count = DOM.listLength(shared)
      for (let index = 0; index < count && sharedCount < 50; index++, sharedCount++) {
        const node = DOM.listItem(shared, index)
        if (!node)
          break
        const parent = DOM.parentElement(node)
        const outer = parent && DOM.closest(parent, 'defs, symbol')
        if (outer && DOM.contains(other, outer))
          continue
        const copy = copyElement(node, budget, styled, 2)
        if (!copy)
          continue
        copyChildren(node, copy, budget, styled, 3)
        defs.append(copy)
      }
    }
    if (defs.firstChild)
      root.insertBefore(defs, root.firstChild)
    const references = finishTree(root, styled)

    const size = canvasSize(svg)
    if (size.viewBox)
      root.setAttribute('viewBox', size.viewBox)
    const aspect = sourceAttribute(svg, 'preserveAspectRatio')
    if (aspect && /^[\w\s]{1,40}$/.test(aspect))
      root.setAttribute('preserveAspectRatio', aspect.replace(/slice/, 'meet'))
    for (const name of ['id', 'class']) {
      const value = sourceAttribute(svg, name)
      if (value && value.length <= 200)
        root.setAttribute(name, value)
    }
    const ownStyle = cleanInlineStyle(sourceAttribute(svg, 'style') || '', references)
    root.setAttribute('style', `${ownStyle};${FILL}`)

    // 页面样式（包括 svg 里的 <style>）合在一起清理
    let cssText = ''
    const styles = DOM.docElementsByTagName(doc, 'style')
    const styleCount = DOM.collectionLength(styles)
    for (let index = 0; index < styleCount && cssText.length <= LIMITS.css * 2; index++) {
      visit(budget)
      const node = DOM.collectionItem(styles, index)
      if (!node)
        break
      cssText += `${DOM.textContent(node)}\n`
    }
    const sheet = cleanSheet(cssText, references)

    // svg 在页面里的祖先链（最近的 8 层）：每层只保留 id/class/style 等属性，页面里依赖外层的 CSS 照常生效
    let inner = root
    const html = DOM.documentElement(doc)
    let parent = DOM.parentElement(svg)
    for (let depth = 0; parent && parent !== html && depth < LIMITS.shells; depth++) {
      const localName = DOM.localName(parent)
      const shell = shellFrom(parent, references, SHELL_TAGS.has(localName) ? localName : 'div')
      if (localName === 'body')
        shell.setAttribute('data-body', '')
      shell.append(inner)
      inner = shell
      parent = DOM.parentElement(parent)
    }

    const outer = OWN.createElementNS(SVG_NS, 'svg')
    outer.setAttribute('viewBox', `0 0 ${size.width} ${size.height}`)
    outer.setAttribute('width', String(size.width))
    outer.setAttribute('height', String(size.height))
    const object = OWN.createElementNS(SVG_NS, 'foreignObject')
    object.setAttribute('width', '100%')
    object.setAttribute('height', '100%')
    const wrap = shellFrom(html, references, 'div')
    wrap.setAttribute('data-html', '')
    const style = OWN.createElementNS(XHTML_NS, 'style')
    style.textContent = sheet.css
    wrap.append(style, inner)
    object.append(wrap)
    outer.append(object)

    // 样式表里用渐变填充的规则匹配到哪些元素（选择器已清理过，匹配代价可控；@media 条件一律当作成立）
    const sheetGradients = new Set()
    for (const selector of sheet.gradientSelectors) {
      try {
        for (const element of outer.querySelectorAll(selector))
          sheetGradients.add(element)
      }
      catch {}
    }
    // svg 外层的容器（包括页面 html、body）用渐变填充时，fill 一路继承到每个图形
    let inherited = false
    for (let node = root.parentElement; node && !inherited; node = node.parentElement)
      inherited = sheetGradients.has(node) || PAINT_URL.test(node.getAttribute('style') || '')
    checkRendered(root, references.byId, sheetGradients, inherited)

    const xml = new Serializer().serializeToString(outer)
    const url = `data:image/svg+xml;charset=utf-8,${encode(xml)}`
    if (url.length > LIMITS.url)
      throw new TooComplex('画面数据过大')
    return url
  }

  function fromHtml(html) {
    const check = checkHtml(html)
    if (!check.ok)
      return { url: null, reason: `页面结构异常（${check.reason}），无法预览` }
    let doc
    try {
      doc = new Parser().parseFromString(String(html), 'text/html')
    }
    catch (error) {
      return { url: null, reason: `无法解析：${error && error.message}` }
    }
    return fromDoc(doc)
  }

  window.PelicanPreview = Object.freeze({ checkHtml, fromDoc, fromHtml, LIMITS })
})()
