// Mattermost и Телемост в «Диагностике»: реальное состояние сеанса, а не
// вечное «неизвестно».
//
// Пользовательский дефект: на вкладке «Диагностика» MM и Телемост постоянно
// показывали «неизвестно», хотя вход был живой. Причина — pollUnreadService на
// КАЖДОМ опросе писал в общий журнал noteServiceSession(svc.id, 'unknown'), а
// ручная проба #refresh-sessions — 'ok'. Журнал мигал ok/unknown, последняя
// запись почти всегда была 'unknown', и «Диагностика» читала её как текущее
// состояние. Своего детектора сеанса у MM/YDX не было (в отличие от MAX/TG).
//
// Контракт:
//   1) экстракторы MM/YDX распознают страницу входа по DOM и обрываются на
//      ней, отдавая { favs: [], auth: true } (как TG): MM — поле пароля/форма
//      логина БЕЗ рабочего сайдбара; YDX — поле телефона/пароля или форма
//      паспорта Яндекса БЕЗ списка чатов;
//   2) живой список сильнее любого auth-признака: строка «Сменить пароль» в
//      настройках аккаунта MM или телефонное поле поверх живого списка — не
//      разлогин;
//   3) опрос пишет в журнал состояние из ответа экстрактора: auth → 'auth',
//      разобранный favs → 'ok', нет ответа → 'unknown'. Повторы записей не
//      добавляют, ok не превращается в unknown на каждом цикле;
//   4) ручная проба «Обновить состояние сеансов» остаётся и НЕ сбрасывает
//      известное состояние в unknown, когда селектор не совпал с вёрсткой;
//   5) MAX и TG не тронуты: у них свои детекторы и свои записи в журнале.
//
// Синтетика: ни Electron, ни сети, ни реальных имён и адресов. Из renderer.js
// берутся реальные функции, DOM — фейковый.
//
// Запуск: node --test tests/session-mm-ydx.test.mjs
// Переменная CHATHUB_RENDERER указывает другой renderer.js.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import rendererCore from './renderer-core.cjs'

const RENDERER = process.env.CHATHUB_RENDERER
  ? new URL('file://' + process.env.CHATHUB_RENDERER.replace(/\\/g, '/'))
  : new URL('../renderer.js', import.meta.url)
const source = rendererCore.rendererSourceWithGuests(RENDERER)

function extractFunction(name) {
  const start = source.search(new RegExp('(?:async )?function ' + name + '\\('))
  assert.ok(start >= 0, 'в renderer нет функции ' + name)
  const end = source.slice(start + 1).search(/\n(?:async )?function /)
  return source.slice(start, end < 0 ? undefined : start + 1 + end)
}

/* ================= фейковый DOM ================= */

function matchesSimple(el, selector) {
  let rest = String(selector).trim()
  const tag = /^([a-zA-Z][\w-]*)/.exec(rest)
  if (tag) {
    if (el.tag !== tag[1]) return false
    rest = rest.slice(tag[1].length)
  }
  // [attr], [attr="v"], [attr*=v], [attr^=v], [attr$=v]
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

class El {
  constructor(tag, attrs = {}) {
    this.tag = tag
    this.attrs = { ...attrs }
    this.children = []
    this.parent = null
    this.classes = new Set()
    this._text = ''
    this.id = attrs.id || ''
    this.dataset = { ...(attrs.dataset || {}) }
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
  appendChild(child) { child.parent = this; this.children.push(child); return child }
  removeChild(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parent = null; return child }
  get firstChild() { return this.children[0] || null }
  remove() {
    if (!this.parent) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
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

const el = (tag, attrs, ...children) => {
  const node = new El(tag, attrs)
  for (const child of children) node.appendChild(child)
  return node
}

function docWith(...nodes) {
  const doc = new El('document')
  for (const node of nodes) doc.appendChild(node)
  doc.createElement = tag => new El(tag)
  return doc
}

// Документ «сервисной вкладки»: querySelector отвечает на фиксированный набор
// селекторов, как настоящий DOM на живой/входной странице.
function docWithSelectors(map) {
  const doc = docWith()
  doc.querySelector = selector => (Object.prototype.hasOwnProperty.call(map, selector) ? map[selector] : null)
  doc.querySelectorAll = selector => (Object.prototype.hasOwnProperty.call(map, selector)
    ? (Array.isArray(map[selector]) ? map[selector] : [map[selector]])
    : [])
  return doc
}

/* ================= экстракторы и предикаты ================= */

const MM_AUTH = extractFunction('__chatHubMmAuthScreen')
const MM_EXTRACTOR = extractFunction('__chatHubMmUnread')
const YDX_AUTH = extractFunction('__chatHubYdxAuthScreen')
const YDX_EXTRACTOR = extractFunction('__chatHubYdxUnread')

function guestContext(names, globals = {}) {
  const sandbox = { console, Date, JSON, Math, Number, String, Object, Array, RegExp, Map, Set, ...globals }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  for (const [name, src] of Object.entries(names)) vm.runInContext(src, ctx)
  return ctx
}

/* ================= (a) детект экрана входа ================= */

test('(a1) Mattermost: страница входа — поле пароля без рабочего сайдбара', () => {
  const auth = map => {
    const ctx = guestContext({ __chatHubMmAuthScreen: MM_AUTH }, { document: docWithSelectors(map) })
    return ctx.__chatHubMmAuthScreen()
  }
  assert.equal(auth({ 'input[type="password"]': {} }), true, 'поле пароля на /login')
  assert.equal(auth({ 'input[name="password"]': {} }), true, 'поле пароля по name')
  assert.equal(auth({ '#loginId': {} }), true, 'форма логина MM')
  assert.equal(auth({ '.login-body': {} }), true, 'классическая страница входа MM')
  assert.equal(auth({ '.SidebarChannelLinkLabel': {} }), false, 'живой сайдбар — не разлогин')
  assert.equal(auth({ '#SidebarContainer': {} }), false, 'контейнер сайдбара — живой аккаунт')
  assert.equal(auth({ 'input[type="password"]': {}, '.SidebarChannelLinkLabel': {} }), false,
    'смена пароля в настройках поверх живого списка — НЕ разлогин')
  assert.equal(auth({}), false, 'пустой документ — не доказательство входа')
})

test('(a2) Телемост: страница входа — телефон/пароль или паспорт Яндекса без списка чатов', () => {
  const auth = map => {
    const ctx = guestContext({ __chatHubYdxAuthScreen: YDX_AUTH }, { document: docWithSelectors(map) })
    return ctx.__chatHubYdxAuthScreen()
  }
  assert.equal(auth({ 'input[type="tel"]': {} }), true, 'поле телефона')
  assert.equal(auth({ 'input[type="password"]': {} }), true, 'поле пароля')
  assert.equal(auth({ '#passp-field-login': {} }), true, 'паспорт Яндекса: логин')
  assert.equal(auth({ '#passp-field-passwd': {} }), true, 'паспорт Яндекса: пароль')
  assert.equal(auth({ '.yamb-chat-list-item': {} }), false, 'живой список чатов')
  assert.equal(auth({ '.yamb-chat-bar': {} }), false, 'шапка открытого чата')
  assert.equal(auth({ 'input[type="tel"]': {}, '.yamb-chat-list-item': {} }), false,
    'телефонное поле поверх живого списка — НЕ разлогин')
  assert.equal(auth({}), false, 'пустой документ — не доказательство входа')
})

test('(a3) MM-экстрактор на странице входа обрывается: { favs: [], auth: true }', async () => {
  const ctx = guestContext({ __chatHubMmAuthScreen: MM_AUTH, __chatHubMmUnread: MM_EXTRACTOR },
    { document: docWithSelectors({ 'input[type="password"]': {} }), window: {} })
  const payload = JSON.parse(await ctx.__chatHubMmUnread([], false, null))
  assert.deepEqual(payload.favs, [], 'строк нет — и это не нули')
  assert.equal(payload.auth, true, 'экран входа помечен явно')
})

test('(a4) MM-экстрактор на живом списке отдаёт строки и НЕ ставит auth', async () => {
  const sidebar = el('div', { id: 'SidebarContainer' })
  const li = el('li', { class: 'unread' })
  const badge = el('span', { class: 'badge' })
  badge.textContent = '3'
  li.appendChild(badge)
  li.appendChild(el('a', { href: '/team/channels/town-square' }))
  sidebar.appendChild(li)
  const doc = docWithSelectors({ '#SidebarContainer': sidebar, '.SidebarChannelLinkLabel': el('span') })
  doc.appendChild(sidebar)
  const favs = [{ id: 'p1', url: 'https://fixture.invalid/team/channels/town-square', title: 'Synthetic' }]
  const ctx = guestContext({ __chatHubMmAuthScreen: MM_AUTH, __chatHubMmUnread: MM_EXTRACTOR }, { document: doc, window: {} })
  const payload = JSON.parse(await ctx.__chatHubMmUnread(favs, false, null))
  assert.equal(payload.auth, undefined, 'auth не выставляется')
  assert.equal(Array.isArray(payload.favs), true, 'список строк разобран')
  assert.equal(payload.favs[0].found, true, 'строка канала найдена')
  assert.equal(payload.favs[0].mentions, 3, 'упоминания канала прочитаны')
})

test('(a5) YDX-экстрактор на странице входа обрывается: { favs: [], auth: true }', async () => {
  const ctx = guestContext({ __chatHubYdxAuthScreen: YDX_AUTH, __chatHubYdxUnread: YDX_EXTRACTOR },
    { document: docWithSelectors({ 'input[type="tel"]': {} }) })
  const payload = JSON.parse(await ctx.__chatHubYdxUnread([], false))
  assert.deepEqual(payload.favs, [], 'строк нет — и это не нули')
  assert.equal(payload.auth, true, 'экран входа помечен явно')
})

test('(a6) YDX-экстрактор на живом списке разбирает строки и НЕ отдаёт auth', async () => {
  const row = el('div', { class: 'yamb-chat-list-item' },
    el('span', { class: 'yamb-chat-list-item__name' }),
    el('span', { class: 'ui-entity-block-date' }))
  const doc = docWithSelectors({ '.yamb-chat-list-item': [row] })
  const favs = [{ id: 'y1', url: 'https://telemost.yandex.ru/chats/00000000-0000-0000-0000-000000000000', title: 'Synthetic' }]
  const ctx = guestContext({
    __chatHubYdxAuthScreen: YDX_AUTH,
    __chatHubYdxUnread: YDX_EXTRACTOR
  }, {
    document: doc,
    __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' })
  })
  const payload = JSON.parse(await ctx.__chatHubYdxUnread(favs, false))
  assert.equal(payload.auth, undefined, 'auth не выставляется на живом списке')
  assert.equal(Array.isArray(payload.favs), true, 'список строк разобран')
  assert.equal(payload.favs.length, 1)
})

test('(a7) состояние из ответа экстрактора: auth / ok / unknown', async () => {
  // Отображение ответа экстрактора в состояние журнала живёт внутри
  // pollUnreadService (тот же срез исполняется в тестовых харнессах), поэтому
  // проверяется поведением опроса, а не отдельной копией правила.
  const auth = pollHarness('mm', [authReply])
  await auth.scan()
  assert.deepEqual(auth.entries(), ['auth'])
  const live = pollHarness('mm', [liveReply('p1')])
  await live.scan()
  assert.deepEqual(live.entries(), ['ok'])
  const silent = pollHarness('mm', [liveReply('p1')])
  silent.failWith(new Error('guest gone'))
  await silent.scan()
  assert.deepEqual(silent.entries(), ['unknown'])
})

/* ================= журнал + опрос ================= */

const SESSION_CONSTS = (() => {
  const start = source.indexOf('const SERVICE_SESSION_IDS')
  const end = source.indexOf('function serviceSessionLogStore')
  assert.ok(start >= 0 && end > start, 'константы журнала не найдены')
  const ctx = vm.createContext({})
  vm.runInContext(source.slice(start, end), ctx)
  return vm.runInContext('({ SERVICE_SESSION_IDS, SERVICE_SESSION_LOG_LIMIT, SERVICE_TIME_FALLBACK_LIMIT, SERVICE_SESSION_LABELS, SERVICE_SESSION_STATE_LABELS })', ctx)
})()

const JOURNAL_FUNCS = ['serviceSessionLogStore', 'serviceSessionEntries', 'serviceSessionState',
  'serviceSessionStateLabel', 'serviceSessionLastOkAt', 'writeThroughServiceActivity',
  'snapshotServiceSessionLog', 'snapshotServiceTimeFallbackLog', 'normalizeServiceSessionEntry',
  'noteServiceSession', 'formatSessionLogTime', 'renderServiceSessionDiagnostics']

// Проверки принадлежности документа сервису: pollUnreadService использует их
// до передачи списка и после ответа экстрактора.
const DOCUMENT_FUNCS = ['configuredServiceOf', 'serviceOriginOf', 'isUrlOnServiceOrigin',
  'guestDocumentUrl', 'guestDocumentKind', 'guestSessionMatches', 'guestDocumentState',
  'guestDocumentUnchanged', 'guestDocumentUrlKey', 'guestDocumentUrlMatchesPin', 'tgChatHash', 'trackGuestDocumentGeneration', 'guestLoginHost',
  'probeGuestLoginState']

function journalState() {
  return { cfg: { activity: {}, services: [{ id: 'mm' }, { id: 'max' }, { id: 'tg' }, { id: 'ydx' }], pinned: [] },
    serviceSessionLog: { mm: [], max: [], tg: [], ydx: [] }, serviceTimeFallbackLog: [] }
}

// Опрос сервиса: ровно тот же срез pollUnreadService, что в приложении.
function pollHarness(serviceId, replies, options = {}) {
  const pins = [serviceId === 'mm'
    ? { id: 'p1', serviceId: 'mm', title: 'Synthetic A', url: 'https://fixture.invalid/team/channels/town-square' }
    : { id: 'p1', serviceId: 'ydx', title: 'Synthetic A', url: 'https://telemost.yandex.ru/chats/00000000-0000-0000-0000-000000000000' }]
  const state = {
    ...journalState(),
    cfg: { services: [{ id: serviceId }], pinned: pins, activity: {} },
    svcViews: {}, pinViews: {}, activePinId: '', pinAvatars: { p1: 'cached' },
    unreadTotals: {}, unreadTotalsAt: {}, unreadBaseC: {}, unreadBaseM: {}, prevUnread: {},
    rankAct: {}, lastMsgAt: {}, lastMsgText: {}, lastMsgPreview: {}, liveAct: {}, svcTabTotals: {},
    unreadDots: {}, unreadLastMsg: {}, prioritySlowAttempt: {}, scrollSweepAt: {}
  }
  const calls = { extracts: 0, notes: [] }
  let index = 0
  let failure = null
  const view = {
    isConnected: true,
    async executeJavaScript(program) {
      calls.extracts += 1
      if (failure) throw failure
      if (options.execute) return options.execute(program)
      const payload = replies[Math.min(index, replies.length - 1)]
      index += 1
      return typeof payload === 'string' ? payload : JSON.stringify(payload)
    }
  }
  state.svcViews[serviceId] = view
  const noop = () => {}
  const sandbox = {
    console, Date, JSON, Math, Number, String, Object, Array, RegExp, Map, Set, state, URL,
    document: { querySelector: () => null },
    UNREAD_EXTRACTORS: { [serviceId]: function syntheticExtract() {} },
    favoritesOf: () => pins,
    svcViewFor: () => view,
    unreadGuestCall: (cand, key, operation) => Promise.resolve().then(operation),
    unreadViewState: () => ({ epoch: 0, pending: new Map() }),
    mmTabCounts: async () => {},
    mmLastPosts: async () => {},
    setRowBadge: noop, setRowAvatar: noop, setRowPreview: noop, updateBadge: noop,
    updateBadge2: noop, tabBadgeTotal: () => null,
    mergeLastMessageTime: noop, mergeMaxLastMessageTime: noop, mergeMaxChatTail: noop,
    mergeActivePinViewMetadata: noop, mergeUnread: noop,
    applyTgIdentityObservation: noop, applyTgSession: () => ({ state: 'unknown' }),
    applyMaxSession: () => ({ state: 'unknown' }),
    probeActivePinView: async () => null, probeMaxChatTail: async () => null,
    shouldMergeDomTime: () => false, shouldBumpLiveAct: () => false,
    unreadDeltaFor: () => ({ dC: 0, dM: 0, dU: false }),
    restorePreviewAuthor: value => value, parseChatTime: () => ({ at: 0, dayOnly: false }),
    refreshUnreadPresentation: noop, tgPidSafe: () => true,
    grabAvatarFromPinView: async () => '', grabViewLastMsg: async () => null, grabViewLastMsgMax: async () => null,
    maxStallNoteScan: () => '', maxStallClassifyRows: () => 'neutral',
    saveConfig: async () => {},
    eventFastpathCountExtract: noop, eventFastpathNoteUnread: () => false,
    renderServiceSessionDiagnostics: noop, toast: noop, activateTab: noop,
    __chatHubGrabAvatar: function () {}, __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null, formatMaxPreview: value => value,
    __chatHubMaxSession: function () { return null }, __chatHubTgAuthScreen: function () { return false },
    __chatHubMmAuthScreen: function () { return false }, __chatHubYdxAuthScreen: function () { return false }
  }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  for (const name of Object.keys(SESSION_CONSTS)) ctx[name] = SESSION_CONSTS[name]
  for (const name of JOURNAL_FUNCS) vm.runInContext(extractFunction(name), ctx)
  // Проверка partition — реальный renderer-core/webview-lifecycle.js: обёртка
  // guestSessionMatches из renderer.js вызывает его глобальное имя.
  rendererCore.loadRendererCore(ctx, ['webview-lifecycle.js'])
  for (const name of DOCUMENT_FUNCS) vm.runInContext(extractFunction(name), ctx)
  // Полная цепочка: в набор подаётся настоящий экстрактор сервиса и его
  // помощники (а не заглушка), поэтому гостевая программа собирается так же,
  // как в приложении.
  if (options.helpers) {
    for (const src of Object.values(options.helpers)) vm.runInContext(src, ctx)
  }
  if (options.extractor) {
    vm.runInContext(options.extractor.source, ctx)
    ctx.UNREAD_EXTRACTORS[serviceId] = ctx[options.extractor.name]
  }
  vm.runInContext(extractFunction('pollUnreadService'), ctx)
  const job = () => ({ slowIds: [], check() {}, supersede() {}, wait: operation => Promise.resolve().then(operation) })
  return {
    state,
    calls,
    scan: () => ctx.pollUnreadService({ id: serviceId }, job(), undefined, undefined),
    failWith: error => { failure = error },
    entries: () => ctx.serviceSessionEntries(serviceId).map(entry => entry.state),
    current: () => ctx.serviceSessionState(serviceId),
    maxEntries: () => ctx.serviceSessionEntries('max').length,
    tgEntries: () => ctx.serviceSessionEntries('tg').length
  }
}

const liveReply = id => ({ favs: [{ id, found: true, count: 0, mentions: 0, time: '10:00', preview: 'synthetic' }], observedTotals: { total: 1, mentions: 0 } })
const authReply = { favs: [], auth: true, observedTotals: null, coverage: { complete: false } }

for (const serviceId of ['mm', 'ydx']) {
  test(`(b-${serviceId}) опрос с живым списком пишет ok и НЕ перезаписывает его в unknown`, async () => {
    const h = pollHarness(serviceId, [liveReply('p1')])
    await h.scan()
    assert.deepEqual(h.entries(), ['ok'], 'первый же опрос даёт «есть», а не «неизвестно»')
    await h.scan()
    await h.scan()
    assert.deepEqual(h.entries(), ['ok'], 'повторные опросы журнал не раздувают и не мигают')
    assert.equal(h.current(), 'ok')
  })

  test(`(b-${serviceId}) опрос на странице входа пишет auth, возврат входа — снова ok`, async () => {
    const h = pollHarness(serviceId, [liveReply('p1'), liveReply('p1'), authReply, authReply, liveReply('p1')])
    await h.scan()
    await h.scan()
    assert.deepEqual(h.entries(), ['ok'])
    await h.scan()
    assert.deepEqual(h.entries(), ['ok', 'auth'], 'страница входа — «завершён»')
    await h.scan()
    assert.deepEqual(h.entries(), ['ok', 'auth'], 'повторный auth не пишется')
    await h.scan()
    assert.deepEqual(h.entries(), ['ok', 'auth', 'ok'], 'возврат входа — снова «есть»')
    assert.equal(h.current(), 'ok')
  })

  test(`(b-${serviceId}) нет разобранного ответа — честное unknown, а не выдуманный ok`, async () => {
    const h = pollHarness(serviceId, [liveReply('p1')])
    await h.scan()
    h.failWith(new Error('guest gone'))
    await h.scan()
    assert.deepEqual(h.entries(), ['ok', 'unknown'], 'пропавший гость — неизвестно')
    assert.equal(h.calls.extracts, 2)
  })

  test(`(e-${serviceId}) опрос mm/ydx не трогает журналы MAX и TG`, async () => {
    const h = pollHarness(serviceId, [liveReply('p1')])
    await h.scan()
    assert.equal(h.maxEntries(), 0, 'MAX пишет только свой детектор')
    assert.equal(h.tgEntries(), 0, 'TG пишет только свой детектор')
    assert.equal(h.current(), 'ok')
  })
}

test('(c) журнал не мигает: несколько опросов подряд дают одну запись ok', async () => {
  const h = pollHarness('mm', [liveReply('p1')])
  await h.scan()
  await h.scan()
  await h.scan()
  assert.deepEqual(h.entries(), ['ok'], 'ok не сбрасывается в unknown на каждом цикле')
})

/* ================= (g) полная цепочка: реальный экстрактор → журнал ================= */

// Гостевая программа собирается самим pollUnreadService (реальная сериализация
// экстрактора и его помощников). Выполняем её в vm с фейковым DOM сервиса —
// так проверяется вся цепочка «страница → ответ экстрактора → журнал».
function guestEvaluator(getDoc) {
  return async program => {
    const ctx = vm.createContext({
      document: getDoc(), window: {}, console, JSON, Date, Math, Number, String, Object, Array, Map, Set, RegExp,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none' })
    })
    return vm.runInContext(program, ctx)
  }
}

test('(g1) MM: реальный экстрактор на странице входа даёт журналу auth, на живом списке — ok', async () => {
  const sidebar = el('div', { id: 'SidebarContainer' })
  const li = el('li', { class: 'unread' })
  const badge = el('span', { class: 'badge' })
  badge.textContent = '2'
  li.appendChild(badge)
  li.appendChild(el('a', { href: '/team/channels/town-square' }))
  sidebar.appendChild(li)
  const liveDoc = docWith(sidebar)
  const loginDoc = docWith(el('input', { type: 'password' }))
  let current = loginDoc
  const h = pollHarness('mm', [], {
    execute: guestEvaluator(() => current),
    helpers: { __chatHubMmAuthScreen: MM_AUTH },
    extractor: { name: '__chatHubMmUnread', source: MM_EXTRACTOR }
  })
  await h.scan()
  assert.deepEqual(h.entries(), ['auth'], 'страница входа доходит до журнала как «завершён»')
  current = liveDoc
  await h.scan()
  assert.deepEqual(h.entries(), ['auth', 'ok'], 'живой список — «есть»')
  await h.scan()
  assert.deepEqual(h.entries(), ['auth', 'ok'], 'стабильный список не мигает')
})

test('(g2) Телемост: реальный экстрактор на странице входа даёт журналу auth', async () => {
  const h = pollHarness('ydx', [], {
    execute: guestEvaluator(() => docWith(el('input', { type: 'tel' }))),
    helpers: { __chatHubYdxAuthScreen: YDX_AUTH },
    extractor: { name: '__chatHubYdxUnread', source: YDX_EXTRACTOR }
  })
  await h.scan()
  assert.deepEqual(h.entries(), ['auth'])
})

/* ================= (d) ручная проба ================= */

function probeHarness(docs) {
  const state = journalState()
  state.svcViews = {}
  for (const id of ['mm', 'max', 'tg', 'ydx']) {
    const doc = docs[id] || docWithSelectors({})
    state.svcViews[id] = {
      isConnected: true,
      async executeJavaScript(src) {
        const ctx = vm.createContext({ document: doc, console })
        return vm.runInContext(src, ctx)
      }
    }
  }
  const host = el('div', { id: 'session-state-rows' })
  const shellDoc = docWith(host)
  shellDoc.querySelector = selector => (selector === '#session-state-rows' ? host : null)
  const sandbox = {
    console, Date, JSON, Math, Number, String, Object, Array, RegExp, Map, Set, state,
    document: shellDoc, scheduleActSave() {}, clearTimeout, ...SESSION_CONSTS,
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); if (timer.unref) timer.unref(); return timer }
  }
  sandbox.globalThis = sandbox
  const runCtx = vm.createContext(sandbox)
  for (const name of JOURNAL_FUNCS) vm.runInContext(extractFunction(name), runCtx)
  vm.runInContext(extractFunction('probeServiceSessionStates'), runCtx)
  return {
    state,
    host,
    probe: () => runCtx.probeServiceSessionStates(),
    current: id => runCtx.serviceSessionState(id),
    entries: id => runCtx.serviceSessionEntries(id).map(entry => entry.state),
    render: () => runCtx.renderServiceSessionDiagnostics(shellDoc)
  }
}

const liveDocs = () => ({
  mm: docWith(el('span', { class: 'SidebarChannelLinkLabel' })),
  ydx: docWith(el('div', { class: 'yamb-chat-list-item' })),
  tg: docWith(el('a', { class: 'row-clickable' }), el('a', { class: 'row-clickable' })),
  max: docWith(el('aside', {}, el('div', { class: 'item' })))
})

const loginDocs = () => ({
  mm: docWith(el('input', { type: 'password' })),
  ydx: docWith(el('input', { type: 'tel' })),
  tg: docWith(),
  max: docWith()
})

test('(d1) проба на живых вкладках даёт ok для MM и Телемоста', async () => {
  const h = probeHarness(liveDocs())
  await h.probe()
  assert.equal(h.current('mm'), 'ok', 'Mattermost: сеанс есть')
  assert.equal(h.current('ydx'), 'ok', 'Телемост: сеанс есть')
})

test('(d2) проба на странице входа даёт auth, возврат — ok', async () => {
  const h = probeHarness(loginDocs())
  await h.probe()
  assert.equal(h.current('mm'), 'auth')
  assert.equal(h.current('ydx'), 'auth')
  h.state.svcViews.mm.executeJavaScript = async src => {
    const ctx = vm.createContext({ document: liveDocs().mm, console })
    return vm.runInContext(src, ctx)
  }
  h.state.svcViews.ydx.executeJavaScript = async src => {
    const ctx = vm.createContext({ document: liveDocs().ydx, console })
    return vm.runInContext(src, ctx)
  }
  await h.probe()
  assert.deepEqual(h.entries('mm'), ['auth', 'ok'])
  assert.deepEqual(h.entries('ydx'), ['auth', 'ok'])
})

test('(d3) проба не сбрасывает известное состояние в unknown, когда селектор не совпал', async () => {
  const h = probeHarness(liveDocs())
  await h.probe()
  assert.equal(h.current('mm'), 'ok')
  // Вёрстка мессенджера обновилась: ни один селектор пробы не сработал.
  h.state.svcViews.mm = { executeJavaScript: async () => ({ ok: false, auth: false }) }
  h.state.svcViews.ydx = { executeJavaScript: async () => ({ ok: false, auth: false }) }
  await h.probe()
  assert.equal(h.current('mm'), 'ok', 'проба — не смена сессии')
  assert.equal(h.current('ydx'), 'ok')
  assert.deepEqual(h.entries('mm'), ['ok'])
})

test('(d4) проба и опрос согласованы: после опроса проба не мигает', async () => {
  const h = probeHarness(liveDocs())
  // Сначала опрос mm записал ok, затем ручная проба подтверждает его же.
  h.state.serviceSessionLog.mm.push({ at: Date.now(), state: 'ok', lastOkAt: Date.now() })
  await h.probe()
  assert.deepEqual(h.entries('mm'), ['ok'], 'подтверждение не добавляет запись')
})

test('(d5) «Диагностика» показывает «есть» для Mattermost и Телемоста', async () => {
  const h = probeHarness(liveDocs())
  await h.probe()
  h.render()
  const text = h.host.children.map(row => row.textContent)
  assert.ok(text.includes('Mattermost — есть'), 'строка Mattermost: ' + JSON.stringify(text))
  assert.ok(text.includes('Телемост — есть'), 'строка Телемост: ' + JSON.stringify(text))
  assert.equal(text.some(row => row.startsWith('Mattermost — неизвестно')), false)
})

test('(d6) «Диагностика» после разлогина показывает «завершён»', async () => {
  const h = probeHarness(loginDocs())
  await h.probe()
  h.render()
  const text = h.host.children.map(row => row.textContent)
  assert.ok(text.includes('Mattermost — завершён'))
  assert.ok(text.includes('Телемост — завершён'))
})

/* ================= (e) MAX/TG не тронуты ================= */

test('(e1) MAX и TG сохраняют свои детекторы: mm/ydx-ветка их не переписывает', () => {
  // Структурная страховка: у MM/YDX состояние сеанса читается экстрактором,
  // у MAX/TG — их собственными apply*-детекторами (проверяются наборами
  // tg-session-auth и unit.mjs). Общая ветка не должна их касаться.
  const branch = source.slice(source.indexOf('if (svc.id !== \'max\' && svc.id !== \'tg\' && typeof noteServiceSession'),
    source.indexOf('if (svc.id !== \'max\' && svc.id !== \'tg\' && typeof noteServiceSession') + 700)
  assert.match(branch, /svcSessionObs \|\| 'unknown'/, 'ветка пишет наблюдение сервисной вкладки')
  assert.equal(/sessionObservation\(res\)/.test(branch), false,
    'ответ пин-вьюхи не подтверждает состояние сессии')
  assert.match(extractFunction('__chatHubTgUnread'), /__chatHubTgAuthScreen/, 'TG-детектор на месте')
})

test('(e2) экстрактор MM не использует YDX-детектор и наоборот', () => {
  assert.equal(/__chatHubYdxAuthScreen/.test(MM_EXTRACTOR), false)
  assert.equal(/__chatHubMmAuthScreen/.test(YDX_EXTRACTOR), false)
  assert.match(MM_EXTRACTOR, /__chatHubMmAuthScreen/)
  assert.match(YDX_EXTRACTOR, /__chatHubYdxAuthScreen/)
})
