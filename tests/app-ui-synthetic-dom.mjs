// Synthetic DOM for ChatHub shell UI tests.
//
// Минимальный, но честный DOM: упорядоченные текстовые узлы и элементы,
// CSS-селекторы (tag/#id/.class/[attr]/[attr="v"]/[attr^="v"], потомки, списки
// через запятую), innerHTML-парсер (нужен buildSettings/buildSection/makeChatRow),
// classList, dataset, события с всплытием и capture, focus/activeElement,
// геометрия. Никакого браузера, Electron, сети или пользовательских данных.

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

let nextUid = 1

const datasetKey = name => String(name).replace(/-([a-z])/g, (m, ch) => ch.toUpperCase())

export class TextNode {
  constructor(text, doc = null) {
    this.text = String(text)
    this.parentNode = null
    this.ownerDocument = doc
    this.uid = nextUid++
  }
  get textContent() { return this.text }
  set textContent(value) { this.text = String(value == null ? '' : value) }
  get isConnected() {
    let node = this
    while (node) {
      if (node.ownerDocument && node.ownerDocument.body === node) return true
      node = node.parentNode
    }
    return false
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }
}

export class ClassList {
  constructor(el) { this.el = el }
  get _set() { return this.el._classes }
  add(...names) { for (const n of names) if (n) this._set.add(String(n)); return this }
  remove(...names) { for (const n of names) this._set.delete(String(n)); return this }
  contains(name) { return this._set.has(String(name)) }
  toggle(name, force) {
    const key = String(name)
    const on = force === undefined ? !this._set.has(key) : !!force
    if (on) this._set.add(key); else this._set.delete(key)
    return on
  }
  get value() { return [...this._set].join(' ') }
  toString() { return this.value }
}

export class Element {
  constructor(tag, doc = null) {
    this.tag = String(tag).toLowerCase()
    this.ownerDocument = doc
    this.parentNode = null
    this.nodes = []
    this._classes = new Set()
    this._attrs = {}
    this._dataset = {}
    this._style = { setProperty(name, value) { this[name] = String(value) } }
    this._listeners = {}
    this.value = ''
    this.checked = false
    this.disabled = false
    this.tabIndex = 0
    this.title = ''
    this._rect = null
    this.uid = nextUid++
  }

  get tagName() { return this.tag.toUpperCase() }
  set id(value) { this._attrs.id = String(value) }
  get id() { return this._attrs.id || '' }
  set className(value) { this._classes = new Set(String(value || '').split(/\s+/).filter(Boolean)) }
  get className() { return [...this._classes].join(' ') }
  set class(value) { this.className = value }
  get class() { return this.className }
  get classList() { return new ClassList(this) }
  get dataset() { return this._dataset }
  set dataset(value) { this._dataset = value || {} }
  get style() { return this._style }
  get parentElement() { return this.parentNode instanceof Element ? this.parentNode : null }
  get parent() { return this.parentNode }
  get children() { return this.nodes.filter(node => node instanceof Element) }
  get childNodes() { return this.nodes.slice() }
  get firstChild() { return this.nodes[0] || null }
  get lastChild() { return this.nodes[this.nodes.length - 1] || null }
  get nextSibling() {
    if (!this.parentNode) return null
    const index = this.parentNode.nodes.indexOf(this)
    return index >= 0 ? this.parentNode.nodes[index + 1] || null : null
  }
  get previousSibling() {
    if (!this.parentNode) return null
    const index = this.parentNode.nodes.indexOf(this)
    return index > 0 ? this.parentNode.nodes[index - 1] : null
  }
  get isConnected() {
    let node = this
    while (node) {
      if (node.ownerDocument && node.ownerDocument.body === node) return true
      node = node.parentNode
    }
    return false
  }
  get scrollHeight() { return Number(this._scrollHeight) || this.children.length * 48 }
  set scrollHeight(value) { this._scrollHeight = value }
  get clientHeight() { return Number(this._clientHeight) || 0 }
  set clientHeight(value) { this._clientHeight = value }

  appendChild(child) {
    if (!child || (!(child instanceof Element) && !(child instanceof TextNode))) {
      throw new TypeError('appendChild: not a DOM node')
    }
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    if (child instanceof Element) child.ownerDocument = this.ownerDocument
    this.nodes.push(child)
    return child
  }
  append(...nodes) { for (const node of nodes) this.appendChild(node); return this }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    if (child instanceof Element) child.ownerDocument = this.ownerDocument
    const index = ref ? this.nodes.indexOf(ref) : -1
    if (index < 0) this.nodes.push(child)
    else this.nodes.splice(index, 0, child)
    return child
  }
  before(node) {
    if (!this.parentNode) return
    this.parentNode.insertBefore(node, this)
  }
  removeChild(child) {
    const index = this.nodes.indexOf(child)
    if (index >= 0) this.nodes.splice(index, 1)
    child.parentNode = null
    return child
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true
    return false
  }

  setAttribute(name, value) {
    const key = String(name)
    const text = String(value)
    this._attrs[key] = text
    if (key === 'id') this.id = text
    if (key === 'class') this.className = text
    if (key === 'value') this.value = text
    if (key === 'checked') this.checked = true
    if (key.startsWith('data-')) this._dataset[datasetKey(key.slice(5))] = text
    if (key === 'for') this.htmlFor = text
  }
  getAttribute(name) {
    const key = String(name)
    if (Object.prototype.hasOwnProperty.call(this._attrs, key)) return this._attrs[key]
    if (key.startsWith('data-')) {
      const dataKey = datasetKey(key.slice(5))
      if (Object.prototype.hasOwnProperty.call(this._dataset, dataKey)) return String(this._dataset[dataKey])
    }
    if (key === 'id' && this.id) return this.id
    if (key === 'class' && this.className) return this.className
    if (key === 'value' && this.value !== '') return String(this.value)
    if (key === 'checked') return this.checked ? '' : null
    return null
  }
  removeAttribute(name) {
    const key = String(name)
    delete this._attrs[key]
    if (key.startsWith('data-')) delete this._dataset[datasetKey(key.slice(5))]
  }
  hasAttribute(name) { return this.getAttribute(name) !== null }

  set textContent(value) {
    this.nodes = []
    const text = String(value == null ? '' : value)
    if (text) this.appendChild(new TextNode(text, this.ownerDocument))
  }
  get textContent() {
    return this.nodes.map(node => node.textContent).join('')
  }

  set innerHTML(html) {
    this.nodes = []
    parseInto(String(html == null ? '' : html), this)
  }
  get innerHTML() {
    const attrs = Object.keys(this._attrs).filter(key => !['id', 'class'].includes(key))
      .map(key => ' ' + key + '="' + escapeAttr(this._attrs[key]) + '"').join('')
    const id = this.id ? ' id="' + escapeAttr(this.id) + '"' : ''
    const cls = this.className ? ' class="' + escapeAttr(this.className) + '"' : ''
    const data = Object.keys(this._dataset).map(key => ' data-' + key + '="' + escapeAttr(this._dataset[key]) + '"').join('')
    return '<' + this.tag + id + cls + data + attrs + '>' + this.nodes.map(node =>
      node instanceof TextNode ? escapeText(node.text) : node.innerHTML
    ).join('') + '</' + this.tag + '>'
  }

  matches(selector) {
    return String(selector).split(',').some(one => matchesComplex(this, one.trim()))
  }
  closest(selector) {
    let node = this
    while (node) {
      if (typeof node.matches === 'function' && node.matches(selector)) return node
      node = node.parentNode
    }
    return null
  }
  querySelectorAll(selector) {
    const out = []
    const visit = node => {
      for (const child of node.nodes) {
        if (!(child instanceof Element)) continue
        if (child.matches(selector)) out.push(child)
        visit(child)
      }
    }
    visit(this)
    return out
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }

  getBoundingClientRect() {
    if (this._rect) return { ...this._rect }
    const px = value => Number.parseFloat(String(value || '')) || 0
    const width = px(this._style.width) || 160
    const height = px(this._style.height) || 32
    const left = px(this._style.left) || 100
    const top = px(this._style.top) || 100
    return { width, height, left, top, right: left + width, bottom: top + height, x: left, y: top }
  }
  setRect(rect) {
    this._rect = { right: rect.left + rect.width, bottom: rect.top + rect.height, ...rect }
    return this
  }

  setPointerCapture() {}
  releasePointerCapture() {}
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body
  }
  select() {}

  addEventListener(type, fn, options) {
    if (typeof fn !== 'function') return
    const capture = typeof options === 'boolean' ? options : !!(options && options.capture)
    const once = !!(options && options.once)
    const list = this._listeners[type] || (this._listeners[type] = [])
    list.push({ fn, capture, once })
  }
  removeEventListener(type, fn) {
    const list = this._listeners[type]
    if (!list) return
    const index = list.findIndex(item => item.fn === fn)
    if (index >= 0) list.splice(index, 1)
  }
  dispatchEvent(event) {
    if (this.ownerDocument) return this.ownerDocument.__dispatch(event, this)
    return true
  }
  click() { return this.dispatchEvent({ type: 'click' }) }
}

const decodeEntities = value => String(value)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')

function escapeText(value) { return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
function escapeAttr(value) { return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') }

/* ---------------- selector engine ---------------- */

function parseCompound(token) {
  const parts = { tag: '', id: '', classes: [], attrs: [] }
  let rest = String(token).trim()
  const tag = /^([a-zA-Z][\w-]*|\*)/.exec(rest)
  if (tag) { parts.tag = tag[1].toLowerCase(); rest = rest.slice(tag[1].length) }
  while (rest.length) {
    const idm = /^#([\w-]+)/.exec(rest)
    if (idm) { parts.id = idm[1]; rest = rest.slice(idm[0].length); continue }
    const clm = /^\.([\w-]+)/.exec(rest)
    if (clm) { parts.classes.push(clm[1]); rest = rest.slice(clm[0].length); continue }
    const atm = /^\[([^\]]+)\]/.exec(rest)
    if (atm) {
      const body = atm[1]
      const m = /^\s*([^\s~^$*|=]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\s*$/.exec(body)
      if (m) parts.attrs.push({
        name: m[1],
        op: m[2] || '',
        value: m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : (m[5] !== undefined ? m[5] : ''))
      })
      rest = rest.slice(atm[0].length)
      continue
    }
    // Unknown token (e.g. pseudo-class): treat as non-matching rather than crash.
    return null
  }
  return parts
}

function matchesCompound(el, parts) {
  if (!parts) return false
  if (parts.tag && parts.tag !== '*' && el.tag !== parts.tag) return false
  if (parts.id && el.id !== parts.id) return false
  for (const cls of parts.classes) if (!el._classes.has(cls)) return false
  for (const attr of parts.attrs) {
    const actual = el.getAttribute(attr.name)
    if (actual === null) return false
    if (!attr.op) continue
    const value = String(attr.value)
    if (attr.op === '=' && actual !== value) return false
    if (attr.op === '^=' && !String(actual).startsWith(value)) return false
    if (attr.op === '$=' && !String(actual).endsWith(value)) return false
    if (attr.op === '*=' && !String(actual).includes(value)) return false
    if (attr.op === '~=' && !String(actual).split(/\s+/).includes(value)) return false
    if (attr.op === '|=' && !(String(actual) === value || String(actual).startsWith(value + '-'))) return false
  }
  return true
}

function matchesComplex(el, selector) {
  if (!selector) return false
  const tokens = selector.split(/\s+/).filter(Boolean).map(parseCompound)
  if (tokens.some(token => token === null)) return false
  if (!matchesCompound(el, tokens[tokens.length - 1])) return false
  let ancestor = el.parentNode
  for (let i = tokens.length - 2; i >= 0; i--) {
    while (ancestor && !matchesCompound(ancestor, tokens[i])) ancestor = ancestor.parentNode
    if (!ancestor) return false
    ancestor = ancestor.parentNode
  }
  return true
}

/* ---------------- innerHTML parser ---------------- */

function readAttrValue(html, index) {
  const quote = html[index]
  if (quote === '"' || quote === "'") {
    const end = html.indexOf(quote, index + 1)
    if (end < 0) return { value: html.slice(index + 1), end: html.length }
    return { value: html.slice(index + 1, end), end: end + 1 }
  }
  let end = index
  while (end < html.length && !/[\s>]/.test(html[end])) end++
  return { value: html.slice(index, end), end }
}

function parseInto(html, container) {
  const stack = [container]
  let i = 0
  const appendText = text => {
    if (!text) return
    stack[stack.length - 1].appendChild(new TextNode(decodeEntities(text), container.ownerDocument))
  }
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt < 0) { appendText(html.slice(i)); break }
    if (lt > i) appendText(html.slice(i, lt))
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end < 0 ? html.length : end + 3
      continue
    }
    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt)
      if (end < 0) break
      const name = html.slice(lt + 2, end).trim().toLowerCase()
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].tag === name) { stack.length = s; break }
      }
      i = end + 1
      continue
    }
    const tm = /^<([a-zA-Z][\w:-]*)/.exec(html.slice(lt))
    if (!tm) { appendText('<'); i = lt + 1; continue }
    const tag = tm[1].toLowerCase()
    let j = lt + tm[0].length
    const attrs = {}
    let selfClosing = false
    while (j < html.length) {
      while (j < html.length && /\s/.test(html[j])) j++
      if (html[j] === '>') { j++; break }
      if (html[j] === '/' && html[j + 1] === '>') { selfClosing = true; j += 2; break }
      const nm = /^[^\s=\/>]+/.exec(html.slice(j))
      if (!nm) { j++; continue }
      const name = nm[0]
      j += name.length
      while (j < html.length && /\s/.test(html[j])) j++
      let value = ''
      if (html[j] === '=') {
        j++
        while (j < html.length && /\s/.test(html[j])) j++
        const read = readAttrValue(html, j)
        value = read.value
        j = read.end
      }
      attrs[name] = value
    }
    const doc = container.ownerDocument
    const el = new Element(tag, doc)
    for (const [name, rawValue] of Object.entries(attrs)) {
      const value = decodeEntities(rawValue)
      if (name === 'class') el.className = value
      else if (name === 'id') el.id = value
      else if (name === 'value') el.value = value
      else if (name === 'checked') el.checked = true
      else if (name === 'disabled') el.disabled = true
      else if (name === 'readonly') el.readOnly = true
      else if (name === 'for') el.htmlFor = value
      else if (name.startsWith('data-')) el._dataset[datasetKey(name.slice(5))] = value
      else if (name === 'maxlength') el.maxLength = Number(value)
      else el._attrs[name] = value
    }
    stack[stack.length - 1].appendChild(el)
    if (!selfClosing && !VOID.has(tag)) stack.push(el)
    i = j
  }
}

/* ---------------- document ---------------- */

export class Document {
  constructor() {
    this.body = new Element('body', this)
    this.activeElement = this.body
    this._listeners = {}
    this.defaultView = null
  }
  createElement(tag) { return new Element(tag, this) }
  createTextNode(text) { return new TextNode(text, this) }
  getElementById(id) {
    if (this.body.id === String(id)) return this.body
    return this.body.querySelector('#' + String(id))
  }
  querySelector(selector) { return this.body.querySelector(selector) }
  querySelectorAll(selector) { return this.body.querySelectorAll(selector) }
  get styleSheets() { return [] }
  addEventListener(type, fn, options) {
    if (typeof fn !== 'function') return
    const capture = typeof options === 'boolean' ? options : !!(options && options.capture)
    const once = !!(options && options.once)
    const list = this._listeners[type] || (this._listeners[type] = [])
    list.push({ fn, capture, once })
  }
  removeEventListener(type, fn) {
    const list = this._listeners[type]
    if (!list) return
    const index = list.findIndex(item => item.fn === fn)
    if (index >= 0) list.splice(index, 1)
  }
  dispatchEvent(event) { return this.__dispatch(event, this.body) }
  __dispatch(event, target) {
    if (!event || !event.type) throw new TypeError('event.type is required')
    event.target = event.target || target
    event.defaultPrevented = false
    let stopped = false
    event.preventDefault = () => { event.defaultPrevented = true }
    event.stopPropagation = () => { stopped = true }
    const path = []
    for (let node = target; node; node = node.parentNode) path.push(node)
    path.push(this)
    const fire = (node, capture) => {
      if (stopped) return
      event.currentTarget = node
      const list = (node._listeners && node._listeners[event.type]) || []
      for (const item of list.slice()) {
        if (item.capture !== capture) continue
        if (item.once) {
          const at = list.indexOf(item)
          if (at >= 0) list.splice(at, 1)
        }
        item.fn.call(node, event)
        if (stopped) return
      }
      if (!capture && typeof node['on' + event.type] === 'function') node['on' + event.type].call(node, event)
    }
    for (let index = path.length - 1; index > 0; index--) fire(path[index], true)
    if (!stopped) {
      const list = (target._listeners && target._listeners[event.type]) || []
      for (const pass of [true, false]) {
        if (stopped) break
        for (const item of list.slice()) {
          if (item.capture !== pass) continue
          if (item.once) {
            const at = list.indexOf(item)
            if (at >= 0) list.splice(at, 1)
          }
          item.fn.call(target, event)
          if (stopped) break
        }
      }
      if (!stopped && typeof target['on' + event.type] === 'function') target['on' + event.type].call(target, event)
    }
    for (let index = 1; index < path.length; index++) fire(path[index], false)
    return !event.defaultPrevented
  }
}

// Собрать document из реальной разметки index.html (секция <body>).
export function documentFromHtml(html) {
  const doc = new Document()
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)
  parseInto(bodyMatch ? bodyMatch[1] : html, doc.body)
  doc.activeElement = doc.body
  return doc
}
