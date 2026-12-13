'use strict'

// 脚本回放：模型写的脚本（例如每帧算出腿的位置）在插件页面里用自带的解释器运行，
// 用虚拟时钟推进约半秒后截取画面，生成静态图片，缩略图和大图里就能看到脚本画出的部分。
//
// 安全边界（模型输出视为不可信）：
// 1. 解释器只给脚本一份伪造的 window（虚拟时钟、空控制台等）和模型 HTML 解析出来的离线文档，
//    拿不到插件页面的 window、document 和宿主桥；离线文档没有浏览上下文，不加载资源、不执行其中的脚本与事件属性
// 2. 第一次回放前冻结页面里所有内置构造函数与原型，脚本无论走哪条路都改不了 Array.prototype、EventTarget.prototype 之类，
//    无法借插件代码之手拿到真实页面对象
// 3. 每次回放有步数与耗时上限，结束后脚本留下的回调全部失效
// 4. 插件页面本身的 CSP 禁止动态执行代码（Function、eval）与联网，作为最后一道防线
;(function () {
  const acorn = window.acorn

  // ---------- 受信任的原语：在冻结与运行任何模型代码之前取好 ----------
  // 模型脚本可以在离线文档的节点实例上挂同名属性，插件自己读写节点时一律走原型上的原始方法

  const apply = Reflect.apply
  const construct = Reflect.construct
  const realNow = performance.now.bind(performance)
  const realSetTimeout = setTimeout
  const RealDate = Date
  const ownDescriptor = Object.getOwnPropertyDescriptor
  const getter = (proto, key) => {
    const descriptor = ownDescriptor(proto, key)
    return descriptor && descriptor.get
  }
  const DOM = {
    getAttributeNames: Element.prototype.getAttributeNames,
    getAttribute: Element.prototype.getAttribute,
    setAttribute: Element.prototype.setAttribute,
    removeAttribute: Element.prototype.removeAttribute,
    remove: Element.prototype.remove,
    outerHTML: getter(Element.prototype, 'outerHTML'),
    innerHTML: getter(Element.prototype, 'innerHTML'),
    localName: getter(Element.prototype, 'localName'),
    namespaceURI: getter(Element.prototype, 'namespaceURI'),
    parentElement: getter(Node.prototype, 'parentElement'),
    textContent: getter(Node.prototype, 'textContent'),
    documentElement: getter(Document.prototype, 'documentElement'),
    getElementsByTagName: Document.prototype.getElementsByTagName,
    elementGetElementsByTagName: Element.prototype.getElementsByTagName,
    querySelectorAll: Document.prototype.querySelectorAll,
    collectionItem: HTMLCollection.prototype.item,
    collectionLength: getter(HTMLCollection.prototype, 'length'),
    nodeListItem: NodeList.prototype.item,
    nodeListLength: getter(NodeList.prototype, 'length'),
    nodeType: getter(Node.prototype, 'nodeType'),
    firstChild: getter(Node.prototype, 'firstChild'),
    nextSibling: getter(Node.prototype, 'nextSibling'),
    parentNode: getter(Node.prototype, 'parentNode'),
    fragmentQuerySelectorAll: DocumentFragment.prototype.querySelectorAll,
    // startContainer 定义在 AbstractRange 上
    rangeStart: getter(Object.getPrototypeOf(Range.prototype), 'startContainer') || getter(Range.prototype, 'startContainer'),
    animate: typeof Element.prototype.animate === 'function' ? Element.prototype.animate : null,
  }
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const MATH_NS = 'http://www.w3.org/1998/Math/MathML'

  // ---------- 原生调用的工作量上限 ----------
  // 解释器的步数与时限管不到单次原生调用内部的工作量，这里按输入大小拦住直接、常见的重活：
  // 超长字符串、超大数组与缓冲区、回溯爆炸的正则、BigInt 大数运算。
  // 选择器查询、深拷贝、字符串查找、排序按实测的代价模型限制；
  // 通过反射间接触发的原生重活拦不全，由页面上的回放保险丝兜底（同一条记录两次没回放完就不再自动回放）

  const MAX_STRING = 1 << 21
  const MAX_ITEMS = 1 << 20
  const MAX_BYTES = 1 << 24
  const MAX_PRODUCED = 1 << 25
  const MAX_CLONE = 20000
  // HTML 解析器遇到超过约 512 层的嵌套会退化成平方级（4 万个未闭合的 <div> 要 2 秒多），送去解析的文本限制长度
  const MAX_HTML = 48 * 1024
  const LONG_TEXT = 4096
  const TYPED_ARRAYS = new Set([Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array])
  const NATIVE = {
    Function,
    call: Function.prototype.call,
    apply: Function.prototype.apply,
    reflectApply: Reflect.apply,
    reflectConstruct: Reflect.construct,
    repeat: String.prototype.repeat,
    padStart: String.prototype.padStart,
    padEnd: String.prototype.padEnd,
    flat: Array.prototype.flat,
    Array,
    ArrayBuffer,
    buffer: new Set([ArrayBuffer.prototype.transfer, ArrayBuffer.prototype.transferToFixedLength, ArrayBuffer.prototype.resize].filter(Boolean)),
    BigInt: typeof BigInt === 'function' ? BigInt : null,
    bigBits: typeof BigInt === 'function' ? new Set([BigInt.asIntN, BigInt.asUintN]) : new Set(),
    cloneNode: Node.prototype.cloneNode,
    importNode: Document.prototype.importNode,
    reflectSet: Reflect.set,
    assign: Object.assign,
    sorts: new Set([Array.prototype.sort, Array.prototype.toSorted].filter(Boolean)),
    typedSorts: new Set([Object.getPrototypeOf(Int8Array).prototype.sort, Object.getPrototypeOf(Int8Array).prototype.toSorted].filter(Boolean)),
    rangeCopy: new Set([Range.prototype.cloneContents, Range.prototype.extractContents]),
    classLookups: new Set([Document.prototype.getElementsByClassName, Element.prototype.getElementsByClassName].filter(Boolean)),
    tokens: new Set(['add', 'remove', 'toggle', 'replace', 'contains', 'supports'].map(key => DOMTokenList.prototype[key]).filter(fn => typeof fn === 'function')),
    tokenValue: getter(DOMTokenList.prototype, 'value'),
  }
  // 选择器查询：代价约为「选择器组数 × 元素数 × 深度」（实测 Firefox 在 2 万元素、256 层时单个后代选择器约 40ms），
  // 超出预算就拒绝；:has() 与 ~ 组合符代价按平方增长，不支持
  const SELECTORS = new Map()
  for (const [proto, key, kind] of [
    [Document.prototype, 'querySelector', 'tree'], [Document.prototype, 'querySelectorAll', 'tree'],
    [DocumentFragment.prototype, 'querySelector', 'tree'], [DocumentFragment.prototype, 'querySelectorAll', 'tree'],
    [Element.prototype, 'querySelector', 'tree'], [Element.prototype, 'querySelectorAll', 'tree'],
    [Element.prototype, 'matches', 'self'], [Element.prototype, 'webkitMatchesSelector', 'self'], [Element.prototype, 'closest', 'ancestors'],
  ]) {
    const descriptor = ownDescriptor(proto, key)
    if (descriptor && typeof descriptor.value === 'function')
      SELECTORS.set(descriptor.value, kind)
  }
  const DOM_COST = 6e6
  const MAX_TREE_ELEMENTS = 20000
  const MAX_WALK = 100000
  // 字符串查找：Firefox 的 indexOf 代价约为「文本长度 × 模式长度」（200 万 × 100 万要 34 秒）
  const STRING_SEARCH = new Set([String.prototype.indexOf, String.prototype.lastIndexOf, String.prototype.includes])
  const SEARCH_COST = 1e9
  const HTML_KEYS = new Set(['innerHTML', 'outerHTML'])
  // 会解析 HTML 的原生函数 → 哪个参数是 HTML（-1 表示全部参数）
  const HTML_SINKS = new Map()
  const HTML_SINK_NAMES = new Map()
  for (const [proto, key, index] of [
    [Element.prototype, 'innerHTML', 0], [Element.prototype, 'outerHTML', 0], [ShadowRoot.prototype, 'innerHTML', 0],
    [Element.prototype, 'insertAdjacentHTML', 1], [DOMParser.prototype, 'parseFromString', 0], [Range.prototype, 'createContextualFragment', 0],
    [Element.prototype, 'setHTMLUnsafe', 0], [ShadowRoot.prototype, 'setHTMLUnsafe', 0], [Document, 'parseHTMLUnsafe', 0],
    [Document.prototype, 'write', -1], [Document.prototype, 'writeln', -1],
  ]) {
    const descriptor = ownDescriptor(proto, key)
    const fn = descriptor && (descriptor.set || descriptor.value)
    if (typeof fn === 'function') {
      HTML_SINKS.set(fn, index)
      HTML_SINK_NAMES.set(fn, key)
    }
  }
  const STRING_REGEX = new Map([
    [String.prototype.match, 'compile'],
    [String.prototype.matchAll, 'compile'],
    [String.prototype.search, 'compile'],
    [String.prototype.replace, 'literal'],
    [String.prototype.replaceAll, 'literal'],
    [String.prototype.split, 'literal'],
  ])
  const REGEX_METHODS = new Set([
    RegExp.prototype.exec,
    RegExp.prototype.test,
    RegExp.prototype[Symbol.match],
    RegExp.prototype[Symbol.matchAll],
    RegExp.prototype[Symbol.replace],
    RegExp.prototype[Symbol.search],
    RegExp.prototype[Symbol.split],
  ])
  // 能把原生函数（包括 innerHTML 的 setter 这类访问器）取出来的反射方法 → 结果里函数的位置
  const REFLECTIVE = new Map([
    [Reflect.get, 'value'],
    [Reflect.getOwnPropertyDescriptor, 'descriptor'],
    [Object.getOwnPropertyDescriptor, 'descriptor'],
    [Object.getOwnPropertyDescriptors, 'descriptors'],
    [Object.values, 'values'],
    [Object.entries, 'entries'],
    [Object.prototype.__lookupGetter__, 'value'],
    [Object.prototype.__lookupSetter__, 'value'],
  ].filter(([fn]) => typeof fn === 'function'))
  // 需要检查的原生函数不直接交给脚本，见 createRealm 里的 guard
  const SENSITIVE = new Set([
    NATIVE.Function, NATIVE.repeat, NATIVE.padStart, NATIVE.padEnd, NATIVE.flat, NATIVE.Array, NATIVE.ArrayBuffer,
    NATIVE.BigInt, NATIVE.cloneNode, NATIVE.importNode, NATIVE.reflectSet, NATIVE.assign, DOM.animate,
    ...TYPED_ARRAYS, ...NATIVE.buffer, ...NATIVE.bigBits, ...NATIVE.sorts, ...NATIVE.typedSorts, ...NATIVE.rangeCopy,
    ...NATIVE.classLookups, ...NATIVE.tokens, ...SELECTORS.keys(), ...STRING_SEARCH, ...STRING_REGEX.keys(),
    ...REGEX_METHODS, ...HTML_SINKS.keys(), ...REFLECTIVE.keys(),
  ].filter(fn => typeof fn === 'function'))
  const regexSource = getter(RegExp.prototype, 'source')
  const regexUnicodeSets = ownDescriptor(RegExp.prototype, 'unicodeSets') ? getter(RegExp.prototype, 'unicodeSets') : null
  const BIG_LIMIT = NATIVE.BigInt ? NATIVE.BigInt(2) ** NATIVE.BigInt(65536) : 0
  const MAX_BIGINT_DIGITS = 10000

  // acorn 解析 BigInt 字面量时会直接调用 BigInt()（十万位的字面量在 Firefox 里要转换近两秒，期间无法打断），
  // 所以解析前先线性扫一遍：连续超过上限位的数字后面跟着 n 就不解析
  function hasHugeBigInt(source) {
    let run = 0
    for (let index = 0; index < source.length; index++) {
      const code = source.charCodeAt(index)
      if ((code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102) || code === 95) {
        run++
        continue
      }
      if (code === 110 && run > MAX_BIGINT_DIGITS)
        return true
      run = 0
    }
    return false
  }

  // 嵌套数组转字符串（显式 join，或模板字符串、+ 运算里的隐式转换）由原生代码逐层递归，共用子数组时规模按层数翻倍。
  // 原生实现每一层都会按属性名查找 join / toString，这里换成计数的包装：脚本运行期间，
  // 两步之间展开的数组超过上限就报错。插件自己的代码不受影响
  let scriptDepth = 0
  let nestedArrays = 0
  for (const name of ['join', 'toString', 'toLocaleString']) {
    const original = Array.prototype[name]
    const descriptor = ownDescriptor(Array.prototype, name)
    const wrapped = {
      [name](...args) {
        if (scriptDepth > 0 && ++nestedArrays > MAX_ITEMS)
          throw new RangeError('回放限制：嵌套数组过大')
        return apply(original, this, args)
      },
    }[name]
    Object.defineProperty(wrapped, 'length', { value: original.length })
    Object.defineProperty(Array.prototype, name, { ...descriptor, value: wrapped })
  }

  // ---------- 正则回溯风险 ----------
  // 估计最坏输入下回溯次数随文本长度增长的阶数，阶数越高，允许匹配的文本越短：
  // 0 线性；1 可能平方（/\s+$/）；2 可能立方（/\d*\.?\d+x/）；
  // 3 更高或指数级（相邻三段可重叠的重复、嵌套量词 /(a+)+/、带分支或量词的重复组、反向引用、无法分析的写法）。
  // 只按字符集合是否相交来判断，分析偏保守：可能把安全的正则估高，不会把危险的估低
  const REGEX_RISKY = 3
  const REGEX_SUBJECT = [MAX_STRING, 10000, 700, 20]
  // 0–127 为 ASCII 字符；非 ASCII 分成「空白」与「其他」两格，\s 与 \S 才不会看起来相交
  const SLOT_OTHER = 128
  const SLOT_SPACE = 129
  const SLOTS = 130
  const NON_ASCII_SPACES = new Set([0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF])
  const RISK = Symbol('regex-risk')
  const ZERO_ATOM = Object.freeze({ zero: true })

  function newSet(fill) {
    const set = new Uint8Array(SLOTS)
    if (fill)
      set.fill(1)
    return set
  }

  // fold：字母的大小写都算进去（标志未知时按不区分大小写处理，只会更保守）；取反的字符类里不能这样做，否则补集会变小
  function addCode(set, code, fold) {
    if (!(code >= 0)) {
      set.fill(1)
      return
    }
    if (code >= 128) {
      set[NON_ASCII_SPACES.has(code) || (code >= 0x2000 && code <= 0x200A) ? SLOT_SPACE : SLOT_OTHER] = 1
      return
    }
    set[code] = 1
    if (fold && code >= 65 && code <= 90)
      set[code + 32] = 1
    else if (fold && code >= 97 && code <= 122)
      set[code - 32] = 1
  }

  function addRange(set, from, to, fold) {
    if (!(from >= 0) || !(to >= from)) {
      set.fill(1)
      return
    }
    for (let code = from; code <= Math.min(to, 127); code++)
      addCode(set, code, fold)
    if (to >= 128) {
      set[SLOT_OTHER] = 1
      set[SLOT_SPACE] = 1
    }
  }

  function union(target, set) {
    for (let slot = 0; slot < SLOTS; slot++) {
      if (set[slot])
        target[slot] = 1
    }
  }

  // 非 ASCII 的两格只知道「有没有」，不知道「全不全」：补集里一律保留，除非原集合含 \s（非 ASCII 空白已全部包含）
  function complement(set, coversSpace) {
    const out = newSet()
    for (let slot = 0; slot < 128; slot++)
      out[slot] = set[slot] ? 0 : 1
    out[SLOT_OTHER] = 1
    out[SLOT_SPACE] = coversSpace ? 0 : 1
    return out
  }

  const ANY_SET = newSet(true)
  const CLASS_ESCAPES = (() => {
    const digit = newSet()
    addRange(digit, 48, 57, false)
    const word = newSet()
    addRange(word, 48, 57, false)
    addRange(word, 65, 90, false)
    addRange(word, 97, 122, false)
    addCode(word, 95, false)
    const space = newSet()
    addRange(space, 9, 13, false)
    addCode(space, 32, false)
    space[SLOT_SPACE] = 1
    return { d: digit, D: complement(digit, false), w: word, W: complement(word, false), s: space, S: complement(space, true) }
  })()

  function parseRegexSource(source) {
    let index = 0

    function alternatives() {
      const list = [sequence()]
      while (source[index] === '|') {
        index++
        list.push(sequence())
      }
      return list
    }

    function sequence() {
      const terms = []
      while (index < source.length && source[index] !== '|' && source[index] !== ')') {
        const atom = parseAtom()
        const [min, max] = quantifier()
        terms.push(repeatTerm(atom, min, max))
      }
      return terms
    }

    function quantifier() {
      const ch = source[index]
      let range = null
      if (ch === '*') {
        range = [0, Infinity]
      }
      else if (ch === '+') {
        range = [1, Infinity]
      }
      else if (ch === '?') {
        range = [0, 1]
      }
      else if (ch === '{') {
        const match = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(index, index + 32))
        if (match) {
          index += match[0].length - 1
          const min = Number(match[1])
          range = [min, match[2] ? (match[3] ? Number(match[3]) : Infinity) : min]
        }
      }
      if (!range)
        return [1, 1]
      index++
      if (source[index] === '?')
        index++
      return range
    }

    function parseAtom() {
      const ch = source[index]
      if (ch === '(') {
        index++
        let look = false
        if (source[index] === '?') {
          const next = source[index + 1]
          if (next === ':') {
            index += 2
          }
          else if (next === '=' || next === '!') {
            index += 2
            look = true
          }
          else if (next === '<' && (source[index + 2] === '=' || source[index + 2] === '!')) {
            index += 3
            look = true
          }
          else if (next === '<') {
            const end = source.indexOf('>', index)
            if (end < 0)
              throw RISK
            index = end + 1
          }
          else {
            throw RISK
          }
        }
        const group = alternatives()
        if (source[index] !== ')')
          throw RISK
        index++
        return { group, look }
      }
      if (ch === '[')
        return { set: parseClass() }
      if (ch === '\\')
        return parseEscape(false, true)
      if (ch === '^' || ch === '$') {
        index++
        return ZERO_ATOM
      }
      if (ch === '.') {
        index++
        return { set: ANY_SET }
      }
      const code = source.codePointAt(index)
      index += code > 0xFFFF ? 2 : 1
      const set = newSet()
      addCode(set, code, true)
      return { set }
    }

    // 返回 { set } 或 { set, code }（单个字符，字符类里可作范围端点）或零宽断言
    function parseEscape(inClass, fold) {
      index++
      const ch = source[index]
      if (ch === undefined)
        throw RISK
      index++
      if (CLASS_ESCAPES[ch])
        return { set: CLASS_ESCAPES[ch] }
      if (!inClass && (ch === 'b' || ch === 'B'))
        return ZERO_ATOM
      if ((ch >= '1' && ch <= '9') || ch === 'k')
        throw RISK
      if (ch === 'p' || ch === 'P') {
        if (source[index] === '{') {
          const end = source.indexOf('}', index)
          if (end < 0)
            throw RISK
          index = end + 1
        }
        return { set: ANY_SET }
      }
      let code
      const hex = (length) => {
        const digits = source.slice(index, index + length)
        return digits.length === length && /^[0-9a-fA-F]+$/.test(digits) ? Number.parseInt(digits, 16) : -1
      }
      if (ch === 'x' && hex(2) >= 0) {
        code = hex(2)
        index += 2
      }
      else if (ch === 'u' && source[index] === '{') {
        const end = source.indexOf('}', index)
        if (end < 0)
          throw RISK
        code = Number.parseInt(source.slice(index + 1, end), 16)
        index = end + 1
      }
      else if (ch === 'u' && hex(4) >= 0) {
        code = hex(4)
        index += 4
      }
      else if (ch === 'c' && /[a-zA-Z]/.test(source[index] || '')) {
        code = source.charCodeAt(index) % 32
        index++
      }
      else {
        const named = { n: 10, r: 13, t: 9, f: 12, v: 11, 0: 0, b: 8 }
        if (Object.prototype.hasOwnProperty.call(named, ch)) {
          code = named[ch]
        }
        else {
          code = source.codePointAt(index - 1)
          if (code > 0xFFFF)
            index++
        }
      }
      const set = newSet()
      addCode(set, code, fold)
      return { set, code }
    }

    function parseClass() {
      index++
      let negate = false
      if (source[index] === '^') {
        negate = true
        index++
      }
      const fold = !negate
      const set = newSet()
      let coversSpace = false
      const single = () => {
        if (source[index] === '\\')
          return parseEscape(true, fold)
        const code = source.codePointAt(index)
        index += code > 0xFFFF ? 2 : 1
        return { code }
      }
      while (index < source.length && source[index] !== ']') {
        const from = single()
        if (from.code === undefined) {
          union(set, from.set)
          coversSpace = coversSpace || from.set === CLASS_ESCAPES.s
          continue
        }
        if (source[index] === '-' && index + 1 < source.length && source[index + 1] !== ']') {
          index++
          const to = single()
          if (to.code === undefined) {
            addCode(set, from.code, fold)
            addCode(set, 45, fold)
            union(set, to.set)
          }
          else {
            addRange(set, from.code, to.code, fold)
          }
          continue
        }
        addCode(set, from.code, fold)
      }
      if (source[index] !== ']')
        throw RISK
      index++
      return negate ? complement(set, coversSpace) : set
    }

    // 重复的组（+、*、{2,} 等）里只能是固定的一串字符，否则按指数级风险处理；合格的组当成一个字符集合的重复
    function repeatTerm(atom, min, max) {
      if (!atom.group || max <= 1)
        return { atom, min, max }
      if (atom.look || complexGroup(atom.group))
        throw RISK
      const set = newSet()
      let consumes = false
      const collect = (group) => {
        for (const term of group[0]) {
          if (term.atom.set) {
            union(set, term.atom.set)
            consumes = true
          }
          else if (term.atom.group) {
            collect(term.atom.group)
          }
        }
      }
      collect(atom.group)
      return { atom: { set }, min: min > 0 && consumes ? 1 : 0, max }
    }

    function complexGroup(group) {
      if (group.length > 1)
        return true
      for (const term of group[0]) {
        if (term.min !== 1 || term.max !== 1 || term.atom.look)
          return true
        if (term.atom.group && complexGroup(term.atom.group))
          return true
      }
      return false
    }

    const tree = alternatives()
    if (index !== source.length)
      throw RISK
    return tree
  }

  // 对某个字符 c，看只由 c 组成的一段文本：能连成一串的「可无限重复且能匹配 c」的项有几段，就是这个字符上的阶数。
  // 只有串后面还可能失败（遇到需要别的字符的项、^ $ \b 环视这类断言、至少要重复 2 次以上的项）时才会反复回溯；
  // 一直延伸到模式末尾、后面不会再失败的串一次就能匹配成功，不算风险。
  // 字段都是某类路径上的最多段数（-Infinity 表示没有这种路径）：
  // pf / ph 从头走到尾且途中没有 / 有可能失败的点；pre 从头开始、止于需要别的字符的项；
  // sf / sh 从需要别的字符的项之后开始、走到尾且途中没有 / 有可能失败的点；best 两头都止于需要别的字符的项
  const NEG = -Infinity
  const SCAN_EMPTY = Object.freeze({ pf: 0, ph: NEG, pre: NEG, sf: NEG, sh: NEG, best: 0 })
  const SCAN_BLOCK = Object.freeze({ pf: NEG, ph: NEG, pre: 0, sf: 0, sh: NEG, best: 0 })
  const SCAN_FAIL = Object.freeze({ pf: NEG, ph: 0, pre: NEG, sf: NEG, sh: NEG, best: 0 })

  function combineScan(a, b) {
    return {
      pf: a.pf + b.pf,
      ph: Math.max(a.pf + b.ph, a.ph + b.pf, a.ph + b.ph),
      pre: Math.max(a.pre, Math.max(a.pf, a.ph) + b.pre),
      sf: Math.max(b.sf, a.sf + b.pf),
      sh: Math.max(b.sh, a.sh + Math.max(b.pf, b.ph), a.sf + b.ph),
      best: Math.max(a.best, b.best, Math.max(a.sf, a.sh) + b.pre),
    }
  }

  function mergeScan(a, b) {
    return {
      pf: Math.max(a.pf, b.pf),
      ph: Math.max(a.ph, b.ph),
      pre: Math.max(a.pre, b.pre),
      sf: Math.max(a.sf, b.sf),
      sh: Math.max(a.sh, b.sh),
      best: Math.max(a.best, b.best),
    }
  }

  function scanAlternatives(group, slot) {
    let out = null
    for (const terms of group) {
      let scan = SCAN_EMPTY
      for (const term of terms)
        scan = combineScan(scan, scanTerm(term, slot))
      out = out ? mergeScan(out, scan) : scan
    }
    return out
  }

  function scanTerm(term, slot) {
    const atom = term.atom
    if (atom.zero)
      return SCAN_FAIL
    if (atom.set) {
      if (!atom.set[slot])
        return term.min === 0 ? SCAN_EMPTY : SCAN_BLOCK
      const count = term.max > 16 ? 1 : 0
      return term.min >= 2
        ? { pf: NEG, ph: count, pre: NEG, sf: NEG, sh: NEG, best: 0 }
        : { pf: count, ph: NEG, pre: NEG, sf: NEG, sh: NEG, best: 0 }
    }
    const inner = scanAlternatives(atom.group, slot)
    // 环视不消耗字符但可能失败：里面的串都按可能失败的路径算
    if (atom.look)
      return { pf: NEG, ph: Math.max(0, inner.pf, inner.ph), pre: inner.pre, sf: NEG, sh: Math.max(inner.sf, inner.sh), best: inner.best }
    return term.min === 0 ? mergeScan(inner, SCAN_EMPTY) : inner
  }

  function nullableTerm(term) {
    if (term.atom.zero || term.atom.look)
      return false
    if (term.min === 0)
      return true
    if (term.atom.set)
      return false
    return term.atom.group.some(terms => terms.every(nullableTerm))
  }

  function regexDegree(tree) {
    const slots = new Set()
    const walk = (group) => {
      for (const terms of group) {
        for (const term of terms) {
          if (term.atom.set && term.max > 16) {
            for (let slot = 0; slot < SLOTS; slot++) {
              if (term.atom.set[slot])
                slots.add(slot)
            }
          }
          else if (term.atom.group) {
            walk(term.atom.group)
          }
        }
      }
    }
    walk(tree)
    // 末尾可以整个跳过的项（可选项、可空的组）失败了也不会让前面回溯，从主体里拿掉，只单独估计它们内部的风险
    const main = []
    const tails = []
    for (const terms of tree) {
      let end = terms.length
      while (end > 0 && nullableTerm(terms[end - 1]))
        end--
      main.push(terms.slice(0, end))
      for (const term of terms.slice(end))
        tails.push([[term]])
    }
    let degree = 0
    for (const slot of slots) {
      for (const group of [main, ...tails]) {
        const scan = scanAlternatives(group, slot)
        degree = Math.max(degree, scan.pre, scan.best, scan.ph, scan.sh)
      }
      if (degree >= REGEX_RISKY)
        return REGEX_RISKY
    }
    return degree
  }

  const riskCache = new Map()

  function regexRisk(source) {
    let risk = riskCache.get(source)
    if (risk !== undefined)
      return risk
    try {
      risk = source.length > 2000 ? REGEX_RISKY : regexDegree(parseRegexSource(source))
    }
    catch {
      risk = REGEX_RISKY
    }
    if (riskCache.size > 500)
      riskCache.clear()
    riskCache.set(source, risk)
    return risk
  }

  function isRegExp(value) {
    if (value === null || typeof value !== 'object')
      return false
    try {
      apply(regexSource, value, [])
      return value !== RegExp.prototype
    }
    catch {
      return false
    }
  }

  function regExpRisk(re) {
    if (regexUnicodeSets && apply(regexUnicodeSets, re, []))
      return REGEX_RISKY
    return regexRisk(apply(regexSource, re, []))
  }

  // ---------- 冻结内置对象 ----------

  let lockState = null

  // 冻结 Object.prototype 后，给普通对象赋 toString、constructor 这类同名属性会失败（「覆盖错误」）；
  // 把这些常被覆盖的属性换成访问器，在实例上赋值时改为定义实例自己的属性，原型本身仍然改不了
  function enableOverride(object, key) {
    const descriptor = ownDescriptor(object, key)
    if (!descriptor || !('value' in descriptor) || !descriptor.configurable)
      return
    const value = descriptor.value
    Object.defineProperty(object, key, {
      get() {
        return value
      },
      set(next) {
        if (this === object)
          throw new TypeError(`Cannot assign to read only property '${String(key)}' of object`)
        Object.defineProperty(this, key, { value: next, writable: true, enumerable: true, configurable: true })
      },
      enumerable: descriptor.enumerable,
      configurable: false,
    })
  }

  function hiddenIntrinsics() {
    const found = []
    const add = (make) => {
      try {
        const value = make()
        if (value)
          found.push(value)
      }
      catch {}
    }
    add(() => Object.getPrototypeOf([][Symbol.iterator]()))
    add(() => Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())))
    add(() => Object.getPrototypeOf(new Map()[Symbol.iterator]()))
    add(() => Object.getPrototypeOf(new Set()[Symbol.iterator]()))
    add(() => Object.getPrototypeOf(''[Symbol.iterator]()))
    add(() => Object.getPrototypeOf(''.matchAll(/a/g)))
    add(() => Object.getPrototypeOf(function* () {}))
    add(() => Object.getPrototypeOf(async function () {}))
    add(() => Object.getPrototypeOf(async function* () {}))
    add(() => Object.getPrototypeOf(Object.getPrototypeOf(async function* () {}).prototype))
    add(() => Object.getPrototypeOf(Int8Array))
    add(() => Object.getPrototypeOf([].values().map(value => value)))
    add(() => Object.getPrototypeOf(globalThis.Iterator.from({ next: () => ({ done: true }) })))
    add(() => Object.getPrototypeOf(new Intl.Segmenter().segment('a')))
    add(() => Object.getPrototypeOf(new Intl.Segmenter().segment('a')[Symbol.iterator]()))
    return found
  }

  function isRealNode(value) {
    try {
      return typeof apply(DOM.nodeType, value, []) === 'number'
    }
    catch {
      return false
    }
  }

  // 冻结后的抽查：所有全局界面对象（Window 除外）与它们的原型都必须已冻结
  function allInterfacesFrozen() {
    for (const name of Object.getOwnPropertyNames(window)) {
      if (name === 'Window')
        continue
      const descriptor = ownDescriptor(window, name)
      if (!descriptor || typeof descriptor.value !== 'function')
        continue
      const fn = descriptor.value
      if (!Object.isFrozen(fn))
        return false
      const proto = ownDescriptor(fn, 'prototype')
      if (proto && proto.value && typeof proto.value === 'object' && !Object.isFrozen(proto.value))
        return false
    }
    return true
  }

  function lockdown() {
    if (lockState !== null)
      return lockState
    try {
      const skip = new Set([window, document])
      try {
        skip.add(Window.prototype)
        skip.add(Object.getPrototypeOf(Window.prototype))
      }
      catch {}
      const seen = new Set()
      const stack = []
      const visit = (value) => {
        if (value === null || (typeof value !== 'object' && typeof value !== 'function'))
          return
        if (seen.has(value) || skip.has(value))
          return
        // 真实节点（不是 Element.prototype 这类原型）不冻结；用内部类型检查区分，原型调用 nodeType 会抛错
        if (typeof value === 'object' && isRealNode(value))
          return
        seen.add(value)
        stack.push(value)
      }
      // 根：全局上的构造函数 / 接口对象，以及 Math、JSON、Reflect 这类命名空间
      for (const name of Object.getOwnPropertyNames(window)) {
        let descriptor
        try {
          descriptor = ownDescriptor(window, name)
        }
        catch {
          continue
        }
        if (!descriptor || !('value' in descriptor))
          continue
        const value = descriptor.value
        if (typeof value === 'function')
          visit(value)
        else if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
          visit(value)
      }
      for (const value of hiddenIntrinsics())
        visit(value)
      while (stack.length) {
        const object = stack.pop()
        try {
          visit(Object.getPrototypeOf(object))
        }
        catch {}
        let keys
        try {
          keys = Reflect.ownKeys(object)
        }
        catch {
          continue
        }
        for (const key of keys) {
          let descriptor
          try {
            descriptor = ownDescriptor(object, key)
          }
          catch {
            continue
          }
          if (!descriptor)
            continue
          if ('value' in descriptor) {
            visit(descriptor.value)
          }
          else {
            visit(descriptor.get)
            visit(descriptor.set)
          }
        }
      }
      for (const key of ['constructor', 'toString', 'toLocaleString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable'])
        enableOverride(Object.prototype, key)
      for (const key of ['toString', 'constructor', 'call', 'apply', 'bind'])
        enableOverride(Function.prototype, key)
      for (const ErrorType of [Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError]) {
        for (const key of ['name', 'message', 'toString', 'constructor'])
          enableOverride(ErrorType.prototype, key)
      }
      for (const key of ['constructor', 'then'])
        enableOverride(Promise.prototype, key)
      for (const object of seen) {
        try {
          Object.freeze(object)
        }
        catch {}
      }
      const critical = [
        Object, Object.prototype, Function.prototype, Array, Array.prototype, Map.prototype, Set.prototype,
        Promise.prototype, JSON, Reflect, Error.prototype, EventTarget.prototype, Node.prototype,
        Element.prototype, Document.prototype, HTMLElement.prototype, SVGElement.prototype, HTMLDocument.prototype,
        CSSStyleDeclaration.prototype, DOMTokenList.prototype, NamedNodeMap.prototype, Attr.prototype,
        Object.getPrototypeOf([][Symbol.iterator]()),
      ]
      lockState = critical.every(object => Object.isFrozen(object)) && allInterfacesFrozen() ? true : '页面内置对象没有全部冻结'
    }
    catch (error) {
      lockState = `冻结内置对象失败：${error && error.message}`
    }
    return lockState
  }

  // ---------- 解释器 ----------

  class Abort extends Error {}
  const SHORT = Object.freeze({ short: true })
  const TDZ = Object.freeze({ tdz: true })
  const BREAK = 1
  const CONTINUE = 2
  const RETURN = 3
  const PLAIN_BREAK = Object.freeze({ t: BREAK, l: null })
  const PLAIN_CONTINUE = Object.freeze({ t: CONTINUE, l: null })
  const NO_LABELS = Object.freeze([])
  const MAX_DEPTH = 300

  function Scope(parent) {
    this.parent = parent
    this.vars = new Map()
    this.ctx = null
    this.strict = parent ? parent.strict : false
    this.priv = null
  }

  function patternNames(pattern, out) {
    if (!pattern)
      return out
    switch (pattern.type) {
      case 'Identifier':
        out.push(pattern.name)
        break
      case 'ObjectPattern':
        for (const property of pattern.properties)
          patternNames(property.type === 'RestElement' ? property.argument : property.value, out)
        break
      case 'ArrayPattern':
        for (const element of pattern.elements)
          patternNames(element, out)
        break
      case 'AssignmentPattern':
        patternNames(pattern.left, out)
        break
      case 'RestElement':
        patternNames(pattern.argument, out)
        break
    }
    return out
  }

  // 只在当前函数里收集 var 名，不进入嵌套函数与类
  function collectVars(node, out) {
    if (!node)
      return
    switch (node.type) {
      case 'VariableDeclaration':
        if (node.kind === 'var') {
          for (const declaration of node.declarations)
            patternNames(declaration.id, out)
        }
        break
      case 'BlockStatement':
      case 'Program':
        for (const statement of node.body)
          collectVars(statement, out)
        break
      case 'IfStatement':
        collectVars(node.consequent, out)
        collectVars(node.alternate, out)
        break
      case 'ForStatement':
        collectVars(node.init, out)
        collectVars(node.body, out)
        break
      case 'ForInStatement':
      case 'ForOfStatement':
        collectVars(node.left, out)
        collectVars(node.body, out)
        break
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'LabeledStatement':
        collectVars(node.body, out)
        break
      case 'TryStatement':
        collectVars(node.block, out)
        if (node.handler)
          collectVars(node.handler.body, out)
        collectVars(node.finalizer, out)
        break
      case 'SwitchStatement':
        for (const clause of node.cases) {
          for (const statement of clause.consequent)
            collectVars(statement, out)
        }
        break
    }
  }

  const blockInfoCache = new WeakMap()
  function blockInfo(statements) {
    let info = blockInfoCache.get(statements)
    if (info)
      return info
    const lexical = []
    const functions = []
    for (const statement of statements) {
      if (statement.type === 'VariableDeclaration' && statement.kind !== 'var') {
        for (const declaration of statement.declarations)
          patternNames(declaration.id, lexical)
      }
      else if (statement.type === 'ClassDeclaration') {
        lexical.push(statement.id.name)
      }
      else if (statement.type === 'FunctionDeclaration') {
        functions.push(statement)
      }
    }
    info = { lexical, functions }
    blockInfoCache.set(statements, info)
    return info
  }

  const varCache = new WeakMap()
  function functionVars(statements) {
    let names = varCache.get(statements)
    if (!names) {
      names = []
      for (const statement of statements)
        collectVars(statement, names)
      varCache.set(statements, names)
    }
    return names
  }

  function hasUseStrict(statements) {
    for (const statement of statements) {
      if (statement.type !== 'ExpressionStatement' || typeof statement.directive !== 'string')
        return false
      if (statement.directive === 'use strict')
        return true
    }
    return false
  }

  function describe(node) {
    switch (node.type) {
      case 'Identifier':
        return node.name
      case 'ThisExpression':
        return 'this'
      case 'MemberExpression':
        if (!node.computed && node.property.type === 'Identifier')
          return `${describe(node.object)}.${node.property.name}`
        return `${describe(node.object)}[…]`
      case 'CallExpression':
        return `${describe(node.callee)}(…)`
      default:
        return '表达式'
    }
  }

  function messageOf(error) {
    try {
      if (error instanceof Error)
        return `${error.name}: ${error.message}`.slice(0, 200)
      return String(error).slice(0, 200)
    }
    catch {
      return '未知错误'
    }
  }

  // 一个回放环境：脚本共享的全局对象、作用域与限额
  function createRealm(limits, hooks) {
    const realm = {
      steps: 0,
      limit: limits.steps,
      deadline: Infinity,
      dead: false,
      finished: false,
      reason: '',
      depth: 0,
      produced: 0,
      errors: [],
      global: null,
      globalScope: null,
    }

    function kill(reason) {
      if (!realm.dead) {
        realm.dead = true
        realm.reason = reason
      }
      throw new Abort(realm.reason)
    }

    // 读时钟约 70ns，每 16 步看一次；原生调用返回、进入函数、碰到长字符串时另外立即检查
    function step() {
      if (realm.dead)
        throw new Abort(realm.reason)
      nestedArrays = 0
      if (++realm.steps > realm.limit)
        kill('脚本运算量超出上限')
      if ((realm.steps & 15) === 0 && realNow() > realm.deadline)
        kill('脚本运行时间超出上限')
    }

    function checkTime() {
      if (realm.dead)
        throw new Abort(realm.reason)
      if (realNow() > realm.deadline)
        kill('脚本运行时间超出上限')
    }

    function checkText(value) {
      if (typeof value === 'string' && value.length > LONG_TEXT) {
        if (value.length > MAX_STRING)
          throw new RangeError('回放限制：字符串过长')
        checkTime()
      }
      return value
    }

    function enter() {
      if (realm.dead)
        throw new Abort(realm.reason)
      if (realm.depth >= MAX_DEPTH)
        throw new RangeError('Maximum call stack size exceeded')
      realm.depth++
    }

    function noteError(error) {
      if (realm.errors.length < 5)
        realm.errors.push(messageOf(error))
    }

    // ----- 变量 -----

    function declare(scope, name, value, constant) {
      scope.vars.set(name, { v: value, c: constant })
    }

    function lookup(scope, name) {
      for (let current = scope; current; current = current.parent) {
        const binding = current.vars.get(name)
        if (binding)
          return binding
      }
      return null
    }

    function getVar(scope, name) {
      const binding = lookup(scope, name)
      if (binding) {
        if (binding.v === TDZ)
          throw new ReferenceError(`Cannot access '${name}' before initialization`)
        return binding.v
      }
      const global = realm.global
      if (name in global)
        return guard(global[name])
      throw new ReferenceError(`${name} is not defined`)
    }

    function setVar(scope, name, value) {
      const binding = lookup(scope, name)
      if (binding) {
        if (binding.v === TDZ)
          throw new ReferenceError(`Cannot access '${name}' before initialization`)
        if (binding.c)
          throw new TypeError('Assignment to constant variable.')
        binding.v = value
        return
      }
      const global = realm.global
      if (!(name in global) && scope.strict)
        throw new ReferenceError(`${name} is not defined`)
      if (!Reflect.set(global, name, value) && scope.strict)
        throw new TypeError(`Cannot assign to read only property '${name}' of object`)
    }

    function initLexical(scope, name, value, constant) {
      const binding = scope.vars.get(name)
      if (binding) {
        binding.v = value
        binding.c = constant
      }
      else {
        declare(scope, name, value, constant)
      }
    }

    function contextOf(scope) {
      for (let current = scope; current; current = current.parent) {
        if (current.ctx)
          return current.ctx
      }
      return null
    }

    function thisOf(scope) {
      const ctx = contextOf(scope)
      if (!ctx)
        return undefined
      if (!ctx.thisInit)
        throw new ReferenceError('Must call super constructor in derived class before accessing \'this\' or returning from derived constructor')
      return ctx.thisValue
    }

    function privateKey(scope, name) {
      for (let current = scope; current; current = current.parent) {
        if (current.priv && current.priv.has(name))
          return current.priv.get(name)
      }
      throw new SyntaxError(`Private field '#${name}' must be declared in an enclosing class`)
    }

    // ----- 成员 -----

    function toKey(value) {
      return typeof value === 'symbol' ? value : `${value}`
    }

    function memberKey(node, scope) {
      if (node.computed)
        return toKey(ev(node.property, scope))
      if (node.property.type === 'PrivateIdentifier')
        return privateKey(scope, node.property.name)
      return node.property.name
    }

    function getMember(object, key) {
      if (object === null || object === undefined)
        throw new TypeError(`Cannot read properties of ${object} (reading '${String(key)}')`)
      return guard(checkText(object[key]))
    }

    function setMember(object, key, value, scope) {
      if (object === null || object === undefined)
        throw new TypeError(`Cannot set properties of ${object} (setting '${String(key)}')`)
      if (typeof object !== 'object' && typeof object !== 'function') {
        if (scope.strict)
          throw new TypeError(`Cannot create property '${String(key)}' on ${typeof object}`)
        return
      }
      if (HTML_KEYS.has(key) && isRealNode(object))
        value = htmlArg(value, fragmentContext(key === 'outerHTML' ? parentOf(object) : object))
      if (!Reflect.set(object, key, value) && scope.strict)
        throw new TypeError(`Cannot assign to read only property '${String(key)}' of object`)
      checkText(value)
    }

    function superBase(scope) {
      const ctx = contextOf(scope)
      if (!ctx || !ctx.home)
        throw new SyntaxError('\'super\' keyword unexpected here')
      return { proto: Object.getPrototypeOf(ctx.home), receiver: thisOf(scope) }
    }

    function propertyKey(property, scope) {
      if (property.computed)
        return toKey(ev(property.key, scope))
      const key = property.key
      if (key.type === 'Identifier')
        return key.name
      if (key.type === 'PrivateIdentifier')
        return privateKey(scope, key.name)
      return `${key.value}`
    }

    // ----- 调用 -----

    function evArgs(nodes, scope) {
      const args = []
      for (const node of nodes) {
        if (node.type === 'SpreadElement') {
          for (const value of ev(node.argument, scope))
            args.push(guard(value))
        }
        else {
          args.push(ev(node, scope))
        }
      }
      return args
    }

    // 脚本自己的函数（解释执行）与原生函数分开：原生函数先拆开 call / apply 这类转发，再按输入大小检查
    const ownFunctions = new WeakSet()

    // checkNative 只能拦住经解释器发起的调用。原生函数被原生代码调用时（作为 map、forEach 的回调，bind 之后，
    // 装成 getter / setter，被 Reflect.apply 当回调转发……）解释器看不到。
    // 所以需要检查的原生函数不直接交给脚本：脚本拿到的是同一个函数的代理（每个函数一个，身份比较照常成立），
    // 代理被谁调用都走 call / constructValue。凡是值从原生代码流进脚本的地方（全局变量、读属性、原生调用的结果、
    // 迭代、脚本函数被原生代码调用时的参数）都经过 guard
    const guards = new WeakMap()
    const unguarded = new WeakMap()
    const guardHandler = Object.freeze({
      __proto__: null,
      apply(target, thisArg, args) {
        return call(target, thisArg, args)
      },
      construct(target, args, newTarget) {
        return constructValue(target, args, newTarget)
      },
    })

    function guard(value) {
      if (typeof value !== 'function' || !SENSITIVE.has(value))
        return value
      let proxy = guards.get(value)
      if (!proxy) {
        proxy = new Proxy(value, guardHandler)
        guards.set(value, proxy)
        unguarded.set(proxy, value)
      }
      return proxy
    }

    function guardList(list) {
      for (let index = 0; index < list.length; index++) {
        const value = list[index]
        if (typeof value === 'function' && SENSITIVE.has(value))
          list[index] = guard(value)
      }
      return list
    }

    function guardDescriptor(descriptor) {
      if (descriptor === null || typeof descriptor !== 'object')
        return
      for (const key of ['get', 'set', 'value']) {
        const value = descriptor[key]
        if (typeof value === 'function' && SENSITIVE.has(value))
          descriptor[key] = guard(value)
      }
    }

    // 原生调用的结果：反射方法返回的描述符、值列表里的函数也换成代理（这些都是刚创建的普通对象）
    function guardResult(fn, value) {
      if (typeof value === 'function')
        return guard(value)
      if (value === null || typeof value !== 'object')
        return value
      switch (REFLECTIVE.get(fn)) {
        case 'descriptor':
          guardDescriptor(value)
          break
        case 'descriptors':
          for (const key of Reflect.ownKeys(value))
            guardDescriptor(value[key])
          break
        case 'values':
          if (Array.isArray(value))
            guardList(value)
          break
        case 'entries':
          if (Array.isArray(value)) {
            for (const pair of value) {
              if (Array.isArray(pair))
                pair[1] = guard(pair[1])
            }
          }
          break
      }
      return value
    }

    function unguard(value) {
      const raw = typeof value === 'function' ? unguarded.get(value) : undefined
      return raw === undefined ? value : raw
    }

    function call(fn, thisArg, args, calleeNode) {
      if (typeof fn !== 'function')
        throw new TypeError(`${calleeNode ? describe(calleeNode) : '表达式'} is not a function`)
      fn = unguard(fn)
      if (ownFunctions.has(fn))
        return apply(fn, thisArg, args)
      if (fn === NATIVE.call)
        return call(thisArg, args[0], args.slice(1))
      if (fn === NATIVE.apply)
        return call(thisArg, args[0], listFrom(args[1], false))
      if (fn === NATIVE.reflectApply)
        return call(args[0], args[1], listFrom(args[2], true))
      if (fn === NATIVE.reflectConstruct)
        return constructValue(args[0], listFrom(args[1], true), args.length > 2 ? args[2] : args[0])
      if (hooks.call) {
        const hooked = hooks.call(fn, thisArg, args)
        if (hooked !== undefined)
          return hooked.value
      }
      const checked = checkNative(fn, thisArg, args, false)
      return guardResult(fn, produced(apply(fn, checked.thisArg, checked.args)))
    }

    function constructValue(Constructor, args, newTarget) {
      if (typeof Constructor !== 'function')
        throw new TypeError('Value is not a constructor')
      Constructor = unguard(Constructor)
      newTarget = unguard(newTarget)
      if (ownFunctions.has(Constructor))
        return construct(Constructor, args, newTarget)
      const checked = checkNative(Constructor, undefined, args, true)
      return guardResult(Constructor, produced(construct(Constructor, checked.args, newTarget)))
    }

    function listFrom(list, strict) {
      if (list === null || list === undefined) {
        if (strict)
          throw new TypeError('CreateListFromArrayLike called on non-object')
        return []
      }
      if (typeof list !== 'object' && typeof list !== 'function')
        throw new TypeError('CreateListFromArrayLike called on non-object')
      const length = Math.min(Number(list.length) || 0, 2 ** 32)
      if (length > MAX_ITEMS)
        throw new RangeError('回放限制：参数过多')
      const out = []
      for (let index = 0; index < length; index++)
        out.push(list[index])
      return out
    }

    // 原生函数会按 length 遍历数组与类数组：超出上限的直接拒绝；脚本定义的 length 访问器可能前后返回不同的值，也拒绝。
    // 返回长度，调用方再看所有参数加起来是否过大
    function checkSize(value) {
      if (value === null || (typeof value !== 'object' && typeof value !== 'function'))
        return 0
      if (Array.isArray(value)) {
        if (value.length > MAX_ITEMS)
          throw new RangeError('回放限制：数组过长')
        return value.length
      }
      if (ArrayBuffer.isView(value))
        return 0
      let object = value
      for (let depth = 0; object && depth < 64; depth++) {
        const descriptor = ownDescriptor(object, 'length')
        if (descriptor) {
          let length
          if ('value' in descriptor) {
            length = descriptor.value
          }
          else if (descriptor.get && !ownFunctions.has(descriptor.get)) {
            length = apply(descriptor.get, value, [])
          }
          else if (descriptor.get) {
            throw new RangeError('回放限制：不支持脚本定义的 length 访问器')
          }
          if (length !== null && (typeof length === 'object' || typeof length === 'function'))
            throw new RangeError('回放限制：length 必须是数字')
          if (Number(length) > MAX_ITEMS)
            throw new RangeError('回放限制：类数组过长')
          return Number(length) || 0
        }
        object = Object.getPrototypeOf(object)
      }
      return 0
    }

    // 需要数字的参数先由这里转换一次（可能调用脚本的 valueOf），原生函数拿到的就是定值
    function numberArg(value) {
      return Number(value)
    }

    function textOf(value) {
      return checkText(String(value))
    }

    // HTML 片段在哪种上下文里解析：svg、math 元素里按外部内容解析（自闭合的 <x/> 不增加嵌套），
    // foreignObject、desc、title 与 HTML 元素里按 HTML 解析；拿不准时按 HTML 估算（估得更深，更严）
    function fragmentContext(node) {
      if (!isRealNode(node) || apply(DOM.nodeType, node, []) !== 1)
        return ''
      const ns = apply(DOM.namespaceURI, node, [])
      const name = apply(DOM.localName, node, [])
      if (ns === SVG_NS)
        return name === 'foreignObject' || name === 'desc' || name === 'title' ? '' : 'svg'
      if (ns === MATH_NS)
        return /^(?:mi|mo|mn|ms|mtext|annotation-xml)$/.test(name) ? '' : 'math'
      return ''
    }

    function parentOf(node) {
      return isRealNode(node) ? apply(DOM.parentNode, node, []) : null
    }

    function sinkContext(fn, thisArg, args) {
      switch (HTML_SINK_NAMES.get(fn)) {
        case 'innerHTML':
        case 'setHTMLUnsafe':
          return fragmentContext(thisArg)
        case 'outerHTML':
          return fragmentContext(parentOf(thisArg))
        case 'insertAdjacentHTML': {
          const position = typeof args[0] === 'string' ? args[0].toLowerCase() : ''
          if (position === 'afterbegin' || position === 'beforeend')
            return fragmentContext(thisArg)
          if (position === 'beforebegin' || position === 'afterend')
            return fragmentContext(parentOf(thisArg))
          return ''
        }
        case 'createContextualFragment': {
          let node = null
          try {
            node = apply(DOM.rangeStart, thisArg, [])
          }
          catch {}
          if (isRealNode(node) && apply(DOM.nodeType, node, []) !== 1)
            node = parentOf(node)
          return fragmentContext(node)
        }
        case 'parseFromString':
          // 非 HTML 类型走 XML 解析器，自闭合标签照常生效
          return typeof args[1] === 'string' && args[1].trim().toLowerCase() !== 'text/html' ? 'svg' : ''
        default:
          return ''
      }
    }

    // 交给 HTML 解析的参数：对象先在这里转成字符串（脚本的 toString 只调用一次），再限制长度
    function htmlArg(value, context) {
      if (value === null || value === undefined)
        return value
      const text = typeof value === 'string' ? value : textOf(value)
      if (text.length > MAX_HTML)
        throw new RangeError(`回放限制：一次解析的 HTML 不能超过 ${MAX_HTML} 个字符`)
      const preview = window.PelicanPreview
      const check = preview ? preview.checkHtml(text, { context }) : { ok: false, reason: '预览脚本没有加载' }
      if (!check.ok)
        throw new RangeError(`回放限制：HTML 结构异常（${check.reason}）`)
      return text
    }

    // 节点往上数有几层
    function ancestorDepth(node) {
      let depth = 0
      for (let current = apply(DOM.parentNode, node, []); current; current = apply(DOM.parentNode, current, [])) {
        if (++depth > MAX_WALK)
          throw new RangeError('回放限制：文档嵌套过深')
      }
      return depth
    }

    // 子树里的元素数与最大深度（相对 root）；节点过多直接拒绝
    function measureTree(root) {
      let count = 0
      let depth = 0
      let deepest = 0
      let visited = 0
      let node = apply(DOM.firstChild, root, [])
      if (node)
        depth = 1
      while (node) {
        if (++visited > MAX_WALK)
          throw new RangeError('回放限制：文档节点过多')
        if (apply(DOM.nodeType, node, []) === 1) {
          if (++count > MAX_TREE_ELEMENTS)
            throw new RangeError('回放限制：文档元素过多')
          if (depth > deepest)
            deepest = depth
        }
        const child = apply(DOM.firstChild, node, [])
        if (child) {
          node = child
          depth++
          continue
        }
        while (node && node !== root) {
          const next = apply(DOM.nextSibling, node, [])
          if (next) {
            node = next
            break
          }
          node = apply(DOM.parentNode, node, [])
          depth--
        }
        if (node === root)
          break
      }
      return { count, depth: deepest }
    }

    function checkSelector(kind, thisArg, args) {
      const selector = textOf(args[0])
      if (selector.length > 1024)
        throw new RangeError('回放限制：选择器过长')
      const plain = selector
        .replace(/\\[\s\S]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'/g, '""')
        .replace(/\[[^\]]*\]/g, '[]')
      if (/:has\(/i.test(plain))
        throw new RangeError('回放不支持 :has() 选择器')
      if (/~(?!=)/.test(plain))
        throw new RangeError('回放不支持 ~ 组合符')
      const units = 1 + (plain.match(/[,(]/g) || []).length
      let cost
      if (kind === 'tree') {
        const shape = measureTree(thisArg)
        const depth = shape.depth + (apply(DOM.nodeType, thisArg, []) === 9 ? 0 : ancestorDepth(thisArg))
        cost = units * Math.max(1, shape.count) * Math.max(1, depth)
      }
      else {
        const depth = ancestorDepth(thisArg) + 1
        cost = kind === 'ancestors' ? units * depth * depth : units * depth
      }
      if (cost > DOM_COST)
        throw new RangeError('回放限制：文档过大或过深，这次选择器查询会很慢')
      return { thisArg, args: [selector, ...args.slice(1)] }
    }

    function limitSubject(text, risk) {
      const limit = REGEX_SUBJECT[Math.min(risk, REGEX_RISKY)]
      if (text.length > limit)
        throw new RangeError(`回放限制：这个正则最多只能匹配 ${limit} 个字符的文本，以免回溯卡住页面`)
    }

    function flatSize(array, depth) {
      let count = 0
      const walk = (items, level) => {
        for (let index = 0; index < items.length; index++) {
          const item = items[index]
          if (level > 0 && Array.isArray(item))
            walk(item, level - 1)
          else
            count++
          if (count > MAX_ITEMS)
            throw new RangeError('回放限制：展开后的数组过长')
        }
      }
      walk(array, depth)
    }

    function checkNative(fn, thisArg, args, isNew) {
      // 页面 CSP 本就禁止动态执行代码，这里再拦一道
      if (fn === NATIVE.Function)
        throw new EvalError('回放不支持动态执行代码')
      if (args.length > 65536)
        throw new RangeError('回放限制：参数过多')
      const thisSize = checkSize(thisArg)
      let total = thisSize
      for (const value of args)
        total += checkSize(value)
      if (total > MAX_ITEMS * 2)
        throw new RangeError('回放限制：参数里的数组过长')
      const htmlIndex = HTML_SINKS.get(fn)
      if (htmlIndex !== undefined) {
        const context = sinkContext(fn, thisArg, args)
        return { thisArg, args: args.map((value, index) => (htmlIndex < 0 || index === htmlIndex ? htmlArg(value, context) : value)) }
      }
      if (fn === NATIVE.reflectSet && HTML_KEYS.has(args[1]))
        return { thisArg, args: [args[0], args[1], htmlArg(args[2], fragmentContext(args[1] === 'outerHTML' ? parentOf(args[0]) : args[0])), ...args.slice(3)] }
      if (fn === NATIVE.assign) {
        for (const source of args.slice(1)) {
          if (source !== null && (typeof source === 'object' || typeof source === 'function') && Reflect.ownKeys(source).some(key => HTML_KEYS.has(key)))
            throw new RangeError('回放不支持用 Object.assign 设置 innerHTML / outerHTML')
        }
        return { thisArg, args }
      }
      if (fn === NATIVE.repeat) {
        if (thisArg === null || thisArg === undefined)
          return { thisArg, args }
        const text = textOf(thisArg)
        const count = numberArg(args[0])
        if (text.length * count > MAX_STRING)
          throw new RangeError('回放限制：字符串过长')
        return { thisArg: text, args: [count] }
      }
      if (fn === NATIVE.padStart || fn === NATIVE.padEnd) {
        const target = numberArg(args[0])
        if (target > MAX_STRING)
          throw new RangeError('回放限制：字符串过长')
        return { thisArg, args: [target, ...args.slice(1)] }
      }
      if (fn === NATIVE.Array && args.length === 1 && typeof args[0] === 'number' && args[0] > MAX_ITEMS)
        throw new RangeError('回放限制：数组过长')
      if (fn === NATIVE.flat && Array.isArray(thisArg)) {
        const depth = args[0] === undefined ? 1 : numberArg(args[0])
        flatSize(thisArg, depth)
        return { thisArg, args: [depth] }
      }
      if (isNew && (fn === NATIVE.ArrayBuffer || TYPED_ARRAYS.has(fn))) {
        const first = args[0]
        if (first === null || (typeof first !== 'object' && typeof first !== 'function')) {
          const count = numberArg(first)
          if (count * (fn.BYTES_PER_ELEMENT || 1) > MAX_BYTES)
            throw new RangeError('回放限制：缓冲区过大')
          args = [count, ...args.slice(1)]
        }
        if (fn === NATIVE.ArrayBuffer && args[1] !== undefined)
          throw new RangeError('回放不支持可变长缓冲区')
        return { thisArg, args }
      }
      if (NATIVE.buffer.has(fn) && args[0] !== undefined) {
        const length = numberArg(args[0])
        if (length > MAX_BYTES)
          throw new RangeError('回放限制：缓冲区过大')
        return { thisArg, args: [length] }
      }
      if (fn === NATIVE.BigInt) {
        const value = args[0]
        if (value !== null && (typeof value === 'object' || typeof value === 'function'))
          throw new TypeError('回放只支持把数字或字符串转换成 BigInt')
        if (typeof value === 'string' && value.length > 10000)
          throw new RangeError('回放限制：BigInt 过大')
        return { thisArg, args }
      }
      if (NATIVE.bigBits.has(fn)) {
        const bits = numberArg(args[0])
        if (bits > 65536)
          throw new RangeError('回放限制：BigInt 过大')
        return { thisArg, args: [bits, ...args.slice(1)] }
      }
      if ((fn === NATIVE.cloneNode && args[0]) || (fn === NATIVE.importNode && args[1])) {
        // 深拷贝的代价约为「元素数 × 深度」（2 万层的链 Firefox 要近 2 秒）
        const shape = measureTree(fn === NATIVE.cloneNode ? thisArg : args[0])
        if (shape.count > MAX_CLONE || shape.count * Math.max(1, shape.depth) > DOM_COST)
          throw new RangeError('回放限制：复制的节点过多')
        return { thisArg, args }
      }
      if (NATIVE.rangeCopy.has(fn))
        throw new RangeError('回放不支持复制或提取 Range 的内容')
      const selectorKind = SELECTORS.get(fn)
      if (selectorKind)
        return checkSelector(selectorKind, thisArg, args)
      if (NATIVE.classLookups.has(fn)) {
        const names = textOf(args[0])
        if (names.length > 1000)
          throw new RangeError('回放限制：类名过长')
        return { thisArg, args: [names] }
      }
      if (NATIVE.tokens.has(fn)) {
        if (args.length > 64 || apply(NATIVE.tokenValue, thisArg, []).length > 10000)
          throw new RangeError('回放限制：class 列表过长')
        return { thisArg, args }
      }
      // 不带比较函数的排序由原生代码一次排完：100 万项 Chrome 要 1.7 秒
      if (NATIVE.sorts.has(fn) && args[0] === undefined && thisSize > 65536)
        throw new RangeError('回放限制：不带比较函数的排序最多 65536 项')
      if (NATIVE.typedSorts.has(fn) && ArrayBuffer.isView(thisArg) && thisArg.length > 262144)
        throw new RangeError('回放限制：类型化数组排序最多 262144 项')
      if (STRING_SEARCH.has(fn) && thisArg !== null && thisArg !== undefined && !isRegExp(args[0])) {
        const text = textOf(thisArg)
        const pattern = textOf(args[0])
        if (text.length * pattern.length > SEARCH_COST)
          throw new RangeError('回放限制：在长文本里查找过长的字符串')
        return { thisArg: text, args: [pattern, ...args.slice(1)] }
      }
      const kind = STRING_REGEX.get(fn)
      if (kind) {
        if (thisArg === null || thisArg === undefined)
          return { thisArg, args }
        const text = textOf(thisArg)
        const pattern = args[0]
        if (isRegExp(pattern))
          limitSubject(text, regExpRisk(pattern))
        else if (pattern !== null && (typeof pattern === 'object' || typeof pattern === 'function'))
          limitSubject(text, REGEX_RISKY)
        else if (kind === 'compile' && pattern !== undefined)
          limitSubject(text, regexRisk(String(pattern)))
        else if (kind === 'literal' && pattern !== undefined && text.length * String(pattern).length > SEARCH_COST)
          throw new RangeError('回放限制：在长文本里查找过长的字符串')
        return { thisArg: text, args }
      }
      if (REGEX_METHODS.has(fn)) {
        if (!args.length)
          return { thisArg, args }
        const text = textOf(args[0])
        limitSubject(text, isRegExp(thisArg) ? regExpRisk(thisArg) : REGEX_RISKY)
        return { thisArg, args: [text, ...args.slice(1)] }
      }
      return { thisArg, args }
    }

    // 原生调用返回后：记下产出的数据量，立即检查时限
    function produced(value) {
      if (typeof value === 'string') {
        if (value.length > MAX_STRING)
          throw new RangeError('回放限制：字符串过长')
        realm.produced += value.length
      }
      else if (Array.isArray(value)) {
        realm.produced += value.length
      }
      if (realm.produced > MAX_PRODUCED)
        kill('脚本产生的数据量超出上限')
      checkTime()
      return value
    }

    // ----- 表达式 -----

    function literal(node) {
      if (node.regex)
        return new RegExp(node.regex.pattern, node.regex.flags)
      if (node.bigint !== undefined) {
        // 十进制转 BigInt 在 Firefox 里是平方级（10 万位要近 2 秒）
        if (node.bigint.length > MAX_BIGINT_DIGITS)
          throw new RangeError('回放限制：BigInt 过大')
        return BigInt(node.bigint)
      }
      return node.value
    }

    function binary(operator, left, right) {
      switch (operator) {
        case '+': {
          const value = left + right
          return typeof value === 'string' ? checkText(value) : value
        }
        case '-': return left - right
        case '*':
          if (typeof left === 'bigint' && typeof right === 'bigint')
            checkBig(left, right, 0)
          return left * right
        case '/': return left / right
        case '%': return left % right
        case '**':
          if (typeof left === 'bigint' && typeof right === 'bigint')
            checkPow(left, right)
          return left ** right
        case '==': return left == right // eslint-disable-line eqeqeq
        case '!=': return left != right // eslint-disable-line eqeqeq
        case '===': return left === right
        case '!==': return left !== right
        case '<': return left < right
        case '>': return left > right
        case '<=': return left <= right
        case '>=': return left >= right
        case '<<':
          if (typeof left === 'bigint' && typeof right === 'bigint')
            checkBig(left, right, 65536)
          return left << right
        case '>>':
          if (typeof left === 'bigint' && typeof right === 'bigint')
            checkBig(left, -right, 65536)
          return left >> right
        case '>>>': return left >>> right
        case '&': return left & right
        case '|': return left | right
        case '^': return left ^ right
        case 'in':
          if (right === null || (typeof right !== 'object' && typeof right !== 'function'))
            throw new TypeError('Cannot use \'in\' operator to search for a key in a non-object')
          return left in right
        case 'instanceof':
          return left instanceof right
      }
      throw new SyntaxError(`回放暂不支持运算符 ${operator}`)
    }

    // BigInt 乘法、乘方、左移会让位数成倍增长，单次运算就可能算很久：操作数限制在 65536 位内，乘方的指数不超过 4096
    function checkBig(left, right, shiftLimit) {
      const big = value => value > BIG_LIMIT || value < -BIG_LIMIT
      if (big(left) || (shiftLimit ? right > NATIVE.BigInt(shiftLimit) : big(right)))
        throw new RangeError('回放限制：BigInt 过大')
      if (shiftLimit === 4096 && (left > NATIVE.BigInt(2) ** NATIVE.BigInt(64) || left < -(NATIVE.BigInt(2) ** NATIVE.BigInt(64))))
        throw new RangeError('回放限制：BigInt 过大')
    }

    // 乘方结果的位数约为「底数位数 × 指数」，限制在 65536 位以内
    function checkPow(left, right) {
      const magnitude = left < 0 ? -left : left
      if (magnitude <= NATIVE.BigInt(1) || right < NATIVE.BigInt(0))
        return
      if (right > NATIVE.BigInt(65536) || magnitude > BIG_LIMIT || magnitude.toString(16).length * 4 * Number(right) > 65536)
        throw new RangeError('回放限制：BigInt 过大')
    }

    function named(node, scope, name) {
      if ((node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') && !node.id)
        return makeFunction(node, scope, { name })
      if (node.type === 'ClassExpression' && !node.id)
        return evalClass(node, scope, name)
      return ev(node, scope)
    }

    function templateObject(node) {
      let strings = templateCache.get(node)
      if (!strings) {
        strings = node.quasi.quasis.map(quasi => quasi.value.cooked)
        Object.defineProperty(strings, 'raw', { value: Object.freeze(node.quasi.quasis.map(quasi => quasi.value.raw)) })
        Object.freeze(strings)
        templateCache.set(node, strings)
      }
      return strings
    }
    const templateCache = new WeakMap()

    function ev(node, scope) {
      step()
      switch (node.type) {
        case 'Identifier':
          if (node.name === 'undefined' && !lookup(scope, 'undefined'))
            return undefined
          return getVar(scope, node.name)
        case 'Literal':
          return literal(node)
        case 'ThisExpression':
          return thisOf(scope)
        case 'TemplateLiteral': {
          let text = node.quasis[0].value.cooked
          for (let index = 0; index < node.expressions.length; index++)
            text = checkText(text + `${ev(node.expressions[index], scope)}${node.quasis[index + 1].value.cooked}`)
          return text
        }
        case 'ArrayExpression': {
          const out = []
          for (const element of node.elements) {
            if (element === null) {
              out.length++
            }
            else if (element.type === 'SpreadElement') {
              for (const value of ev(element.argument, scope))
                out.push(guard(value))
            }
            else {
              out.push(ev(element, scope))
            }
          }
          return out
        }
        case 'ObjectExpression':
          return evalObject(node, scope)
        case 'FunctionExpression':
        case 'ArrowFunctionExpression':
          return makeFunction(node, scope, {})
        case 'ClassExpression':
          return evalClass(node, scope, node.id ? node.id.name : '')
        case 'UnaryExpression': {
          const operator = node.operator
          if (operator === 'typeof' && node.argument.type === 'Identifier') {
            const name = node.argument.name
            if (!lookup(scope, name) && !(name in realm.global))
              return 'undefined'
          }
          if (operator === 'delete')
            return deleteTarget(node.argument, scope)
          const value = ev(node.argument, scope)
          switch (operator) {
            case '-': return -value
            case '+': return +value
            case '!': return !value
            case '~': return ~value
            case 'typeof': return typeof value
            case 'void': return undefined
          }
          throw new SyntaxError(`回放暂不支持运算符 ${operator}`)
        }
        case 'UpdateExpression': {
          const target = node.argument
          const increment = node.operator === '++'
          if (target.type === 'Identifier') {
            const old = getVar(scope, target.name)
            const number = typeof old === 'bigint' ? old : +old
            const next = typeof number === 'bigint' ? (increment ? number + 1n : number - 1n) : (increment ? number + 1 : number - 1)
            setVar(scope, target.name, next)
            return node.prefix ? next : number
          }
          const object = target.object.type === 'Super' ? superBase(scope).receiver : ev(target.object, scope)
          const key = memberKey(target, scope)
          const old = getMember(object, key)
          const number = typeof old === 'bigint' ? old : +old
          const next = typeof number === 'bigint' ? (increment ? number + 1n : number - 1n) : (increment ? number + 1 : number - 1)
          setMember(object, key, next, scope)
          return node.prefix ? next : number
        }
        case 'BinaryExpression':
          if (node.left.type === 'PrivateIdentifier') {
            const right = ev(node.right, scope)
            return binary('in', privateKey(scope, node.left.name), right)
          }
          return binary(node.operator, ev(node.left, scope), ev(node.right, scope))
        case 'LogicalExpression': {
          const left = ev(node.left, scope)
          switch (node.operator) {
            case '&&': return left ? ev(node.right, scope) : left
            case '||': return left ? left : ev(node.right, scope)
            default: return left === null || left === undefined ? ev(node.right, scope) : left
          }
        }
        case 'ConditionalExpression':
          return ev(node.test, scope) ? ev(node.consequent, scope) : ev(node.alternate, scope)
        case 'SequenceExpression': {
          let value
          for (const expression of node.expressions)
            value = ev(expression, scope)
          return value
        }
        case 'AssignmentExpression':
          return evalAssignment(node, scope)
        case 'MemberExpression': {
          if (node.object.type === 'Super') {
            const { proto, receiver } = superBase(scope)
            return guard(Reflect.get(proto, memberKey(node, scope), receiver))
          }
          const object = ev(node.object, scope)
          if (object === SHORT)
            return SHORT
          if (node.optional && (object === null || object === undefined))
            return SHORT
          return getMember(object, memberKey(node, scope))
        }
        case 'ChainExpression': {
          const value = ev(node.expression, scope)
          return value === SHORT ? undefined : value
        }
        case 'CallExpression':
          return evalCall(node, scope)
        case 'NewExpression': {
          const Constructor = ev(node.callee, scope)
          const args = evArgs(node.arguments, scope)
          if (typeof Constructor !== 'function')
            throw new TypeError(`${describe(node.callee)} is not a constructor`)
          return constructValue(Constructor, args, Constructor)
        }
        case 'TaggedTemplateExpression': {
          let fn
          let thisArg
          if (node.tag.type === 'MemberExpression' && node.tag.object.type !== 'Super') {
            thisArg = ev(node.tag.object, scope)
            fn = getMember(thisArg, memberKey(node.tag, scope))
          }
          else {
            fn = ev(node.tag, scope)
          }
          const args = [templateObject(node)]
          for (const expression of node.quasi.expressions)
            args.push(ev(expression, scope))
          return call(fn, thisArg, args, node.tag)
        }
        case 'MetaProperty':
          if (node.meta.name === 'new') {
            const ctx = contextOf(scope)
            return ctx ? ctx.newTarget : undefined
          }
          throw new SyntaxError('回放不支持 import.meta')
        case 'ParenthesizedExpression':
          return ev(node.expression, scope)
        case 'AwaitExpression':
        case 'YieldExpression':
          throw new SyntaxError('回放暂不支持 await 与 yield')
        case 'ImportExpression':
          throw new SyntaxError('回放不支持 import()')
      }
      throw new SyntaxError(`回放暂不支持 ${node.type}`)
    }

    function evalCall(node, scope) {
      const callee = node.callee
      let fn
      let thisArg
      if (callee.type === 'Super')
        return superCall(node, scope)
      if (callee.type === 'MemberExpression') {
        if (callee.object.type === 'Super') {
          const { proto, receiver } = superBase(scope)
          thisArg = receiver
          fn = guard(Reflect.get(proto, memberKey(callee, scope), receiver))
        }
        else {
          thisArg = ev(callee.object, scope)
          if (thisArg === SHORT)
            return SHORT
          if (callee.optional && (thisArg === null || thisArg === undefined))
            return SHORT
          fn = getMember(thisArg, memberKey(callee, scope))
        }
      }
      else {
        fn = ev(callee, scope)
        if (fn === SHORT)
          return SHORT
      }
      if (node.optional && (fn === null || fn === undefined))
        return SHORT
      return call(fn, thisArg, evArgs(node.arguments, scope), callee)
    }

    function deleteTarget(target, scope) {
      if (target.type === 'ChainExpression')
        target = target.expression
      if (target.type !== 'MemberExpression') {
        ev(target, scope)
        return true
      }
      const object = ev(target.object, scope)
      if (object === SHORT || ((object === null || object === undefined) && target.optional))
        return true
      const key = memberKey(target, scope)
      if (object === null || object === undefined)
        throw new TypeError(`Cannot convert undefined or null to object`)
      if (typeof object !== 'object' && typeof object !== 'function')
        return true
      const ok = Reflect.deleteProperty(object, key)
      if (!ok && scope.strict)
        throw new TypeError(`Cannot delete property '${String(key)}'`)
      return ok
    }

    function evalAssignment(node, scope) {
      const operator = node.operator
      const left = node.left
      if (operator === '=') {
        if (left.type === 'Identifier') {
          const value = named(node.right, scope, left.name)
          setVar(scope, left.name, value)
          return value
        }
        if (left.type === 'MemberExpression') {
          if (left.object.type === 'Super') {
            const { receiver } = superBase(scope)
            const key = memberKey(left, scope)
            const value = ev(node.right, scope)
            setMember(receiver, key, value, scope)
            return value
          }
          const object = ev(left.object, scope)
          const key = memberKey(left, scope)
          const value = ev(node.right, scope)
          setMember(object, key, value, scope)
          return value
        }
        const value = ev(node.right, scope)
        bindPattern(left, value, scope, null)
        return value
      }
      const logical = operator === '&&=' || operator === '||=' || operator === '??='
      const shortCircuit = current => operator === '&&=' ? !current : operator === '||=' ? !!current : current !== null && current !== undefined
      if (left.type === 'Identifier') {
        const current = getVar(scope, left.name)
        if (logical) {
          if (shortCircuit(current))
            return current
          const value = named(node.right, scope, left.name)
          setVar(scope, left.name, value)
          return value
        }
        const value = binary(operator.slice(0, -1), current, ev(node.right, scope))
        setVar(scope, left.name, value)
        return value
      }
      const object = left.object.type === 'Super' ? superBase(scope).receiver : ev(left.object, scope)
      const key = memberKey(left, scope)
      const current = getMember(object, key)
      if (logical) {
        if (shortCircuit(current))
          return current
        const value = ev(node.right, scope)
        setMember(object, key, value, scope)
        return value
      }
      const value = binary(operator.slice(0, -1), current, ev(node.right, scope))
      setMember(object, key, value, scope)
      return value
    }

    function copyDataProperties(target, source, excluded) {
      if (source === null || source === undefined)
        return
      const from = Object(source)
      for (const key of Reflect.ownKeys(from)) {
        if (excluded && excluded.includes(key))
          continue
        const descriptor = ownDescriptor(from, key)
        if (descriptor && descriptor.enumerable)
          Object.defineProperty(target, key, { value: from[key], writable: true, enumerable: true, configurable: true })
      }
    }

    function evalObject(node, scope) {
      const object = {}
      for (const property of node.properties) {
        if (property.type === 'SpreadElement') {
          copyDataProperties(object, ev(property.argument, scope))
          continue
        }
        const key = propertyKey(property, scope)
        if (property.kind === 'get' || property.kind === 'set') {
          const fn = makeFunction(property.value, scope, { home: object, method: true, name: key, prefix: property.kind })
          const existing = ownDescriptor(object, key)
          const descriptor = { enumerable: true, configurable: true }
          if (property.kind === 'get') {
            descriptor.get = fn
            if (existing && existing.set)
              descriptor.set = existing.set
          }
          else {
            descriptor.set = fn
            if (existing && existing.get)
              descriptor.get = existing.get
          }
          Object.defineProperty(object, key, descriptor)
          continue
        }
        if (key === '__proto__' && !property.computed && !property.shorthand && !property.method) {
          const proto = ev(property.value, scope)
          if (proto === null || typeof proto === 'object' || typeof proto === 'function')
            Object.setPrototypeOf(object, proto)
          continue
        }
        const value = property.method
          ? makeFunction(property.value, scope, { home: object, method: true, name: key })
          : named(property.value, scope, key)
        Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true })
      }
      return object
    }

    // ----- 解构 -----

    // kind：'var' / 'let' / 'const' 声明，'param' 形参，null 普通赋值
    function bindName(name, value, scope, kind) {
      if (kind === 'let' || kind === 'const')
        initLexical(scope, name, value, kind === 'const')
      else if (kind === 'param')
        declare(scope, name, value, false)
      else
        setVar(scope, name, value)
    }

    function bindPattern(pattern, value, scope, kind) {
      step()
      switch (pattern.type) {
        case 'Identifier':
          bindName(pattern.name, value, scope, kind)
          return
        case 'MemberExpression': {
          const object = ev(pattern.object, scope)
          setMember(object, memberKey(pattern, scope), value, scope)
          return
        }
        case 'AssignmentPattern':
          if (value === undefined)
            value = pattern.left.type === 'Identifier' ? named(pattern.right, scope, pattern.left.name) : ev(pattern.right, scope)
          bindPattern(pattern.left, value, scope, kind)
          return
        case 'ArrayPattern': {
          if (value === null || value === undefined)
            throw new TypeError(`${value} is not iterable`)
          const iterator = value[Symbol.iterator]()
          let done = false
          const next = () => {
            if (done)
              return undefined
            const result = iterator.next()
            if (result.done) {
              done = true
              return undefined
            }
            return guard(result.value)
          }
          for (const element of pattern.elements) {
            if (element === null) {
              next()
            }
            else if (element.type === 'RestElement') {
              const rest = []
              while (!done) {
                const item = next()
                if (!done)
                  rest.push(item)
              }
              bindPattern(element.argument, rest, scope, kind)
            }
            else {
              bindPattern(element, next(), scope, kind)
            }
          }
          if (!done && typeof iterator.return === 'function')
            iterator.return()
          return
        }
        case 'ObjectPattern': {
          if (value === null || value === undefined)
            throw new TypeError(`Cannot destructure '${value}' as it is ${value}.`)
          const used = []
          for (const property of pattern.properties) {
            if (property.type === 'RestElement') {
              const rest = {}
              copyDataProperties(rest, value, used)
              bindPattern(property.argument, rest, scope, kind)
            }
            else {
              const key = propertyKey(property, scope)
              used.push(key)
              bindPattern(property.value, getMember(value, key), scope, kind)
            }
          }
          return
        }
      }
      throw new SyntaxError(`回放暂不支持 ${pattern.type}`)
    }

    // ----- 函数 -----

    function paramCount(params) {
      let count = 0
      for (const param of params) {
        if (param.type === 'AssignmentPattern' || param.type === 'RestElement')
          break
        count++
      }
      return count
    }

    function functionName(name, prefix) {
      const base = typeof name === 'symbol' ? (name.description ? `[${name.description}]` : '') : String(name || '')
      return prefix ? `${prefix} ${base}` : base
    }

    function makeFunction(node, scope, options) {
      const isArrow = node.type === 'ArrowFunctionExpression'
      const strict = scope.strict || (node.body.type === 'BlockStatement' && hasUseStrict(node.body.body))
      const record = {
        node,
        scope,
        strict,
        isArrow,
        home: options.home || null,
        fn: null,
        selfName: node.type === 'FunctionExpression' && node.id ? node.id.name : null,
      }
      const fn = isArrow
        ? (...args) => invoke(record, undefined, args, undefined)
        : function (...args) {
          return invoke(record, this, args, new.target)
        }
      record.fn = fn
      ownFunctions.add(fn)
      const name = options.name !== undefined ? options.name : node.id ? node.id.name : ''
      Object.defineProperty(fn, 'name', { value: functionName(name, options.prefix), configurable: true })
      Object.defineProperty(fn, 'length', { value: paramCount(node.params), configurable: true })
      return fn
    }

    function bindParams(params, args, scope) {
      for (let index = 0; index < params.length; index++) {
        const param = params[index]
        if (param.type === 'RestElement') {
          bindPattern(param.argument, args.slice(index), scope, 'param')
          return
        }
        bindPattern(param, args[index], scope, 'param')
      }
    }

    function hoist(statements, scope, functionScope) {
      const info = blockInfo(statements)
      for (const name of info.lexical) {
        if (!scope.vars.has(name))
          declare(scope, name, TDZ, false)
      }
      if (functionScope) {
        for (const name of functionVars(statements)) {
          if (!scope.vars.has(name))
            declare(scope, name, undefined, false)
        }
      }
      for (const declaration of info.functions)
        declare(scope, declaration.id.name, makeFunction(declaration, scope, {}), false)
    }

    function invoke(record, thisArg, args, newTarget) {
      if (realm.finished)
        return undefined
      const node = record.node
      if (node.async || node.generator)
        throw new SyntaxError('回放暂不支持 async 函数与生成器')
      checkTime()
      enter()
      scriptDepth++
      // 可能是原生代码在调用（回调、getter），参数与 this 里的原生函数同样换成代理
      thisArg = guard(thisArg)
      guardList(args)
      try {
        let outer = record.scope
        if (record.selfName) {
          outer = new Scope(outer)
          declare(outer, record.selfName, record.fn, false)
        }
        const scope = new Scope(outer)
        scope.strict = record.strict
        if (!record.isArrow) {
          let thisValue = thisArg
          if (!record.strict && (thisValue === null || thisValue === undefined))
            thisValue = realm.global
          scope.ctx = { thisValue, thisInit: true, newTarget, home: record.home, fn: record.fn, derived: false, fields: null }
          declare(scope, 'arguments', args.slice(), false)
        }
        bindParams(node.params, args, scope)
        if (node.expression)
          return ev(node.body, scope)
        hoist(node.body.body, scope, true)
        const completion = run(node.body.body, scope)
        return completion && completion.t === RETURN ? completion.v : undefined
      }
      finally {
        realm.depth--
        scriptDepth--
      }
    }

    // ----- 类 -----

    function initFields(fields, object) {
      for (const field of fields) {
        let value
        if (field.value) {
          const scope = new Scope(field.scope)
          scope.strict = true
          scope.ctx = { thisValue: object, thisInit: true, newTarget: undefined, home: field.home, fn: null, derived: false, fields: null }
          value = named(field.value, scope, typeof field.key === 'symbol' ? '' : field.key)
        }
        Object.defineProperty(object, field.key, { value, writable: true, enumerable: true, configurable: true })
      }
    }

    function constructClass(classRecord, thisArg, args, newTarget) {
      if (realm.finished)
        return undefined
      guardList(args)
      enter()
      try {
        const { ctor, derived, fields, proto, C } = classRecord
        const scope = new Scope(classRecord.scope)
        scope.strict = true
        const ctx = { thisValue: derived ? undefined : thisArg, thisInit: !derived, newTarget, home: proto, fn: C, derived, fields }
        scope.ctx = ctx
        if (!derived)
          initFields(fields, thisArg)
        if (!ctor) {
          if (derived) {
            const object = constructValue(Object.getPrototypeOf(C), args, newTarget)
            initFields(fields, object)
            return object
          }
          return undefined
        }
        declare(scope, 'arguments', args.slice(), false)
        bindParams(ctor.params, args, scope)
        hoist(ctor.body.body, scope, true)
        const completion = run(ctor.body.body, scope)
        const result = completion && completion.t === RETURN ? completion.v : undefined
        if (result !== null && (typeof result === 'object' || typeof result === 'function'))
          return result
        if (derived) {
          if (!ctx.thisInit)
            throw new ReferenceError('Must call super constructor in derived class before accessing \'this\' or returning from derived constructor')
          return ctx.thisValue
        }
        return undefined
      }
      finally {
        realm.depth--
      }
    }

    function superCall(node, scope) {
      const ctx = contextOf(scope)
      if (!ctx || !ctx.derived)
        throw new SyntaxError('\'super\' keyword unexpected here')
      const args = evArgs(node.arguments, scope)
      if (ctx.thisInit)
        throw new ReferenceError('Super constructor may only be called once')
      const parent = Object.getPrototypeOf(ctx.fn)
      if (typeof parent !== 'function')
        throw new TypeError('Super constructor is not a constructor')
      const object = constructValue(parent, args, ctx.newTarget)
      ctx.thisValue = object
      ctx.thisInit = true
      initFields(ctx.fields, object)
      return undefined
    }

    function evalClass(node, scope, name) {
      const superClass = node.superClass ? ev(node.superClass, scope) : null
      if (node.superClass && superClass !== null && typeof superClass !== 'function')
        throw new TypeError('Class extends value is not a constructor or null')
      const classScope = new Scope(scope)
      classScope.strict = true
      if (node.id)
        declare(classScope, node.id.name, TDZ, true)
      const priv = new Map()
      for (const element of node.body.body) {
        if (element.key && element.key.type === 'PrivateIdentifier' && !priv.has(element.key.name))
          priv.set(element.key.name, Symbol(`#${element.key.name}`))
      }
      classScope.priv = priv
      const ctorDefinition = node.body.body.find(element => element.type === 'MethodDefinition' && element.kind === 'constructor')
      const fields = []
      const derived = !!node.superClass
      const protoParent = !node.superClass ? Object.prototype : superClass === null ? null : superClass.prototype
      if (protoParent !== null && typeof protoParent !== 'object' && typeof protoParent !== 'function')
        throw new TypeError('Class extends value does not have valid prototype property')
      const proto = Object.create(protoParent)
      const classRecord = { ctor: ctorDefinition ? ctorDefinition.value : null, derived: derived && superClass !== null, fields, proto, C: null, scope: classScope }
      const C = function (...args) {
        if (new.target === undefined)
          throw new TypeError(`Class constructor ${name || ''} cannot be invoked without 'new'`)
        return constructClass(classRecord, this, args, new.target)
      }
      classRecord.C = C
      ownFunctions.add(C)
      Object.defineProperty(C, 'name', { value: functionName(name), configurable: true })
      Object.defineProperty(C, 'length', { value: ctorDefinition ? paramCount(ctorDefinition.value.params) : 0, configurable: true })
      Object.defineProperty(C, 'prototype', { value: proto, writable: false })
      Object.defineProperty(proto, 'constructor', { value: C, writable: true, configurable: true })
      if (superClass)
        Object.setPrototypeOf(C, superClass)
      const statics = []
      for (const element of node.body.body) {
        if (element.type === 'MethodDefinition') {
          if (element.kind === 'constructor')
            continue
          const target = element.static ? C : proto
          const key = propertyKey(element, classScope)
          const fn = makeFunction(element.value, classScope, { home: target, method: true, name: key, prefix: element.kind === 'get' || element.kind === 'set' ? element.kind : undefined })
          if (element.kind === 'get' || element.kind === 'set') {
            const existing = ownDescriptor(target, key)
            const descriptor = { enumerable: false, configurable: true }
            descriptor.get = element.kind === 'get' ? fn : existing && existing.get
            descriptor.set = element.kind === 'set' ? fn : existing && existing.set
            Object.defineProperty(target, key, descriptor)
          }
          else {
            Object.defineProperty(target, key, { value: fn, writable: true, enumerable: false, configurable: true })
          }
        }
        else if (element.type === 'PropertyDefinition') {
          const key = propertyKey(element, classScope)
          const field = { key, value: element.value, scope: classScope, home: element.static ? C : proto }
          if (element.static)
            statics.push(field)
          else
            fields.push(field)
        }
        else if (element.type === 'StaticBlock') {
          statics.push({ block: element })
        }
      }
      if (node.id)
        initLexical(classScope, node.id.name, C, true)
      for (const item of statics) {
        if (item.block) {
          const blockScope = new Scope(classScope)
          blockScope.strict = true
          blockScope.ctx = { thisValue: C, thisInit: true, newTarget: undefined, home: C, fn: null, derived: false, fields: null }
          hoist(item.block.body, blockScope, true)
          run(item.block.body, blockScope)
        }
        else {
          initFields([item], C)
        }
      }
      return C
    }

    // ----- 语句 -----

    function run(statements, scope) {
      for (const statement of statements) {
        const completion = exec(statement, scope)
        if (completion)
          return completion
      }
      return undefined
    }

    function blockScope(statements, scope) {
      const info = blockInfo(statements)
      if (!info.lexical.length && !info.functions.length)
        return scope
      const inner = new Scope(scope)
      hoist(statements, inner, false)
      return inner
    }

    function declareVariables(node, scope) {
      for (const declaration of node.declarations) {
        if (node.kind === 'var') {
          if (!declaration.init)
            continue
          const value = declaration.id.type === 'Identifier' ? named(declaration.init, scope, declaration.id.name) : ev(declaration.init, scope)
          bindPattern(declaration.id, value, scope, 'var')
        }
        else {
          const value = declaration.init
            ? declaration.id.type === 'Identifier' ? named(declaration.init, scope, declaration.id.name) : ev(declaration.init, scope)
            : undefined
          bindPattern(declaration.id, value, scope, node.kind)
        }
      }
    }

    // 循环体的完成值：返回 'break' / 'continue' 交给循环处理，其余原样向外传
    function loopControl(completion, labels) {
      if (completion.t === BREAK && (!completion.l || labels.includes(completion.l)))
        return 'break'
      if (completion.t === CONTINUE && (!completion.l || labels.includes(completion.l)))
        return 'continue'
      return completion
    }

    function forLeft(left, value, scope) {
      if (left.type === 'VariableDeclaration') {
        const id = left.declarations[0].id
        if (left.kind === 'var') {
          bindPattern(id, value, scope, 'var')
          return scope
        }
        const inner = new Scope(scope)
        for (const name of patternNames(id, []))
          declare(inner, name, TDZ, false)
        bindPattern(id, value, inner, left.kind)
        return inner
      }
      bindPattern(left, value, scope, null)
      return scope
    }

    function copyScope(source, names) {
      const copy = new Scope(source.parent)
      copy.strict = source.strict
      for (const name of names) {
        const binding = source.vars.get(name)
        copy.vars.set(name, { v: binding.v, c: binding.c })
      }
      return copy
    }

    function execLoop(node, scope, labels) {
      switch (node.type) {
        case 'ForStatement': {
          let loopScope = scope
          let perIteration = null
          const init = node.init
          if (init) {
            if (init.type === 'VariableDeclaration' && init.kind !== 'var') {
              loopScope = new Scope(scope)
              const names = []
              for (const declaration of init.declarations)
                patternNames(declaration.id, names)
              for (const name of names)
                declare(loopScope, name, TDZ, false)
              declareVariables(init, loopScope)
              if (init.kind === 'let')
                perIteration = names
            }
            else if (init.type === 'VariableDeclaration') {
              declareVariables(init, scope)
            }
            else {
              ev(init, scope)
            }
          }
          let iterationScope = perIteration ? copyScope(loopScope, perIteration) : loopScope
          for (;;) {
            if (node.test && !ev(node.test, iterationScope))
              break
            const completion = exec(node.body, iterationScope)
            if (completion) {
              const control = loopControl(completion, labels)
              if (control === 'break')
                break
              if (control !== 'continue')
                return control
            }
            if (perIteration)
              iterationScope = copyScope(iterationScope, perIteration)
            if (node.update)
              ev(node.update, iterationScope)
          }
          return undefined
        }
        case 'WhileStatement':
          while (ev(node.test, scope)) {
            const completion = exec(node.body, scope)
            if (completion) {
              const control = loopControl(completion, labels)
              if (control === 'break')
                break
              if (control !== 'continue')
                return control
            }
          }
          return undefined
        case 'DoWhileStatement':
          do {
            const completion = exec(node.body, scope)
            if (completion) {
              const control = loopControl(completion, labels)
              if (control === 'break')
                break
              if (control !== 'continue')
                return control
            }
          } while (ev(node.test, scope))
          return undefined
        case 'ForInStatement': {
          const object = ev(node.right, scope)
          if (object === null || object === undefined)
            return undefined
          const keys = []
          for (const key in object)
            keys.push(key)
          for (const key of keys) {
            step()
            const inner = forLeft(node.left, key, scope)
            const completion = exec(node.body, inner)
            if (completion) {
              const control = loopControl(completion, labels)
              if (control === 'break')
                break
              if (control !== 'continue')
                return control
            }
          }
          return undefined
        }
        case 'ForOfStatement': {
          if (node.await)
            throw new SyntaxError('回放暂不支持 for await')
          const iterable = ev(node.right, scope)
          if (iterable === null || iterable === undefined)
            throw new TypeError(`${iterable} is not iterable`)
          const iterator = iterable[Symbol.iterator]()
          const close = () => {
            if (typeof iterator.return === 'function')
              iterator.return()
          }
          for (;;) {
            step()
            const result = iterator.next()
            if (result.done)
              break
            let completion
            try {
              const inner = forLeft(node.left, guard(result.value), scope)
              completion = exec(node.body, inner)
            }
            catch (error) {
              if (!(error instanceof Abort)) {
                try {
                  close()
                }
                catch {}
              }
              throw error
            }
            if (completion) {
              const control = loopControl(completion, labels)
              if (control === 'break') {
                close()
                break
              }
              if (control !== 'continue') {
                close()
                return control
              }
            }
          }
          return undefined
        }
      }
      throw new SyntaxError(`回放暂不支持 ${node.type}`)
    }

    function exec(node, scope) {
      step()
      switch (node.type) {
        case 'ExpressionStatement':
          ev(node.expression, scope)
          return undefined
        case 'VariableDeclaration':
          declareVariables(node, scope)
          return undefined
        case 'FunctionDeclaration':
        case 'EmptyStatement':
        case 'DebuggerStatement':
          return undefined
        case 'ClassDeclaration':
          initLexical(scope, node.id.name, evalClass(node, scope, node.id.name), false)
          return undefined
        case 'ReturnStatement':
          return { t: RETURN, v: node.argument ? ev(node.argument, scope) : undefined }
        case 'IfStatement':
          if (ev(node.test, scope))
            return exec(node.consequent, scope)
          return node.alternate ? exec(node.alternate, scope) : undefined
        case 'BlockStatement':
          return run(node.body, blockScope(node.body, scope))
        case 'ForStatement':
        case 'WhileStatement':
        case 'DoWhileStatement':
        case 'ForInStatement':
        case 'ForOfStatement':
          return execLoop(node, scope, NO_LABELS)
        case 'BreakStatement':
          return node.label ? { t: BREAK, l: node.label.name } : PLAIN_BREAK
        case 'ContinueStatement':
          return node.label ? { t: CONTINUE, l: node.label.name } : PLAIN_CONTINUE
        case 'ThrowStatement':
          throw ev(node.argument, scope)
        case 'TryStatement':
          return execTry(node, scope)
        case 'SwitchStatement':
          return execSwitch(node, scope)
        case 'LabeledStatement': {
          const labels = []
          let body = node
          while (body.type === 'LabeledStatement') {
            labels.push(body.label.name)
            body = body.body
          }
          const loop = /^(?:For|ForIn|ForOf|While|DoWhile)Statement$/.test(body.type)
          const completion = loop ? execLoop(body, scope, labels) : exec(body, scope)
          if (completion && completion.t === BREAK && completion.l && labels.includes(completion.l))
            return undefined
          return completion
        }
        case 'WithStatement':
          throw new SyntaxError('回放不支持 with 语句')
      }
      throw new SyntaxError(`回放暂不支持 ${node.type}`)
    }

    function execTry(node, scope) {
      let completion
      let pending = null
      try {
        completion = run(node.block.body, blockScope(node.block.body, scope))
      }
      catch (error) {
        if (error instanceof Abort)
          throw error
        if (node.handler) {
          try {
            const catchScope = new Scope(scope)
            if (node.handler.param) {
              for (const name of patternNames(node.handler.param, []))
                declare(catchScope, name, TDZ, false)
              bindPattern(node.handler.param, error, catchScope, 'let')
            }
            const body = node.handler.body.body
            completion = run(body, blockScope(body, catchScope))
          }
          catch (inner) {
            if (inner instanceof Abort || !node.finalizer)
              throw inner
            pending = { error: inner }
          }
        }
        else {
          pending = { error }
        }
      }
      if (node.finalizer) {
        const body = node.finalizer.body
        const finalCompletion = run(body, blockScope(body, scope))
        if (finalCompletion)
          return finalCompletion
      }
      if (pending)
        throw pending.error
      return completion
    }

    function execSwitch(node, scope) {
      const discriminant = ev(node.discriminant, scope)
      const statements = []
      for (const clause of node.cases)
        statements.push(...clause.consequent)
      const inner = blockScope(statements, scope)
      let start = -1
      for (let index = 0; index < node.cases.length; index++) {
        const test = node.cases[index].test
        if (test && ev(test, inner) === discriminant) {
          start = index
          break
        }
      }
      if (start < 0)
        start = node.cases.findIndex(clause => !clause.test)
      if (start < 0)
        return undefined
      for (let index = start; index < node.cases.length; index++) {
        for (const statement of node.cases[index].consequent) {
          const completion = exec(statement, inner)
          if (completion) {
            if (completion.t === BREAK && !completion.l)
              return undefined
            return completion
          }
        }
      }
      return undefined
    }

    // ----- 程序 -----

    function setup(global) {
      realm.global = global
      const scope = new Scope(null)
      scope.ctx = { thisValue: global, thisInit: true, newTarget: undefined, home: null, fn: null, derived: false, fields: null }
      realm.globalScope = scope
    }

    function runScript(source) {
      let program
      try {
        if (hasHugeBigInt(source))
          throw new RangeError('回放限制：BigInt 过大')
        program = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' })
      }
      catch (error) {
        noteError(error)
        return
      }
      const scope = new Scope(null)
      scope.vars = realm.globalScope.vars
      scope.ctx = realm.globalScope.ctx
      scope.strict = hasUseStrict(program.body)
      const global = realm.global
      const info = blockInfo(program.body)
      for (const name of info.lexical) {
        if (!scope.vars.has(name))
          declare(scope, name, TDZ, false)
      }
      for (const name of functionVars(program.body)) {
        if (!(name in global))
          global[name] = undefined
      }
      scriptDepth++
      try {
        for (const declaration of info.functions)
          global[declaration.id.name] = makeFunction(declaration, scope, {})
        run(program.body, scope)
      }
      catch (error) {
        if (error instanceof Abort)
          throw error
        noteError(error)
      }
      finally {
        scriptDepth--
      }
    }

    // 插件代码调用脚本留下的回调（定时器、rAF、load 事件）；脚本自己的异常记下来继续，和浏览器一样
    function callUser(fn, thisArg, args) {
      if (typeof fn !== 'function')
        return undefined
      try {
        return call(fn, thisArg, args)
      }
      catch (error) {
        if (error instanceof Abort)
          throw error
        noteError(error)
        return undefined
      }
    }

    return { realm, setup, runScript, callUser, call, kill }
  }

  // ---------- 脚本看到的环境 ----------

  const VIEW_WIDTH = 1280
  const VIEW_HEIGHT = 800
  const CLOCK_START = 120

  function seededRandom(seed) {
    let state = seed >>> 0
    return () => {
      state = (state + 0x6D2B79F5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  function createEnvironment(doc, interpreter) {
    const clock = { now: CLOCK_START, epoch: RealDate.now() }
    const timers = new Map()
    const frames = new Map()
    const windowListeners = new Map()
    const documentListeners = new Map()
    let nextTimer = 0
    let nextFrame = 0

    const listen = store => (type, fn) => {
      if (typeof fn !== 'function' && !(fn && typeof fn === 'object'))
        return
      const key = String(type)
      if (!store.has(key))
        store.set(key, [])
      const list = store.get(key)
      if (!list.includes(fn))
        list.push(fn)
    }
    const unlisten = store => (type, fn) => {
      const list = store.get(String(type))
      if (list && list.includes(fn))
        list.splice(list.indexOf(fn), 1)
    }

    const noop = () => undefined
    const math = Object.create(null)
    for (const key of Object.getOwnPropertyNames(Math))
      math[key] = Math[key]
    math.random = seededRandom(0x5EED)

    function FakeDate(...args) {
      if (new.target === undefined)
        return new RealDate(clock.epoch + clock.now).toString()
      return args.length ? new RealDate(...args) : new RealDate(clock.epoch + clock.now)
    }
    FakeDate.prototype = RealDate.prototype
    FakeDate.now = () => Math.floor(clock.epoch + clock.now)
    FakeDate.parse = RealDate.parse
    FakeDate.UTC = RealDate.UTC

    const global = {}
    const define = (name, value) => Object.defineProperty(global, name, { value, writable: true, enumerable: false, configurable: true })
    for (const name of [
      'Object', 'Array', 'Number', 'String', 'Boolean', 'Symbol', 'BigInt', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise',
      'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError',
      'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
      'Float32Array', 'Float64Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Uint8Array', 'Uint8ClampedArray',
      'Uint16Array', 'Uint32Array', 'ArrayBuffer', 'DataView', 'Intl', 'Reflect',
      'Node', 'Element', 'HTMLElement', 'SVGElement', 'SVGGraphicsElement', 'Event', 'CustomEvent', 'DOMParser',
      'XMLSerializer', 'DOMMatrix', 'DOMPoint',
    ]) {
      if (typeof window[name] !== 'undefined')
        define(name, window[name])
    }
    // JSON.stringify 由原生代码递归，共用子对象时规模可以按层数翻倍：用计数的 replacer 包住原生实现，
    // 节点数与输出长度（含缩进）超出上限就报错；脚本自己的 replacer 照常调用
    const realStringify = JSON.stringify
    const safeJson = Object.create(null)
    safeJson.parse = JSON.parse
    safeJson.stringify = function stringify(value, replacer, space) {
      let nodes = 0
      let chars = 0
      const depth = new WeakMap()
      let gap = 0
      if (typeof space === 'number' || space instanceof Number)
        gap = Math.max(0, Math.min(10, Math.floor(Number(space)) || 0))
      else if (typeof space === 'string' || space instanceof String)
        gap = Math.min(10, String(space).length)
      const user = typeof replacer === 'function' ? replacer : null
      const allow = Array.isArray(replacer) ? new Set(replacer.filter(item => typeof item === 'string' || typeof item === 'number').map(String)) : null
      const counting = function (key, item) {
        const level = (depth.get(this) || 0) + 1
        if (++nodes > MAX_ITEMS)
          throw new RangeError('回放限制：JSON 过大')
        if (allow && key !== '' && !Array.isArray(this) && !allow.has(key))
          return undefined
        const out = user ? interpreter.call(user, this, [key, item]) : item
        chars += key.length + level * gap + 4
        if (typeof out === 'string')
          chars += out.length
        if (chars > MAX_STRING)
          throw new RangeError('回放限制：JSON 过大')
        if (out !== null && typeof out === 'object')
          depth.set(out, level)
        return out
      }
      return apply(realStringify, undefined, [value, counting, space])
    }
    safeJson[Symbol.toStringTag] = 'JSON'
    Object.freeze(safeJson)
    define('JSON', safeJson)
    define('NaN', NaN)
    define('Infinity', Infinity)
    define('undefined', undefined)
    define('Math', math)
    define('Date', FakeDate)
    define('eval', () => {
      throw new EvalError('回放不支持动态执行代码')
    })
    define('Function', () => {
      throw new EvalError('回放不支持动态执行代码')
    })
    define('console', { log: noop, info: noop, warn: noop, error: noop, debug: noop, trace: noop, table: noop, group: noop, groupCollapsed: noop, groupEnd: noop, time: noop, timeEnd: noop, assert: noop, dir: noop })
    define('performance', { now: () => clock.now, timeOrigin: clock.epoch, mark: noop, measure: noop })
    define('requestAnimationFrame', (fn) => {
      if (typeof fn !== 'function')
        return 0
      frames.set(++nextFrame, fn)
      return nextFrame
    })
    define('cancelAnimationFrame', id => frames.delete(id))
    const addTimer = (fn, delay, args, repeat) => {
      if (typeof fn !== 'function')
        return 0
      const wait = Math.max(0, Number(delay) || 0)
      timers.set(++nextTimer, { at: clock.now + wait, fn, args, every: repeat ? Math.max(4, wait) : 0 })
      return nextTimer
    }
    define('setTimeout', (fn, delay, ...args) => addTimer(fn, delay, args, false))
    define('setInterval', (fn, delay, ...args) => addTimer(fn, delay, args, true))
    define('clearTimeout', id => timers.delete(id))
    define('clearInterval', id => timers.delete(id))
    define('queueMicrotask', fn => addTimer(fn, 0, [], false))
    define('addEventListener', listen(windowListeners))
    define('removeEventListener', unlisten(windowListeners))
    define('dispatchEvent', () => true)
    define('matchMedia', media => ({ matches: false, media: String(media), onchange: null, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop }))
    define('getComputedStyle', element => element && element.style ? element.style : { getPropertyValue: () => '' })
    define('alert', noop)
    define('confirm', () => false)
    define('prompt', () => null)
    define('innerWidth', VIEW_WIDTH)
    define('innerHeight', VIEW_HEIGHT)
    define('outerWidth', VIEW_WIDTH)
    define('outerHeight', VIEW_HEIGHT)
    define('devicePixelRatio', 1)
    define('scrollX', 0)
    define('scrollY', 0)
    define('pageXOffset', 0)
    define('pageYOffset', 0)
    define('screen', { width: VIEW_WIDTH, height: VIEW_HEIGHT, availWidth: VIEW_WIDTH, availHeight: VIEW_HEIGHT })
    define('navigator', { userAgent: 'Mozilla/5.0', language: 'zh-CN', languages: ['zh-CN'], hardwareConcurrency: 4, platform: '', onLine: false })
    define('location', { href: 'about:blank', protocol: 'about:', host: '', hostname: '', port: '', pathname: 'blank', search: '', hash: '', origin: 'null', reload: noop, assign: noop, replace: noop })
    define('document', doc)
    for (const name of ['window', 'self', 'globalThis', 'top', 'parent', 'frames'])
      define(name, global)

    // 离线文档上补几项脚本常用、但没有浏览上下文时缺省的属性；挂在实例上，不改原型
    const own = (name, value) => Object.defineProperty(doc, name, { value, configurable: true })
    own('defaultView', global)
    own('hidden', false)
    own('visibilityState', 'visible')
    own('readyState', 'loading')
    own('addEventListener', listen(documentListeners))
    own('removeEventListener', unlisten(documentListeners))

    interpreter.setup(global)

    function event(type, target) {
      return { type, target, currentTarget: target, timeStamp: clock.now, preventDefault: noop, stopPropagation: noop, stopImmediatePropagation: noop }
    }

    function fire(store, type, target) {
      const list = store.get(type)
      if (!list)
        return
      for (const listener of [...list]) {
        if (typeof listener === 'function')
          interpreter.callUser(listener, target, [event(type, target)])
        else if (listener && typeof listener.handleEvent === 'function')
          interpreter.callUser(listener.handleEvent, listener, [event(type, target)])
      }
    }

    // 脚本全部运行完：先 DOMContentLoaded，再 window 的 load
    function load() {
      own('readyState', 'interactive')
      fire(documentListeners, 'DOMContentLoaded', doc)
      fire(windowListeners, 'DOMContentLoaded', global)
      own('readyState', 'complete')
      fire(windowListeners, 'load', global)
      interpreter.callUser(global.onload, global, [event('load', global)])
      fire(documentListeners, 'readystatechange', doc)
    }

    // 推进到 time：依次触发到期的定时器，再调用这一帧的 requestAnimationFrame 回调
    function advance(time) {
      let fired = 0
      for (;;) {
        let dueId = 0
        let due = null
        for (const [id, timer] of timers) {
          if (timer.at <= time && (!due || timer.at < due.at)) {
            dueId = id
            due = timer
          }
        }
        if (!due)
          break
        if (++fired > 2000)
          interpreter.kill('定时器触发次数异常')
        clock.now = Math.max(clock.now, due.at)
        if (due.every)
          due.at += due.every
        else
          timers.delete(dueId)
        interpreter.callUser(due.fn, undefined, due.args)
      }
      clock.now = time
      if (frames.size) {
        const callbacks = [...frames.values()]
        frames.clear()
        for (const fn of callbacks)
          interpreter.callUser(fn, undefined, [time])
      }
    }

    // Element.prototype.animate（Web Animations）：离线文档没有时间线，返回一个什么都不做的句柄，截图里保持初始画面
    function recordAnimate() {
      const handle = {
        playState: 'running',
        currentTime: 0,
        playbackRate: 1,
        onfinish: null,
        oncancel: null,
        finished: new Promise(noop),
        ready: Promise.resolve(),
        play: noop,
        pause: noop,
        cancel: noop,
        finish: noop,
        reverse: noop,
        commitStyles: noop,
        persist: noop,
        updatePlaybackRate: noop,
        addEventListener: noop,
        removeEventListener: noop,
      }
      handle.ready = Promise.resolve(handle)
      return handle
    }

    return { global, load, advance, recordAnimate, clock }
  }

  // ---------- 运行并截取画面 ----------
  // 缩略图只要静态画面：脚本加载完后按虚拟时钟推进约半秒，让 requestAnimationFrame、定时器这类回调把画面画出来，
  // 截取那一刻的文档交给 render（PelicanPreview.fromDoc）生成图片。脚本中途超时或出错也照样截取，标为「部分完成」

  const FPS = 30
  const SNAPSHOT_FRAMES = 15
  const LIMITS = { steps: 4000000, setupMs: 900, sliceMs: 40, totalMs: 1500 }

  function collectionToArray(collection) {
    const out = []
    const length = apply(DOM.collectionLength, collection, [])
    for (let index = 0; index < length; index++)
      out.push(apply(DOM.collectionItem, collection, [index]))
    return out
  }

  function pause() {
    return new Promise(resolve => realSetTimeout(resolve, 0))
  }

  function result(status, extra) {
    return Object.assign({ status, url: null, errors: [], reason: '' }, extra)
  }

  // 主入口：返回 { status, url, errors, reason }
  // status：drawn 脚本正常运行后截取的画面 / partial 脚本没有完全运行完（超时、出错），截取当时的画面 /
  // none 没有脚本 / failed 无法运行或截取后没有可展示的 SVG
  async function replay(html, render) {
    if (!acorn)
      return result('failed', { reason: '解释器没有加载' })
    const preview = window.PelicanPreview
    if (!preview)
      return result('failed', { reason: '预览脚本没有加载' })
    const check = preview.checkHtml(html)
    if (!check.ok)
      return result('failed', { reason: `页面结构异常（${check.reason}）` })
    const doc = new DOMParser().parseFromString(String(html), 'text/html')
    const sources = []
    const scriptNodes = apply(DOM.querySelectorAll, doc, ['script'])
    const scriptCount = apply(DOM.nodeListLength, scriptNodes, [])
    for (let index = 0; index < scriptCount; index++) {
      const node = apply(DOM.nodeListItem, scriptNodes, [index])
      const type = (apply(DOM.getAttribute, node, ['type']) || '').trim().toLowerCase()
      const external = apply(DOM.getAttribute, node, ['src']) !== null
      if (!external && (!type || /^(?:text|application)\/(?:java|ecma)script$/.test(type) || type === 'module'))
        sources.push(apply(DOM.textContent, node, []) || '')
    }
    for (const node of collectionToArray(apply(DOM.getElementsByTagName, doc, ['script'])))
      apply(DOM.remove, node, [])
    if (!sources.some(source => source.trim()))
      return result('none')
    const lock = lockdown()
    if (lock !== true)
      return result('failed', { reason: lock })

    let env = null
    const interpreter = createRealm({ steps: LIMITS.steps }, {
      call(fn, thisArg, args) {
        if (fn === DOM.animate && env && thisArg && typeof thisArg === 'object')
          return { value: env.recordAnimate(thisArg, args) }
        return undefined
      },
    })
    const realm = interpreter.realm
    env = createEnvironment(doc, interpreter)
    let partial = ''
    try {
      const started = realNow()
      realm.deadline = started + LIMITS.setupMs
      for (const source of sources)
        interpreter.runScript(source)
      env.load()
      if (realm.dead)
        throw new Abort(realm.reason)
      let spent = realNow() - started
      let time = CLOCK_START
      for (let index = 0; index < SNAPSHOT_FRAMES; index++) {
        if (index && index % 5 === 0) {
          await pause()
          if (spent > LIMITS.totalMs) {
            partial = '运行时间超出上限'
            break
          }
        }
        const sliceStart = realNow()
        realm.deadline = sliceStart + LIMITS.sliceMs
        time += 1000 / FPS
        env.advance(time)
        if (realm.dead)
          throw new Abort(realm.reason)
        spent += realNow() - sliceStart
      }
    }
    catch (error) {
      partial = error instanceof Abort ? error.message : messageOf(error)
    }
    finally {
      realm.finished = true
      realm.dead = true
    }
    let picture
    try {
      picture = render(doc)
    }
    catch (error) {
      return result('failed', { reason: `生成画面失败：${messageOf(error)}`, errors: realm.errors })
    }
    if (!picture || !picture.url)
      return result('failed', { reason: (picture && picture.reason) || '脚本运行后页面里没有可展示的 SVG', errors: realm.errors })
    return result(partial ? 'partial' : 'drawn', { url: picture.url, reason: partial, errors: realm.errors })
  }

  window.PelicanReplay = Object.freeze({ replay, lockdown })
})()
