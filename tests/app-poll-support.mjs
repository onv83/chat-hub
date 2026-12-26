// Общая синтетическая инфраструктура для tests/app-poll-*.mjs.
// Ни Electron, ни сети, ни реальных данных: только исходник renderer.js,
// поддельный DOM и управляемые часы. Функции извлекаются из настоящего
// исходника и исполняются в vm-контексте.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const RENDERER_SRC = readFileSync(new URL('../renderer.js', import.meta.url), 'utf8')

// index.html подключает renderer-core/* до renderer.js. Стенд повторяет этот
// порядок: в 0.6.1 расчёт каденции (ChatHubScheduler), порядок избранного
// (ChatHubFavorites), гостевые экстракторы (__chatHub*Unread, parseChatTime) и
// жизненный цикл webview живут в модулях, а renderer.js содержит тонкие
// обёртки. Без загрузки модулей «реальная функция» падает на неопределённом
// глобальном имени.
const CORE_FILES = [
  'renderer-core/message-limit.js',
  'renderer-core/report-verdict.js',
  'renderer-core/favorites.js',
  'renderer-core/scheduler.js',
  'renderer-core/webview-lifecycle.js',
  'renderer-core/guest-scripts.js'
]
export const CORE_SOURCES = CORE_FILES.map(file => readFileSync(new URL('../' + file, import.meta.url), 'utf8'))

const FUNCTION_INDEX = new Map()
{
  const re = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm
  let match
  while ((match = re.exec(RENDERER_SRC))) FUNCTION_INDEX.set(match[1], match.index)
}

function calledNames(source) {
  const names = new Set()
  const re = /([A-Za-z_$][\w$]*)\s*\(/g
  let match
  while ((match = re.exec(source))) {
    if (source[match.index - 1] === '.') continue
    const name = match[1]
    if (!FUNCTION_INDEX.has(name)) continue
    // `typeof name === 'function'` — необязательный помощник: узкий срез
    // исполняет fallback, а не тянет весь граф renderer.js.
    const guard = new RegExp('typeof\\s+' + name.replace(/[$]/g, '\\$') + "\\s*===\\s*'function'")
    if (guard.test(source)) continue
    names.add(name)
  }
  return names
}

function loadDependencies(ctx, initial) {
  const queue = [...initial]
  const seen = new Set()
  for (let guard = 0; queue.length && guard < 1000; guard++) {
    const name = queue.shift()
    if (seen.has(name)) continue
    seen.add(name)
    if (!FUNCTION_INDEX.has(name)) continue
    const source = extractFunction(name)
    if (typeof ctx[name] !== 'function') vm.runInContext(source, ctx)
    for (const dep of calledNames(source)) queue.push(dep)
  }
}

function skipString(src, index) {
  const quote = src[index]
  index += 1
  while (index < src.length) {
    if (src[index] === '\\') { index += 2; continue }
    if (src[index] === quote) return index + 1
    index += 1
  }
  return index
}

function skipRegex(src, index) {
  let inClass = false
  index += 1
  while (index < src.length) {
    const ch = src[index]
    if (ch === '\\') { index += 2; continue }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) return index + 1
    else if (ch === '\n') return index
    index += 1
  }
  return index
}

function regexStartsAt(src, index, previous) {
  if (src[index] !== '/') return false
  if (src[index + 1] === '/' || src[index + 1] === '*') return false
  return previous === '' || '([{=,:;!&|?+-*%^~<>.'.includes(previous)
}

export function extractFunction(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name.replace(/[$]/g, '\\$') + '\\s*\\([^)]*\\)\\s*\\{')
  const m = re.exec(RENDERER_SRC)
  if (!m) throw new Error('функция не найдена в renderer.js: ' + name)
  let depth = 0
  let i = m.index + m[0].length - 1
  let j = i
  let previous = ''
  for (; j < RENDERER_SRC.length; j++) {
    const ch = RENDERER_SRC[j]
    // Строки, регулярки и комментарии: иначе скобка/апостроф внутри них
    // сдвигает баланс и функция обрезается или уезжает за свой конец.
    if (ch === '/' && RENDERER_SRC[j + 1] === '/') {
      const end = RENDERER_SRC.indexOf('\n', j)
      j = end < 0 ? RENDERER_SRC.length : end - 1
      previous = ''
      continue
    }
    if (ch === '/' && RENDERER_SRC[j + 1] === '*') {
      const end = RENDERER_SRC.indexOf('*/', j + 2)
      j = end < 0 ? RENDERER_SRC.length : end + 1
      previous = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { j = skipString(RENDERER_SRC, j) - 1; previous = 'x'; continue }
    if (regexStartsAt(RENDERER_SRC, j, previous)) { j = skipRegex(RENDERER_SRC, j) - 1; previous = 'x'; continue }
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) break }
    if (!/\s/.test(ch)) previous = ch
  }
  return RENDERER_SRC.slice(m.index, j + 1)
}

export function flush() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

// const NAME = {...} | [...] | '...' | () => ... — до конца выражения.
export function extractConst(name) {
  const marker = 'const ' + name + ' = '
  const start = RENDERER_SRC.indexOf(marker)
  if (start < 0) throw new Error('константа не найдена в renderer.js: ' + name)
  let index = start + marker.length
  let depth = 0
  let previous = '='
  for (; index < RENDERER_SRC.length; index++) {
    const ch = RENDERER_SRC[index]
    if (ch === '"' || ch === "'" || ch === '`') { index = skipString(RENDERER_SRC, index) - 1; previous = 'x'; continue }
    if (regexStartsAt(RENDERER_SRC, index, previous)) { index = skipRegex(RENDERER_SRC, index) - 1; previous = 'x'; continue }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' || ch === ']' || ch === ')') depth--
    if (ch === '\n' && depth <= 0) {
      const next = /^\s*(\S)/.exec(RENDERER_SRC.slice(index + 1))
      if (next && /^[.?:+\-*/%&|^=,]/.test(next[1])) continue
      return RENDERER_SRC.slice(start, index)
    }
    if (!/\s/.test(ch)) previous = ch
  }
  return RENDERER_SRC.slice(start)
}

const JOURNAL_START = RENDERER_SRC.indexOf('const SERVICE_SESSION_IDS')
const JOURNAL_END = RENDERER_SRC.indexOf('function serviceSessionLogStore')
const JOURNAL_GLOBALS_SRC = RENDERER_SRC.slice(JOURNAL_START, JOURNAL_END)
const SIMPLE_GLOBALS = [
  'SERVICE_STATE_STALE_AFTER_MS',
  'EVENT_FASTPATH_SERVICES',
  'UNREAD_POLL_BASE_MS',
  'UNREAD_POLL_MM_MS',
  'EVENT_FASTPATH_DEFAULTS',
  'UNREAD_FOREGROUND_DEBOUNCE_MS'
]

const JOURNAL_NAMES = [
  'SERVICE_SESSION_IDS', 'SERVICE_SESSION_LOG_LIMIT', 'SERVICE_TIME_FALLBACK_LIMIT',
  'SERVICE_SESSION_LABELS', 'SERVICE_SESSION_STATE_LABELS'
]

function applyCoreGlobals(ctx, skip = new Set()) {
  if (!JOURNAL_NAMES.some(name => skip.has(name))) vm.runInContext(JOURNAL_GLOBALS_SRC, ctx)
  for (const name of SIMPLE_GLOBALS) if (!skip.has(name)) vm.runInContext(extractConst(name), ctx)
  vm.runInContext('var preloadBusy = false; var preloadQueue = []; var toastTimer = null; var actSaveTimer = 0;', ctx)
}

// Управляемые часы: Date.now(), setTimeout/clearTimeout. Все тесты опроса
// обязаны идти по ним, иначе 5-минутные окна и дебаунс проверяются реальным
// ожиданием.
export function makeClock(start = 1_000_000) {
  let now = start
  let sequence = 0
  const timers = new Map()
  function fakeSetTimeout(fn, delay, ...args) {
    const id = ++sequence
    const at = now + Math.max(0, Number(delay) || 0)
    timers.set(id, { fn, at, args, seq: id })
    return id
  }
  function fakeClearTimeout(id) { timers.delete(id) }
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(now); else super(...args) }
    static now() { return now }
  }
  async function settle() {
    for (let i = 0; i < 50; i++) await Promise.resolve()
  }
  async function tick(ms = 0) {
    now += Math.max(0, Number(ms) || 0)
    let guard = 0
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= now)
        .sort((a, b) => a[1].at - b[1].at || a[1].seq - b[1].seq)
      if (!due.length) break
      const [id, timer] = due[0]
      timers.delete(id)
      timer.fn(...(timer.args || []))
      await settle()
      if (++guard > 10000) throw new Error('timer runaway')
    }
    await settle()
  }
  return {
    get now() { return now },
    Date: FakeDate,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    timers,
    tick,
    settle,
    setNow(value) { now = value }
  }
}

export function sandbox(names, extra = {}) {
  const ctx = {
    console, Math, JSON, String, Number, parseInt, parseFloat, RegExp, Map, Set, WeakMap, URL,
    Date, setTimeout, clearTimeout, Promise
  }
  ctx.globalThis = ctx
  if (!ctx.window) ctx.window = {}
  vm.createContext(ctx)
  // Общие глобальные значения приложения, затем порядок index.html:
  // renderer-core до renderer.js. Значения extra (часы, EVENT_CONSTS)
  // имеют приоритет и не переобъявляются.
  applyCoreGlobals(ctx, new Set(Object.keys(extra)))
  for (let index = 0; index < CORE_SOURCES.length; index++) {
    vm.runInContext(CORE_SOURCES[index], ctx, { filename: fileURLToPath(new URL('../' + CORE_FILES[index], import.meta.url)) })
  }
  Object.assign(ctx, extra)
  for (const name of names) {
    if (typeof ctx[name] === 'function') continue
    vm.runInContext(extractFunction(name), ctx)
  }
  loadDependencies(ctx, names)
  return ctx
}

/* ================= минимальный фейковый DOM ================= */

function matchesSimple(el, selector) {
  let rest = String(selector).trim()
  const tag = /^([a-zA-Z][\w-]*)/.exec(rest)
  if (tag) {
    if (el.tag !== tag[1]) return false
    rest = rest.slice(tag[1].length)
  }
  const attrRe = /\[\s*([\w:-]+)\s*(?:(\*=|\^=|\$=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\s*\]/g
  rest = rest.replace(attrRe, (all, name, op, dq, sq, bare) => {
    const want = dq !== undefined ? dq : sq !== undefined ? sq : bare
    const actual = el.getAttribute(name)
    if (actual === null || actual === undefined) return ' __attr_fail__'
    if (op && want !== undefined) {
      const value = String(actual)
      const ok = op === '=' ? value === want
        : op === '*=' ? value.includes(want)
          : op === '^=' ? value.startsWith(want)
            : value.endsWith(want)
      if (!ok) return ' __attr_fail__'
    }
    return ''
  })
  if (rest.includes('__attr_fail__')) return false
  const token = /([.#][\w-]+)/g
  let match
  while ((match = token.exec(rest))) {
    if (match[1][0] === '.') { if (!el.classes.has(match[1].slice(1))) return false }
    else if (el.id !== match[1].slice(1)) return false
  }
  return true
}

export class El {
  constructor(tag, attrs = {}) {
    this.tag = tag
    this.attrs = { ...attrs }
    this.children = []
    this.parent = null
    this.classes = new Set()
    this._text = ''
    this.id = attrs.id || ''
    this.dataset = { ...(attrs.dataset || {}) }
    this.isConnected = true
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith('data-')) this.dataset[key.slice(5)] = String(value)
    }
    if (attrs.class) this.className = attrs.class
  }
  get classList() {
    const set = this.classes
    return {
      add: (...names) => names.forEach(name => set.add(name)),
      remove: (...names) => names.forEach(name => set.delete(name)),
      contains: name => set.has(name),
      toggle: (name, on) => {
        const next = on === undefined ? !set.has(name) : !!on
        if (next) set.add(name); else set.delete(name)
        return next
      }
    }
  }
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)) }
  get className() { return [...this.classes].join(' ') }
  get textContent() { return this._text + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this._text = String(value); this.children.length = 0 }
  get innerText() { return this.textContent }
  appendChild(child) { child.parent = this; this.children.push(child); return child }
  removeChild(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parent = null; return child }
  get firstChild() { return this.children[0] || null }
  remove() {
    if (!this.parent) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
    this.isConnected = false
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value)
    if (name.startsWith('data-')) this.dataset[name.slice(5)] = String(value)
  }
  removeAttribute(name) { delete this.attrs[name] }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null }
  closest(selector) {
    let node = this
    while (node) {
      if (node.matches && node.matches(selector)) return node
      node = node.parent
    }
    return null
  }
  matches(selector) { return String(selector).split(',').some(one => matchesSimple(this, one.trim())) }
  querySelectorAll(selector) {
    const all = []
    const visit = node => { for (const child of node.children) { all.push(child); visit(child) } }
    visit(this)
    return all.filter(node => node.matches(selector))
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  cloneNode() {
    const copy = new El(this.tag, { ...this.attrs })
    copy._text = this._text
    for (const child of this.children) copy.appendChild(child.cloneNode())
    return copy
  }
  getBoundingClientRect() { return { width: 120, height: 24, top: 0, left: 0 } }
}

export const el = (tag, attrs, ...children) => {
  const node = new El(tag, attrs)
  for (const child of children) node.appendChild(child)
  return node
}

export function docWith(...nodes) {
  const doc = new El('document')
  for (const node of nodes) doc.appendChild(node)
  doc.createElement = tag => new El(tag)
  return doc
}

export function docWithSelectors(map) {
  const doc = docWith()
  doc.querySelector = selector => (Object.prototype.hasOwnProperty.call(map, selector) ? map[selector] : null)
  doc.querySelectorAll = selector => (Object.prototype.hasOwnProperty.call(map, selector)
    ? (Array.isArray(map[selector]) ? map[selector] : [map[selector]])
    : [])
  return doc
}

/* ================= бейджи вкладок / строк ================= */

export function fakeBadge() {
  const classes = new Set()
  return {
    textContent: '', title: '',
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: name => classes.has(name),
      toggle(name, on) { const next = on === undefined ? !classes.has(name) : !!on; if (next) classes.add(name); else classes.delete(name); return next }
    },
    dataset: {}
  }
}

export function tabFixture() {
  const badge = fakeBadge()
  const mention = fakeBadge()
  const parent = { querySelector: sel => (sel === '.badge.badge-m' ? mention : null) }
  badge.parentElement = parent
  mention.parentElement = parent
  const tab = { badge, mention, parentElement: parent }
  return { tab, badge, mention }
}

/* ================= журнал сессий ================= */

export function journalConstants() {
  const start = RENDERER_SRC.indexOf('const SERVICE_SESSION_IDS')
  const end = RENDERER_SRC.indexOf('function serviceSessionLogStore')
  if (start < 0 || end <= start) throw new Error('константы журнала не найдены')
  const ctx = vm.createContext({})
  vm.runInContext(RENDERER_SRC.slice(start, end), ctx)
  return vm.runInContext('({ SERVICE_SESSION_IDS, SERVICE_SESSION_LOG_LIMIT, SERVICE_TIME_FALLBACK_LIMIT, SERVICE_SESSION_LABELS, SERVICE_SESSION_STATE_LABELS })', ctx)
}

export const JOURNAL_FUNCS = [
  'serviceSessionLogStore', 'serviceSessionEntries', 'serviceSessionState',
  'serviceSessionStateLabel', 'serviceSessionLastOkAt', 'writeThroughServiceActivity',
  'snapshotServiceSessionLog', 'snapshotServiceTimeFallbackLog', 'normalizeServiceSessionEntry',
  'noteServiceSession'
]
