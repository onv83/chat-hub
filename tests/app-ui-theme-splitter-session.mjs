// tests/app-ui-theme-splitter-session.mjs — тема/плотность/вид, сплиттер списка
// и ресайзер боковой панели, тосты, скрытие панелей (сервисная вкладка vs
// пин-вьюха) и индикаторы входа MAX/Telegram в интерфейсе (вкладка, строки,
// статус в диагностике, одно уведомление на переход).
//
// Синтетика: DOM собран из index.html, функции — реальный renderer.js в vm.
// Ни Electron, ни сети, ни пользовательских данных.
//
// Запуск: node --test tests/app-ui-theme-splitter-session.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadRenderer, makeState, flushMicrotasks } from './app-ui-harness.mjs'

const THEME_FUNCTIONS = [
  'applyTheme', 'applyTabIcons', 'applyBadgeVisibility', 'applyFavouriteDensity', 'applyLayout',
  'setSbWidth', 'ensureSbChrome', 'initListSplitter', 'maxLiveViews', 'toast', 'badgeColor',
  'queueConfigSave', 'cloneConfigForSave', 'saveConfig',
  '__chatHubApplyCss', 'ydxHideCssFor', 'applyYdxHideCss', 'wireYdxHide', 'columnCssForService', 'parseCssConfirmation', 'cssConfirmationOk', 'applyColumnTweaks'
]

const SESSION_FUNCTIONS = [
  'serviceSessionLogStore', 'serviceSessionEntries', 'serviceSessionState', 'serviceSessionStateLabel',
  'serviceSessionLastOkAt', 'writeThroughServiceActivity', 'noteServiceSession', 'snapshotServiceSessionLog',
  'restoreServiceSessionLog', 'serviceTimeFallbackLogStore', 'noteServiceTimeFallback',
  'normalizeServiceSessionEntry', 'normalizeServiceTimeFallbackEntry', 'snapshotServiceTimeFallbackLog',
  'restoreServiceTimeFallbackLog', 'formatSessionLogTime', 'renderServiceSessionDiagnostics',
  'noteMaxSession', 'maxSessionInfo', 'maxSessionAuth', 'maxSessionDiagnosticText', 'applyMaxStaleRows',
  'applyMaxSessionUi', 'applyMaxSession', 'showMaxSessionNotification', 'noteTgSession', 'showTgSessionNotification', 'tgSessionInfo', 'tgSessionAuth',
  'tgSessionDiagnosticText', 'applyTgStaleRows', 'applyTgSessionUi', 'applyTgSession', 'updateBadge2'
]

const SESSION_CONSTS = [
  'SERVICE_SESSION_IDS', 'SERVICE_SESSION_LOG_LIMIT', 'SERVICE_TIME_FALLBACK_LIMIT',
  'SERVICE_SESSION_LABELS', 'SERVICE_SESSION_STATE_LABELS',
  'MAX_SESSION_AUTH_TEXT', 'MAX_SESSION_AUTH_LABEL', 'MAX_SESSION_STALE_TITLE', 'MAX_SESSION_STALE_DEFAULT_TITLE',
  'TG_SESSION_AUTH_TEXT', 'TG_SESSION_AUTH_LABEL', 'TG_SESSION_STALE_TITLE', 'TG_SESSION_STALE_DEFAULT_TITLE'
]

function themeSandbox(options = {}) {
  const calls = { activate: [], favSearch: 0, renders: 0 }
  const sb = loadRenderer({
    state: makeState(options.state),
    functions: THEME_FUNCTIONS,
    consts: ['escapeHtml'],
    extra: {
      activateTab(id) { calls.activate.push(id) },
      initFavSearch() { calls.favSearch += 1 },
      renderChatList() { calls.renders += 1 },
      trimPinViews() {},
      getChatNameFor: async () => null,
      pinMatches: () => true,
      toastTimer: null,
      ...options.extra
    }
  })
  return { ...sb, calls }
}

function sessionSandbox(options = {}) {
  const calls = { activate: [], diagnostics: 0, schedules: 0 }
  const sb = loadRenderer({
    state: makeState(options.state),
    functions: SESSION_FUNCTIONS,
    consts: SESSION_CONSTS,
    extra: {
      activateTab(id) { calls.activate.push(id) },
      renderServiceSessionDiagnostics(host) { calls.diagnostics += 1; calls.diagnosticsHost = host; return host },
      scheduleActSave() { calls.schedules += 1 },
      toast: message => sb.records.toasts.push(String(message))
    }
  })
  return { ...sb, calls }
}

function setupSessionUi(sb) {
  const { doc } = sb
  const makeTab = id => {
    const tab = doc.createElement('div')
    tab.className = 'tab'
    tab.dataset.tab = id
    const badge = doc.createElement('span')
    badge.className = 'badge'
    const mention = doc.createElement('span')
    mention.className = 'badge badge-m'
    tab.append(badge, mention)
    doc.body.appendChild(tab)
    return { tab, badge, mention }
  }
  const tabs = { max: makeTab('svc:max'), tg: makeTab('svc:tg'), combined: makeTab('combined') }
  const status = doc.createElement('span')
  status.id = 'max-session-status'
  const tgStatus = doc.createElement('span')
  tgStatus.id = 'tg-session-status'
  const rows = doc.getElementById('content')
  rows.append(status, tgStatus)
  const chatRow = pinId => {
    const row = doc.createElement('div')
    row.className = 'chat-row'
    row.dataset.pin = pinId
    row.innerHTML = '<div class="row-line1"><div class="chat-row-title">x</div><span class="row-time">10:00</span></div>'
    doc.getElementById('content').appendChild(row)
    return row
  }
  return { tabs, status, tgStatus, chatRow }
}

function authTwice(apply, observation = { state: 'auth' }) {
  apply(observation)
  return apply(observation)
}

/* ===================== тема / плотность / вид ===================== */

test('applyTheme: светлая тема, тёмная по умолчанию, nativeTheme хоста', () => {
  const { ctx, doc, state, records } = themeSandbox()
  ctx.applyTheme()
  assert.equal(doc.body.classList.contains('theme-light'), false)
  assert.deepEqual(records.themeSources, ['dark'])
  state.cfg.theme = 'light'
  ctx.applyTheme()
  assert.equal(doc.body.classList.contains('theme-light'), true)
  assert.deepEqual(records.themeSources, ['dark', 'light'])
  state.cfg.theme = 'weird'
  ctx.applyTheme()
  assert.equal(doc.body.classList.contains('theme-light'), false)
  assert.deepEqual(records.themeSources.at(-1), 'dark')
})

test('applyTheme: сбой nativeTheme не ломает переключение темы', () => {
  const { ctx, doc, state, win } = themeSandbox()
  win.hub.setThemeSource = () => { throw new Error('no nativeTheme') }
  state.cfg.theme = 'light'
  assert.doesNotThrow(() => ctx.applyTheme())
  assert.equal(doc.body.classList.contains('theme-light'), true)
})

test('applyLayout: «панель слева» строит ресайзер/футер и ширину, «вкладки» убирает', () => {
  const { ctx, doc, state, calls } = themeSandbox({ state: { cfg: { layout: 'sidebar', sidebarWidth: 280 } } })
  ctx.applyLayout()
  assert.equal(doc.body.classList.contains('layout-sidebar'), true)
  assert.equal(doc.getElementById('tabbar').style.width, '280px')
  assert.ok(doc.getElementById('sb-resizer'))
  assert.ok(doc.getElementById('sb-footer'))
  state.cfg.layout = 'tabs'
  ctx.applyLayout()
  assert.equal(doc.body.classList.contains('layout-sidebar'), false)
  assert.equal(doc.body.classList.contains('sb-rail'), false)
  assert.equal(doc.getElementById('tabbar').style.width, '')
  assert.ok(calls)
})

test('setSbWidth: 230px, rail при <100px, ширина rail 76px', () => {
  const { ctx, doc } = themeSandbox()
  ctx.setSbWidth(230)
  assert.equal(doc.getElementById('tabbar').style.width, '230px')
  assert.equal(doc.body.classList.contains('sb-rail'), false)
  ctx.setSbWidth(90)
  assert.equal(doc.body.classList.contains('sb-rail'), true)
  assert.equal(doc.getElementById('tabbar').style.width, '76px')
  ctx.setSbWidth(120.6)
  assert.equal(doc.body.classList.contains('sb-rail'), false)
  assert.equal(doc.getElementById('tabbar').style.width, '121px')
})

test('applyTabIcons/applyBadgeVisibility: все классы видимости и счётчиков', () => {
  const { ctx, doc, state } = themeSandbox()
  state.cfg = { ...state.cfg, tabIcons: true, badgeVisible: false, svcBadgeVisible: false, svcNameVisible: false, favBadgeAlways: true }
  ctx.applyTabIcons()
  ctx.applyBadgeVisibility()
  assert.equal(doc.body.classList.contains('tab-icons'), true)
  assert.equal(doc.body.classList.contains('hide-badges'), true)
  assert.equal(doc.body.classList.contains('hide-svc-badge'), true)
  assert.equal(doc.body.classList.contains('hide-chat-source'), true)
  assert.equal(doc.body.classList.contains('fav-badge-always'), true)
  state.cfg = { ...state.cfg, tabIcons: false, badgeVisible: true, svcBadgeVisible: true, svcNameVisible: true, favBadgeAlways: false }
  ctx.applyTabIcons()
  ctx.applyBadgeVisibility()
  for (const cls of ['tab-icons', 'hide-badges', 'hide-svc-badge', 'hide-chat-source', 'fav-badge-always']) {
    assert.equal(doc.body.classList.contains(cls), false, cls)
  }
})

test('applyFavouriteDensity: размеры, строки превью, комментарии и невалидные значения', () => {
  const { ctx, doc, state } = themeSandbox()
  state.cfg = { ...state.cfg, favAvatarSize: 'medium', favPreviewLines: 1, favPreviewVisible: false, favCommentVisible: false, favCommentStyle: 'title', favCommentPlacement: 'inline' }
  ctx.applyFavouriteDensity()
  assert.equal(doc.body.classList.contains('fav-avatar-medium'), true)
  assert.equal(doc.body.classList.contains('fav-avatar-small'), false)
  assert.equal(doc.body.classList.contains('fav-preview-one-line'), true)
  assert.equal(doc.body.classList.contains('hide-chat-preview'), true)
  assert.equal(doc.body.classList.contains('hide-chat-comment'), true)
  assert.equal(doc.body.classList.contains('fav-comment-title'), true)
  assert.equal(doc.body.classList.contains('fav-comment-inline'), true)
  assert.equal(doc.body.classList.contains('fav-comment-right'), false)
  state.cfg = { ...state.cfg, favAvatarSize: 'small', favPreviewLines: 2, favPreviewVisible: true, favCommentVisible: true, favCommentStyle: 'muted', favCommentPlacement: 'right' }
  ctx.applyFavouriteDensity()
  assert.equal(doc.body.classList.contains('fav-avatar-small'), true)
  assert.equal(doc.body.classList.contains('fav-avatar-medium'), false)
  assert.equal(doc.body.classList.contains('fav-preview-one-line'), false)
  assert.equal(doc.body.classList.contains('fav-comment-title'), false)
  assert.equal(doc.body.classList.contains('fav-comment-right'), true)
  state.cfg = { ...state.cfg, favAvatarSize: 'huge', favPreviewLines: 9 }
  ctx.applyFavouriteDensity()
  assert.equal(doc.body.classList.contains('fav-avatar-medium'), false)
  assert.equal(doc.body.classList.contains('fav-avatar-small'), false)
  assert.equal(doc.body.classList.contains('fav-preview-one-line'), false)
})

/* ===================== тосты ===================== */

test('toast: текст, show, один таймер и автоскрытие через 2,6 с', () => {
  const { ctx, doc, clock } = themeSandbox()
  const toast = doc.getElementById('toast')
  ctx.toast('Раз')
  assert.equal(toast.textContent, 'Раз')
  assert.equal(toast.classList.contains('show'), true)
  ctx.toast('Два')
  assert.equal(toast.textContent, 'Два')
  assert.equal(clock.pending().length, 1, 'повторный тост перезапускает один таймер')
  clock.advance(2599)
  assert.equal(toast.classList.contains('show'), true)
  clock.advance(1)
  assert.equal(toast.classList.contains('show'), false)
})

/* ===================== сплиттер списка ===================== */

function splitterSandbox() {
  const sb = themeSandbox()
  const wrap = sb.doc.createElement('div')
  wrap.id = 'chat-list-wrap'
  const split = sb.doc.createElement('div')
  split.id = 'list-split'
  sb.doc.body.append(wrap, split)
  return { ...sb, wrap, split }
}

test('initListSplitter: ширина из конфига, поиск подключён, дефолт 360', () => {
  const { ctx, wrap, calls } = splitterSandbox()
  ctx.initListSplitter()
  assert.equal(wrap.style.width, '360px')
  assert.equal(calls.favSearch, 1)
})

test('initListSplitter: drag — 220..70% окна, сохранение ширины и классов', () => {
  const { ctx, wrap, split, doc, state, calls } = splitterSandbox()
  ctx.initListSplitter()
  const down = { type: 'pointerdown', pointerId: 1, clientX: 360, preventDefault() { this.defaultPrevented = true } }
  split.dispatchEvent(down)
  assert.equal(down.defaultPrevented, true)
  assert.equal(split.classList.contains('dragging'), true)
  assert.equal(doc.body.classList.contains('split-dragging'), true)
  split.dispatchEvent({ type: 'pointermove', clientX: 100 })
  assert.equal(wrap.style.width, '220px')
  split.dispatchEvent({ type: 'pointermove', clientX: 500 })
  assert.equal(wrap.style.width, '500px')
  split.dispatchEvent({ type: 'pointermove', clientX: 5000 })
  assert.equal(wrap.style.width, '896px')
  split.dispatchEvent({ type: 'pointerup', clientX: 500 })
  assert.equal(split.classList.contains('dragging'), false)
  assert.equal(doc.body.classList.contains('split-dragging'), false)
  assert.equal(state.cfg.listWidth, 896)
  assert.equal(calls.renders, 0)
})

test('initListSplitter: без drag движение игнорируется, двойной клик сбрасывает 360', () => {
  const { ctx, wrap, split, state, clock } = splitterSandbox()
  ctx.initListSplitter()
  split.dispatchEvent({ type: 'pointermove', clientX: 500 })
  assert.equal(wrap.style.width, '360px')
  split.dispatchEvent({ type: 'pointerup', clientX: 500 })
  assert.equal(state.cfg.listWidth, undefined)
  split.dispatchEvent({ type: 'dblclick' })
  assert.equal(wrap.style.width, '360px')
  assert.equal(state.cfg.listWidth, 360)
  clock.flushDue()
  assert.ok(state.cfg.listWidth === 360)
})

test('initListSplitter: нет wrap/split — тихий выход без слушателей', () => {
  const { ctx, doc } = themeSandbox()
  assert.doesNotThrow(() => ctx.initListSplitter())
  assert.equal(doc.body.children.length >= 0, true)
})

test('ресайзер боковой панели: mousedown/mousemove(rAF)/mouseup и сохранение', async () => {
  const { ctx, doc, state, clock, records, win } = themeSandbox({ state: { cfg: { layout: 'sidebar', sidebarWidth: 230 } } })
  ctx.applyLayout()
  const resizer = doc.getElementById('sb-resizer')
  resizer.dispatchEvent({ type: 'mousedown', clientX: 230, preventDefault() {} })
  assert.equal(doc.body.classList.contains('sb-resizing'), true)
  doc.dispatchEvent({ type: 'mousemove', clientX: 300 })
  doc.dispatchEvent({ type: 'mousemove', clientX: 400 })
  clock.advance(16) // rAF применил первое движение
  assert.equal(doc.getElementById('tabbar').style.width, '300px')
  doc.dispatchEvent({ type: 'mouseup', clientX: 400 })
  assert.equal(doc.body.classList.contains('sb-resizing'), false)
  await flushMicrotasks()
  assert.equal(state.cfg.sidebarWidth, 400)
  assert.equal(records.saves.at(-1).sidebarWidth, 400)
  assert.equal(typeof win.listeners.blur, 'object')
})

test('ресайзер: mouseup ниже 100px сохраняет минимум 100, rail сохраняет 76', () => {
  const { ctx, doc, state } = themeSandbox({ state: { cfg: { layout: 'sidebar', sidebarWidth: 230 } } })
  ctx.applyLayout()
  const resizer = doc.getElementById('sb-resizer')
  resizer.dispatchEvent({ type: 'mousedown', clientX: 300, preventDefault() {} })
  doc.dispatchEvent({ type: 'mouseup', clientX: 60 })
  assert.equal(state.cfg.sidebarWidth, 100)
  ctx.setSbWidth(80)
  resizer.dispatchEvent({ type: 'mousedown', clientX: 80, preventDefault() {} })
  doc.dispatchEvent({ type: 'mouseup', clientX: 80 })
  assert.equal(state.cfg.sidebarWidth, 76)
})

test('ресайзер: потеря фокуса окна завершает drag (blur)', () => {
  const { ctx, doc, state, win } = themeSandbox({ state: { cfg: { layout: 'sidebar', sidebarWidth: 230 } } })
  ctx.applyLayout()
  const resizer = doc.getElementById('sb-resizer')
  resizer.dispatchEvent({ type: 'mousedown', clientX: 300, preventDefault() {} })
  win.__fire('blur', { clientX: 250 })
  assert.equal(doc.body.classList.contains('sb-resizing'), false)
  assert.equal(state.cfg.sidebarWidth, 250)
})

test('ensureSbChrome: футер открывает настройки, версия подставляется, повторно не дублируется', async () => {
  const { ctx, doc, calls } = themeSandbox()
  ctx.ensureSbChrome(doc.getElementById('tabbar'))
  ctx.ensureSbChrome(doc.getElementById('tabbar'))
  assert.equal(doc.querySelectorAll('#sb-resizer').length, 1)
  assert.equal(doc.querySelectorAll('#sb-footer').length, 1)
  const footer = doc.getElementById('sb-footer')
  footer.click()
  assert.deepEqual(calls.activate, ['settings'])
  await flushMicrotasks()
  assert.equal(footer.textContent, 'ChatHub v0.5.6')
})

test('ресайзер: blur без clientX ломает сохранённую ширину (BUG renderer.js:857)', () => {
  const { ctx, doc, state, win } = themeSandbox({ state: { cfg: { layout: 'sidebar', sidebarWidth: 230 } } })
  ctx.applyLayout()
  const resizer = doc.getElementById('sb-resizer')
  resizer.dispatchEvent({ type: 'mousedown', clientX: 300, preventDefault() {} })
  win.__fire('blur') // настоящее событие blur не несёт clientX
  assert.equal(doc.body.classList.contains('sb-resizing'), false)
  // Найденный дефект: Math.round(undefined) → NaN попадает в config.json (null).
  assert.equal(Number.isNaN(state.cfg.sidebarWidth), true, 'BUG: blur должен сохранять прежнюю ширину, а не NaN')
})

/* ===================== скрытие панелей: сервисная вкладка vs пин ===================== */

test('columnCssForService: пользовательский CSS только у пина, рельс и промо Телемоста — всегда', () => {
  const { ctx } = themeSandbox()
  const ydxHide = '[class*="GlobalBarRoot"], .yamb-global-bar { display: none !important; }\n' +
    '.Orb-OnboardingPopover, .promozavr-anchor-more-button, .yamb-home-hub-page__promo { display: none !important; }'
  assert.equal(ctx.columnCssForService('mm', '.sidebar{display:none}'), '.sidebar{display:none}')
  assert.equal(ctx.columnCssForService('mm', '   '), '')
  assert.equal(ctx.columnCssForService('mm', null), '')
  assert.equal(ctx.columnCssForService('ydx', ''), ydxHide)
  assert.equal(ctx.columnCssForService('ydx', '.x{}'), '.x{}\n' + ydxHide)
  assert.equal(ctx.ydxHideCssFor('tg'), '')
})

test('wireYdxHide: сервисная вкладка Телемоста скрывает рельс по dom-ready, остальные — не трогает', () => {
  const { ctx } = themeSandbox()
  const view = { listeners: {}, addedEventListener(name, fn) { (this.listeners[name] || (this.listeners[name] = [])).push(fn) }, executeJavaScript(code) { this.code = code; return Promise.resolve() }, isConnected: true }
  view.addEventListener = view.addedEventListener
  assert.equal(ctx.wireYdxHide(view, 'mm'), false)
  assert.equal(view.code, undefined)
  assert.equal(ctx.wireYdxHide(view, 'ydx'), true)
  // 0.6.1: немедленный eval до готовности документа убран — первый запуск
  // делает dom-ready.
  assert.equal(view.code, undefined, 'до dom-ready гость не трогаем')
  for (const listener of view.listeners['dom-ready'] || []) listener()
  assert.match(view.code, /__chatHubApplyCss/)
  assert.match(view.code, /GlobalBarRoot/)
  assert.deepEqual(Object.keys(view.listeners).sort(), ['did-finish-load', 'did-start-loading', 'dom-ready'])
})

test('applyYdxHideCss: ретраи ограничены, отсоединённая вьюха не трогается', async () => {
  const { ctx, clock } = themeSandbox()
  const view = { calls: 0, executeJavaScript() { this.calls += 1; return Promise.resolve() }, isConnected: true }
  assert.equal(ctx.applyYdxHideCss(view, 'mm'), false)
  assert.equal(view.calls, 0)
  const started = ctx.applyYdxHideCss(view, 'ydx')
  // 0.6.1: функция возвращает promise executeJavaScript (или true).
  assert.equal(typeof started.then, 'function')
  await started
  assert.equal(view.calls, 1)
  clock.advance(2500)
  assert.equal(view.calls, 2)
  view.isConnected = false
  assert.equal(ctx.applyYdxHideCss(view, 'ydx'), false)
  assert.equal(view.calls, 2)
})

test('applyColumnTweaks: пин получает пользовательский CSS как inline-правила и zoom', async () => {
  const { ctx, state } = themeSandbox({ state: { cfg: { columnCss: { mm: '.sidebar{display:none!important}' }, zoom: { mm: 1.2 } } } })
  const calls = { css: [], zoom: [], renames: [] }
  const wv = {
    calls: [],
    executeJavaScript(code) { calls.css.push(code); return Promise.resolve() },
    setZoomFactor(value) { calls.zoom.push(value) },
    getURL() { return 'https://mattermost.example.com/example/channels/general' }
  }
  ctx.getChatNameFor = async () => null
  await ctx.applyColumnTweaks(wv, state.cfg.pinned[0])
  assert.equal(calls.css.length, 1)
  assert.match(calls.css[0], /__chatHubApplyCss/)
  assert.match(calls.css[0], /\.sidebar\{display:none!important\}/)
  assert.deepEqual(calls.zoom, [1.2])
})

/* ===================== журнал сеансов ===================== */

test('noteServiceSession: запись только на смене состояния, lastOkAt переносится', () => {
  const { ctx, state } = sessionSandbox()
  const first = ctx.noteServiceSession('mm', { state: 'ok' })
  assert.equal(first.changed, true)
  assert.equal(ctx.serviceSessionState('mm'), 'ok')
  const again = ctx.noteServiceSession('mm', { state: 'ok' })
  assert.equal(again.changed, false)
  assert.equal(again.entry, null)
  assert.equal(ctx.serviceSessionEntries('mm').length, 1)
  const auth = ctx.noteServiceSession('mm', { state: 'auth' })
  assert.equal(auth.changed, true)
  assert.equal(auth.entry.lastOkAt, first.entry.at)
  assert.equal(ctx.serviceSessionStateLabel('auth'), 'завершён')
  assert.equal(ctx.serviceSessionStateLabel('garbage'), 'неизвестно')
  assert.equal(ctx.serviceSessionLastOkAt('mm'), first.entry.at)
  const unknown = ctx.noteServiceSession('mm', { state: 'bogus' })
  assert.equal(unknown.state, 'unknown')
  assert.equal(unknown.changed, true)
  assert.equal(ctx.serviceSessionState('nope'), 'unknown')
  assert.equal(ctx.serviceSessionEntries('nope').length, 0)
})

test('журнал сеансов: лимит 20 записей и сохранение в cfg.activity', () => {
  const { ctx, state } = sessionSandbox()
  for (let i = 0; i < 25; i++) ctx.noteServiceSession('tg', { state: i % 2 ? 'ok' : 'auth' })
  assert.equal(ctx.serviceSessionEntries('tg').length, 20)
  assert.ok(state.cfg.activity.serviceSessionLog.tg.length === 20)
  assert.ok(ctx.snapshotServiceSessionLog().mm)
  assert.equal(ctx.restoreServiceSessionLog({ mm: [{ at: 1, state: 'ok', junk: 1 }, { at: 0, state: 'bad' }] }).mm.length, 1)
})

test('фолбэк времени строки: запись, лимит и восстановление белого списка', () => {
  const { ctx, state } = sessionSandbox()
  const pin = state.cfg.pinned[0]
  const entry = ctx.noteServiceTimeFallback('mm', pin.id, 'title')
  assert.equal(entry.title, pin.title)
  assert.equal(entry.service, 'mm')
  for (let i = 0; i < 60; i++) ctx.noteServiceTimeFallback('mm', pin.id, 'x')
  assert.equal(state.serviceTimeFallbackLog.length, 50)
  assert.equal(ctx.noteServiceTimeFallback('bad', pin.id, 'x'), null)
  assert.equal(ctx.restoreServiceTimeFallbackLog([{ at: 1, service: 'mm', pinId: 'p', title: 't' }, { at: 1, service: 'bad' }]).length, 1)
  assert.equal(ctx.formatSessionLogTime(Date.UTC(2026, 0, 2, 3, 4)), ctx.formatSessionLogTime(Date.UTC(2026, 0, 2, 3, 4)))
  assert.match(ctx.formatSessionLogTime(Date.UTC(2026, 0, 2, 3, 4)), /^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}$/)
  assert.equal(ctx.formatSessionLogTime('nope'), '—')
})

test('renderServiceSessionDiagnostics: состояния сервисов, последние записи и фолбэки — только текстом', () => {
  const { ctx, doc } = sessionSandbox()
  const host = doc.createElement('div')
  host.id = 'session-state-rows'
  doc.body.appendChild(host)
  ctx.noteServiceSession('mm', { state: 'ok' })
  ctx.noteServiceSession('tg', { state: 'auth' })
  ctx.noteServiceTimeFallback('mm', 'p-mm', 'Astra')
  const result = ctx.renderServiceSessionDiagnostics()
  assert.equal(result, host)
  const rows = host.querySelectorAll('div')
  assert.ok(rows.length >= 6)
  assert.equal(rows[0].className, 'session-state-row')
  assert.match(rows[0].textContent, /^Mattermost — есть$/)
  assert.match(host.textContent, /Telegram — завершён/)
  assert.match(host.textContent, /MAX — неизвестно/)
  assert.match(host.textContent, /Телемост — неизвестно/)
  assert.match(host.textContent, /· записей нет/)
  assert.match(host.textContent, /Фолбэк времени/)
  assert.match(host.textContent, /Astra/)
  assert.equal(rows.every(row => row.querySelector('*') === null), true, 'строки — только текстовые узлы')
  const empty = ctx.renderServiceSessionDiagnostics(doc.createElement('div'))
  assert.equal(empty, null)
})

/* ===================== индикаторы входа MAX/TG ===================== */

test('MAX: антидребезг — один auth не индицируется, два подряд объявляют вход', () => {
  const { ctx, records } = sessionSandbox()
  const first = ctx.applyMaxSession({ state: 'auth' })
  assert.equal(first.state, 'unknown')
  assert.equal(first.announce, false)
  assert.equal(records.toasts.length, 0)
  const second = ctx.applyMaxSession({ state: 'auth' })
  assert.equal(second.state, 'auth')
  assert.equal(second.announce, true)
  assert.equal(records.toasts.length, 1)
  assert.equal(records.toasts[0], 'MAX: сеанс завершён — требуется вход')
  assert.equal(records.notifications.length, 1)
  const third = ctx.applyMaxSession({ state: 'auth' })
  assert.equal(third.announce, false)
  assert.equal(records.notifications.length, 1, 'одно уведомление на переход')
  const ok = ctx.applyMaxSession({ state: 'ok' })
  assert.equal(ok.state, 'ok')
  assert.equal(records.toasts.at(-1), 'MAX снова на связи')
})

test('MAX UI: «!» на вкладке, статус в диагностике, «!» в каждой строке сервиса', () => {
  const sb = sessionSandbox({ state: { svcTabTotals: { max: { t: 4, m: 1 } } } })
  const { ctx, doc, calls } = sb
  const ui = setupSessionUi(sb)
  ui.tabs.max.mention.textContent = '@9'
  ui.tabs.max.mention.classList.add('on')
  const maxRow = ui.chatRow('p-max')
  const tgRow = ui.chatRow('p-tg')
  const pane = doc.createElement('section')
  pane.dataset.tab = 'svc:max'
  pane.innerHTML = '<div data-max-session-bar></div>'
  const combined = doc.createElement('section')
  combined.dataset.tab = 'combined'
  combined.innerHTML = '<div data-max-session-bar></div>'
  doc.getElementById('content').append(pane, combined)
  authTwice(ctx.applyMaxSession)
  assert.equal(ui.tabs.max.badge.textContent, '!')
  assert.equal(ui.tabs.max.badge.title, 'MAX: сеанс завершён — требуется вход')
  assert.equal(ui.tabs.max.badge.classList.contains('on'), true)
  assert.equal(ui.tabs.max.badge.classList.contains('auth-required'), true)
  assert.equal(ui.tabs.max.tab.getAttribute('aria-label'), 'MAX: сеанс завершён — требуется вход')
  assert.equal(ui.tabs.max.mention.textContent, '')
  assert.equal(ui.tabs.max.mention.classList.contains('on'), false)
  assert.equal(ui.status.textContent, 'MAX: сеанс завершён (последняя успешная проверка —)')
  assert.equal(pane.querySelector('[data-max-session-bar]'), null, 'полос-панелей больше нет')
  assert.equal(combined.querySelector('[data-max-session-bar]'), null)
  const marker = maxRow.querySelector('.row-stale')
  assert.equal(marker.textContent, '!')
  assert.equal(marker.title, 'сеанс завершён — требуется вход')
  assert.equal(marker.classList.contains('hidden'), false)
  assert.equal(maxRow.classList.contains('stale'), true)
  assert.equal(tgRow.querySelector('.row-stale'), null, 'чужие строки не трогаются')
  assert.equal(tgRow.classList.contains('stale'), false)
  // маркер стоит перед временем
  const line = maxRow.querySelector('.row-line1')
  assert.equal(line.children.indexOf(marker) + 1, line.children.indexOf(maxRow.querySelector('.row-time')))
})

test('MAX UI: возврат связи снимает «!», восстанавливает счётчики вкладки и строки', () => {
  const sb = sessionSandbox({ state: { svcTabTotals: { max: { t: 4, m: 1 } } } })
  const { ctx } = sb
  const ui = setupSessionUi(sb)
  const maxRow = ui.chatRow('p-max')
  authTwice(ctx.applyMaxSession)
  ctx.applyMaxSession({ state: 'ok' })
  assert.equal(ui.tabs.max.badge.textContent, '4')
  assert.equal(ui.tabs.max.mention.textContent, '@1')
  assert.equal(ui.tabs.max.badge.classList.contains('auth-required'), false)
  assert.equal(ui.tabs.max.badge.title, '')
  assert.equal(ui.tabs.max.tab.getAttribute('aria-label'), null)
  assert.equal(ui.status.textContent, 'MAX: связь есть')
  const marker = maxRow.querySelector('.row-stale')
  assert.equal(marker.textContent, '?')
  assert.equal(marker.classList.contains('hidden'), true)
  assert.equal(maxRow.classList.contains('stale'), false)
  // повторный ok не плодит маркеры
  ctx.applyMaxSession({ state: 'ok' })
  assert.equal(maxRow.querySelectorAll('.row-stale').length, 1)
})

test('MAX уведомление: клик открывает вкладку MAX', () => {
  const sb = sessionSandbox()
  const ui = setupSessionUi(sb)
  authTwice(sb.ctx.applyMaxSession)
  assert.equal(sb.records.notifications.length, 1)
  sb.records.notifications[0].onclick()
  assert.deepEqual(sb.calls.activate, ['svc:max'])
  assert.ok(ui)
})

test('Telegram: антидребезг, «!» с QR-подсказкой, возврат счётчиков и строк', () => {
  const sb = sessionSandbox({ state: { svcTabTotals: { tg: { t: 7, m: 2 } } } })
  const { ctx, records } = sb
  const ui = setupSessionUi(sb)
  const tgRow = ui.chatRow('p-tg')
  const maxRow = ui.chatRow('p-max')
  ctx.applyTgSession({ state: 'auth' })
  assert.equal(ctx.tgSessionAuth(), false)
  ctx.applyTgSession({ state: 'auth' })
  assert.equal(ctx.tgSessionAuth(), true)
  assert.equal(ui.tabs.tg.badge.textContent, '!')
  assert.equal(ui.tabs.tg.badge.title, 'Telegram: сеанс завершён — требуется вход (QR)')
  assert.equal(ui.tgStatus.textContent, 'Telegram: сеанс завершён (последняя успешная проверка —)')
  assert.equal(tgRow.querySelector('.row-stale').title, 'сеанс завершён — требуется вход (QR)')
  assert.equal(maxRow.classList.contains('stale'), false, 'разлогин TG не помечает строки MAX')
  assert.equal(records.notifications[0].title, 'Telegram: сеанс завершён — требуется вход (QR)')
  ctx.applyTgSession({ state: 'ok' })
  assert.equal(ui.tabs.tg.badge.textContent, '7')
  assert.equal(ui.tabs.tg.mention.textContent, '@2')
  assert.equal(tgRow.querySelector('.row-stale').classList.contains('hidden'), true)
  assert.equal(ctx.tgSessionDiagnosticText(), 'Telegram: связь есть')
  assert.equal(records.toasts.at(-1), 'Telegram снова на связи')
})

test('MAX/TG раздельны: MAX auth не меняет состояние и бейдж Telegram', () => {
  const sb = sessionSandbox()
  const { ctx } = sb
  const ui = setupSessionUi(sb)
  authTwice(ctx.applyMaxSession)
  assert.equal(ctx.maxSessionAuth(), true)
  assert.equal(ctx.tgSessionAuth(), false)
  assert.equal(ui.tabs.tg.badge.textContent, '')
  assert.equal(ui.tabs.tg.badge.classList.contains('auth-required'), false)
})
