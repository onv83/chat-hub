// Harness for shell-UI tests: real renderer.js functions + synthetic DOM + vm.
//
// Функции берутся из renderer.js по исходнику (brace matching), поэтому тесты
// исполняют реальный код приложения, а не копию. Ни Electron, ни сети, ни
// пользовательских данных: document собран из index.html, window.hub — фейк.

import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { documentFromHtml } from './app-ui-synthetic-dom.mjs'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const RENDERER_SRC = readFileSync(path.join(ROOT, 'renderer.js'), 'utf8')
export const INDEX_HTML = readFileSync(path.join(ROOT, 'index.html'), 'utf8')
export const STYLES_SRC = readFileSync(path.join(ROOT, 'styles.css'), 'utf8')

// С 0.6.1 renderer.js опирается на модули renderer-core/*: выбор/порядок
// избранного, каденция опроса, гостевые экстракторы, жизненный цикл webview.
// index.html грузит их ДО renderer.js, поэтому стенд обязан повторить этот
// порядок, иначе «реальные функции» падают на ChatHubFavorites/ChatHubScheduler
// и на функциях, перенесённых в гостевой модуль.
const CORE_FILES = [
  'renderer-core/message-limit.js',
  'renderer-core/report-verdict.js',
  'renderer-core/favorites.js',
  'renderer-core/scheduler.js',
  'renderer-core/webview-lifecycle.js',
  'renderer-core/guest-scripts.js',
  'renderer-core/connector-token.js'
]
export const CORE_SOURCES = CORE_FILES.map(file => readFileSync(path.join(ROOT, file), 'utf8'))

// Верхнеуровневые функции renderer.js: по ним harness добирает зависимости,
// которых нет в явном списке теста (0.6.1 добавила обёртки configPatchAgainst,
// createHubWebview, notificationDeliveryStatus и т.д.).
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
    // Метод — только `obj.name(`: точка ДОЛЖНА примыкать к имени. Прежняя
    // проверка среза до пробелов принимала комментарий, кончающийся точкой,
    // за метод и теряла следующий вызов (flushSettingsDrafts после «кнопкой.»).
    if (source[match.index - 1] === '.') continue
    const name = match[1]
    if (!FUNCTION_INDEX.has(name)) continue
    // `typeof name === 'function'` — намеренно необязательный помощник:
    // узкий срез теста должен исполнять fallback, а не тянуть весь граф.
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
    if (typeof ctx[name] === 'function') {
      // Явно загруженная функция или стаб теста: тело уже в контексте, но
      // зависимости всё равно надо добрать — иначе buildSection падает на
      // createHubWebview, а buildSettings на notificationDeliveryStatus.
    } else {
      vm.runInContext(source, ctx)
    }
    for (const dep of calledNames(source)) queue.push(dep)
  }
}

/* ---------------- source extraction ---------------- */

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

// Регулярное выражение может содержать кавычки и скобки: без его пропуска
// сканер принимал /[&<>"']/ за начало строки и уезжал через весь файл.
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

export function extractFunction(name, source = RENDERER_SRC) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const match = re.exec(source)
  if (!match) throw new Error('функция не найдена в renderer.js: ' + name)
  let index = match.index + match[0].length - 1
  let depth = 0
  let previous = ''
  for (; index < source.length; index++) {
    const ch = source[index]
    // Комментарии пропускаем ДО строк: апостроф в английском комментарии
    // («collector's») иначе открывал «строку» и сканер уезжал через полфайла.
    if (ch === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index)
      index = end < 0 ? source.length : end - 1
      previous = ''
      continue
    }
    if (ch === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end < 0 ? source.length : end + 1
      previous = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { index = skipString(source, index) - 1; previous = 'x'; continue }
    if (regexStartsAt(source, index, previous)) { index = skipRegex(source, index) - 1; previous = 'x'; continue }
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) break }
    if (!/\s/.test(ch)) previous = ch
  }
  let body = source.slice(match.index, index + 1)
  // Контракт renderer.js: часть функций явно публикуется на window (main зовёт
  // их строкой). Тест грузит функцию и её привязку вместе.
  const bindRe = new RegExp('^(?:\\s*//[^\\n]*\\n)*\\s*if \\(typeof window !== \'undefined\'\\) window\\.' + name + ' = ' + name + '\\b')
  const bind = bindRe.exec(source.slice(index + 1))
  if (bind) body += '\n' + bind[0].trim()
  return body
}

// const NAME = {...} | [...] | '...' | () => ... — до конца выражения:
// балансировка скобок + строк, перенос строки завершает объявление только на
// нулевой глубине и когда следующая строка не продолжает выражение.
export function extractConst(name, source = RENDERER_SRC) {
  const marker = 'const ' + name + ' = '
  const start = source.indexOf(marker)
  if (start < 0) throw new Error('константа не найдена в renderer.js: ' + name)
  let index = start + marker.length
  let depth = 0
  let previous = '='
  for (; index < source.length; index++) {
    const ch = source[index]
    if (ch === '"' || ch === "'" || ch === '`') { index = skipString(source, index) - 1; previous = 'x'; continue }
    if (regexStartsAt(source, index, previous)) { index = skipRegex(source, index) - 1; previous = 'x'; continue }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' || ch === ']' || ch === ')') depth--
    if (ch === '\n' && depth <= 0) {
      const next = /^\s*(\S)/.exec(source.slice(index + 1))
      if (next && /^[.?:+\-*/%&|^=,]/.test(next[1])) continue
      return source.slice(start, index)
    }
    if (!/\s/.test(ch)) previous = ch
  }
  return source.slice(start)
}

/* ---------------- app globals shared by renderer functions ---------------- */

// Верхнеуровневые const/let renderer.js, без которых «реальные функции» не
// исполняются: журнал сеансов, каденция опроса, флаги предзагрузки. Значения
// берём из исходника, а не копируем числа в тест.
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
  // Тест может задать своё значение (consts/extra): тогда не объявляем
  // одноимённый const — повторное объявление в vm бросает SyntaxError.
  if (!JOURNAL_NAMES.some(name => skip.has(name))) vm.runInContext(JOURNAL_GLOBALS_SRC, ctx)
  for (const name of SIMPLE_GLOBALS) if (!skip.has(name)) vm.runInContext(extractConst(name), ctx)
  vm.runInContext('var preloadBusy = false; var preloadQueue = []; var toastTimer = null; var actSaveTimer = 0;', ctx)
}

/* ---------------- fake clock ---------------- */

export function makeClock() {
  let now = 0
  let seq = 1
  const timers = new Map()
  const errors = []
  const clock = {
    get now() { return now },
    errors,
    setTimeout(fn, ms = 0, ...args) {
      const id = seq++
      timers.set(id, { at: now + (Number(ms) || 0), fn, args })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    setInterval() { return seq++ },
    clearInterval() {},
    requestAnimationFrame(fn) { return clock.setTimeout(fn, 16) },
    cancelAnimationFrame(id) { timers.delete(id) },
    pending() { return [...timers.values()].map(item => item.at - now) },
    flushDue() {
      let ran = 0
      for (let guard = 0; guard < 50; guard++) {
        const due = [...timers.entries()].filter(([, item]) => item.at <= now)
          .sort((a, b) => a[1].at - b[1].at)
        if (!due.length) break
        for (const [id, item] of due) {
          if (!timers.has(id)) continue
          timers.delete(id)
          try { item.fn(...item.args) } catch (error) { errors.push(error) }
          ran++
        }
      }
      return ran
    },
    advance(ms) { now += Number(ms) || 0; return clock.flushDue() },
    flushAll() {
      let total = 0
      for (let round = 0; round < 20; round++) {
        const ran = clock.flushDue()
        total += ran
        if (!ran) break
        now += 3000
      }
      return total
    }
  }
  return clock
}

/* ---------------- fixtures ---------------- */

export const DEFAULT_SERVICES = [
  { id: 'mm', name: 'Mattermost', url: 'https://mattermost.example.com/example', partition: 'persist:mm', proxy: '' },
  { id: 'tg', name: 'Telegram', url: 'https://web.telegram.org/k/#@work', partition: 'persist:tg', proxy: '' },
  { id: 'max', name: 'MAX', url: 'https://max.ru/self', partition: 'persist:max', proxy: '' },
  { id: 'ydx', name: 'Телемост', url: 'https://telemost.yandex.ru/', partition: 'persist:ydx', proxy: '' }
]

export const DEFAULT_PINS = [
  { id: 'p-mm', serviceId: 'mm', title: 'Astra Team', url: 'https://mattermost.example.com/example/channels/general' },
  { id: 'p-tg', serviceId: 'tg', title: 'Иван', url: 'https://web.telegram.org/k/#@ivan' },
  { id: 'p-max', serviceId: 'max', title: 'Рабочий чат', url: 'https://max.ru/chat/42' },
  { id: 'p-ydx', serviceId: 'ydx', title: 'Кубани', url: 'https://telemost.yandex.ru/j/123' }
]

export function makeState(overrides = {}) {
  const state = {
    cfg: {
      services: DEFAULT_SERVICES.map(service => ({ ...service })),
      pinned: DEFAULT_PINS.map(pin => ({ ...pin })),
      columnCss: {}, zoom: {}, theme: 'dark', layout: 'tabs'
    },
    svcViews: {}, pinViews: {}, pinAvatars: {}, svcIcons: {},
    unreadTotals: {}, unreadDots: {}, svcTabTotals: {},
    lastMsgAt: {}, lastMsgDayOnly: {}, lastMsgSource: {}, lastMsgText: {},
    lastMsgPreview: {}, msgAuth: {}, liveAct: {}, rankAct: {}, lastUsed: {},
    prevUnread: {}, unreadBaseC: {}, unreadBaseM: {}, unreadTotalsAt: {},
    tgPeerOf: {}, maxRemoteTitle: {}, mmPinCounts: {},
    activePinId: '', favQuery: '',
    serviceSessionLog: { mm: [], max: [], tg: [], ydx: [] },
    serviceTimeFallbackLog: []
  }
  const merge = (dst, src) => {
    for (const key of Object.keys(src || {})) {
      const value = src[key]
      if (value && typeof value === 'object' && !Array.isArray(value) && dst[key] && typeof dst[key] === 'object' && !Array.isArray(dst[key])) {
        merge(dst[key], value)
      } else dst[key] = value
    }
  }
  merge(state, overrides)
  return state
}

export function makeWindow(doc) {
  const listeners = {}
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    listeners,
    addEventListener(type, fn) {
      if (typeof fn !== 'function') return
      ;(listeners[type] || (listeners[type] = [])).push(fn)
    },
    removeEventListener(type, fn) {
      const list = listeners[type]
      if (!list) return
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
    __fire(type, event = {}) {
      for (const fn of (listeners[type] || []).slice()) fn({ type, ...event })
    },
    location: { reload() {} },
    hub: null
  }
  win.document = doc
  return win
}

const BUILTINS = {
  console, Date, Math, JSON, String, Number, Boolean, Object, Array, Set, Map, WeakMap, WeakSet,
  Promise, RegExp, Error, TypeError, RangeError, parseInt, parseFloat, isNaN, isFinite,
  URL, encodeURIComponent, decodeURIComponent, encodeURI, decodeURI, queueMicrotask, structuredClone
}

export function loadRenderer(options = {}) {
  const {
    functions = [], consts = [], state = makeState(), extra = {},
    confirmAnswer = true, saveConfigImpl = null, getVersionImpl = null
  } = options
  const doc = documentFromHtml(INDEX_HTML)
  const win = makeWindow(doc)
  doc.defaultView = win
  const clock = makeClock()
  const records = {
    saves: [], toasts: [], confirms: [], reloads: [], themeSources: [], notifications: [],
    diagnostics: [], badges: [], renders: [], svcBar: [], activate: [], markOpened: [], enqueued: [],
    exports: [], clipboard: [], errors: [], confirmAnswer
  }
  win.location.reload = () => records.reloads.push(clock.now)
  win.hub = {
    saveConfig: async cfg => {
      if (saveConfigImpl) return saveConfigImpl(cfg, records)
      records.saves.push(JSON.parse(JSON.stringify(cfg)))
      return { ok: true }
    },
    getVersion: async () => (getVersionImpl ? getVersionImpl(records) : '0.5.6'),
    configPath: async () => 'C:/Users/test/ChatHub/config.json',
    favoritesExport: async () => (records.exportResult || { ok: true, count: 2, path: 'C:/out/fav.md' }),
    setThemeSource(source) { records.themeSources.push(source) }
  }
  Object.defineProperty(records, 'confirm', {
    get() { return records.confirmAnswer },
    set(value) { records.confirmAnswer = value }
  })
  const navigator = {
    clipboard: { writeText: async text => { records.clipboard.push(text) } }
  }
  class FakeNotification {
    static permission = 'granted'
    constructor(title, opts = {}) {
      this.title = title
      this.options = opts
      records.notifications.push(this)
    }
  }
  const sandbox = {
    ...BUILTINS,
    document: doc,
    window: win,
    navigator,
    Notification: FakeNotification,
    getComputedStyle: () => ({ backgroundColor: '', backgroundImage: '', color: '' }),
    confirm: message => { records.confirms.push(String(message)); return records.confirmAnswer },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    state,
    toast: message => records.toasts.push(String(message)),
    preloadQueue: [],
    ...extra
  }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  // Общие глобальные значения приложения, затем порядок index.html:
  // сначала renderer-core, затем renderer.js. Явно заданные тестом consts
  // и extra имеют приоритет.
  applyCoreGlobals(ctx, new Set([...consts, ...Object.keys(extra)]))
  for (let index = 0; index < CORE_SOURCES.length; index++) {
    vm.runInContext(CORE_SOURCES[index], ctx, { filename: path.join(ROOT, CORE_FILES[index]) })
  }
  for (const name of consts) vm.runInContext(extractConst(name), ctx)
  for (const name of functions) {
    if (typeof ctx[name] === 'function' && !FUNCTION_INDEX.has(name)) continue
    vm.runInContext(extractFunction(name), ctx)
  }
  loadDependencies(ctx, functions)
  return { ctx, doc, state, records, win, clock, sandbox }
}

/* ---------------- shared app building blocks ---------------- */

// «Сборная» в DOM: реальная разметка buildSection('combined') в #content.
export function mountCombined(ctx, doc) {
  const section = ctx.buildSection('combined')
  doc.getElementById('content').appendChild(section)
  return section
}

export function mountSettings(ctx, doc) {
  const section = ctx.buildSection('settings')
  if (section) doc.getElementById('content').appendChild(section)
  return section
}

export const flushMicrotasks = async (times = 12) => {
  for (let i = 0; i < times; i++) await Promise.resolve()
}

export function find(node, selector) { return node.querySelector(selector) }
