// Регресс «вспышка панели мессенджера»: при открытии чата из «Избранного»
// левая/боковая панель не должна попадать ни в один видимый кадр.
//
// Контракт, который проверяется на НАСТОЯЩИХ функциях renderer.js:
//  1. движок страницы ставит правила на dom-ready и, если панель ещё не отрисована,
//     наблюдает корень документа — первая же вставка панели скрывается в
//     микрозадаче наблюдателя, до шага отрисовки кадра (задержка 0, не 2,5 с);
//  2. одна цепочка запусков на поколение документа: успешно применённые правила
//     не повторяются через 2,5 с, новая навигация применяет их заново;
//  3. пока в документе нет правил, пин-вьюха скрыта (гейт первого кадра) — это
//     единственный способ не показать панель, отрисованную до dom-ready.
//
// Офлайн: реальные Electron, сеть, профили и чаты не используются.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../renderer.js', import.meta.url), 'utf8')
const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')
const mainSource = readFileSync(new URL('../main.js', import.meta.url), 'utf8')

// Тот же текст правил, что уходит в гости по умолчанию (main.js, DEFAULT_CONFIG).
function defaultColumnCss(id) {
  const match = new RegExp('^ {4}' + id + ": '([^']+)',\\r?$", 'm').exec(mainSource)
  assert.ok(match, 'в main.js нет правил по умолчанию для ' + id)
  return match[1]
}
const MM_CSS = defaultColumnCss('mm')
const TG_CSS = defaultColumnCss('tg')

function extract(name) {
  const re = new RegExp('^(?:async )?function ' + name + '\\(', 'm')
  const start = source.search(re)
  assert.ok(start >= 0, 'функция не найдена: ' + name)
  let depth = 0
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1)
  }
  throw new Error('незакрытая функция: ' + name)
}
function extractConst(name) {
  const match = new RegExp('^const ' + name + ' = (.+)$', 'm').exec(source)
  assert.ok(match, 'константа не найдена: ' + name)
  return match[1].trim()
}
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }

/* ---------- движок страницы: панель скрывается до кадра ---------- */

class FakeStyle {
  constructor() { this.values = new Map(); this.priorities = new Map(); this.writes = 0 }
  setProperty(name, value, priority) {
    this.values.set(name, cssValue(name, value))
    this.priorities.set(name, priority || '')
    this.writes += 1
  }
  getPropertyValue(name) { return this.values.get(name) || '' }
  getPropertyPriority(name) { return this.priorities.get(name) || '' }
}
function cssValue(name, value) {
  const v = String(value).trim().toLowerCase()
  if (/^(margin|padding|top|right|bottom|left|width|height)$/.test(name) && /^0(?:px)?$/.test(v)) return '0px'
  return v
}
class El {
  constructor(tag, classes = []) {
    this.nodeType = 1
    this.tag = tag
    this.id = ''
    this.classes = classes
    this.children = []
    this.parent = null
    this.isConnected = true
    this.style = new FakeStyle()
  }
  appendChild(child) { this.children.push(child); child.parent = this; return child }
  contains(node) {
    let current = node
    while (current) { if (current === this) return true; current = current.parent }
    return false
  }
  matches(selector) { return matchSelector(this, selector) }
  querySelectorAll(selector) {
    const found = []
    const visit = node => {
      for (const child of node.children) {
        if (matchSelector(child, selector)) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}
// Простые селекторы правил панелей (#id, .class, tag); комбинированные не нужны.
function matchSelector(el, selector) {
  for (const raw of String(selector).split(',')) {
    const part = raw.trim()
    if (!part || /[ >+~]/.test(part)) continue
    const id = /#([A-Za-z0-9_-]+)/.exec(part)
    if (id && el.id !== id[1]) continue
    const cls = /\.([A-Za-z0-9_-]+)/.exec(part)
    if (cls && !el.classes.includes(cls[1])) continue
    const tag = /^[A-Za-z][A-Za-z0-9_-]*/.exec(part)
    if (tag && tag[0].toLowerCase() !== String(el.tag).toLowerCase()) continue
    if (!id && !cls && !tag) continue
    return true
  }
  return false
}

function guestHarness() {
  let seq = 0
  const observers = []
  const timers = new Map()
  const frames = new Map()
  const intervals = new Map()
  let queries = 0
  const root = new El('html')
  const body = root.appendChild(new El('body'))
  const document = {
    documentElement: root,
    body,
    createElement: () => new El('div'),
    querySelectorAll(selector) {
      queries += 1
      const all = []
      const visit = node => { for (const child of node.children) { all.push(child); visit(child) } }
      visit(root)
      return all.filter(el => matchSelector(el, selector))
    }
  }
  class FakeObserver {
    constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; observers.push(this) }
    observe(target, options) { this.targets.push({ target, options }) }
    disconnect() { this.targets = []; this.disconnected = true }
  }
  const window = {}
  const ctx = vm.createContext({
    window, document, MutationObserver: FakeObserver, console, Array, String, JSON, Promise, Set, Map, Number, Math,
    Date: class extends Date { static now() { return 1000 } },
    setTimeout(fn, delay) { const id = ++seq; timers.set(id, { fn, delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    setInterval(fn) { const id = ++seq; intervals.set(id, fn); return id },
    clearInterval(id) { intervals.delete(id) },
    requestAnimationFrame(fn) { const id = ++seq; frames.set(id, fn); return id },
    cancelAnimationFrame(id) { frames.delete(id) }
  })
  vm.runInContext(extract('__chatHubApplyCss'), ctx)
  return {
    ctx, window, document, root, body, observers, timers, frames, intervals,
    queries: () => queries,
    install: css => ctx.__chatHubApplyCss(css),
    live: () => observers.filter(item => item.disconnected === false),
    runFrames: () => { for (const [id, fn] of [...frames]) { frames.delete(id); fn() } }
  }
}

test('движок: без панели в первом документе наблюдается корень, а не «пусто»', () => {
  const h = guestHarness()
  h.install(MM_CSS)
  assert.equal(h.observers.length, 1, 'одна подписка на текст CSS')
  assert.deepEqual(h.live()[0].targets.map(item => item.target), [h.document.documentElement],
    'панели ещё нет — наблюдается корень документа')
  assert.ok(h.window.__chatHubCssTimer, 'страховочный интервал страницы остаётся (контракт cssProbe)')
})

test('движок: панель SPA, вставленная после dom-ready, скрывается до кадра (задержка 0)', () => {
  const h = guestHarness()
  h.install(MM_CSS)
  const observer = h.live()[0]
  // Ровно то, что делает SPA: вставка узла после первого применения правил.
  const panel = h.body.appendChild(new El('div', ['team-sidebar']))
  panel.id = 'SidebarContainer'
  const before = h.frames.size
  observer.cb([{ type: 'childList', target: h.body, addedNodes: [panel] }])
  // Стиль уже стоит: ни кадра, ни таймера для этого не потребовалось
  // (MutationObserver вызывает колбэк микрозадачей — до шага отрисовки кадра).
  assert.equal(panel.style.getPropertyValue('display'), 'none', 'панель скрыта в том же задании')
  assert.equal(panel.style.getPropertyPriority('display'), 'important')
  assert.equal(before + 1, h.frames.size, 'кадр нужен только чтобы сузить область наблюдателя')
  h.runFrames()
  // Наблюдатель один и он уже на панели: корень документа больше не сканируется.
  assert.deepEqual(h.live().map(item => item.targets.map(t => t.target)), [[panel]],
    'временный корень заменён панелью, второй наблюдатель не создан')
  assert.equal(h.observers.length, 2, 'старый наблюдатель снят, новый один')
  // Лента внутри панели больше не вызывает общий перебор документа.
  const feed = panel.appendChild(new El('div', ['feed']))
  const queries = h.queries()
  const message = feed.appendChild(new El('div', ['message']))
  h.live()[0].cb([{ type: 'childList', target: feed, addedNodes: [message] }])
  assert.equal(h.queries(), queries, 'сообщение ленты не запускает обход документа')
  assert.equal(message.style.writes, 0, 'правила панели к сообщению не применяются')
})

test('движок: addedNodes-NodeList (как в браузере) обрабатывается, а не оборачивается целиком', () => {
  const h = guestHarness()
  h.install(MM_CSS)
  const observer = h.live()[0]
  const panel = h.body.appendChild(new El('div', ['team-sidebar']))
  panel.id = 'SidebarContainer'
  // В браузере MutationRecord.addedNodes — NodeList, а не массив. Раньше весь
  // список оборачивался в [NodeList], фильтр nodeType === 1 не находил узлов, и
  // наблюдатель не скрывал ни одной панели (стенды передавали массив).
  const nodeList = { length: 1, 0: panel, item: index => (index === 0 ? panel : null) }
  observer.cb([{ type: 'childList', target: h.body, addedNodes: nodeList }])
  assert.equal(panel.style.getPropertyValue('display'), 'none', 'NodeList обрабатывается как список узлов')
})

test('движок: повторное применение того же CSS не плодит наблюдателей', () => {
  const h = guestHarness()
  h.install(MM_CSS)
  h.install(MM_CSS)
  h.install(MM_CSS)
  assert.equal(h.observers.length, 1, 'тот же текст CSS переиспользует единственную подписку')
  assert.deepEqual(h.live().map(item => item.targets.map(t => t.target)), [[h.document.documentElement]])
  // Правила с другим текстом пересоздают подписку (а не добавляют вторую).
  h.install(MM_CSS + '\n.channel-header{display:none!important}')
  assert.equal(h.live().length, 1, 'живой наблюдатель всегда один')
})

/* ---------- shell: применение на dom-ready, гейт первого кадра ---------- */

function makeView() {
  const listeners = new Map()
  const classes = new Set()
  return {
    isConnected: true,
    dataset: {},
    __chatHubNavigationEpoch: 0,
    __hubRole: 'pin',
    __hubInstance: 'test:pin',
    classList: {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name)
    },
    classes,
    addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn) },
    emit(name) { for (const fn of [...(listeners.get(name) || [])]) fn() },
    getURL: () => 'https://fixture.invalid/chat',
    setZoomFactor() {},
    focus() {},
    executeJavaScript() { return Promise.resolve(true) }
  }
}

// Стенд пин-вьюхи: настоящие ensurePinView/applyColumnTweaks/гейт, фальшивые
// часы и фабрика webview. modes — очередь поведения executeJavaScript.
function pinHarness(serviceId = 'tg', modes = []) {
  let seq = 0
  let now = 1000
  const timers = new Map()
  const calls = []
  const loads = []
  const behaviour = [...modes]
  const pending = []
  const view = makeView()
  view.executeJavaScript = code => {
    calls.push({ code, at: now })
    const mode = behaviour.shift() || 'ok'
    if (mode === 'throw') throw new Error('synthetic document is not ready')
    if (mode === 'reject') return Promise.reject(new Error('synthetic guest failure'))
    if (mode === 'defer') return new Promise(resolve => { pending.push(resolve) })
    return Promise.resolve(true)
  }
  const pin = { id: 'p', serviceId, title: 'Synthetic', url: 'https://fixture.invalid/chat' }
  const state = {
    cfg: {
      services: [{ id: serviceId, name: 'Synthetic', partition: 'persist:test' }],
      pinned: [pin],
      columnCss: { mm: MM_CSS, tg: TG_CSS },
      zoom: {},
      selectedPinId: 'p',
      pinBackgroundActive: false
    },
    pinViews: {},
    lastUsed: {},
    activePinId: 'p'
  }
  const ctx = vm.createContext({
    state, pin, console, Promise, Set, Map, Object, Number, String, Math, JSON, Error,
    setTimeout(fn, delay) { const id = ++seq; timers.set(id, { fn, delay, at: now + delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    document: { getElementById: () => ({ appendChild() {} }), querySelector: () => null },
    createHubWebview: () => view,
    enqueueLoad(wv, url, opts) { loads.push({ url, opts }) },
    captureSvcIcon() {},
    ensureCssProbe() {},
    getChatNameFor: async () => '',
    readMaxRemoteTitle: async () => null,
    pinMatches: () => false,
    shouldAutoRenameTitle: () => false,
    isUsernameFallbackName: () => false,
    saveConfig: async () => {}
  })
  const gateMaxMs = Number(extractConst('PIN_CSS_GATE_MAX_MS'))
  vm.runInContext('const PIN_CSS_GATE_MAX_MS = ' + gateMaxMs, ctx)
  for (const name of ['__chatHubApplyCss', 'ydxHideCssFor', 'columnCssForService', 'holdPinCssGate', 'releasePinCssGate', 'applyColumnTweaks', 'ensurePinView']) {
    vm.runInContext(extract(name), ctx)
  }
  const cssCalls = () => calls.filter(item => item.code.indexOf('__chatHubApplyCss') >= 0)
  return {
    ctx, state, pin, view, calls, timers, loads, pending,
    get now() { return now },
    ensure: () => ctx.ensurePinView(pin),
    cssCalls,
    resolvePending(index) { const resolve = pending[index]; if (resolve) resolve(true) },
    // Паузы цепочки повторов CSS. Страховочный таймер гейта (PIN_CSS_GATE_MAX_MS)
    // сюда не входит: он не переприменяет правила, а лишь открывает вьюху.
    delays: () => [...timers.values()].map(item => item.delay).filter(delay => delay !== gateMaxMs),
    // Прокрутка часов: выполняются только таймеры, у которых истёк срок.
    runDue() {
      const due = [...timers.entries()].filter(([, item]) => item.at <= now).sort((a, b) => a[1].at - b[1].at)
      for (const [id, item] of due) { timers.delete(id); now = item.at; item.fn() }
      return due.length
    },
    runAll() {
      let fired = 0
      for (let guard = 0; guard < 100 && timers.size; guard++) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        timers.delete(next[0])
        now = next[1].at
        next[1].fn()
        fired++
        if (!timers.size) break
      }
      return fired
    },
    advance(ms) { now += ms }
  }
}

test('пин-вьюха: до dom-ready правил нет, вьюха скрыта — панель не может попасть в кадр', () => {
  const h = pinHarness('mm')
  const view = h.ensure()
  assert.equal(h.cssCalls().length, 0, 'до появления документа применять нечего')
  assert.equal(view.classList.contains('css-pending'), true, 'гейт первого кадра закрыт ещё до загрузки')
  assert.equal(h.loads.length, 1, 'очередь получила задание загрузки')
  view.emit('did-start-loading')
  assert.equal(h.cssCalls().length, 0)
  assert.equal(view.classList.contains('css-pending'), true, 'новый документ снова скрыт до правил')
})

test('пин-вьюха: CSS применён на dom-ready, без ожидания 2,5 с и без повторов', async () => {
  const h = pinHarness('mm')
  const view = h.ensure()
  view.emit('did-start-loading')
  const readyAt = h.now
  view.emit('dom-ready')
  await flush()
  assert.equal(h.cssCalls().length, 1, 'правила применены по готовности документа')
  assert.equal(h.cssCalls()[0].at - readyAt, 0, 'задержка применения 0 мс, а не 2500')
  assert.equal(view.classList.contains('css-pending'), false, 'первый видимый кадр — уже без панели')
  // Все таймеры вьюхи (у MM это ещё и закрытие RHS через 2,5 с) не должны
  // переприменять правила: документ уже принял их.
  h.advance(10000)
  h.runAll()
  await flush()
  assert.equal(h.cssCalls().length, 1, 'ни один таймер не переприменяет правила')
})

test('пин-вьюха: успешное применение не оставляет ни одного таймера повторов', async () => {
  const h = pinHarness('tg')
  const view = h.ensure()
  view.emit('did-start-loading')
  view.emit('dom-ready')
  await flush()
  assert.equal(h.cssCalls().length, 1)
  assert.deepEqual(h.delays(), [], 'у принявшего правила документа нет цепочки повторов')
  assert.equal(view.classList.contains('css-pending'), false)
})

test('пин-вьюха: каждая навигация применяет правила заново ровно один раз', async () => {
  const h = pinHarness('tg')
  const view = h.ensure()
  view.emit('did-start-loading')
  view.emit('dom-ready')
  await flush()
  assert.equal(h.cssCalls().length, 1)
  assert.equal(view.classList.contains('css-pending'), false)
  // Новый документ: гейт снова закрыт, правила применяются в новом поколении.
  view.emit('did-start-loading')
  assert.equal(view.classList.contains('css-pending'), true, 'навигация снова прячет вьюху')
  view.emit('dom-ready')
  await flush()
  assert.equal(h.cssCalls().length, 2, 'каждая навигация — одно применение')
  assert.equal(view.classList.contains('css-pending'), false)
  // Повторные события готовности в том же документе не дублируют запуск.
  view.emit('dom-ready')
  view.emit('dom-ready')
  await flush()
  assert.equal(h.cssCalls().length, 2, 'вторая готовность того же документа не запускает копию')
})

test('пин-вьюха: вызов не дошёл до документа — дожим через 150 мс, а не 2,5 с', async () => {
  const h = pinHarness('tg', ['throw'])
  const view = h.ensure()
  view.emit('did-start-loading')
  view.emit('dom-ready')
  await flush()
  assert.equal(h.cssCalls().length, 1)
  assert.deepEqual(h.delays(), [150], 'первый дожим — 150 мс')
  assert.equal(view.classList.contains('css-pending'), true, 'вьюха ждёт правил')
  h.advance(150)
  h.runDue()
  await flush()
  assert.equal(h.cssCalls().length, 2, 'повтор дошёл до документа')
  assert.equal(view.classList.contains('css-pending'), false, 'успешное применение открывает вьюху')
  assert.deepEqual(h.delays(), [], 'после успеха цепочка повторов не продолжается')
})

test('пин-вьюха: неудачные попытки идут с нарастающей паузой и заканчиваются', async () => {
  const h = pinHarness('tg', ['reject', 'reject', 'reject', 'reject', 'reject'])
  const view = h.ensure()
  view.emit('did-start-loading')
  view.emit('dom-ready')
  await flush()
  assert.deepEqual(h.delays(), [150])
  h.advance(150); h.runDue(); await flush()
  assert.deepEqual(h.delays(), [400])
  h.advance(400); h.runDue(); await flush()
  assert.deepEqual(h.delays(), [900])
  h.advance(900); h.runDue(); await flush()
  assert.deepEqual(h.delays(), [1800])
  h.advance(1800); h.runDue(); await flush()
  assert.deepEqual(h.delays(), [], 'после последней попытки цепочки нет')
  assert.equal(h.cssCalls().length, 5)
  // Гость так и не принял правила: загрузка закончилась — вьюху показываем.
  assert.equal(view.classList.contains('css-pending'), true)
  view.emit('did-stop-loading')
  assert.equal(view.classList.contains('css-pending'), false, 'страница ошибки/загрузки видна пользователю')
})

test('пин-вьюха: ответ прошлого документа не открывает новую навигацию', async () => {
  const h = pinHarness('tg', ['defer'])
  const view = h.ensure()
  view.emit('did-start-loading')
  view.emit('dom-ready')
  await flush()
  assert.equal(h.cssCalls().length, 1)
  assert.equal(view.classList.contains('css-pending'), true, 'ждём ответа документа')
  // Документ сменился, пока ответ не пришёл: старый ответ не должен открыть вьюху.
  view.emit('did-start-loading')
  h.resolvePending(0)
  await flush()
  assert.equal(view.classList.contains('css-pending'), true, 'гейт новой навигации остался закрыт')
  // Новый документ применяет правила сам и только тогда открывает вьюху.
  view.emit('dom-ready')
  await flush()
  assert.equal(h.cssCalls().length, 2)
  assert.equal(view.classList.contains('css-pending'), false)
})

test('пин-вьюха: переход внутри SPA переприменяет правила без новой цепочки', async () => {
  const h = pinHarness('tg')
  const view = h.ensure()
  view.emit('did-start-loading')
  view.emit('dom-ready')
  await flush()
  const applied = h.cssCalls().length
  view.emit('did-navigate-in-page')
  await flush()
  assert.equal(h.cssCalls().length, applied, 'применение отложено обработчиком на 400 мс')
  h.advance(400)
  h.runDue()
  await flush()
  assert.equal(h.cssCalls().length, applied + 1, 'переход внутри SPA применяет правила заново')
  assert.deepEqual(h.delays(), [], 'принудительный запуск не заводит цепочку повторов')
})

/* ---------- CSS гейта ---------- */

test('CSS: гейт перебивает показ активной вьюхи и не прячет гостя от кадров', () => {
  const active = styles.indexOf('.chat-webview.active {')
  const gate = styles.indexOf('.chat-webview.active.css-pending')
  assert.ok(active >= 0, 'правило активной вьюхи на месте')
  assert.ok(gate > active, 'правило гейта идёт после .active и перебивает его specificity')
  const rule = styles.slice(gate, styles.indexOf('}', gate))
  assert.ok(/opacity:\s*0/.test(rule), 'вьюха именно невидима')
  assert.ok(!/visibility:\s*hidden/.test(rule) && !/display:\s*none/.test(rule),
    'visibility/display лишили бы гостя кадров (виртуальный список TG)')
})
