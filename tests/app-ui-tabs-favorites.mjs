// tests/app-ui-tabs-favorites.mjs — весь интерфейс вкладок и «Сборной»:
// вкладки сервисов/«Сборная»/«Настройки», видимость панелей, значки и бейджи,
// список избранного (отрисовка, добавление/удаление/закрепление, меню ⋮,
// поиск-фильтр, сортировка), шапка открытого чата и меню «Избранное» на
// сервисной вкладке.
//
// Синтетика: document собран из index.html, функции — реальный renderer.js в vm.
// Ни Electron, ни сети, ни пользовательских данных.
//
// Запуск: node --test tests/app-ui-tabs-favorites.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadRenderer, mountCombined, makeState, flushMicrotasks } from './app-ui-harness.mjs'
import { ClassList } from './app-ui-synthetic-dom.mjs'

const BASE_FUNCTIONS = [
  'buildSection', 'buildTabs', 'activateTab', 'initialSvcUrl', 'markServiceTabOpened',
  'refreshTabIcons', 'isSafeSvcIconDataUrl', 'updateBadge2', 'applyBadgeVisibility',
  'renderChatList', 'makeChatRow', 'applyFavFilter', 'initFavSearch', 'syncChatSelection',
  'applyFavoriteMentionBadges', 'destroyPinView', 'maxLiveViews', 'badgeColor',
  'setRowBadge', 'setRowAvatar', 'setRowPreview', 'fmtRowTime', 'closeAllRowMenus',
  'closeAllFavMenus', 'fillFavMenu', 'favoritesOf', 'togglePin', 'removePin',
  'sortFavoritesByActivity', 'queueConfigSave', 'cloneConfigForSave', 'saveConfig',
  'renderViewHead', 'updateSvcBar', 'pinCurrentChat', 'pinKeyOf'
]

const ORIGIN_RETURN_FUNCTIONS = [
  'serviceOriginUrl', 'serviceOriginTarget', 'serviceTabActive',
  'cancelServiceOriginReturn', 'armServiceOriginReturn',
  'syncServiceOriginReturnTimers', 'returnInactiveServiceToOrigin'
]
const ORIGIN_RETURN_CONSTS = [
  'SERVICE_ORIGIN_RETURN_DELAY_MS', 'SERVICE_ORIGIN_RETURN_SERVICE_IDS'
]

function tabsSandbox(options = {}) {
  const calls = { max: 0, tg: 0, renders: [], activate: [], marked: [], enqueued: [], trims: [], svcBar: [], settings: [] }
  const sb = loadRenderer({
    state: makeState(options.state),
    functions: [...BASE_FUNCTIONS, ...(options.functions || [])],
    consts: ['escapeHtml', ...(options.consts || [])],
    extra: {
      muteMessengerAudio() {},
      eventFastpathAttach() {},
      wireYdxHide() {},
      captureSvcIcon() {},
      pinCurrentChat: async () => {},
      buildSettings(sec) { calls.settings.push(sec); sec.dataset.settingsBuilt = '1' },
      applyMaxSessionUi() { calls.max++ },
      applyTgSessionUi() { calls.tg++ },
      enqueueLoad(wv, url, front) { calls.enqueued.push({ wv, url, front }) },
      trimPinViews(keep) { calls.trims.push(keep) },
      updateSvcBar(id) { calls.svcBar.push(id) },
      getChatName: async () => options.chatName || null,
      getChatNameFor: async () => options.chatNameFor || options.chatName || null,
      mmLastPosts: async () => { calls.mmLastPosts = (calls.mmLastPosts || 0) + 1 },
      refreshUnreadPresentation() { calls.refresh = (calls.refresh || 0) + 1 },
      pinMatches: (...args) => (options.pinMatches ? options.pinMatches(...args) : false),
      openInServiceTab: async () => true,
      returnPinToOrigin: async p => { calls.returned = p.id; return true },
      selectChat() {}
    }
  })
  if (options.stubRenderChatList !== false) sb.ctx.renderChatList = () => calls.renders.push('list')
  return { ...sb, calls }
}

function fakeView(tag = 'webview') {
  const el = { dataset: {}, className: '', isConnected: true, removed: false }
  el.setAttribute = () => el
  el.getAttribute = () => null
  el.addEventListener = () => el
  el.remove = () => { el.removed = true; el.isConnected = false }
  el.executeJavaScript = async () => ''
  el.getURL = () => ''
  el.classList = { toggle() {}, add() {}, remove() {}, contains() { return false } }
  el.tag = tag
  return el
}

/* ===================== вкладки ===================== */

test('buildTabs: «Сборная», сервисы по конфигу, «Настройки» последними', () => {
  const { ctx, doc } = tabsSandbox()
  ctx.buildTabs()
  const tabs = [...doc.querySelectorAll('#tabs .tab')]
  assert.deepEqual(tabs.map(tab => tab.dataset.tab), ['combined', 'svc:mm', 'svc:tg', 'svc:max', 'svc:ydx', 'settings'])
  assert.deepEqual(tabs.map(tab => tab.querySelector('.tab-label').textContent), ['Сборная', 'Mattermost', 'Telegram', 'MAX', 'Телемост', 'Настройки'])
  for (const tab of tabs.slice(0, 5)) {
    assert.ok(tab.querySelector('.tab-icon'), tab.dataset.tab + ': нужен слот иконки')
    assert.ok(tab.querySelector('.badge'), tab.dataset.tab + ': нужен главный бейдж')
    assert.ok(tab.querySelector('.badge.badge-m'), tab.dataset.tab + ': нужен @-бейдж')
  }
  const settings = tabs.find(tab => tab.dataset.tab === 'settings')
  assert.equal(settings.querySelector('.badge'), null)
})

test('buildTabs: клик по сервису передаёт причину user, «Сборная» — нет', () => {
  const { ctx, doc, state, calls } = tabsSandbox()
  ctx.activateTab = (id, reason) => calls.activate.push([id, reason])
  ctx.buildTabs()
  const tabs = [...doc.querySelectorAll('#tabs .tab')]
  tabs[2].click()
  assert.deepEqual(calls.activate, [['svc:tg', 'user']])
  assert.equal(state.svcIdleAt, undefined, 'отметку ставит activateTab, а не обработчик клика')
  tabs[0].click()
  assert.deepEqual(calls.activate, [['svc:tg', 'user'], ['combined', 'user']])
})

test('B-27 activateTab: причина user сдвигает простой только сервисной вкладки', () => {
  const { ctx, state } = tabsSandbox()
  ctx.activateTab('svc:tg', 'user')
  assert.ok(state.svcIdleAt.tg > 0)
  const opened = state.svcIdleAt.tg
  ctx.activateTab('svc:max')
  assert.equal(state.svcIdleAt.max, undefined, 'служебное переключение часы не трогает')
  ctx.activateTab('combined', 'user')
  assert.equal(state.svcIdleAt.tg, opened)
})

test('B-27 ↗, внешняя ссылка и уведомления передают причину user', async () => {
  const { ctx, state, records } = tabsSandbox({
    functions: ['openInServiceTab', 'openConfiguredServiceUrl', 'showMaxSessionNotification', 'showTgSessionNotification'],
    consts: ['MAX_SESSION_AUTH_TEXT', 'MAX_SESSION_AUTH_LABEL', 'TG_SESSION_AUTH_TEXT', 'TG_SESSION_AUTH_LABEL']
  })
  const calls = []
  ctx.activateTab = (id, reason) => calls.push([id, reason])
  const maxPin = state.cfg.pinned.find(p => p.serviceId === 'max')
  await ctx.openInServiceTab(maxPin)
  assert.deepEqual(calls.at(-1), ['svc:max', 'user'])
  ctx.openConfiguredServiceUrl('max', 'https://max.ru/chat/42')
  assert.deepEqual(calls.at(-1), ['svc:max', 'user'])
  ctx.showMaxSessionNotification()
  records.notifications.at(-1).onclick()
  assert.deepEqual(calls.at(-1), ['svc:max', 'user'])
  ctx.showTgSessionNotification()
  records.notifications.at(-1).onclick()
  assert.deepEqual(calls.at(-1), ['svc:tg', 'user'])
})

test('buildTabs: кэш счётчиков раскладывается по вкладкам, «Сборная» суммирует избранное', () => {
  const { ctx, doc } = tabsSandbox({
    state: {
      svcTabTotals: { tg: { t: 7, m: 2 }, max: { t: 3, m: 0, partial: true } },
      unreadTotals: { 'p-mm': { c: 4, m: 1 } },
      unreadDots: { 'p-tg': true }
    }
  })
  ctx.buildTabs()
  const tgBadge = doc.querySelector('.tab[data-tab="svc:tg"] .badge')
  const tgMention = doc.querySelector('.tab[data-tab="svc:tg"] .badge.badge-m')
  assert.equal(tgBadge.textContent, '7')
  assert.equal(tgMention.textContent, '@2')
  const maxBadge = doc.querySelector('.tab[data-tab="svc:max"] .badge')
  assert.equal(maxBadge.textContent, '3+')
  assert.equal(maxBadge.title, 'Не менее 3 непрочитанных')
  const combinedBadge = doc.querySelector('.tab[data-tab="combined"] .badge')
  const combinedMention = doc.querySelector('.tab[data-tab="combined"] .badge.badge-m')
  assert.equal(combinedBadge.textContent, '5') // 4 непрочитанных + точка на p-tg
  assert.equal(combinedMention.textContent, '@1')
})

test('buildTabs: после пересборки индикаторы входа MAX/TG применяются сразу', () => {
  const { ctx, calls } = tabsSandbox()
  ctx.buildTabs()
  assert.equal(calls.max, 1)
  assert.equal(calls.tg, 1)
})

test('refreshTabIcons: ★, ⚙, первая буква и только безопасная растровая иконка', () => {
  const { ctx, doc, state } = tabsSandbox({
    state: { svcIcons: { mm: 'data:image/png;base64,AAAA', tg: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' } }
  })
  ctx.buildTabs()
  ctx.refreshTabIcons()
  assert.equal(doc.querySelector('.tab[data-tab="combined"] .tab-icon').textContent, '★')
  assert.equal(doc.querySelector('.tab[data-tab="settings"] .tab-icon').textContent, '⚙')
  const mmIcon = doc.querySelector('.tab[data-tab="svc:mm"] .tab-icon')
  assert.equal(mmIcon.querySelector('img').src, 'data:image/png;base64,AAAA')
  const tgIcon = doc.querySelector('.tab[data-tab="svc:tg"] .tab-icon')
  assert.equal(tgIcon.querySelector('img'), null)
  assert.equal(tgIcon.textContent, 'T')
  assert.equal(doc.querySelector('.tab[data-tab="svc:ydx"] .tab-icon').textContent, 'Т')
})

test('isSafeSvcIconDataUrl: только растровые data-URL до 400 КБ', () => {
  const { ctx } = tabsSandbox()
  assert.equal(ctx.isSafeSvcIconDataUrl('data:image/png;base64,AAAA'), true)
  assert.equal(ctx.isSafeSvcIconDataUrl('data:image/jpeg;base64,AAAA'), true)
  assert.equal(ctx.isSafeSvcIconDataUrl('data:image/svg+xml;base64,AAAA'), false)
  assert.equal(ctx.isSafeSvcIconDataUrl('https://evil/favicon.png'), false)
  assert.equal(ctx.isSafeSvcIconDataUrl('data:image/png;base64,' + 'A'.repeat(400001)), false)
  assert.equal(ctx.isSafeSvcIconDataUrl(null), false)
})

/* ===================== панели и активация ===================== */

test('activateTab: строит секции, показывает ровно одну панель и ровно одну активную вкладку', () => {
  const { ctx, doc, calls } = tabsSandbox()
  ctx.buildTabs()
  for (const id of ['combined', 'svc:mm', 'svc:tg', 'settings']) {
    doc.getElementById('content').appendChild(ctx.buildSection(id))
  }
  assert.equal(doc.querySelectorAll('#content section[data-tab]').length, 4)
  ctx.activateTab('svc:tg')
  const visible = [...doc.querySelectorAll('#content section[data-tab]')].filter(s => s.classList.contains('visible'))
  assert.deepEqual(visible.map(s => s.dataset.tab), ['svc:tg'])
  const active = [...doc.querySelectorAll('#tabs .tab')].filter(t => t.classList.contains('active'))
  assert.deepEqual(active.map(t => t.dataset.tab), ['svc:tg'])
  ctx.activateTab('combined')
  assert.deepEqual(calls.renders, ['list'])
  ctx.activateTab('combined')
  assert.deepEqual(calls.renders, ['list'], 'список не перерисовывается повторно при повторном выборе')
  const visibleAfter = [...doc.querySelectorAll('#content section[data-tab]')].filter(s => s.classList.contains('visible'))
  assert.deepEqual(visibleAfter.map(s => s.dataset.tab), ['combined'])
})

test('activateTab: «Сборная» не переключает классы body — сервисные вкладки гасит только .tabpane', () => {
  const { ctx, doc } = tabsSandbox()
  ctx.buildTabs()
  for (const id of ['combined', 'svc:mm', 'svc:tg', 'settings']) {
    doc.getElementById('content').appendChild(ctx.buildSection(id))
  }
  // 0.5.7: смена вкладки — это только visible/active-классы панелей и кнопок.
  // Классы на body меняли состав композитных слоёв и давали чёрные кадры при
  // правом клике; их здесь быть не должно.
  const original = ClassList.prototype.toggle
  const bodyWrites = []
  ClassList.prototype.toggle = function (name, force) {
    if (this.el && this.el.tag === 'body') bodyWrites.push({ name, force })
    return original.call(this, name, force)
  }
  try {
    ctx.activateTab('combined')
    assert.equal(doc.body.classList.contains('combined-tab'), false, 'класс combined-tab не ставится')
    assert.equal(doc.querySelector('section[data-tab="svc:tg"]').classList.contains('visible'), false,
      'сервисная вкладка не видима на «Сборной» (opacity .tabpane, без классов body)')
    ctx.activateTab('svc:tg')
    assert.equal(doc.querySelector('section[data-tab="svc:tg"]').classList.contains('visible'), true,
      'сервисная вкладка снова видима')
    assert.equal(doc.querySelector('section[data-tab="combined"]').classList.contains('visible'), false)
  } finally {
    ClassList.prototype.toggle = original
  }
  assert.deepEqual(bodyWrites, [], 'activateTab не пишет ни одного класса в body')
})

test('activateTab: «Настройки» строятся при каждом открытии, сервисные панели остаются скрытыми', () => {
  const { ctx, doc, calls } = tabsSandbox()
  ctx.buildTabs()
  doc.getElementById('content').appendChild(ctx.buildSection('svc:mm'))
  doc.getElementById('content').appendChild(ctx.buildSection('settings'))
  ctx.activateTab('settings')
  ctx.activateTab('settings')
  assert.equal(calls.settings.length, 2)
  const visible = [...doc.querySelectorAll('#content section[data-tab]')].filter(s => s.classList.contains('visible'))
  assert.deepEqual(visible.map(s => s.dataset.tab), ['settings'])
  const mmPane = doc.querySelector('section[data-tab="svc:mm"]')
  assert.equal(mmPane.classList.contains('visible'), false)
})

test('activateTab: отложенная глубокая ссылка из ↗ приоритетнее корня сервиса и живёт один раз', () => {
  const { ctx, doc, state, calls } = tabsSandbox()
  ctx.buildTabs()
  doc.getElementById('content').appendChild(ctx.buildSection('svc:tg'))
  const wv = fakeView()
  state.svcViews.tg = wv
  wv.dataset.loadedSrc = ''
  wv.__hubPendingUrl = 'https://web.telegram.org/k/#@ivan'
  ctx.activateTab('svc:tg')
  assert.equal(calls.enqueued.at(-1).url, 'https://web.telegram.org/k/#@ivan')
  assert.equal(wv.__hubPendingUrl, undefined)
  ctx.activateTab('svc:tg')
  assert.equal(calls.enqueued.at(-1).url, 'https://web.telegram.org/k/')
})

test('activateTab: автовозврат через 10 минут после ухода, возврат на вкладку отменяет таймер', async () => {
  const { ctx, doc, state, clock } = tabsSandbox({
    functions: ORIGIN_RETURN_FUNCTIONS,
    consts: ORIGIN_RETURN_CONSTS
  })
  ctx.buildTabs()
  doc.getElementById('content').appendChild(ctx.buildSection('svc:mm'))
  let current = 'https://mattermost.example.com/example/messages/@user'
  const wv = state.svcViews.mm
  wv.getURL = () => current
  const calls = []
  ctx.reloadOriginalView = async (view, target) => { calls.push({ view, target }); current = target; return true }

  ctx.activateTab('svc:mm')
  assert.equal(state.svcOriginReturnTimers?.mm, undefined)
  ctx.activateTab('combined')
  assert.notEqual(state.svcOriginReturnTimers.mm, undefined)

  clock.advance(599999)
  assert.equal(calls.length, 0, 'до 10 минут возврат не выполняется')

  ctx.activateTab('svc:mm')
  assert.equal(state.svcOriginReturnTimers.mm, undefined, 'возврат на вкладку сбрасывает таймер')
  ctx.activateTab('combined')
  assert.notEqual(state.svcOriginReturnTimers.mm, undefined)

  clock.advance(599999)
  assert.equal(calls.length, 0, 'после повторного ухода снова полные 10 минут')
  clock.advance(1)
  await flushMicrotasks()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].view, wv)
  assert.equal(calls[0].target, 'https://mattermost.example.com/example/threads')
  assert.equal(state.svcOriginReturnTimers?.mm, undefined)
})

test('activateTab: автовозврат не перезагружает сервис, уже открытый на исходной', async () => {
  const { ctx, doc, state, clock } = tabsSandbox({
    functions: ORIGIN_RETURN_FUNCTIONS,
    consts: ORIGIN_RETURN_CONSTS
  })
  ctx.buildTabs()
  doc.getElementById('content').appendChild(ctx.buildSection('svc:mm'))
  const current = 'https://mattermost.example.com/example/threads'
  state.svcViews.mm.getURL = () => current
  const calls = []
  ctx.reloadOriginalView = async (view, target) => { calls.push({ view, target }); return true }

  ctx.activateTab('svc:mm')
  ctx.activateTab('combined')
  clock.advance(600000)
  await flushMicrotasks()

  assert.deepEqual(calls, [], 'уже открытая исходная страница не перезагружается')
  assert.equal(state.svcOriginReturnTimers?.mm, undefined)
})

test('автовозврат: таймеры ведутся по всем четырём сервисам и не создают отсутствующие вьюхи', () => {
  const { ctx, state } = tabsSandbox({
    functions: ORIGIN_RETURN_FUNCTIONS,
    consts: ORIGIN_RETURN_CONSTS
  })
  state.svcViews = {
    mm: { isConnected: true },
    tg: { isConnected: true },
    max: { isConnected: true },
    ydx: { isConnected: true }
  }
  state.pinViews = { p1: { id: 'pin' } }
  ctx.syncServiceOriginReturnTimers('combined')
  assert.deepEqual(Object.keys(state.svcOriginReturnTimers).sort(), ['max', 'mm', 'tg', 'ydx'])
  assert.deepEqual(Object.keys(state.svcViews).sort(), ['max', 'mm', 'tg', 'ydx'])
  assert.deepEqual(Object.keys(state.pinViews), ['p1'], 'пин-вьюхи не участвуют в автовозврате')

  const fresh = tabsSandbox({
    functions: ORIGIN_RETURN_FUNCTIONS,
    consts: ORIGIN_RETURN_CONSTS
  })
  fresh.state.svcViews = { mm: { isConnected: true } }
  fresh.ctx.syncServiceOriginReturnTimers('combined')
  assert.deepEqual(Object.keys(fresh.state.svcViews), ['mm'])
  assert.deepEqual(Object.keys(fresh.state.svcOriginReturnTimers), ['mm'])
})

test('buildSection: сервисная панель содержит svcbar, кнопку возврата, избранное и ⭐', () => {
  const { ctx } = tabsSandbox()
  const section = ctx.buildSection('svc:max')
  assert.ok(section.classList.contains('tabpane'))
  assert.equal(section.dataset.tab, 'svc:max')
  assert.ok(section.querySelector('.svcbar'))
  assert.ok(section.querySelector('.return-service'))
  assert.ok(section.querySelector('.open-fav-menu'))
  assert.ok(section.querySelector('.fav-menu.hidden'))
  assert.ok(section.querySelector('.pin-current'))
  assert.ok(section.querySelector('webview.svc-webview'))
})

test('buildSection «Сборная»: поиск, список, пустое состояние, сплиттер и плейсхолдер', () => {
  const { ctx } = tabsSandbox()
  const section = ctx.buildSection('combined')
  assert.ok(section.querySelector('#fav-search'))
  assert.ok(section.querySelector('#fav-search-clear.hidden'))
  assert.ok(section.querySelector('#chat-list'))
  assert.ok(section.querySelector('#chat-list-nores.hidden'))
  assert.ok(section.querySelector('#combined-empty.hidden'))
  assert.ok(section.querySelector('#list-split'))
  assert.ok(section.querySelector('#chat-placeholder'))
  assert.ok(section.querySelector('#view-head.hidden'))
})

/* ===================== список избранного ===================== */

test('renderChatList: строки, счётчик, пустое состояние, вытеснение чужих вьюх', async () => {
  const { ctx, doc, state, calls } = tabsSandbox({ stubRenderChatList: false })
  ctx.buildTabs()
  const section = mountCombined(ctx, doc)
  const staleView = fakeView()
  state.pinViews = { 'p-mm': fakeView(), ghost: staleView }
  state.activePinId = 'p-mm'
  ctx.renderChatList()
  assert.equal(doc.querySelectorAll('#chat-list .chat-row').length, 4)
  assert.equal(doc.getElementById('fav-count').textContent, '4')
  assert.equal(doc.getElementById('combined-empty').classList.contains('hidden'), true)
  assert.equal(doc.getElementById('combined-layout').classList.contains('hidden'), false)
  assert.equal(staleView.removed, true, 'вьюха удалённого чата должна быть уничтожена')
  assert.ok(state.pinViews['p-mm'])
  assert.deepEqual(calls.trims, [state.activePinId])
  assert.equal(calls.max > 0 && calls.tg > 0, true)
  assert.ok(section)
})

test('renderChatList: пустое избранное показывает подсказку и скрывает счётчик', () => {
  const { ctx, doc } = tabsSandbox({ stubRenderChatList: false, state: { cfg: { pinned: [] } } })
  mountCombined(ctx, doc)
  ctx.renderChatList()
  assert.equal(doc.querySelectorAll('#chat-list .chat-row').length, 0)
  assert.equal(doc.getElementById('fav-count').textContent, '')
  assert.equal(doc.getElementById('combined-empty').classList.contains('hidden'), false)
})

test('renderChatList: выделение не открывает чат и не теряется при перерисовке', () => {
  const { ctx, doc, state } = tabsSandbox({ stubRenderChatList: false })
  mountCombined(ctx, doc)
  state.activePinId = 'p-tg'
  state.pinViews = { 'p-tg': fakeView() }
  ctx.renderChatList()
  const selected = [...doc.querySelectorAll('.chat-row')].filter(row => row.classList.contains('selected'))
  assert.deepEqual(selected.map(row => row.dataset.pin), ['p-tg'])
  assert.equal(doc.getElementById('chat-placeholder').classList.contains('hidden'), true, 'вьюха есть — плейсхолдер скрыт')
})

test('renderChatList: сохранённая прокрутка не улетает выше и не выходит за список', () => {
  const { ctx, doc } = tabsSandbox({ stubRenderChatList: false })
  mountCombined(ctx, doc)
  const list = doc.getElementById('chat-list')
  list.scrollTop = 900
  list.scrollHeight = 120
  list.clientHeight = 100
  ctx.renderChatList()
  assert.equal(list.scrollTop, 20)
})

test('makeChatRow: одинаковые названия различаются @username или id из ссылки', () => {
  const basePins = makeState().cfg.pinned
  basePins[0].url = 'https://mattermost.example.com/example/channels/general#@astra_team'
  const pins = [
    ...basePins,
    { id: 'p-mm2', serviceId: 'mm', title: 'Astra Team', url: 'https://mattermost.example.com/example/channels/astra#@astra_team' },
    { id: 'p-tg2', serviceId: 'tg', title: 'Иван', url: 'https://web.telegram.org/k/#-100200' }
  ]
  const { ctx, doc } = tabsSandbox({ stubRenderChatList: false, state: { cfg: { pinned: pins } } })
  mountCombined(ctx, doc)
  ctx.renderChatList()
  const title = pin => doc.querySelector('.chat-row[data-pin="' + pin + '"] .chat-row-title').textContent
  assert.equal(title('p-mm'), 'Astra Team (@astra_team)')
  assert.equal(title('p-mm2'), 'Astra Team (@astra_team)')
  assert.equal(title('p-tg'), 'Иван (@ivan)')
  assert.equal(title('p-tg2'), 'Иван (id -100200)')
})

test('makeChatRow: комментарий нормализуется, уходит в поиск и скрывается настройкой', () => {
  const pins = [{ id: 'p-mm', serviceId: 'mm', title: 'Astra Team', url: 'u', annotation: '  (  Инженер   по  СБ )  ' }, ...makeState().cfg.pinned.slice(1)]
  const { ctx, doc, state } = tabsSandbox({ stubRenderChatList: false, state: { cfg: { pinned: pins } } })
  mountCombined(ctx, doc)
  ctx.renderChatList()
  const row = doc.querySelector('.chat-row[data-pin="p-mm"]')
  assert.equal(row.querySelector('.chat-row-comment').textContent, '(Инженер по СБ)')
  assert.equal(row.querySelector('.chat-row-comment').title, 'Инженер по СБ')
  assert.match(row.dataset.search, /инженер по сб/)
  state.cfg.favCommentVisible = false
  ctx.renderChatList()
  assert.equal(doc.querySelector('.chat-row[data-pin="p-mm"] .chat-row-comment').textContent, '')
})

test('makeChatRow: иконка мессенджера и аватар чата (кэш/монограмма)', () => {
  const { ctx, doc, state } = tabsSandbox({ stubRenderChatList: false, state: { svcIcons: { mm: 'data:image/png;base64,AAAA' }, pinAvatars: { 'p-tg': 'data:image/png;base64,BBBB' } } })
  mountCombined(ctx, doc)
  ctx.renderChatList()
  const mmRow = doc.querySelector('.chat-row[data-pin="p-mm"]')
  assert.equal(mmRow.querySelector('.svc-badge').src, 'data:image/png;base64,AAAA')
  const tgRow = doc.querySelector('.chat-row[data-pin="p-tg"]')
  assert.equal(tgRow.querySelector('.svc-badge').textContent, 'T')
  assert.match(tgRow.querySelector('.svc-badge').style.background, /^hsl\(/)
  assert.equal(tgRow.querySelector('.row-avatar').querySelector('img').src, 'data:image/png;base64,BBBB')
  const maxRow = doc.querySelector('.chat-row[data-pin="p-max"]')
  assert.equal(maxRow.querySelector('.row-avatar').textContent, 'Р')
  assert.match(maxRow.querySelector('.row-avatar').style.background, /^hsl\(/)
  assert.ok(state.pinAvatars['p-tg'])
})

test('makeChatRow: превью с автором, безопасный HTML и время строки', () => {
  const now = Date.now()
  const { ctx, doc, state } = tabsSandbox({ stubRenderChatList: false, state: { lastMsgAt: { 'p-mm': now }, lastMsgPreview: { 'p-mm': 'Пётр: привет <b>мир</b>' } } })
  mountCombined(ctx, doc)
  ctx.renderChatList()
  const row = doc.querySelector('.chat-row[data-pin="p-mm"]')
  const preview = row.querySelector('.chat-row-preview')
  assert.equal(preview.querySelector('b').textContent, 'Пётр:')
  assert.match(preview.textContent, /привет <b>мир<\/b>/)
  assert.equal(preview.querySelectorAll('b').length, 1, 'HTML из превью не должен создавать узлы')
  assert.match(row.querySelector('.row-time').textContent, /^\d{2}:\d{2}$/)
  assert.ok(row.querySelector('.row-time').title.length > 0)
})

test('makeChatRow: URL в превью не принимается за автора, авторство из msgAuth — жирным', () => {
  const { ctx, doc, state } = tabsSandbox({
    stubRenderChatList: false,
    state: {
      lastMsgPreview: { 'p-mm': 'https://example.com:8080/x', 'p-tg': 'привет' },
      msgAuth: { 'p-tg': { source: 'webk-top-message-cache', preview: 'привет', author: 'Автор Б', text: 'привет' } }
    }
  })
  mountCombined(ctx, doc)
  ctx.renderChatList()
  const mmPreview = doc.querySelector('.chat-row[data-pin="p-mm"] .chat-row-preview')
  assert.equal(mmPreview.querySelector('b'), null)
  assert.equal(mmPreview.textContent, 'https://example.com:8080/x')
  const tgPreview = doc.querySelector('.chat-row[data-pin="p-tg"] .chat-row-preview')
  assert.equal(tgPreview.querySelector('b').textContent, 'Автор Б:')
  assert.match(tgPreview.textContent, /привет$/)
})

test('makeChatRow: клик по строке открывает чат, клик по ⋮ — нет', async () => {
  const opened = []
  const { ctx, doc } = tabsSandbox()
  ctx.selectChat = id => opened.push(id)
  mountCombined(ctx, doc)
  const row = ctx.makeChatRow(makeState().cfg.pinned[0])
  row.querySelector('.chat-row-title').click()
  assert.deepEqual(opened, ['p-mm'])
  row.querySelector('.row-more').click()
  assert.deepEqual(opened, ['p-mm'], 'клик по кнопке меню не должен открывать чат')
})

test('меню ⋮: открытие, подписи действий, закрытие повторным кликом и кликом мимо', () => {
  const { ctx, doc, state } = tabsSandbox()
  mountCombined(ctx, doc)
  const pins = makeState().cfg.pinned
  pins[0].priority = true
  pins[0].annotation = 'Инженер'
  pins[0].mcpProject = '14544'
  const row = ctx.makeChatRow(pins[0])
  const other = ctx.makeChatRow(pins[1])
  doc.getElementById('chat-list').append(row, other)
  const more = row.querySelector('.row-more')
  more.setRect({ left: 300, top: 200, width: 24, height: 24 })
  const menu = row.querySelector('.row-menu')
  menu.setRect({ left: 330, top: 194, width: 220, height: 140 })
  more.click()
  assert.equal(menu.classList.contains('open'), true)
  assert.equal(menu.classList.contains('hidden'), false)
  assert.equal(menu.style.left, '330px')
  assert.equal(menu.style.top, '194px')
  assert.equal(menu.querySelector('[data-act="pin"] span').textContent, 'Открепить')
  assert.equal(menu.querySelector('[data-act="annotation"] span').textContent, 'Изменить комментарий')
  assert.equal(menu.querySelector('[data-act="comment2"] span').textContent, 'Изменить комментарий 2')
  more.click()
  assert.equal(menu.classList.contains('open'), false)
  assert.equal(menu.classList.contains('hidden'), true)
  more.click()
  other.querySelector('.row-more').click()
  assert.equal(menu.classList.contains('open'), false, 'открытие соседнего меню закрывает предыдущее')
  ctx.closeAllRowMenus()
  assert.equal(other.querySelector('.row-menu').classList.contains('open'), false)
  assert.ok(state.cfg.pinned.length)
})

test('меню ⋮: нижняя/правая кромка окна — меню остаётся внутри viewport', () => {
  const { ctx } = tabsSandbox()
  const row = ctx.makeChatRow(makeState().cfg.pinned[0])
  const more = row.querySelector('.row-more')
  more.setRect({ left: 1250, top: 780, width: 24, height: 24 })
  const menu = row.querySelector('.row-menu')
  menu.style.width = '300px'
  menu.style.height = '200px'
  more.click()
  assert.ok(Number.parseFloat(menu.style.left) >= 8)
  assert.ok(Number.parseFloat(menu.style.top) <= 800 - 200 - 8)
})

test('меню ⋮: «Закрепить», «Комментарий», «Комментарий 2», «Убрать» вызывают свои действия', async () => {
  const actions = []
  const { ctx, doc } = tabsSandbox()
  ctx.togglePin = async id => actions.push(['pin', id])
  ctx.removePin = async id => actions.push(['del', id])
  ctx.showAnnotationDialog = async (initial, opener, options) => { actions.push(['dialog', initial, options && options.title]); return null }
  mountCombined(ctx, doc)
  const row = ctx.makeChatRow(makeState().cfg.pinned[0])
  doc.getElementById('chat-list').append(row)
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="annotation"]').click()
  await flushMicrotasks()
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="comment2"]').click()
  await flushMicrotasks()
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="pin"]').click()
  await flushMicrotasks()
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="del"]').click()
  await flushMicrotasks()
  assert.deepEqual(actions, [
    ['dialog', '', undefined],
    ['dialog', '', 'Комментарий 2 (проект для MCP)'],
    ['pin', 'p-mm'],
    ['del', 'p-mm']
  ])
})

test('togglePin: закрепляет/открепляет, сохраняет и сообщает тостом', async () => {
  const { ctx, state, records } = tabsSandbox()
  const first = state.cfg.pinned[0]
  const second = state.cfg.pinned[1]
  state.lastMsgAt[first.id] = 100
  state.lastMsgAt[second.id] = 200
  ctx.sortFavoritesByActivity()
  assert.deepEqual(state.cfg.pinned.slice(0, 2).map(p => p.id), [second.id, first.id])
  await ctx.togglePin(first.id)
  assert.equal(first.priority, true)
  assert.equal(state.cfg.pinned[0].id, first.id, 'закреплённый чат сразу поднят, не ждёт опроса')
  assert.equal(records.saves.length, 1)
  assert.equal(records.saves[0].pinned.find(p => p.id === first.id).priority, true)
  assert.match(records.toasts.at(-1), /закреплён наверху/)
  await ctx.togglePin(first.id)
  assert.equal(first.priority, false)
  assert.deepEqual(state.cfg.pinned.slice(0, 2).map(p => p.id), [second.id, first.id], 'после открепления — снова по времени')
  assert.match(records.toasts.at(-1), /откреплён/)
  await ctx.togglePin('nope')
  assert.equal(records.saves.length, 2, 'неизвестный пин ничего не сохраняет')
})

test('removePin: чистит конфиг, состояние и кэши, сохраняет, перерисовывает', async () => {
  const { ctx, doc, state, records, calls } = tabsSandbox({ stubRenderChatList: false })
  ctx.updateSvcBar = id => calls.svcBar.push(id)
  mountCombined(ctx, doc)
  state.activePinId = 'p-mm'
  state.cfg.selectedPinId = 'p-mm'
  state.lastMsgAt = { 'p-mm': 1 }
  state.lastMsgPreview = { 'p-mm': 'x' }
  state.unreadTotals = { 'p-mm': { c: 1, m: 0 } }
  state.pinViews = { 'p-mm': fakeView() }
  state.cfg.activity = { lastMsgAt: { 'p-mm': 1 }, lastMsgPreview: { 'p-mm': 'x' }, serviceSessionLog: { mm: [{ at: 1, state: 'ok' }] } }
  await ctx.removePin('p-mm')
  assert.equal(state.cfg.pinned.some(pin => pin.id === 'p-mm'), false)
  assert.equal(state.cfg.selectedPinId, '')
  assert.equal(state.lastMsgAt['p-mm'], undefined)
  assert.equal(state.lastMsgPreview['p-mm'], undefined)
  assert.equal(state.unreadTotals['p-mm'], undefined)
  assert.equal(state.cfg.activity.lastMsgAt['p-mm'], undefined)
  assert.ok(state.cfg.activity.serviceSessionLog, 'журналы сеансов не чистятся по pinId')
  assert.equal(state.pinViews['p-mm'], undefined)
  assert.equal(records.saves.length, 1)
  assert.deepEqual(calls.svcBar, ['mm'])
  assert.equal(records.toasts.at(-1), 'Убрано из избранного')
  assert.equal(doc.querySelectorAll('.chat-row').length, 3)
})

test('добавление в избранное: ⭐ закрепляет открытый чат, сохраняет и сообщает', async () => {
  const { ctx, state, records, calls } = tabsSandbox({ chatNameFor: 'Astra General' })
  const svc = state.cfg.services[0]
  const url = 'https://mattermost.example.com/example/channels/astra-general'
  state.svcViews.mm = { getURL: () => url, executeJavaScript: async () => url }
  await ctx.pinCurrentChat(svc)
  const added = state.cfg.pinned.find(pin => pin.serviceId === 'mm' && pin.url === url)
  assert.ok(added, 'чат должен появиться в избранном')
  assert.equal(added.serviceId, 'mm')
  assert.equal(added.title, 'Astra General')
  assert.equal(added.url, url)
  assert.equal(state.cfg.selectedPinId, added.id)
  assert.equal(records.saves.at(-1).pinned.some(pin => pin.id === added.id), true)
  assert.equal(records.toasts.at(-1), 'В избранном: Astra General')
  assert.equal(calls.renders.length >= 1, true)
  assert.equal(calls.refresh, 1)
})

test('добавление в избранное: отказы — чат не открыт, список вместо чата, дубль', async () => {
  const { ctx, state, records, clock } = tabsSandbox({ chatNameFor: 'Astra' })
  const svc = state.cfg.services[0]
  state.svcViews.mm = { getURL: () => 'about:blank', executeJavaScript: async () => 'about:blank' }
  await ctx.pinCurrentChat(svc)
  assert.equal(records.toasts.at(-1), 'Чат ещё не открыт')
  const before = state.cfg.pinned.length
  state.svcViews.mm = { getURL: () => 'https://mattermost.example.com/example', executeJavaScript: async () => 'https://mattermost.example.com/example' }
  const pending = ctx.pinCurrentChat(svc)
  await flushMicrotasks()
  clock.advance(1500)
  await pending
  assert.equal(records.toasts.at(-1), 'Сначала откройте конкретный чат, а не список')
  assert.equal(state.cfg.pinned.length, before)
  const url = 'https://mattermost.example.com/example/channels/general'
  state.svcViews.mm = { getURL: () => url, executeJavaScript: async () => url }
  await ctx.pinCurrentChat(svc)
  assert.equal(records.toasts.at(-1), 'Этот чат уже в избранном')
  assert.equal(state.cfg.pinned.length, before)
})

test('добавление в избранное: Mattermost permalink /pl/ отклоняется', async () => {
  const { ctx, state, records } = tabsSandbox({ chatNameFor: 'Astra' })
  const svc = state.cfg.services[0]
  const url = 'https://mattermost.example.com/example/pl/abcdefghijklmnopqrstuvwxyz'
  state.svcViews.mm = { getURL: () => url, executeJavaScript: async () => url }
  const before = state.cfg.pinned.length
  await ctx.pinCurrentChat(svc)
  assert.equal(state.cfg.pinned.length, before, 'permalink не становится пином без времени/счётчиков')
  assert.match(records.toasts.at(-1), /ссылка на сообщение/)
})

test('добавление в избранное: дубль определяется через pinMatches', async () => {
  const existing = 'https://mattermost.example.com/example/channels/general'
  const { ctx, state, records } = tabsSandbox({
    chatNameFor: 'Astra',
    pinMatches: (pin, svc, url) => String(url).split('?')[0] === existing
  })
  const svc = state.cfg.services[0]
  const url = existing + '?from=permalink'
  state.svcViews.mm = { getURL: () => url, executeJavaScript: async () => url }
  const before = state.cfg.pinned.length
  await ctx.pinCurrentChat(svc)
  assert.equal(state.cfg.pinned.length, before)
  assert.equal(records.toasts.at(-1), 'Этот чат уже в избранном')
})

test('добавление в избранное: Telegram без хеша чата не закрепляется', async () => {
  const { ctx, state, records } = tabsSandbox({ chatNameFor: 'Telegram' })
  const svc = state.cfg.services.find(item => item.id === 'tg')
  state.svcViews.tg = { getURL: () => 'https://web.telegram.org/k/', executeJavaScript: async () => 'https://web.telegram.org/k/' }
  await ctx.pinCurrentChat(svc)
  assert.equal(records.toasts.at(-1), 'Сначала откройте чат в Telegram')
  assert.equal(state.cfg.pinned.some(pin => pin.serviceId === 'tg' && pin.url === 'https://web.telegram.org/k/'), false)
})

/* ===================== поиск и сортировка ===================== */

test('поиск: фильтр по названию, «Ничего не найдено», очистка и фокус', () => {
  const { ctx, doc, state } = tabsSandbox({ stubRenderChatList: false })
  mountCombined(ctx, doc)
  ctx.renderChatList()
  ctx.initFavSearch()
  const input = doc.getElementById('fav-search')
  const clear = doc.getElementById('fav-search-clear')
  input.value = 'ИВАН'
  input.dispatchEvent({ type: 'input' })
  assert.equal(state.favQuery, 'ИВАН')
  const visible = [...doc.querySelectorAll('.chat-row')].filter(row => !row.classList.contains('filtered-out'))
  assert.deepEqual(visible.map(row => row.dataset.pin), ['p-tg'])
  assert.equal(clear.classList.contains('hidden'), false)
  assert.equal(doc.getElementById('chat-list-nores').classList.contains('hidden'), true)
  input.value = 'astra'
  input.dispatchEvent({ type: 'input' })
  assert.deepEqual([...doc.querySelectorAll('.chat-row')].filter(row => !row.classList.contains('filtered-out')).map(row => row.dataset.pin), ['p-mm'])
  input.value = 'zzz'
  input.dispatchEvent({ type: 'input' })
  assert.equal(doc.getElementById('chat-list-nores').classList.contains('hidden'), false)
  clear.click()
  assert.equal(input.value, '')
  assert.equal(state.favQuery, '')
  assert.equal(clear.classList.contains('hidden'), true)
  assert.equal(doc.getElementById('chat-list-nores').classList.contains('hidden'), true)
  assert.equal(doc.activeElement, input)
  assert.equal([...doc.querySelectorAll('.chat-row')].filter(row => row.classList.contains('filtered-out')).length, 0)
})

test('поиск: фильтр переживает перерисовку списка и ищет по комментарию', () => {
  const pins = [{ id: 'p-mm', serviceId: 'mm', title: 'Astra Team', url: 'u', annotation: 'Инженер' }, ...makeState().cfg.pinned.slice(1)]
  const { ctx, doc, state } = tabsSandbox({ stubRenderChatList: false, state: { cfg: { pinned: pins } } })
  mountCombined(ctx, doc)
  state.favQuery = 'инженер'
  ctx.renderChatList()
  assert.equal(doc.querySelectorAll('.chat-row.filtered-out').length, 3)
  state.favQuery = ''
  ctx.renderChatList()
  assert.equal(doc.querySelectorAll('.chat-row.filtered-out').length, 0)
})

test('applyFavFilter: для строк без dataset.search использует название и сервис в нижнем регистре', () => {
  const { ctx, doc } = tabsSandbox()
  mountCombined(ctx, doc)
  const list = doc.getElementById('chat-list')
  const row = doc.createElement('div')
  row.className = 'chat-row'
  row.dataset.pin = 'x'
  row.innerHTML = '<div class="chat-row-title">Astra Linux</div><div class="chat-row-svc">Mattermost</div>'
  list.appendChild(row)
  const state = ctx.state
  state.favQuery = 'astra'
  ctx.applyFavFilter()
  assert.equal(row.classList.contains('filtered-out'), false)
  state.favQuery = 'matter'
  ctx.applyFavFilter()
  assert.equal(row.classList.contains('filtered-out'), false)
  state.favQuery = 'нет-такого'
  ctx.applyFavFilter()
  assert.equal(row.classList.contains('filtered-out'), true)
})

test('sortFavoritesByActivity: закреплённые сверху, затем свежие, затем порядок списка', () => {
  const pins = [
    { id: 'a', serviceId: 'mm', title: 'A', url: 'u' },
    { id: 'b', serviceId: 'mm', title: 'B', url: 'u', priority: true },
    { id: 'c', serviceId: 'mm', title: 'C', url: 'u' },
    { id: 'd', serviceId: 'mm', title: 'D', url: 'u' },
    { id: 'e', serviceId: 'mm', title: 'E', url: 'u' }
  ]
  const { ctx, state, calls } = tabsSandbox({
    state: {
      cfg: { pinned: pins },
      lastMsgAt: { a: 1000, c: 5000, d: 0 },
      lastMsgDayOnly: {},
      rankAct: { d: 2 }
    }
  })
  ctx.sortFavoritesByActivity()
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['b', 'c', 'a', 'd', 'e'])
  assert.equal(calls.renders.length, 1)
  ctx.sortFavoritesByActivity()
  assert.equal(calls.renders.length, 1, 'порядок не изменился — лишней перерисовки нет')
})

test('sortFavoritesByActivity: будущее время старой сборки не поднимает чат', () => {
  const pins = [
    { id: 'a', serviceId: 'mm', title: 'A', url: 'u' },
    { id: 'b', serviceId: 'mm', title: 'B', url: 'u' }
  ]
  const { ctx, state } = tabsSandbox({ state: { cfg: { pinned: pins }, lastMsgAt: { a: Date.now() + 3600000, b: Date.now() - 1000 }, lastMsgDayOnly: {} } })
  ctx.sortFavoritesByActivity()
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['b', 'a'])
})

/* ===================== меню «Избранное» на сервисной вкладке ===================== */

test('fillFavMenu: пустой список, элементы, переход по клику и удаление ✕', async () => {
  const { ctx, doc, state, calls } = tabsSandbox()
  ctx.updateSvcBar = id => calls.svcBar.push(id)
  const bar = doc.createElement('div')
  bar.innerHTML = '<div class="fav-menu hidden"></div>'
  doc.body.appendChild(bar)
  state.cfg.pinned = state.cfg.pinned.filter(pin => pin.serviceId !== 'max')
  ctx.fillFavMenu('max', bar)
  assert.equal(bar.querySelector('.fav-menu-empty').textContent, 'Пока ничего в избранном')
  state.cfg.pinned.push({ id: 'p-max', serviceId: 'max', title: 'Рабочий чат', url: 'https://max.ru/chat/42' })
  const loads = []
  state.svcViews.max = { loadURL: url => { loads.push(url); return Promise.resolve() } }
  const removed = []
  ctx.removePin = async id => removed.push(id)
  ctx.fillFavMenu('max', bar)
  const items = bar.querySelectorAll('.fav-menu-item')
  assert.equal(items.length, 1)
  assert.equal(items[0].querySelector('.fav-menu-title').textContent, 'Рабочий чат')
  assert.equal(items[0].querySelector('.fav-menu-title').title, 'https://max.ru/chat/42')
  items[0].querySelector('.fav-menu-title').click()
  assert.deepEqual(loads, ['https://max.ru/chat/42'])
  assert.equal(bar.querySelector('.fav-menu').classList.contains('hidden'), true)
  await items[0].querySelector('.icon-btn').onclick({ stopPropagation() {} })
  assert.deepEqual(removed, ['p-max'])
  assert.ok(calls.svcBar.includes('max'))
})

test('applyFavoriteMentionBadges: отдельный @-бейдж по последнему замеру', () => {
  const { ctx, doc, state } = tabsSandbox({
    stubRenderChatList: false,
    state: { cfg: { favoritesMentionBadge: true }, unreadTotals: { 'p-mm': { c: 5, m: 3 } }, unreadDots: { 'p-mm': true } }
  })
  mountCombined(ctx, doc)
  ctx.renderChatList()
  ctx.applyFavoriteMentionBadges()
  const row = doc.querySelector('.chat-row[data-pin="p-mm"]')
  assert.equal(row.querySelector('.row-badge').textContent, '5')
  assert.equal(row.querySelector('.row-mentions').textContent, '@3')
  assert.equal(row.querySelector('.row-mentions').dataset.mentions, '3')
  assert.equal(state.cfg.favoritesMentionBadge, true)
})

/* ===================== шапка чата и сервисная кнопка ===================== */

test('renderViewHead: название, 📌, иконка, возврат/открытие/удаление', async () => {
  const { ctx, doc, state } = tabsSandbox({ state: { svcIcons: { mm: 'data:image/png;base64,AAAA' } } })
  mountCombined(ctx, doc)
  const pin = state.cfg.pinned[0]
  pin.priority = true
  ctx.renderViewHead(pin, state.cfg.services[0])
  const head = doc.getElementById('view-head')
  assert.equal(head.querySelector('.view-title').textContent, '📌 Astra Team')
  assert.equal(head.querySelector('.view-svc').textContent, 'Mattermost')
  assert.equal(head.querySelector('.svc-badge').src, 'data:image/png;base64,AAAA')
  const returnBtn = head.querySelector('#vh-return')
  let finish
  ctx.returnPinToOrigin = () => new Promise(resolve => { finish = resolve })
  returnBtn.onclick()
  assert.equal(returnBtn.disabled, true)
  finish(true)
  await flushMicrotasks()
  assert.equal(returnBtn.disabled, false)
  let opened = 0
  ctx.openInServiceTab = () => { opened++ }
  head.querySelector('#vh-open').click()
  assert.equal(opened, 1)
  const removed = []
  ctx.removePin = async id => removed.push(id)
  head.querySelector('#vh-close').click()
  assert.deepEqual(removed, ['p-mm'])
  assert.equal(typeof head.querySelector('.view-title').onclick, 'function')
})

test('updateSvcBar: about:blank, «В избранное» и «★ Убрать из избранного»', async () => {
  const { ctx, doc, state } = tabsSandbox()
  const section = ctx.buildSection('svc:mm')
  doc.getElementById('content').appendChild(section)
  const btn = section.querySelector('.pin-current')
  const wv = state.svcViews.mm
  let url = 'about:blank'
  wv.getURL = () => url
  await ctx.updateSvcBar('mm')
  assert.equal(btn.textContent, '⭐ В избранное')
  url = 'https://mattermost.example.com/example/channels/general'
  ctx.pinMatches = () => false
  await ctx.updateSvcBar('mm')
  assert.equal(btn.textContent, '⭐ В избранное')
  ctx.pinMatches = () => true
  await ctx.updateSvcBar('mm')
  assert.equal(btn.textContent, '★ Убрать из избранного')
  assert.equal(btn.classList.contains('pinned'), true)
  assert.equal(btn.dataset.pin, 'p-mm')
  assert.equal(section.querySelector('.fav-count').textContent, '1')
})

test('Escape/клик/blur закрывают меню строк — слушатели зарегистрированы на уровне модуля', async () => {
  const { RENDERER_SRC } = await import('./app-ui-harness.mjs')
  assert.match(RENDERER_SRC, /document\.addEventListener\('keydown', \(e\) => \{ if \(e\.key === 'Escape'\) closeAllRowMenus\(\) \}\)/)
  assert.match(RENDERER_SRC, /window\.addEventListener\('blur', \(\) => closeAllRowMenus\(\)\)/)
  assert.match(RENDERER_SRC, /document\.addEventListener\('click', \(\) => closeAllRowMenus\(\)\)/)
})
