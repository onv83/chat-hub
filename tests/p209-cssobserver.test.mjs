// P2-09: CSS-наблюдатель и страховочные таймеры. Офлайн: реальный Electron,
// сеть, чаты и профили не используются. Исполняются настоящие функции renderer.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
const source = readFileSync(new URL('../renderer.js', import.meta.url), 'utf8')

function extract(name) {
  const start = source.search(new RegExp('^(?:async )?function ' + name + '\\\(', 'm'))
  assert.ok(start >= 0, name)
  const end = source.indexOf('\n}', start)
  assert.ok(end > start, name)
  return source.slice(start, end + 2)
}

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }

/* ---------- CSS-наблюдатель: панели, разбор правил, добавленные узлы ---------- */

class FakeStyle {
  constructor() { this.values = new Map(); this.writes = 0 }
  setProperty(name, value, priority) {
    this.values.set(name, { value: cssValue(name, value), priority: priority || '' })
    this.writes += 1
  }
  getPropertyValue(name) { return (this.values.get(name) || {}).value || '' }
  getPropertyPriority(name) { return (this.values.get(name) || {}).priority || '' }
}
function cssValue(name, value) {
  const v = String(value).trim().toLowerCase()
  if (/^(margin|padding|top|right|bottom|left|width|height)$/.test(name) && /^0(?:px)?$/.test(v)) return '0px'
  return v
}
class El {
  constructor(tag, classes = [], children = []) {
    this.nodeType = 1
    this.tag = tag
    this.classes = classes
    this.children = children
    this.parent = null
    this.isConnected = true
    this.style = new FakeStyle()
    for (const child of children) child.parent = this
  }
  appendChild(child) { this.children.push(child); child.parent = this; return child }
  contains(node) {
    let current = node
    while (current) {
      if (current === this) return true
      current = current.parent
    }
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
function matchSimple(el, selector) {
  selector = selector.trim()
  const cls = /\.([A-Za-z0-9_-]+)/.exec(selector)
  if (cls && !el.classes.includes(cls[1])) return false
  const id = /#([A-Za-z0-9_-]+)/.exec(selector)
  if (id && el.id !== id[1]) return false
  const attr = /\[class\*="([^"]+)"\]/.exec(selector)
  if (attr && !el.classes.some(name => name.includes(attr[1]))) return false
  const tag = /^[A-Za-z][A-Za-z0-9_-]*/.exec(selector)
  if (tag && tag[0].toLowerCase() !== String(el.tag).toLowerCase()) return false
  return true
}
function matchSelector(el, selector) {
  for (const raw of String(selector).split(',')) {
    const part = raw.trim()
    if (!part) continue
    if (part.includes('>')) {
      const [parentSel, childSel] = part.split('>').map(s => s.trim())
      if (matchSimple(el, childSel) && el.parent && matchSimple(el.parent, parentSel)) return true
      continue
    }
    const parts = part.split(/\s+/)
    if (parts.length > 1) {
      const last = parts.pop()
      if (!matchSimple(el, last)) continue
      let ancestor = el.parent
      while (ancestor && parts.length) {
        if (matchSimple(ancestor, parts.pop())) ancestor = ancestor.parent
        else ancestor = ancestor.parent
      }
      if (!parts.length) return true
      continue
    }
    if (matchSimple(el, part)) return true
  }
  return false
}
function cssHarness() {
  const stats = { queries: 0 }
  const observers = []
  let nextId = 0
  const timers = new Map(), frames = new Map(), intervals = new Map()
  const root = new El('html')
  const body = root.appendChild(new El('body'))
  const document = {
    documentElement: root,
    body,
    createElement: () => new El('div'),
    querySelectorAll(selector) {
      stats.queries += 1
      const all = []
      const visit = node => { for (const child of node.children) { all.push(child); visit(child) } }
      visit(root)
      return all.filter(el => matchSelector(el, selector))
    }
  }
  class FakeObserver {
    constructor(cb) { this.cb = cb; this.targets = []; observers.push(this) }
    observe(target, options) { this.targets.push({ target, options }) }
    disconnect() { this.targets = [] }
  }
  const window = {}
  const ctx = vm.createContext({
    window, document, MutationObserver: FakeObserver, console, Array, String, JSON, Promise, Set, Map,
    Date: class extends Date { static now() { return 1000 } },
    setTimeout(fn) { const id = ++nextId; timers.set(id, fn); return id },
    clearTimeout(id) { timers.delete(id) },
    setInterval(fn) { const id = ++nextId; intervals.set(id, fn); return id },
    clearInterval(id) { intervals.delete(id) },
    requestAnimationFrame(fn) { const id = ++nextId; frames.set(id, fn); return id },
    cancelAnimationFrame(id) { frames.delete(id) }
  })
  vm.runInContext(extract('__chatHubApplyCss'), ctx)
  return {
    ctx, window, document, root, body, stats, observers,
    timers, frames, intervals,
    install: css => ctx.__chatHubApplyCss(css),
    runFrame: () => { for (const [id, fn] of [...frames]) { frames.delete(id); fn() } },
    runTimer: () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn() } }
  }
}

test('P2-09 CSS observer: наблюдает панели, а не документ и не ленту', () => {
  const h = cssHarness()
  const app = h.body.appendChild(new El('div', ['app']))
  const panel = app.appendChild(new El('div', ['panel']))
  const feed = h.body.appendChild(new El('div', ['feed']))
  h.install('.app{margin:0}.panel{display:none}')
  const observer = h.observers.at(-1)
  assert.ok(observer, 'observer installed')
  assert.deepEqual(observer.targets.map(t => t.target), [panel])
  assert.ok(!observer.targets.some(t => t.target === h.document.documentElement || t.target === h.body || t.target === feed))
  const queries = h.stats.queries
  const writes = panel.style.writes
  const message = feed.appendChild(new El('div', ['message']))
  observer.cb([{ type: 'childList', target: feed, addedNodes: [message] }])
  h.runFrame()
  assert.equal(h.stats.queries, queries, 'feed change must not start a document sweep')
  assert.equal(panel.style.writes, writes, 'panel is not rewritten from a feed change')
  assert.equal(message.style.writes, 0)
})

test('P2-09 CSS observer: правила разбираются один раз, неизменившиеся свойства не пишутся', () => {
  const h = cssHarness()
  const panel = h.body.appendChild(new El('div', ['panel']))
  h.install('.panel{display:none;margin:0}')
  const box = h.window.__chatHubCssState
  const rules = box.rules
  assert.ok(h.window.__chatHubCssTimer, 'fallback interval stays installed')
  const writes = panel.style.writes
  assert.equal(writes, 2)
  h.install('.panel{display:none;margin:0}')
  assert.equal(box.rules, rules, 'same CSS reuses parsed rules')
  assert.equal(panel.style.writes, writes, 'unchanged properties are not rewritten')
  panel.style.setProperty('display', 'block', '')
  const afterChange = panel.style.writes
  h.install('.panel{display:none;margin:0}')
  assert.equal(panel.style.writes, afterChange + 1, 'only the changed property is written')
  assert.equal(panel.style.getPropertyValue('margin'), '0px')
})

test('P2-09 CSS observer: добавленный узел стилизуется без общего обхода', () => {
  const h = cssHarness()
  const panel = h.body.appendChild(new El('div', ['panel']))
  h.install('.panel{display:none}.badge{color:red}')
  const observer = h.observers.at(-1)
  const queries = h.stats.queries
  const badge = panel.appendChild(new El('span', ['badge']))
  observer.cb([{ type: 'childList', target: panel, addedNodes: [badge] }])
  h.runFrame()
  assert.equal(badge.style.getPropertyValue('color'), 'red')
  assert.equal(h.stats.queries, queries, 'added node is handled without document.querySelectorAll')
  assert.deepEqual(observer.targets.map(t => t.target), [panel], 'nested added node does not replace the panel root')
  // Повторное событие в том же кадре — одна отложенная работа, а не очередь.
  const second = panel.appendChild(new El('span', ['badge']))
  observer.cb([{ type: 'childList', target: panel, addedNodes: [second] }])
  observer.cb([{ type: 'childList', target: panel, addedNodes: [second] }])
  assert.equal(h.frames.size, 1, 'one pending frame per observer event batch')
  h.runFrame()
  assert.equal(second.style.getPropertyValue('color'), 'red')
})

/* ---------- один контроллер CSS-проверок на все пин-вьюхи ---------- */

function probeHarness(count, answer = true) {
  let now = 100000, seq = 0
  const timers = new Map(), intervals = new Map(), calls = {}, repairs = []
  const pinned = []
  const state = { cfg: { services: [{ id: 'mm' }], pinned, columnCss: {} }, pinViews: {} }
  const replies = {}
  for (let i = 0; i < count; i++) {
    const id = 'p' + i
    pinned.push({ id, serviceId: 'mm', url: 'https://fixture.invalid/' + i })
    calls[id] = 0
    replies[id] = () => Promise.resolve(answer)
    state.pinViews[id] = {
      isConnected: true,
      __chatHubNavigationEpoch: 0,
      executeJavaScript() { calls[id] += 1; return replies[id]() }
    }
  }
  const ctx = vm.createContext({
    state, console, Promise, Set, Map, Object, Number, String, Math,
    Date: class extends Date { static now() { return now } },
    setTimeout(fn, delay) { const id = ++seq; timers.set(id, { fn, at: now + delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    setInterval(fn) { const id = ++seq; intervals.set(id, fn); return id },
    clearInterval(id) { intervals.delete(id) },
    applyColumnTweaks(...args) { repairs.push(args) }
  })
  for (const line of source.match(/^const CSS_PROBE_[A-Z_]+ = .*$/gm) || []) vm.runInContext(line, ctx)
  vm.runInContext(source.match(/^const cssProbeController = .*$/m)[0], ctx)
  for (const name of ['cssProbeEntry', 'cssProbeDue', 'cssProbeRetryDelay', 'cssProbeFailed', 'cssProbeSweep', 'ensureCssProbe']) {
    vm.runInContext(extract(name), ctx)
  }
  return {
    ctx, state, calls, repairs, timers, intervals,
    get now() { return now },
    set now(value) { now = value },
    tick() { for (const fn of [...intervals.values()]) fn() }
  }
}

test('P2-09 CSS probe: N вьюх делят один таймер и одну проверку на поколение', async () => {
  const h = probeHarness(60)
  h.ctx.ensureCssProbe()
  h.ctx.ensureCssProbe()
  assert.equal(h.intervals.size, 1, 'one shared timer regardless of view count')
  for (let i = 0; i < 100; i++) { h.tick(); await flush() }
  assert.deepEqual(Object.values(h.calls), Array(60).fill(1), 'one physical check per view, not per tick')
})

test('P2-09 CSS probe: ensurePinView for many views creates one shared timer', () => {
  let seq = 0
  const intervals = new Map()
  const pins = Array.from({ length: 20 }, (_, i) => ({ id: 'v' + i, serviceId: 'tg', url: 'https://fixture.invalid/' + i }))
  const state = { cfg: { services: [{ id: 'tg' }], pinned: pins, columnCss: {} }, pinViews: {}, svcViews: {}, activePinId: '' }
  class View {
    constructor() { this.isConnected = true; this.dataset = {}; this.attributes = {}; this.listeners = new Map() }
    setAttribute(name, value) { this.attributes[name] = value }
    addEventListener(name, fn) { if (!this.listeners.has(name)) this.listeners.set(name, []); this.listeners.get(name).push(fn) }
    removeEventListener() {}
  }
  const ctx = vm.createContext({
    state, console, Promise, Set, Map, Object, Number, String, Math,
    document: {
      createElement: () => new View(),
      getElementById: () => ({ appendChild() {} })
    },
    setTimeout(fn) { return ++seq }, clearTimeout() {},
    setInterval(fn) { const id = ++seq; intervals.set(id, fn); return id }, clearInterval() {},
    enqueueLoad() {},
    applyColumnTweaks() {},
    pinFirstFrameGateNeeded() { return false },
    holdPinFirstFrame() {},
    ensureCssProbe() { return undefined },
    captureSvcIcon() {},
    // Фабрика webview в этом тесте не проверяется: важен один общий таймер
    // CSS-наблюдателя на 20 представлений избранного.
    createHubWebview(options) {
      const view = new View()
      view.__hubRole = options && options.role
      view.__hubInstance = 'test:' + seq++
      return view
    }
  })
  for (const line of source.match(/^const CSS_PROBE_[A-Z_]+ = .*$/gm) || []) vm.runInContext(line, ctx)
  vm.runInContext(source.match(/^const cssProbeController = .*$/m)[0], ctx)
  for (const name of ['cssProbeEntry', 'cssProbeDue', 'cssProbeRetryDelay', 'cssProbeFailed', 'cssProbeSweep', 'ensureCssProbe', 'ensurePinView']) {
    vm.runInContext(extract(name), ctx)
  }
  for (const pin of pins) ctx.ensurePinView(pin)
  assert.equal(Object.keys(state.pinViews).length, 20)
  assert.equal(intervals.size, 1, '20 pin views do not create 20 periodic timers')
})

test('P2-09 CSS probe: после неудачи повтор редкий, новое поколение проверяется сразу', async () => {
  const h = probeHarness(1, false)
  h.ctx.ensureCssProbe()
  h.tick()
  await flush()
  assert.equal(h.calls.p0, 1)
  h.now += 5000
  h.tick()
  await flush()
  assert.equal(h.calls.p0, 1, 'no 5-second retry loop for a failed view')
  h.now += 60000
  h.tick()
  await flush()
  assert.equal(h.calls.p0, 2, 'rare retry after the backoff')
  h.state.pinViews.p0.__chatHubNavigationEpoch = 1
  h.now += 1000
  h.tick()
  await flush()
  assert.equal(h.calls.p0, 3, 'new document generation is probed once')
})

/* ---------- Телемост: один запуск на поколение документа ---------- */

function ydxHarness() {
  let seq = 0
  const timers = new Map()
  const calls = [], resolvers = []
  const view = {
    isConnected: true,
    __chatHubNavigationEpoch: 0,
    listeners: new Map(),
    addEventListener(name, fn) { if (!this.listeners.has(name)) this.listeners.set(name, []); this.listeners.get(name).push(fn) },
    emit(name) { for (const fn of [...(this.listeners.get(name) || [])]) fn() },
    executeJavaScript(code) {
      calls.push(code)
      return new Promise(resolve => resolvers.push(resolve))
    }
  }
  const ctx = vm.createContext({
    view, console, Promise, Set, Map, Object, Number, String, Math,
    setTimeout(fn) { const id = ++seq; timers.set(id, fn); return id },
    clearTimeout(id) { timers.delete(id) },
    __chatHubApplyCss(css) { return true }
  })
  for (const name of ['ydxHideCssFor', 'applyYdxHideCss', 'wireYdxHide']) vm.runInContext(extract(name), ctx)
  return { ctx, view, calls, resolvers, timers }
}

test('P2-09 Telemost: запуск один — по готовности документа, без дубля на did-finish-load', async () => {
  const h = ydxHarness()
  h.ctx.wireYdxHide(h.view, 'ydx')
  assert.equal(h.calls.length, 0, 'wire does not eval before the document is ready')
  h.view.emit('dom-ready')
  assert.equal(h.calls.length, 1, 'dom-ready launches once')
  h.view.emit('did-finish-load')
  assert.equal(h.calls.length, 1, 'did-finish-load reuses the same generation')
  h.resolvers[0](true)
  await flush()
  h.view.emit('dom-ready')
  assert.equal(h.calls.length, 1, 'settled generation is not launched again')
  assert.equal(h.timers.size, 1, 'one retry chain per generation')
  h.view.emit('did-start-loading')
  h.view.emit('dom-ready')
  assert.equal(h.calls.length, 2, 'new document generation launches once')
  h.view.emit('did-finish-load')
  assert.equal(h.calls.length, 2)
})

function columnHarness() {
  let seq = 0
  const timers = new Map()
  const calls = []
  const view = {
    isConnected: true,
    __chatHubNavigationEpoch: 0,
    __chatHubDomReady: true,
    executeJavaScript(code) {
      calls.push(code)
      const match = /\)\(("(?:[^"\\]|\\.)*")\)\s*$/.exec(code)
      let cssLength = 0
      try { cssLength = String(JSON.parse(match[1])).length } catch (e) { cssLength = 0 }
      return Promise.resolve(JSON.stringify({ ok: true, rules: 3, css: cssLength, leaks: 0, pendingHides: 0, wildcard: false, generation: 1 }))
    },
    getURL: () => 'https://telemost.yandex.ru/chats/x',
    setZoomFactor() {}
  }
  const pin = { id: 'p', serviceId: 'ydx', title: 'Synthetic', url: 'https://telemost.yandex.ru/chats/x' }
  const state = { cfg: { services: [{ id: 'ydx', name: 'Телемост' }], pinned: [pin], columnCss: {}, zoom: {}, selectedPinId: '' } }
  const ctx = vm.createContext({
    state, view, pin, console, Promise, Set, Map, Object, Number, String, Math,
    setTimeout(fn, delay) { const id = ++seq; timers.set(id, { fn, at: delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    document: { querySelector: () => null },
    getChatNameFor: async () => '',
    pinMatches: () => false,
    releasePinFirstFrame() {},
    saveConfig: async () => {},
    shouldAutoRenameTitle: () => false,
    isUsernameFallbackName: () => false,
    __chatHubApplyCss(css) { return true }
  })
  for (const name of ['ydxHideCssFor', 'columnCssForService', 'parseCssConfirmation', 'cssConfirmationOk', 'applyColumnTweaks']) vm.runInContext(extract(name), ctx)
  return { ctx, view, pin, calls, timers }
}

test('P2-09 Telemost pin view: одно применение на поколение, без повтора через 2,5 с', async () => {
  const h = columnHarness()
  await h.ctx.applyColumnTweaks(h.view, h.pin)
  await h.ctx.applyColumnTweaks(h.view, h.pin)
  assert.equal(h.calls.length, 1, 'second readiness event does not launch a duplicate')
  assert.equal(h.timers.size, 0, 'a document that accepted the rules gets no 2,5 s repeat chain')
  h.view.__chatHubNavigationEpoch = 1
  await h.ctx.applyColumnTweaks(h.view, h.pin)
  assert.equal(h.calls.length, 2, 'new generation applies again')
  // Принудительный запуск (переход внутри SPA, страховка cssProbe) применяет
  // правила сразу и не заводит собственную цепочку повторов.
  await h.ctx.applyColumnTweaks(h.view, h.pin, 4)
  assert.equal(h.calls.length, 3, 'forced refresh runs immediately')
  assert.equal(h.timers.size, 0, 'forced refresh never arms retries')
})

test('P2-09 Telemost: скрываются только промо самого клиента, без широких правил', () => {
  const h = ydxHarness()
  const css = h.ctx.ydxHideCssFor('ydx')
  const promo = ['.Orb-OnboardingPopover', '.promozavr-anchor-more-button', '.yamb-home-hub-page__promo']
  for (const selector of promo) assert.ok(css.includes(selector), 'нет селектора ' + selector)
  // Каждое промо-правило гасит только display и только с !important.
  for (const chunk of css.split('}')) {
    if (!promo.some(selector => chunk.includes(selector))) continue
    assert.match(chunk, /display:\s*none\s*!important/, 'нет display:none !important в ' + chunk.trim())
  }
  // Существующее скрытие рельса не сломано.
  assert.ok(css.includes('[class*="GlobalBarRoot"]'), 'рельс GlobalBarRoot на месте')
  assert.ok(css.includes('.yamb-global-bar'), 'рельс yamb-global-bar на месте')
  // Никаких широких правил: иначе скрылись бы и полезные подсказки клиента.
  assert.doesNotMatch(css, /\[\s*class\s*[*^$|~]?=\s*["']?[^\]]*popover/i)
  assert.doesNotMatch(css, /:has\(/i)
  // Другие сервисы возвращают прежнее пустое значение — без этих правил.
  for (const id of ['tg', 'mm', 'max', 'unknown']) {
    const other = h.ctx.ydxHideCssFor(id)
    assert.equal(other, '', id)
    for (const selector of promo) assert.ok(!other.includes(selector), id + ': ' + selector)
  }
})
