// tests/regression-0.5.6.test.mjs — регрессии на подтверждённые дефекты 0.5.6.
//
// Группа B: сначала КРАСНЫЕ на снимке 0.5.6 (11a0d1d), затем зелёные после фикса.
//   B1 первый кадр пин-вьюхи: при открытии чата из избранного на ~секунду видна
//      панель/список мессенджера — CSS применяется только на dom-ready, гейта
//      первого кадра нет. Контракт: вьюха невидима (класс css-pending) до
//      успешного __chatHubApplyCss, видима сразу после успеха; страховка 4 с,
//      чтобы зависший гость не оставил чат невидимым навсегда.
//   B2 сервисная вкладка: columnCss — настройка вида чата в «Избранном», к
//      svc-вкладке применяться не должна (в 0.6.x её применение оставило
//      сервисные вкладки без списков чатов). Список чатов остаётся видимым.
//   B3 хвост приоритетного опроса: при priorityPollingEnabled чат вне TOP-N
//      обновлялся до 5 минут (slowBatch = ceil(n/60), повтор не чаще 300 с).
//      Требование: любой чат прочитан не позже чем через 60 с при текущих
//      интервалах (MM 15 с, остальные 5 с).
//
// Синтетика: ни Electron, ни сети, ни реальных чатов. Функции берутся из
// исходника renderer.js, гостевые скрипты исполняются в vm с фейковым DOM.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = fs.readFileSync(path.join(ROOT, 'renderer.js'), 'utf8')
const CSS = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8')

function extract(name) {
  const start = SRC.search(new RegExp('(?:async )?function ' + name + '\\('))
  assert.ok(start >= 0, 'функция не найдена в renderer.js: ' + name)
  const end = SRC.slice(start + 1).search(/\n(?:async )?function /)
  return SRC.slice(start, end < 0 ? undefined : start + 1 + end)
}

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }

class View {
  constructor() {
    this.isConnected = true
    this.dataset = {}
    this.attributes = {}
    this.listeners = new Map()
    this.srcAtAssign = []
    const classes = new Set()
    this.classList = {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); return classes.has(name) }
    }
  }
  addEventListener(type, cb, options) {
    const list = this.listeners.get(type) || []
    list.push({ cb, once: !!(options && options.once) })
    this.listeners.set(type, list)
  }
  removeEventListener(type, cb) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(entry => entry.cb !== cb))
  }
  emit(type) {
    for (const entry of [...(this.listeners.get(type) || [])]) {
      if (entry.once) this.removeEventListener(type, entry.cb)
      entry.cb()
    }
  }
  setAttribute(key, value) {
    this.attributes[key] = value
    if (key === 'src') this.srcAtAssign.push({ url: value, gated: this.classList.contains('css-pending') })
  }
  getURL() { return this.attributes.src || '' }
  insertCSS() {}
  setZoomFactor() {}
  remove() { this.isConnected = false }
}

// Гостевая страница мессенджера: список чатов и панель, которые скрывает
// пользовательский columnCss. Запоминаем, какие inline-правила реально легли
// на список, — это и есть «видимый кадр с панелью».
function guestPage() {
  const listStyle = {}
  const page = {
    window: {},
    document: {
      documentElement: {},
      querySelectorAll(selector) {
        if (/chatlist-parts|column-left|navigation|GlobalBarRoot|yamb-global-bar/.test(selector)) {
          return [{ style: { setProperty: (key, value, priority) => { listStyle[key] = value + (priority ? ' !' + priority : '') } } }]
        }
        return []
      }
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {}
  }
  const context = vm.createContext(page)
  return { context, listStyle }
}

function pinHarness({ columnCss = {}, hangGuest = false, services = ['tg', 'ydx'] } = {}) {
  const timers = new Map()
  let seq = 0
  const guests = new Map()
  const state = {
    cfg: {
      services: services.map(id => ({ id, partition: 'persist:' + id, url: 'https://' + id + '.example/' })),
      columnCss,
      pinned: [],
      zoom: {},
      selectedPinId: '',
      pinBackgroundActive: false
    },
    pinViews: {},
    lastUsed: {},
    svcViews: {},
    activePinId: ''
  }
  const document = {
    getElementById: () => ({ appendChild() {} }),
    createElement: () => {
      const view = new View()
      view.executeJavaScript = code => {
        if (hangGuest) return new Promise(() => {})   // гость завис: ответа не будет
        const guest = guestPage()
        guests.set(view, guest)
        return Promise.resolve(new vm.Script(code).runInContext(guest.context))
      }
      return view
    },
    querySelector: () => null
  }
  const ctx = vm.createContext({
    state, document, console, setTimeout: (fn, delay) => { const id = ++seq; timers.set(id, { fn, at: delay || 0 }); return id },
    clearTimeout: id => timers.delete(id),
    setInterval: () => ++seq,
    clearInterval: () => {},
    applyColumnTweaks: null,
    captureSvcIcon() {},
    getChatNameFor: async () => '',
    saveConfig: async () => {}
  })
  // Хелперы гейта первого кадра появляются вместе с фиксом. На базе их нет —
  // подставляем нейтральные заглушки, чтобы код под тестом реально отработал,
  // а утверждение упало по ПОВЕДЕНИЮ (нет класса/видимого кадра), а не по
  // «функция не найдена»: иначе красный тест ничего не говорит о дефекте.
  const FALLBACKS = {
    pinFirstFrameGateNeeded: 'function pinFirstFrameGateNeeded() { return false }',
    holdPinFirstFrame: 'function holdPinFirstFrame() { return false }',
    releasePinFirstFrame: 'function releasePinFirstFrame() {}'
  }
  for (const name of ['ydxHideCssFor', 'columnCssForService', '__chatHubApplyCss', 'applyYdxHideCss', 'wireYdxHide',
    'pinFirstFrameGateNeeded', 'holdPinFirstFrame', 'releasePinFirstFrame',
    'applyColumnTweaks', 'enqueueLoad', 'pumpPreload', 'ensurePinView', 'destroyPinView']) {
    let source
    try { source = extract(name) } catch (error) { source = FALLBACKS[name] }
    assert.ok(source, 'функция не найдена в renderer.js: ' + name)
    vm.runInContext(source, ctx)
  }
  vm.runInContext('const preloadQueue = []; let preloadBusy = false', ctx)
  return {
    ctx, state, document, guests, timers,
    pin(serviceId, id = 'pin-' + serviceId) {
      const p = { id, serviceId, url: 'https://' + serviceId + '.example/#chat' }
      state.cfg.pinned.push(p)
      return p
    },
    serviceView(serviceId) {
      const view = new View()
      view.executeJavaScript = code => {
        const guest = guestPage()
        guests.set(view, guest)
        return Promise.resolve(new vm.Script(code).runInContext(guest.context))
      }
      state.svcViews[serviceId] = view
      return view
    },
    runTimers() { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn() } }
  }
}

/* ------------------------------------------------------------------ B1 */
test('B1: пин-вьюха невидима до применения columnCss и видима сразу после успеха', async () => {
  const h = pinHarness({ columnCss: { tg: '.chatlist-parts{display:none !important}' } })
  const pin = h.pin('tg')
  const view = h.ctx.ensurePinView(pin)

  assert.equal(view.classList.contains('css-pending'), true,
    'до первого успешного __chatHubApplyCss вьюха обязана быть невидимой')
  assert.equal(view.srcAtAssign.length, 1)
  assert.equal(view.srcAtAssign[0].gated, true,
    'гейт включён ДО навигации: гость не успевает показать панель первым кадром')

  view.emit('dom-ready')
  await flush()
  const guest = h.guests.get(view)
  assert.equal(guest.listStyle.display, 'none !important', 'правила columnCss реально применены в госте')
  assert.equal(view.classList.contains('css-pending'), false,
    'после успешного применения правил вьюха сразу видима')
})

test('B1: зависший гость не оставляет вьюху невидимой навсегда (страховка 4 с)', async () => {
  const h = pinHarness({ columnCss: { tg: '.chatlist-parts{display:none !important}' }, hangGuest: true })
  const pin = h.pin('tg')
  const view = h.ctx.ensurePinView(pin)
  assert.equal(view.classList.contains('css-pending'), true)

  view.emit('dom-ready')
  await flush()
  assert.equal(view.classList.contains('css-pending'), true, 'гость не ответил — гейт ещё держится')

  // Страховочный таймер — 4 с; после него вьюха обязана стать видимой.
  const delays = [...h.timers.values()].map(timer => timer.at)
  assert.ok(delays.includes(4000), 'страховка гейта — 4000 мс, получено: ' + JSON.stringify(delays))
  h.runTimers()
  assert.equal(view.classList.contains('css-pending'), false, 'вьюха не может остаться невидимой навсегда')
})

test('B1: правило гейта в styles.css сильнее .chat-webview.active и скрывает вьюху', () => {
  const active = /\.chat-webview\.active\s*\{([^}]*)\}/.exec(CSS)
  assert.ok(active, '.chat-webview.active существует')
  assert.match(active[1], /opacity\s*:\s*1/, 'активная вьюха по умолчанию видима — значит нужен отдельный гейт')

  const gate = /\.chat-webview\.css-pending\s*\{([^}]*)\}/.exec(CSS)
  assert.ok(gate, 'в styles.css есть правило гейта .chat-webview.css-pending')
  assert.match(gate[1], /opacity\s*:\s*0/, 'гейт гасит первый кадр до применения правил')
  assert.match(gate[1], /!important/, 'гейт сильнее .chat-webview.active{opacity:1}')
  // Гость обязан продолжать получать кадры: visibility:hidden и display:none
  // останавливают рендер, и виртуальный список TG/MAX остаётся пустым
  // (см. комментарий у .chat-webview в styles.css).
  assert.doesNotMatch(gate[1], /visibility\s*:/, 'гейт не использует visibility — гость должен рендерить список')
  assert.doesNotMatch(gate[1], /display\s*:/, 'гейт не использует display — размер вьюхи должен сохраняться')
  assert.ok(CSS.indexOf('.chat-webview.css-pending') > CSS.indexOf('.chat-webview.active'),
    'правило гейта идёт после .active — иначе оно проиграет по порядку')
})

/* ------------------------------------------------------------------ B2 */
test('B2: columnCss не применяется к сервисной вкладке — список чатов остаётся видимым', async () => {
  const h = pinHarness({ columnCss: { tg: '.chatlist-parts, #column-left { display: none !important }' } })
  const svcView = h.serviceView('tg')

  await h.ctx.applyColumnTweaks(svcView, { serviceId: 'tg', url: 'https://tg.example/' }, 4)
  await flush()
  assert.equal(h.guests.get(svcView), undefined,
    'к сервисной вкладке не применяется ни одного CSS-вызова: columnCss — только для чата в «Избранном»')
  assert.equal(svcView.classList.contains('css-pending'), false,
    'гейт первого кадра — механизм пин-вьюхи, сервисную вкладку он не трогает')
})

test('B2: в пин-вьюхе тот же columnCss применяется как раньше', async () => {
  const h = pinHarness({ columnCss: { tg: '.chatlist-parts { display: none !important }' } })
  const pinView = h.ctx.ensurePinView(h.pin('tg'))
  await h.ctx.applyColumnTweaks(pinView, { serviceId: 'tg', url: 'https://tg.example/#chat' }, 4)
  await flush()
  assert.equal(h.guests.get(pinView).listStyle.display, 'none !important',
    'в чате справа правила работают — запрет касается только сервисной вкладки')
})

test('B2: на сервисной вкладке Телемоста скрывается только рельс, без пользовательского CSS', async () => {
  const h = pinHarness({ columnCss: { ydx: '.yamb-chat-list-item { display: none !important }' } })
  const svcView = h.serviceView('ydx')
  h.ctx.applyYdxHideCss(svcView, 'ydx', 4)
  await flush()
  const style = h.guests.get(svcView).listStyle
  assert.equal(style.display, 'none !important', 'рельс Яндекса скрывается (это не columnCss)')
})

/* ------------------------------------------------------------------ B3 */
function slowSchedule(state, serviceId, slowIds, cycleMs, horizonMs = 60000) {
  const seen = new Set()
  const polls = []
  for (let now = 0; now <= horizonMs; now += cycleMs) {
    const batch = state.__ctx.slowBatch(serviceId, slowIds, now)
    polls.push({ at: now, size: batch.length })
    for (const id of batch) {
      seen.add(id)
      const attempts = state.prioritySlowAttempt[serviceId]
      attempts.set(id, now)
    }
  }
  return { seen, polls }
}

test('B3: хвост избранного читается за 60 с при интервалах MM 15 с и остальных 5 с', () => {
  const count = 121
  for (const [serviceId, cycleMs] of [['tg', 5000], ['max', 5000], ['ydx', 5000], ['mm', 15000]]) {
    const state = {
      cfg: { pinned: Array.from({ length: count }, (_, i) => ({ id: serviceId + i, serviceId })) },
      prioritySlowAttempt: {}
    }
    const ctx = vm.createContext({ state })
    vm.runInContext(extract('slowBatch'), ctx)
    state.__ctx = ctx
    const slowIds = state.cfg.pinned.map(p => p.id)
    const { seen, polls } = slowSchedule(state, serviceId, slowIds, cycleMs)
    assert.equal(seen.size, count,
      serviceId + ': весь хвост должен быть прочитан не позже чем за 60 с, ' +
      'прочитано ' + seen.size + '/' + count + ' за ' + polls.length + ' циклов ' + JSON.stringify(polls))
    // Порция не больше необходимой: обход укладывается в SLA, но не читает
    // весь список за один цикл (иначе приоритетный режим теряет смысл).
    assert.ok(polls[0].size < count, serviceId + ': одна порция не равна всему хвосту')
  }
})

test('B3: приоритетный опрос не читает весь хвост в одном цикле (порция вычисляется от SLA)', () => {
  const build = serviceId => ({
    cfg: { pinned: Array.from({ length: 300 }, (_, i) => ({ id: serviceId + i, serviceId })) },
    prioritySlowAttempt: {}
  })
  const max = build('max'), mm = build('mm')
  const ctx = vm.createContext({ state: max })
  vm.runInContext(extract('slowBatch'), ctx)
  // 5-секундный цикл, 60 секунд SLA → 12 циклов: 300/12 = 25 за цикл.
  assert.equal(ctx.slowBatch('max', max.cfg.pinned.map(p => p.id), 0).length, 25,
    'порция slow lane — ceil(n / циклы до 60 с)')
  mm.__ctx = ctx
  const mmCtx = vm.createContext({ state: mm })
  vm.runInContext(extract('slowBatch'), mmCtx)
  // У MM 15-секундный цикл: 4 цикла до 60 с → ceil(300/4) = 75.
  assert.equal(mmCtx.slowBatch('mm', mm.cfg.pinned.map(p => p.id), 0).length, 75,
    'MM опрашивается реже, поэтому порция больше')
})
