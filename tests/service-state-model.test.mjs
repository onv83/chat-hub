import './renderer-audit-fixes.test.mjs'
// P2-11: единая модель состояния сервиса и честная сводка.
//
// Пользовательский контракт:
//   (a) состояние сервиса — loading / ok / auth / unknown / stale; «неизвестно»
//       не превращается в 0;
//   (b) при auth последние счётчики замораживаются, а их возраст виден
//       («5 мин назад») на вкладке/в строке/в «Диагностике»; вход подтверждает
//       только сервисный документ, ответ пин-вьюхи — нет;
//   (c) «★ Сборная» суммирует избранное с учётом достоверности: замороженные
//       значения входят как нижняя граница, чат без подтверждения — в
//       неполноту, а не нулём; у общей метки есть доступное описание обоих
//       чисел и неполноты;
//   (d) отдельное @-значение рисуется только у сервиса-источника
//       (MM/TG/YDX); у MAX, где отдельного счётчика нет, число непрочитанных
//       не подменяется на @N.
//
// Синтетика: ни Electron, ни сети, ни реальных чатов и имён. Функции берутся
// из renderer.js по исходнику, DOM — фейковый.
//
// Запуск: node --test tests/service-state-model.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import rendererCore from './renderer-core.cjs'

const { loadRendererCore } = rendererCore
const source = rendererCore.rendererSourceWithGuests()

function block(begin, end) {
  const start = source.indexOf(begin)
  const finish = source.indexOf(end, start + begin.length)
  assert.ok(start >= 0 && finish > start, 'маркер не найден: ' + begin)
  return source.slice(start + begin.length, finish)
}
function extractFunction(name) {
  const start = source.search(new RegExp('(?:async )?function ' + name + '\\('))
  assert.ok(start >= 0, 'в renderer нет функции ' + name)
  const end = source.slice(start + 1).search(/\n(?:async )?function /)
  let text = source.slice(start, end < 0 ? undefined : start + 1 + end)
  // Блок модели идёт сразу после restoreServiceTimeFallbackLog: при наивном
  // срезе до следующего function он попадал бы в текст и объявлял константу
  // второй раз. Отрезаем его — модель подключается отдельным MODEL.
  const cuts = ['/* SERVICE_STATE_MODEL_BEGIN */', '\nconst SERVICE_SESSION_IDS']
  for (const cut of cuts) {
    const at = text.indexOf(cut)
    if (at >= 0) text = text.slice(0, at)
  }
  return text
}

const CONSTS = (() => {
  const start = source.indexOf('const SERVICE_SESSION_IDS')
  const end = source.indexOf('function serviceSessionLogStore')
  assert.ok(start >= 0 && end > start, 'константы журнала не найдены')
  return source.slice(start, end)
})()

const MODEL = block('/* SERVICE_STATE_MODEL_BEGIN */', '/* SERVICE_STATE_MODEL_END */')
const JOURNAL_FUNCS = ['serviceSessionLogStore', 'serviceSessionEntries', 'serviceSessionState',
  'serviceSessionStateLabel', 'serviceSessionLastOkAt', 'writeThroughServiceActivity',
  'snapshotServiceSessionLog', 'snapshotServiceTimeFallbackLog', 'normalizeServiceSessionEntry',
  'restoreServiceSessionLog', 'normalizeServiceTimeFallbackEntry', 'restoreServiceTimeFallbackLog',
  'noteServiceSession', 'noteServiceTimeFallback', 'serviceTimeFallbackLogStore',
  'formatSessionLogTime', 'renderServiceSessionDiagnostics']

/* ================= фейковый DOM ================= */

function matchesSimple(el, selector) {
  let rest = String(selector).trim()
  const tag = /^([a-zA-Z][\w-]*)/.exec(rest)
  if (tag) {
    if (el.tag !== tag[1]) return false
    rest = rest.slice(tag[1].length)
  }
  const token = /([.#][\w-]+)|\[([^\]=]+)(?:="([^"]*)")?\]/g
  let match
  while ((match = token.exec(rest))) {
    if (match[1]) {
      if (match[1][0] === '.') { if (!el.classes.has(match[1].slice(1))) return false }
      else if (el.id !== match[1].slice(1)) return false
    } else {
      const actual = el.getAttribute(match[2])
      if (actual === null || actual === undefined) return false
      if (match[3] !== undefined && String(actual) !== match[3]) return false
    }
  }
  return true
}

class El {
  constructor(tag, attrs = {}) {
    this.tag = tag
    this.attrs = { ...attrs }
    this.children = []
    this.parentNode = null
    this.classes = new Set()
    this._text = ''
    this.title = ''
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
  appendChild(child) { child.parentNode = this; this.children.push(child); return child }
  insertBefore(child, ref) {
    child.parentNode = this
    const index = ref ? this.children.indexOf(ref) : -1
    if (index < 0) this.children.push(child); else this.children.splice(index, 0, child)
    return child
  }
  get firstChild() { return this.children[0] || null }
  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index >= 0) this.children.splice(index, 1)
    child.parentNode = null
    return child
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value)
    if (name.startsWith('data-')) this.dataset[name.slice(5)] = String(value)
  }
  removeAttribute(name) { delete this.attrs[name] }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null }
  matches(selector) { return String(selector).split(',').some(one => matchesSimple(this, one.trim())) }
  querySelectorAll(selector) {
    const all = []
    const visit = node => { for (const child of node.children) { all.push(child); visit(child) } }
    visit(this)
    return all.filter(node => node.matches(selector))
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}

const el = (tag, attrs, ...children) => {
  const node = new El(tag, attrs)
  for (const child of children) node.appendChild(child)
  return node
}

function sessionClock(nowRef) {
  return class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [nowRef.now])) }
    static now() { return nowRef.now }
  }
}

/* ================= общий sandbox модели/журнала ================= */

function modelSandbox({ state, now, document } = {}) {
  const clock = sessionClock(now)
  const sandbox = {
    console, Date: clock, JSON, Math, Number, String, Object, Array, RegExp,
    state, document: document || { querySelector: () => null },
    scheduleActSave() {}, sortFavoritesByActivity() {}, setRowPreview() {}, fmtRowTime() {}
  }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(CONSTS, ctx)
  for (const name of JOURNAL_FUNCS) vm.runInContext(extractFunction(name), ctx)
  // Возраст достоверного счётчика — реальный renderer-core/scheduler.js,
  // а не копия/обёртка из текста renderer.js.
  loadRendererCore(ctx, ['scheduler.js'])
  vm.runInContext(MODEL, ctx)
  vm.runInContext(extractFunction('updateBadge2'), ctx)
  vm.runInContext(extractFunction('refreshUnreadPresentation'), ctx)
  return ctx
}

function journalState(extra = {}) {
  return {
    cfg: { services: [{ id: 'mm', url: 'https://fixture.invalid' }], pinned: [], activity: {} },
    serviceSessionLog: { mm: [], max: [], tg: [], ydx: [] },
    serviceTimeFallbackLog: [],
    ...extra
  }
}

/* ================= (a) модель: loading/ok/auth/stale/unknown ================= */

test('STATE (a1): пустой журнал — loading, а не «неизвестно как ноль»', () => {
  const now = { now: 1000000 }
  const state = journalState()
  const ctx = modelSandbox({ state, now })
  const snapshot = ctx.serviceStateSnapshot('mm', now.now)
  assert.equal(snapshot.state, 'loading')
  assert.equal(snapshot.ageMs, null, 'возраст неизвестен, пока не было ни одного ok')
})

test('STATE (a2): свежий ok и устаревший ok различаются по времени достоверного опроса', () => {
  const now = { now: 1000000 }
  const state = journalState({ unreadCounterTrustedAt: { mm: 1000000 } })
  state.serviceSessionLog.mm = [{ at: 900000, state: 'ok', lastOkAt: 900000 }]
  const ctx = modelSandbox({ state, now })
  assert.equal(ctx.serviceStateSnapshot('mm', now.now).state, 'ok')
  now.now += 120000
  const stale = ctx.serviceStateSnapshot('mm', now.now)
  assert.equal(stale.state, 'stale', 'давно не подтверждали — данные устарели')
  assert.equal(stale.ageMs, 120000)
  assert.equal(ctx.formatServiceAge(stale.ageMs), '2 мин назад')
})

/* ================= (b) auth замораживает значения и показывает возраст ================= */

test('STATE (b1): auth сохраняет последние счётчики и отдаёт их возраст', () => {
  const now = { now: 1000000 }
  const state = journalState({
    cfg: {
      services: [{ id: 'mm', url: 'https://fixture.invalid' }],
      pinned: [{ id: 'p1', serviceId: 'mm', title: 'Synthetic' }],
      activity: {}
    },
    unreadTotals: { p1: { c: 5, m: 1 } },
    unreadTotalsAt: { p1: 1000000 },
    svcTabTotals: { mm: { t: 5, m: 1 } },
    unreadCounterTrustedAt: { mm: 1000000 }
  })
  state.serviceSessionLog.mm = [
    { at: 1000000, state: 'ok', lastOkAt: 1000000 },
    { at: 1200000, state: 'auth', lastOkAt: 1000000 }
  ]
  now.now = 1300000
  const ctx = modelSandbox({ state, now })
  const summary = ctx.combinedUnreadSummary(now.now)
  assert.deepEqual({ t: summary.t, m: summary.m }, { t: 5, m: 1 }, 'auth не обнуляет счётчики')
  assert.equal(summary.partial, true, 'данные неполные: показан минимум')
  assert.equal(summary.staleChats, 1)
  assert.deepEqual(Array.from(summary.authServices), ['mm'])
  assert.equal(summary.ageMs, 300000)
  assert.equal(ctx.serviceStateAgeText('mm', now.now), '5 мин назад')
})

test('STATE (b2): «Диагностика» объясняет возраст и предлагает вход', () => {
  const now = { now: 1300000 }
  const state = journalState({
    cfg: { services: [{ id: 'mm' }], pinned: [], activity: {} }
  })
  state.serviceSessionLog.mm = [
    { at: 1000000, state: 'ok', lastOkAt: 1000000 },
    { at: 1200000, state: 'auth', lastOkAt: 1000000 }
  ]
  const host = el('div', { id: 'session-state-rows' })
  const doc = el('document')
  doc.appendChild(host)
  doc.createElement = tag => new El(tag)
  doc.querySelector = selector => (selector === '#session-state-rows' ? host : null)
  const ctx = modelSandbox({ state, now, document: doc })
  ctx.renderServiceSessionDiagnostics(doc)
  const row = host.children.find(item => item.textContent === 'Mattermost — завершён')
  assert.ok(row, 'строка состояния на месте: ' + host.children.map(item => item.textContent).join(' | '))
  assert.match(row.title, /требуется вход/)
  assert.match(row.title, /откройте вкладку/)
  assert.match(row.title, /5 мин назад/)
})

test('STATE (b3): MM при auth — «!», маркер строки и видимый возраст', () => {
  const now = { now: 1300000 }
  const state = journalState({
    cfg: {
      services: [{ id: 'mm' }],
      pinned: [{ id: 'p1', serviceId: 'mm', title: 'Synthetic' }],
      activity: {}
    },
    svcTabTotals: { mm: { t: 5, m: 1 } },
    unreadTotals: { p1: { c: 5, m: 1 } },
    unreadTotalsAt: { p1: 1000000 }
  })
  state.serviceSessionLog.mm = [
    { at: 1000000, state: 'ok', lastOkAt: 1000000 },
    { at: 1200000, state: 'auth', lastOkAt: 1000000 }
  ]
  const badge = el('span', { class: 'badge' })
  const mention = el('span', { class: 'badge badge-m' })
  const tab = el('div', { class: 'tab', 'data-tab': 'svc:mm' }, badge, mention)
  const rowTime = el('span', { class: 'row-time' })
  const row = el('div', { class: 'chat-row', dataset: { pin: 'p1' } }, rowTime)
  const host = el('div', { id: 'session-state-rows' })
  const doc = el('document', {}, tab, row, host)
  doc.createElement = tag => new El(tag)
  doc.querySelector = selector => {
    if (selector === '#session-state-rows') return host
    if (selector === '.tab[data-tab="svc:mm"]') return tab
    return null
  }
  const ctx = modelSandbox({ state, now, document: doc })
  // updateBadge2 в этом срезе не нужен: состояние auth рисует маркер само.
  assert.equal(ctx.applyServiceStateUi('mm', doc), true)
  assert.equal(badge.textContent, '!')
  assert.match(badge.title, /требуется вход/)
  assert.match(tab.getAttribute('aria-label'), /5 мин назад/)
  assert.equal(mention.textContent, '', 'второй чип не врёт числом')
  const marker = row.querySelector('.row-stale')
  assert.ok(marker, 'маркер строки создан')
  assert.equal(marker.textContent, '!')
  assert.equal(marker.classList.contains('hidden'), false)
  assert.match(marker.title, /требуется вход/)
  assert.match(marker.title, /5 мин назад/)
  const age = row.querySelector('.row-age')
  assert.ok(age, 'подпись возраста создана')
  assert.equal(age.textContent, '5 мин назад')
  assert.equal(age.classList.contains('hidden'), false)
})

/* ================= (c) неизвестность не равна нулю ================= */

function badgeFixture() {
  const classes = () => {
    const values = new Set()
    return {
      add: name => values.add(name), remove: name => values.delete(name),
      contains: name => values.has(name),
      toggle(name, on) { if (on) values.add(name); else values.delete(name) }
    }
  }
  const mention = {
    textContent: '', title: '', attrs: {}, classList: classes(),
    setAttribute(name, value) { this.attrs[name] = String(value) },
    getAttribute(name) { return this.attrs[name] ?? null }
  }
  const badge = {
    textContent: '', title: '', attrs: {}, classList: classes(),
    parentElement: { querySelector: selector => (selector === '.badge.badge-m' ? mention : null) },
    setAttribute(name, value) { this.attrs[name] = String(value) },
    getAttribute(name) { return this.attrs[name] ?? null }
  }
  return { badge, mention }
}

test('STATE (c1): чат без подтверждения — неполнота, а не ноль', () => {
  const now = { now: 1001000 }
  const state = journalState({
    cfg: {
      services: [{ id: 'mm', url: 'https://fixture.invalid' }],
      pinned: [{ id: 'p1', serviceId: 'mm', title: 'Synthetic' }],
      activity: {}
    },
    unreadTotals: {},
    unreadTotalsAt: {},
    unreadCounterTrustedAt: { mm: 1000000 }
  })
  state.serviceSessionLog.mm = [{ at: 1000000, state: 'ok', lastOkAt: 1000000 }]
  const ctx = modelSandbox({ state, now })
  const summary = ctx.combinedUnreadSummary(now.now)
  assert.equal(summary.t, 0)
  assert.equal(summary.unknownChats, 1, 'отсутствие строки посчитано как неизвестность')
  assert.equal(summary.partial, true, 'точный ноль не заявляется')
})

test('STATE (c2): общая метка показывает «?» и описание обоих чисел при неизвестности', () => {
  const now = { now: 1001000 }
  const state = journalState()
  const ctx = modelSandbox({ state, now })
  const { badge } = badgeFixture()
  const doc = { querySelector: selector => (selector === '.tab[data-tab="combined"] .badge' ? badge : null) }
  const ctx2 = modelSandbox({ state, now, document: doc })
  ctx2.updateBadge2('combined', 0, 0, true, {
    unknown: true,
    note: 'Данные не подтверждены: значение неизвестно.',
    details: '1 чат без подтверждения'
  })
  assert.equal(badge.textContent, '?', 'неизвестность не рисуется пустым местом/нулём')
  assert.match(badge.getAttribute('aria-label'), /Непрочитанных: 0/)
  assert.match(badge.getAttribute('aria-label'), /упоминаний: 0/)
  assert.match(badge.getAttribute('aria-label'), /данные не подтверждены/)
  assert.match(badge.getAttribute('aria-label'), /1 чат без подтверждения/)
  assert.equal(badge.title, 'Данные не подтверждены: значение неизвестно.')
})

test('STATE (c3): общая метка с замороженными данными — «N+» и возраст в описании', () => {
  const now = { now: 1300000 }
  const state = journalState({
    cfg: {
      services: [{ id: 'mm' }],
      pinned: [{ id: 'p1', serviceId: 'mm', title: 'Synthetic' }],
      activity: {}
    },
    unreadTotals: { p1: { c: 5, m: 1 } },
    unreadTotalsAt: { p1: 1000000 },
    unreadCounterTrustedAt: { mm: 1000000 }
  })
  state.serviceSessionLog.mm = [
    { at: 1000000, state: 'ok', lastOkAt: 1000000 },
    { at: 1200000, state: 'auth', lastOkAt: 1000000 }
  ]
  const { badge } = badgeFixture()
  const doc = { querySelector: selector => (selector === '.tab[data-tab="combined"] .badge' ? badge : null) }
  const ctx = modelSandbox({ state, now, document: doc })
  const calls = []
  ctx.updateBadge2 = (...args) => calls.push(args)
  ctx.refreshUnreadPresentation()
  assert.equal(calls.length, 1)
  const args = calls[0]
  assert.equal(args[0], 'combined')
  assert.equal(args[1], 5)
  assert.equal(args[2], 1)
  assert.equal(args[3], true, 'неполнота помечена как нижняя граница')
  assert.equal(args[4].unknown, false)
  assert.match(args[4].note, /5 мин назад/)
  assert.match(args[4].details, /требуется вход/i)
})

/* ================= (d) упоминания только от источника ================= */

function rowBadgeFixture() {
  const badge = {
    textContent: '', title: '', dataset: {},
    classList: { hidden: false, mention: false, toggle(name, on) { this[name] = !!on } }
  }
  const mentions = {
    textContent: '', title: '', dataset: {},
    classList: { hidden: false, mention: false, toggle(name, on) { this[name] = !!on } }
  }
  return {
    badge, mentions,
    row: {
      dataset: { pin: 'p1' },
      querySelector(selector) {
        if (selector === '.row-badge') return badge
        if (selector === '.row-mentions') return mentions
        return null
      }
    }
  }
}

function rowBadgeContext(state) {
  const sandbox = { console, JSON, Math, Number, String, Object, Array, state, window: {} }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(extractFunction('setRowBadge'), ctx)
  return ctx
}

test('STATE (d1): у MAX нет источника упоминаний — число не подменяется на @N', () => {
  const state = {
    cfg: { pinned: [{ id: 'p1', serviceId: 'max', title: 'Synthetic' }], favoritesMentionBadge: false },
    unreadTotals: {}, unreadDots: {}
  }
  const ctx = rowBadgeContext(state)
  const { row, badge, mentions } = rowBadgeFixture()
  ctx.setRowBadge(row, { count: 7, mentions: 3, unread: true })
  assert.equal(badge.textContent, '7', 'видно число непрочитанных')
  assert.equal(badge.classList.mention, false, '@N не подменяет число')
  assert.equal(mentions.classList.hidden, true, 'отдельного бейджа нет')
  assert.equal(mentions.textContent, '')
})

test('STATE (d2): у MM источник есть — прежнее поведение @N сохранено', () => {
  const state = {
    cfg: { pinned: [{ id: 'p1', serviceId: 'mm', title: 'Synthetic' }], favoritesMentionBadge: false },
    unreadTotals: {}, unreadDots: {}
  }
  const ctx = rowBadgeContext(state)
  const { row, badge, mentions } = rowBadgeFixture()
  ctx.setRowBadge(row, { count: 7, mentions: 3, unread: true })
  assert.equal(badge.textContent, '@3')
  assert.equal(badge.classList.mention, true)
  assert.equal(mentions.classList.hidden, true)
})

/* ================= (e) опрос: auth не обнуляет, пин-вьюха не подтверждает ================= */

const DOCUMENT_FUNCS = ['configuredServiceOf', 'serviceOriginOf', 'isUrlOnServiceOrigin',
  'guestDocumentUrl', 'guestDocumentKind', 'guestSessionMatches', 'guestDocumentState',
  'guestDocumentUnchanged', 'guestDocumentUrlKey', 'guestDocumentUrlMatchesPin', 'tgChatHash', 'trackGuestDocumentGeneration', 'guestLoginHost', 'probeGuestLoginState']

function pollHarness(serviceId, replies, options = {}) {
  const nowRef = { now: 1000000 }
  const pin = { id: 'p1', serviceId, title: 'Synthetic', url: 'https://fixture.invalid/app' }
  const state = journalState({
    cfg: { services: [{ id: serviceId, url: 'https://fixture.invalid' }], pinned: [pin], activity: {} },
    svcViews: {},
    pinViews: {},
    pinAvatars: {},
    unreadTotals: {},
    unreadTotalsAt: {},
    unreadBaseC: {},
    unreadBaseM: {},
    prevUnread: {},
    rankAct: {},
    lastMsgAt: {},
    lastMsgText: {},
    lastMsgPreview: {},
    liveAct: {},
    svcTabTotals: {},
    unreadDots: {},
    unreadCounterTrustedAt: {},
    prioritySlowAttempt: {},
    scrollSweepAt: {}
  })
  let index = 0
  const view = {
    isConnected: true,
    getURL: options.serviceUrl || (() => 'https://fixture.invalid/app'),
    async executeJavaScript() {
      const cursor = index
      index += 1
      if (options.failAt === cursor) throw new Error('guest gone')
      const payload = replies[Math.min(cursor, replies.length - 1)]
      return typeof payload === 'string' ? payload : JSON.stringify(payload)
    }
  }
  state.svcViews[serviceId] = view
  if (options.pinView) state.pinViews.p1 = options.pinView
  const sandbox = {
    console, Date: sessionClock(nowRef), JSON, Math, Number, String, Object, Array, RegExp, Map, Set,
    state, URL,
    document: { querySelector: () => null },
    UNREAD_EXTRACTORS: { [serviceId]: function syntheticExtract() {} },
    favoritesOf: () => [pin],
    svcViewFor: () => view,
    unreadGuestCall: (cand, key, operation) => Promise.resolve().then(operation),
    unreadViewState: () => ({ epoch: 0, pending: new Map() }),
    mmTabCounts: async () => {},
    mmLastPosts: async () => {},
    setRowBadge: () => {}, setRowAvatar: () => {}, setRowPreview: () => {},
    updateBadge: () => {}, updateBadge2: () => {}, tabBadgeTotal: () => null,
    mergeLastMessageTime: () => {}, mergeMaxLastMessageTime: () => {}, mergeMaxChatTail: () => {},
    mergeActivePinViewMetadata: () => {}, mergeUnread: () => {},
    applyTgIdentityObservation: () => {}, applyTgSession: () => ({ state: 'unknown' }),
    applyMaxSession: () => ({ state: 'unknown' }),
    probeActivePinView: async () => null, probeMaxChatTail: async () => null,
    shouldMergeDomTime: () => false, shouldBumpLiveAct: () => false,
    unreadDeltaFor: () => ({ dC: 0, dM: 0, dU: false }),
    restorePreviewAuthor: value => value, parseChatTime: () => ({ at: 0, dayOnly: false }),
    refreshUnreadPresentation: () => {}, tgPidSafe: () => true,
    grabAvatarFromPinView: async () => '', grabViewLastMsg: async () => null, grabViewLastMsgMax: async () => null,
    maxStallNoteScan: () => '', maxStallClassifyRows: () => 'neutral',
    saveConfig: async () => {},
    eventFastpathCountExtract: () => {}, eventFastpathNoteUnread: () => false,
    renderServiceSessionDiagnostics: () => {}, toast: () => {}, activateTab: () => {},
    __chatHubGrabAvatar: function () {}, __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null, formatMaxPreview: value => value,
    __chatHubMaxSession: function () { return null }, __chatHubTgAuthScreen: function () { return false },
    __chatHubMmAuthScreen: function () { return false }, __chatHubYdxAuthScreen: function () { return false }
  }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(CONSTS, ctx)
  for (const name of JOURNAL_FUNCS) vm.runInContext(extractFunction(name), ctx)
  // Проверка partition — реальный renderer-core/webview-lifecycle.js: обёртка
  // guestSessionMatches из renderer.js вызывает его глобальное имя.
  loadRendererCore(ctx, ['webview-lifecycle.js'])
  for (const name of DOCUMENT_FUNCS) vm.runInContext(extractFunction(name), ctx)
  // Отметки достоверного счётчика — реальный renderer-core/scheduler.js.
  loadRendererCore(ctx, ['scheduler.js'])
  vm.runInContext(MODEL, ctx)
  for (const name of ['unreadDeltaFor', 'shouldBumpLiveAct', 'shouldMergeDomTime', 'restorePreviewAuthor',
    'parseChatTime', 'mergeLastMessageTime', 'fmtChatWhen', 'pollUnreadService']) {
    vm.runInContext(extractFunction(name), ctx)
  }
  const job = () => ({ slowIds: [], check() {}, supersede() {}, wait: operation => Promise.resolve().then(operation) })
  return {
    state,
    now: nowRef,
    scan: () => ctx.pollUnreadService({ id: serviceId }, job(), undefined, undefined),
    entries: () => ctx.serviceSessionEntries(serviceId).map(entry => entry.state),
    snapshot: () => ctx.serviceStateSnapshot(serviceId, nowRef.now),
    ageText: () => ctx.serviceStateAgeText(serviceId, nowRef.now)
  }
}

const liveReply = id => ({ favs: [{ id, found: true, count: 5, mentions: 1, time: '10:00', preview: 'synthetic' }],
  observedTotals: { total: 5, mentions: 1 } })
const authReply = () => ({ favs: [], auth: true, observedTotals: null, coverage: { complete: false } })

for (const serviceId of ['mm', 'ydx']) {
  test(`STATE (e1-${serviceId}): при auth счётчики заморожены и виден возраст`, async () => {
    const h = pollHarness(serviceId, [liveReply('p1'), authReply()])
    await h.scan()
    const frozenTotals = JSON.parse(JSON.stringify(h.state.unreadTotals))
    const frozenAt = h.state.unreadTotalsAt.p1
    assert.equal(h.state.serviceSessionLog[serviceId].at(-1).state, 'ok')
    h.now.now += 120000
    await h.scan()
    assert.equal(h.state.serviceSessionLog[serviceId].at(-1).state, 'auth')
    assert.equal(JSON.stringify(h.state.unreadTotals), JSON.stringify(frozenTotals), 'auth не обнулил счётчики')
    assert.equal(h.state.unreadTotalsAt.p1, frozenAt, 'время достоверного замера сохранено')
    assert.equal(h.snapshot().state, 'auth')
    assert.equal(h.snapshot().ageMs, 120000)
    assert.equal(h.ageText(), '2 мин назад')
  })
}

test('STATE (e2): ответ пин-вьюхи не подтверждает вход — журнал честно unknown', async () => {
  const pinView = {
    isConnected: true,
    async executeJavaScript() {
      return JSON.stringify({ favs: [{ id: 'p1', found: true, count: 3, mentions: 0, time: '09:00' }] })
    }
  }
  const h = pollHarness('mm', [liveReply('p1')], {
    serviceUrl: () => '', // сервисный документ ещё не получил адрес — это loading/blank
    pinView
  })
  await h.scan()
  assert.deepEqual(h.entries(), ['unknown'], 'пин-вьюха не является сервисным документом')
  assert.equal(h.snapshot().state, 'unknown')
  assert.equal(h.snapshot().ageMs, null)
})

test('STATE (e3): пропавшее наблюдение не снимает подтверждённый разлогин', async () => {
  const h = pollHarness('mm', [liveReply('p1'), authReply()], { failAt: 2 })
  await h.scan()
  h.now.now += 10000
  await h.scan()
  assert.equal(h.snapshot().state, 'auth')
  h.now.now += 10000
  await h.scan() // гость не ответил — это не доказательство возврата входа
  assert.equal(h.snapshot().state, 'auth', 'снять «!» может только сервисный документ')
  assert.equal(h.entries().at(-1), 'auth')
})
