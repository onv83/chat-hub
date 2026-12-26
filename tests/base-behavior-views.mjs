// Характеризационные тесты ChatHub 0.5.6: видимость панелей и жизненный цикл вьюх.
// Фиксируют фактическое решение: CSS колонок применяется ТОЛЬКО к пин-вью
// (chat-webview) через applyColumnTweaks на dom-ready; сервисная вкладка
// (svc-webview) строит обычный интерфейс мессенджера и получает лишь скрытие
// глобального рельса Яндекса. Плюс LRU-вытеснение, не трогающее сервисные вкладки.
// 0.6.x: проверки исполняют реальные функции (включая renderer-core), а не
// сверяют форму исходника; для ветки 0.5.6 остаются прежние формулировки.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { extract, hasFunction, hasRendererCore, loadCore, loadDefaultConfig, recorder } from './base-behavior-harness.mjs'
import { loadRenderer } from './app-ui-harness.mjs'

const DEFAULTS = loadDefaultConfig()

test('0.5.6 panels: default columnCss hides each messenger sidebar (it is a pin-view rule)', () => {
  assert.ok(DEFAULTS.columnCss.mm.includes('#SidebarContainer'))
  assert.ok(DEFAULTS.columnCss.mm.includes('.team-sidebar'))
  assert.ok(DEFAULTS.columnCss.tg.includes('.sidebar'))
  assert.ok(DEFAULTS.columnCss.max.includes('.app>aside'))
  assert.ok(DEFAULTS.columnCss.ydx.includes('.yamb-sidebar'))
})

function cssContext(extra = {}) {
  const state = {
    cfg: { services: [{ id: 'mm' }, { id: 'tg' }, { id: 'max' }, { id: 'ydx' }], columnCss: DEFAULTS.columnCss, zoom: {} },
    svcViews: {},
    ...extra
  }
  const timers = []
  const applyCss = function __chatHubApplyCss(css) { return css }
  const ctx = vm.createContext({
    state,
    __chatHubApplyCss: applyCss,
    setTimeout: fn => { timers.push(fn); return timers.length },
    clearTimeout() {},
    getChatNameFor: async () => null,
    releasePinFirstFrame() {},
    document: { querySelector: () => null, querySelectorAll: () => [] }
  })
  loadCore(ctx)
  for (const name of ['ydxHideCssFor', 'applyYdxHideCss', 'wireYdxHide', 'columnCssForService', 'parseCssConfirmation', 'cssConfirmationOk', 'applyColumnTweaks']) {
    vm.runInContext(extract(name), ctx)
  }
  return { ctx, state, timers }
}

function fakeView() {
  const calls = []
  const events = new Map()
  return {
    isConnected: true,
    className: '',
    dataset: {},
    calls,
    addEventListener(name, fn) { const list = events.get(name) || []; list.push(fn); events.set(name, list) },
    emit(name, event) { for (const fn of (events.get(name) || [])) fn(event) },
    setAttribute() {},
    executeJavaScript(script) { calls.push(script); return Promise.resolve('') }
  }
}

test('0.5.6 panels: columnCssForService adds the Telemost rail only for ydx', () => {
  const { ctx } = cssContext()
  assert.equal(ctx.columnCssForService('mm', DEFAULTS.columnCss.mm), DEFAULTS.columnCss.mm)
  assert.equal(ctx.columnCssForService('tg', '  '), '')
  assert.equal(ctx.columnCssForService('max', undefined), '')
  const ydx = ctx.columnCssForService('ydx', DEFAULTS.columnCss.ydx)
  assert.ok(ydx.includes(DEFAULTS.columnCss.ydx))
  assert.ok(ydx.includes('[class*="GlobalBarRoot"]'))
  assert.equal(ctx.columnCssForService('tg', DEFAULTS.columnCss.tg).includes('GlobalBarRoot'), false,
    'скрытие рельса Яндекса не протекает в другие сервисы')
})

test('0.5.6 panels: applyColumnTweaks applies exactly the service CSS to the given pin webview', async () => {
  const { ctx, state } = cssContext()
  const view = fakeView()
  await ctx.applyColumnTweaks(view, { id: 'p1', serviceId: 'mm', url: 'https://im.example.test/team/channels/general' })
  assert.equal(view.calls.length, 1)
  assert.ok(view.calls[0].includes(JSON.stringify(DEFAULTS.columnCss.mm)), 'в гостя уходит весь CSS сервиса')
  assert.ok(view.calls[0].includes('#SidebarContainer'))
  state.cfg.zoom.mm = 1.25
  await ctx.applyColumnTweaks(view, { id: 'p1', serviceId: 'mm', url: 'https://im.example.test/team/channels/general' })
  assert.equal(view.zoom, undefined, 'зум задаётся через setZoomFactor, не через CSS')
})

// Пин-вьюха: единый стенд для 0.5.6 (document.createElement) и 0.6.x
// (createHubWebview из общего пути создания). Функция исполняется реально.
function pinViewContext(extra = {}) {
  const state = {
    cfg: {
      services: [{ id: 'mm', name: 'Mattermost', url: 'https://im.example.test', partition: 'persist:mm' }],
      pinned: [], selectedPinId: 'p1', columnCss: { mm: DEFAULTS.columnCss.mm }, zoom: {}
    },
    pinViews: {}, svcViews: {}, lastUsed: {}, activePinId: 'p1',
    ...extra.state
  }
  const listeners = new Map()
  const timers = []
  const view = {
    className: '', isConnected: true, dataset: {}, attributes: {}, zoom: undefined,
    setAttribute(name, value) { this.attributes[name] = value },
    getAttribute(name) { return this.attributes[name] },
    addEventListener(name, fn) { const list = listeners.get(name) || []; list.push(fn); listeners.set(name, list) },
    emit(name, event) { for (const fn of (listeners.get(name) || [])) fn(event) },
    insertCSS() {},
    executeJavaScript() { return Promise.resolve('') },
    remove() { this.isConnected = false }
  }
  const calls = { applyColumnTweaks: [], holdPinFirstFrame: [], enqueueLoad: [], captureSvcIcon: [], ensureCssProbe: 0 }
  const ctx = vm.createContext({
    state,
    document: {
      createElement: () => view,
      getElementById: () => ({ appendChild() {} }),
      querySelector: () => null,
      querySelectorAll: () => []
    },
    setTimeout: fn => { timers.push(fn); return timers.length },
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    console,
    applyColumnTweaks: (wv, p, attempt) => { calls.applyColumnTweaks.push([wv, p, attempt]) },
    captureSvcIcon: (id, wv) => calls.captureSvcIcon.push([id, wv]),
    enqueueLoad: (...args) => calls.enqueueLoad.push(args),
    ensureCssProbe: () => { calls.ensureCssProbe += 1 },
    holdPinFirstFrame: wv => calls.holdPinFirstFrame.push(wv),
    releasePinFirstFrame() {},
    muteMessengerAudio() {},
    eventFastpathAttach() { return false }
  })
  loadCore(ctx)
  const names = ['ydxHideCssFor', 'columnCssForService', 'pinFirstFrameGateNeeded', 'ensurePinView']
  if (hasFunction('createHubWebview')) names.push('nextHubViewInstance', 'registerHubWebviewInstance', 'createHubWebview')
  for (const name of names) vm.runInContext(extract(name), ctx)
  return { ctx, state, view, calls }
}

test('0.5.6 panels: ensurePinView is the pin path — chat-webview plus applyColumnTweaks on dom-ready', () => {
  if (!hasRendererCore) {
    // Базовая ветка: прежняя проверка формы исходника 0.5.6.
    const pin = extract('ensurePinView')
    assert.match(pin, /wv\.className = 'chat-webview'/)
    assert.match(pin, /applyColumnTweaks\(wv, p\)/)
    assert.match(pin, /addEventListener\('dom-ready'/)
    return
  }
  // 0.6.x: исполняем реальную функцию. Пин-вьюха создаётся общей фабрикой с
  // ролью pin и классом chat-webview, правила колонок — ТОЛЬКО на dom-ready
  // (гейт первого кадра не даёт панели мелькнуть).
  const h = pinViewContext()
  const pin = { id: 'p1', serviceId: 'mm', url: 'https://im.example.test/team/channels/general' }
  const wv = h.ctx.ensurePinView(pin)
  assert.ok(wv)
  assert.equal(wv, h.view)
  assert.equal(wv.className, 'chat-webview')
  assert.equal(wv.__hubRole, 'pin', 'общая фабрика помечает роль pin')
  assert.deepEqual(h.calls.applyColumnTweaks, [], 'до dom-ready правила колонок не применяются')
  assert.deepEqual(h.calls.holdPinFirstFrame, [wv], 'гейт первого кадра держит вьюху до применения CSS')
  assert.equal(h.calls.enqueueLoad.length, 1)
  assert.equal(h.calls.enqueueLoad[0][1], pin.url, 'src назначает очередь предзагрузки')
  assert.equal(h.calls.enqueueLoad[0][2].priority, 'user', 'выбранный чат грузится в пользовательской полосе')
  assert.equal(h.calls.ensureCssProbe, 1, 'страховка CSS поднята')
  wv.emit('dom-ready')
  assert.equal(h.calls.applyColumnTweaks.length, 1)
  assert.equal(h.calls.applyColumnTweaks[0][0], wv)
  assert.equal(h.calls.applyColumnTweaks[0][1], pin)
  assert.equal(h.calls.captureSvcIcon.length, 1)
  assert.equal(h.ctx.ensurePinView(pin), wv, 'повторный вызов отдаёт ту же вьюху')
})

// Сервисная вкладка: реальный buildSection в синтетическом DOM.
function serviceTabContext(serviceIds = ['mm', 'ydx']) {
  const services = serviceIds.map(id => ({
    id,
    name: id === 'mm' ? 'Mattermost' : 'Яндекс Чат',
    url: id === 'mm' ? 'https://im.example.test' : 'https://telemost.example.test',
    partition: 'persist:' + id
  }))
  const state = { cfg: { services, pinned: [], zoom: {} }, svcViews: {} }
  // Ловушка: сервисная вкладка не имеет права читать пользовательский CSS пина.
  Object.defineProperty(state.cfg, 'columnCss', {
    get() { throw new Error('buildSection прочитал state.cfg.columnCss') }
  })
  const injected = []
  const listeners = new Map()
  const node = tag => ({
    tag, className: '', innerHTML: '', dataset: {}, children: [], style: {}, title: '', textContent: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild(child) { this.children.push(child); return child },
    querySelector() {
      return { style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        textContent: '', dataset: {}, setAttribute() {}, removeAttribute() {}, querySelector: () => null }
    },
    querySelectorAll: () => [],
    setAttribute(name, value) { this[name] = value },
    addEventListener(name, fn) { const list = listeners.get(name) || []; list.push(fn); listeners.set(name, list) },
    emit(name, event) { for (const fn of (listeners.get(name) || [])) fn(event) },
    executeJavaScript(script) { injected.push(script); return Promise.resolve('') },
    remove() { this.isConnected = false }
  })
  const document = {
    createElement: node,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  }
  const calls = { applyColumnTweaks: [], columnCssForService: [] }
  const ctx = vm.createContext({
    state, document,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    muteMessengerAudio() {}, eventFastpathAttach() { return false }, captureSvcIcon() {},
    updateSvcBar() {}, fillFavMenu() {}, closeAllFavMenus() {}, getChatNameFor: async () => null,
    __chatHubApplyCss: function __chatHubApplyCss(css) { return css },
    applyColumnTweaks: (...args) => { calls.applyColumnTweaks.push(args) },
    columnCssForService: (...args) => { calls.columnCssForService.push(args); return '' }
  })
  loadCore(ctx)
  const names = ['initialSvcUrl', 'badgeColor', 'ydxHideCssFor', 'applyYdxHideCss', 'wireYdxHide', 'buildSection']
  if (hasFunction('createHubWebview')) names.push('nextHubViewInstance', 'registerHubWebviewInstance', 'createHubWebview')
  for (const name of names) vm.runInContext(extract(name), ctx)
  return { ctx, state, calls, injected }
}

test('0.5.6 panels: buildSection is the service path — svc-webview and no columnCss call at all', () => {
  if (!hasRendererCore) {
    // Базовая ветка: прежняя проверка формы исходника 0.5.6.
    const service = extract('buildSection')
    assert.match(service, /wv\.className = 'svc-webview'/)
    assert.match(service, /wireYdxHide\(wv, svc\.id\)/)
    assert.doesNotMatch(service, /applyColumnTweaks/, 'сервисная вкладка не применяет CSS колонок')
    assert.doesNotMatch(service, /columnCssForService/, 'сервисная вкладка не собирает CSS пина')
    assert.doesNotMatch(service, /state\.cfg\.columnCss/, 'пользовательский CSS пина не читается')
    return
  }
  // 0.6.x: строим вкладку реальным buildSection. state.cfg.columnCss — геттер-
  // ловушка: любое чтение уронит тест. CSS колонок и его сборка не вызываются.
  const h = serviceTabContext(['mm'])
  const pane = h.ctx.buildSection('svc:mm')
  const wv = h.state.svcViews.mm
  assert.ok(wv, 'сервисная вкладка создана')
  assert.ok(pane.children.includes(wv))
  assert.equal(wv.className, 'svc-webview')
  assert.equal(wv.__hubRole, 'service', 'общая фабрика помечает роль service')
  assert.equal(wv.attributes?.partition ?? wv.partition, 'persist:mm')
  assert.deepEqual(h.calls.applyColumnTweaks, [], 'сервисная вкладка не применяет CSS колонок')
  assert.deepEqual(h.calls.columnCssForService, [], 'сервисная вкладка не собирает CSS пина')
  assert.deepEqual(h.injected, [], 'Mattermost сервисная вкладка не получает ни одного правила')
})

test('0.5.6 panels: a built service tab never hides the messenger chat list', () => {
  const h = serviceTabContext(['mm', 'ydx'])
  const mmPane = h.ctx.buildSection('svc:mm')
  const mmView = h.state.svcViews.mm
  mmView.emit('dom-ready')
  assert.equal(mmView.className, 'svc-webview')
  assert.deepEqual(h.injected, [], 'Mattermost сервисная вкладка не получает ни одного правила: список чатов виден')
  assert.ok(mmPane.children.includes(mmView))

  const ydxPane = h.ctx.buildSection('svc:ydx')
  const ydxView = h.state.svcViews.ydx
  ydxView.emit('dom-ready')
  assert.equal(ydxView.className, 'svc-webview')
  assert.ok(ydxPane.children.includes(ydxView))
  assert.ok(h.injected.length >= 1, 'Телемост получает скрытие глобального рельса')
  for (const script of h.injected) {
    assert.ok(script.includes('GlobalBarRoot'), 'единственное правило сервисной вкладки — рельс Яндекса')
    assert.equal(script.includes('.yamb-sidebar'), false, 'список чатов Телемоста в сервисной вкладке остаётся')
    assert.equal(script.includes('.sidebar'), false, 'общий .sidebar сервисной вкладкой не скрывается')
  }
})

test('0.5.6 panels: wireYdxHide leaves mm/tg/max service tabs completely unstyled', () => {
  const { ctx, timers } = cssContext()
  for (const id of ['mm', 'tg', 'max']) {
    const view = fakeView()
    assert.equal(ctx.wireYdxHide(view, id), false)
    assert.equal(view.calls.length, 0, id + ': сервисная вкладка не получает ни одного CSS-правила')
  }
  const ydx = fakeView()
  assert.equal(ctx.wireYdxHide(ydx, 'ydx'), true)
  // 0.6.x откладывает первый запуск до dom-ready (ранний eval по неготовому
  // документу был лишним дублем); 0.5.6 применяет правило сразу. Обе версии
  // обязаны скрыть рельс к готовности документа.
  ydx.emit('dom-ready')
  assert.ok(ydx.calls.length >= 1)
  for (const script of ydx.calls) {
    assert.ok(script.includes('[class*=\\"GlobalBarRoot\\"]'))
    assert.equal(script.includes('.yamb-sidebar'), false)
  }
  // SPA может отрисовать рельс позже: цепочка повторов (2500 мс) возвращает
  // правило без новых подписок.
  const before = ydx.calls.length
  for (let guard = 0; guard < 10 && timers.length; guard++) {
    const pending = timers.splice(0, timers.length)
    for (const fn of pending) fn()
  }
  assert.ok(ydx.calls.length > before, 'повторная отрисовка рельса снова получает правило')
})

function lruContext() {
  const state = {
    cfg: { maxLiveViews: 2, pinned: [] },
    pinViews: {}, lastUsed: {}, activePinId: 'a',
    svcViews: { mm: { isConnected: true } }
  }
  const timers = []
  const ctx = vm.createContext({
    state, console,
    preloadQueue: [], preloadBusy: false,
    setTimeout: fn => { timers.push(fn); return timers.length },
    clearTimeout() {}, setInterval: () => 0, clearInterval() {}
  })
  loadCore(ctx)
  const names = ['maxLiveViews', 'destroyHubWebview', 'pumpPreload', 'destroyPinView', 'trimPinViews',
    'preloadStatsState', 'recordPreloadWait', 'insertPreloadJob',
    'clearLatePreloadFailure', 'clearPreloadRequest', 'armLatePreloadFailure', 'navigateLoadedView']
  for (const name of names) {
    if (hasFunction(name)) vm.runInContext(extract(name), ctx)
  }
  return { ctx, state, timers }
}

test('0.5.6 memory: LRU evicts the least recently used pin views beyond the limit and keeps the active one', () => {
  const { ctx, state } = lruContext()
  const view = id => ({ id, isConnected: true, removed: false, remove() { this.removed = true; this.isConnected = false } })
  const views = { a: view('a'), b: view('b'), c: view('c') }
  const evicted = views.b
  state.pinViews = views
  state.lastUsed = { a: 1, b: 5, c: 9 }
  ctx.trimPinViews('a')
  assert.deepEqual(Object.keys(state.pinViews).sort(), ['a', 'c'])
  assert.equal(views.a.isConnected, true, 'активная пин-вьюха не вытесняется')
  assert.equal(evicted.removed, true)
  assert.equal(state.lastUsed.b, undefined)
})

test('0.5.6 memory: LRU never touches service tabs and the maxLiveViews default is 8', () => {
  const { ctx, state } = lruContext()
  const pinView = id => ({ id, isConnected: true, remove() { this.isConnected = false } })
  state.pinViews = { a: pinView('a'), b: pinView('b'), c: pinView('c'), d: pinView('d') }
  state.lastUsed = { a: 1, b: 2, c: 3, d: 4 }
  state.activePinId = 'd'
  ctx.trimPinViews('d')
  assert.deepEqual(Object.keys(state.pinViews).sort(), ['c', 'd'], 'вытеснены a и b — самые старые, активная d осталась')
  assert.equal(state.svcViews.mm.isConnected, true, 'сервисная вкладка не вытесняется никогда')
  delete state.cfg.maxLiveViews
  assert.equal(ctx.maxLiveViews(), 8)
  state.cfg.maxLiveViews = '4'
  assert.equal(ctx.maxLiveViews(), 4)
  state.cfg.maxLiveViews = 'мусор'
  assert.equal(ctx.maxLiveViews(), 8)
})

test('0.5.6 memory: destroying a pin view releases its serial loader and cancels the queued preload', () => {
  const { ctx, state } = lruContext()
  const released = recorder()
  const view = { isConnected: true, removed: false, __hubPreloadDone: released, remove() { this.removed = true; this.isConnected = false } }
  const other = {
    isConnected: true, dataset: {}, remove() { this.isConnected = false },
    setAttribute(name, value) { this[name] = value },
    addEventListener() {}, removeEventListener() {}
  }
  state.pinViews = { a: view }
  state.lastUsed = { a: 7 }
  ctx.preloadQueue.push({ wv: view, url: 'https://example.test/a' }, { wv: other, url: 'https://example.test/b' })
  ctx.destroyPinView('a', view)
  assert.equal(view.removed, true)
  assert.equal(view.isConnected, false)
  assert.equal(state.pinViews.a, undefined)
  assert.equal(state.lastUsed.a, undefined)
  assert.equal(ctx.preloadQueue.some(item => item.wv === view), false, 'задание закрытой вьюхи снято')
  // 0.6.x после уничтожения сразу продолжает очередь (busy=false), поэтому чужая
  // предзагрузка либо ещё ждёт, либо уже стартовала — но не потеряна.
  const queued = ctx.preloadQueue.some(item => item.wv === other)
  const started = other.dataset && other.dataset.loadedSrc !== undefined
  assert.ok(queued || started, 'ожидающая предзагрузка чужой вьюхи не потеряна: в очереди или уже стартовала')
  assert.equal(released.calls.length, 1, 'серийный загрузчик освобождён ровно один раз')
})


test('service notices: сбой загрузки показывает баннер с сервисом/ошибкой и «Повторить», did-finish-load снимает', async () => {
  const { ctx, doc, win } = loadRenderer({
    functions: [
      'serviceNoticeServiceName', 'serviceNoticeText', 'serviceNoticeEntries',
      'applyServiceNotice', 'replaceServiceNotices', 'renderServiceNotices',
      'retryServiceNotice', 'initServiceNotices'
    ]
  })
  const host = doc.getElementById('service-notices')
  assert.ok(host, 'контейнер уведомлений есть в index.html')
  assert.equal(host.classList.contains('hidden'), true)

  ctx.applyServiceNotice({
    type: 'load-error',
    serviceId: 'tg',
    serviceName: 'Telegram',
    errorCode: -111,
    errorDescription: 'ERR_PROXY_CONNECTION_FAILED',
    webContentsId: 42
  })
  assert.equal(host.classList.contains('hidden'), false)
  const text = host.textContent
  assert.match(text, /Telegram/)
  assert.match(text, /ERR_PROXY_CONNECTION_FAILED/)
  assert.match(text, /код -111/)
  assert.ok(text.includes('Проверьте прокси/сеть'))
  const retry = host.querySelector('.service-notice-retry')
  assert.ok(retry, 'есть кнопка повтора')
  assert.equal(retry.textContent, 'Повторить')

  let retryPayload = null
  win.hub.retryServiceLoad = async payload => { retryPayload = payload; return { ok: true } }
  await retry.onclick()
  assert.equal(retryPayload.serviceId, 'tg')
  assert.equal(retryPayload.webContentsId, 42)

  ctx.applyServiceNotice({ type: 'load-ok', serviceId: 'tg', serviceName: 'Telegram' })
  assert.equal(host.classList.contains('hidden'), true, 'успешная загрузка снимает баннер')
  assert.equal(host.textContent, '')
})

test('service notices: proxy fallback показывается тем же баннером и снимается после загрузки', () => {
  const { ctx, doc } = loadRenderer({
    functions: [
      'serviceNoticeServiceName', 'serviceNoticeText', 'serviceNoticeEntries',
      'applyServiceNotice', 'replaceServiceNotices', 'renderServiceNotices',
      'retryServiceNotice', 'initServiceNotices'
    ]
  })
  const host = doc.getElementById('service-notices')
  ctx.applyServiceNotice({
    type: 'proxy-fallback',
    serviceId: 'tg',
    serviceName: 'Telegram',
    proxy: 'socks5://127.0.0.1:1081',
    reason: 'unreachable'
  })
  assert.match(host.textContent, /Telegram/)
  assert.ok(host.textContent.includes('socks5://127.0.0.1:1081 недоступен'))
  assert.match(host.textContent, /работаем напрямую/)

  ctx.applyServiceNotice({ type: 'load-ok', serviceId: 'tg', serviceName: 'Telegram' })
  assert.equal(host.classList.contains('hidden'), true)
})

test('service notices: init подписывается на onServiceNotice и забирает снимок getServiceNotices', async () => {
  const { ctx, doc, win } = loadRenderer({
    functions: [
      'serviceNoticeServiceName', 'serviceNoticeText', 'serviceNoticeEntries',
      'applyServiceNotice', 'replaceServiceNotices', 'renderServiceNotices',
      'retryServiceNotice', 'initServiceNotices'
    ]
  })
  const listeners = []
  win.hub.onServiceNotice = cb => { listeners.push(cb); return () => {} }
  win.hub.getServiceNotices = async () => [{
    type: 'proxy-fallback',
    serviceId: 'tg',
    serviceName: 'Telegram',
    proxy: 'socks5://127.0.0.1:1081',
    reason: 'unreachable'
  }]
  ctx.initServiceNotices()
  assert.equal(listeners.length, 1, 'renderer подписан на service:notice')
  await Promise.resolve()
  await Promise.resolve()
  const host = doc.getElementById('service-notices')
  assert.equal(host.classList.contains('hidden'), false, 'снимок main показан после init')
  assert.ok(host.textContent.includes('socks5://127.0.0.1:1081'))
  listeners[0]({ type: 'load-ok', serviceId: 'tg' })
  assert.equal(host.classList.contains('hidden'), true, 'событие load-ok снимает баннер')
})
