// Характеризационные тесты ChatHub 0.5.6: опрос мессенджеров и уведомления.
// Фиксируют фактическую механику 0.5.6: цикл опроса (5 с / страховочные 30 с),
// приоритетные полосы (окно 50 чатов, slow-batch на 60 тиков с паузой 5 минут),
// обновление lastMsgAt/непрочитанных и пересортировку за один цикл, API
// Mattermost, а также состояния входа — «сеанс завершён» не равно «нет новых».
// Только синтетические фикстуры: сеть, Electron и реальные сессии не участвуют.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { extract, evalConst, hasRendererCore, loadCore, recorder } from './base-behavior-harness.mjs'

const UNREAD_POLL_BASE_MS = evalConst('UNREAD_POLL_BASE_MS')
const EVENT_FASTPATH_DEFAULTS = evalConst('EVENT_FASTPATH_DEFAULTS')

function plain(value) { return JSON.parse(JSON.stringify(value)) }

function stateFixture() {
  return {
    cfg: {
      services: [], pinned: [], priorityPollingEnabled: false, priorityPollingCount: 50,
      columnCss: {}, zoom: {}, activity: {}
    },
    svcViews: {}, pinViews: {}, unreadTotals: {}, unreadTotalsAt: {}, unreadBaseC: {}, unreadBaseM: {},
    prevUnread: {}, rankAct: {}, lastMsgAt: {}, lastMsgText: {}, lastMsgPreview: {}, lastMsgDayOnly: {},
    lastMsgSource: {}, liveAct: {}, unreadDots: {}, msgAuth: {}, mmPinCounts: {}, tgPeerOf: {},
    tgIdentityKeys: {}, pinAvatars: {}, __prevLastMsgAt: {},
    serviceSessionLog: { mm: [], max: [], tg: [], ydx: [] }
  }
}

function pollHarness(services, options = {}) {
  const state = stateFixture()
  state.cfg.services = services.map(id => ({ id, name: id, url: 'https://fixture.invalid/', partition: 'persist:' + id }))
  state.cfg.pinned = options.pinned || []
  Object.assign(state, options.state || {})
  const replies = {}
  const calls = {}
  const timers = []
  const badges = []
  const renderChatList = recorder()
  for (const id of services) {
    const events = new Map()
    replies[id] = JSON.stringify({ favs: [] })
    state.svcViews[id] = {
      isConnected: true,
      addEventListener(name, fn) { events.set(name, fn) },
      emit(name) { const fn = events.get(name); if (fn) fn() },
      executeJavaScript(script) {
        calls[id] = (calls[id] || 0) + 1
        new vm.Script(script) // исполняем ровно сериализованный продакшн-скрипт
        const reply = replies[id]
        return Promise.resolve(typeof reply === 'function' ? reply(script) : reply)
      }
    }
  }
  const documentStub = {
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {}, dataset: {}, appendChild() {}, setAttribute() {}, textContent: '' })
  }
  const ctx = vm.createContext({
    state,
    document: documentStub,
    console,
    setTimeout: fn => { timers.push(fn); return timers.length },
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    updateBadge2: (...args) => badges.push(args),
    updateBadge: (...args) => badges.push(args),
    renderChatList,
    toast() {},
    scheduleActSave() {},
    writeThroughServiceActivity() {},
    SERVICE_SESSION_IDS: evalConst('SERVICE_SESSION_IDS'),
    SERVICE_SESSION_LOG_LIMIT: evalConst('SERVICE_SESSION_LOG_LIMIT'),
    mmLastPosts: async () => {},
    mmTabCounts: async () => {},
    probeActivePinView: async () => null,
    mergeActivePinViewMetadata() {},
    probeMaxChatTail: async () => null,
    mergeMaxChatTail() {},
    maxStallNoteScan() {},
    maxStallClassifyRows: () => 'empty',
    eventFastpathArmed: () => false,
    eventFastpathBlindService: options.blind || (() => false),
    eventFastpathPartialService: () => false,
    eventFastpathCountExtract() {},
    eventFastpathNoteUnread: () => false,
    recoverPriorityGuest: () => false,
    recoverStaleMmGuest: () => false,
    setRowBadge() {}, setRowPreview() {}, setRowAvatar() {},
    grabAvatarFromPinView: async () => null,
    applyTgSession: options.applyTgSession || (() => ({ state: 'ok', previous: 'unknown', changed: false, announce: false })),
    applyMaxSession: options.applyMaxSession || (() => ({ state: 'ok', previous: 'unknown', changed: false, announce: false })),
    noteServiceSession: options.noteServiceSession,
    __chatHubGrabAvatar: function __chatHubGrabAvatar() {},
    __chatHubScanRows: function __chatHubScanRows() {},
    __chatHubBoundedAvatar: function __chatHubBoundedAvatar() {},
    formatMaxPreview: function formatMaxPreview() {},
    UNREAD_EXTRACTORS: { mm: function mmExtract() {}, tg: function tgExtract() {}, max: function maxExtract() {}, ydx: function ydxExtract() {} }
  })
  // 0.6.x: экстракторы строк и расчёт каденции живут в renderer-core —
  // грузим те же файлы, что и index.html (на 0.5.6 файлов нет, no-op).
  loadCore(ctx)
  if (typeof ctx.noteServiceSession !== 'function') vm.runInContext(extract('noteServiceSession'), ctx)
  for (const name of ['serviceSessionLogStore', 'serviceSessionEntries', 'serviceSessionState', 'serviceSessionLastOkAt']) {
    vm.runInContext(extract(name), ctx)
  }
  for (const name of ['favoritesOf', 'svcViewFor', 'unreadViewState', 'unreadGuestCall', 'runUnreadJob', 'unreadDeltaFor',
    'shouldBumpLiveAct', 'priorityPins', 'slowBatch', 'pollUnread', 'pollUnreadService', 'refreshUnreadPresentation',
    'sortFavoritesByActivity', 'tabBadgeTotal', 'mergeLastMessageTime', 'mergeMaxLastMessageTime', 'parseChatTime',
    'shouldMergeDomTime', 'fmtChatWhen', 'fmtRowTime', 'restorePreviewAuthor']) {
    vm.runInContext(extract(name), ctx)
  }
  return { ctx, state, replies, calls, badges, timers, renderChatList, view: id => state.svcViews[id] }
}

test('0.5.6 polling: default priority window is 50 chats and the 51st goes to the slow lane', () => {
  const pins = Array.from({ length: 60 }, (_, i) => ({ id: 'p' + i, serviceId: 'tg' }))
  const state = { cfg: { pinned: pins }, lastMsgAt: Object.fromEntries(pins.map(p => [p.id, 100])), rankAct: {} }
  const ctx = vm.createContext({ state })
  vm.runInContext(extract('priorityPins'), ctx)
  const lanes = ctx.priorityPins(100)
  assert.equal(lanes.fast.length, 50, 'окно 0.5.6 по умолчанию — 50 чатов (не 20)')
  assert.deepEqual(plain(lanes.fast), pins.slice(0, 50).map(p => p.id))
  assert.deepEqual(plain(lanes.slow), pins.slice(50).map(p => p.id))
  state.cfg.priorityPollingCount = 3
  assert.equal(ctx.priorityPins(100).fast.length, 3)
  state.cfg.priorityPollingCount = 0
  assert.equal(ctx.priorityPins(100).fast.length, 1, 'нижний зажим — 1')
  state.cfg.priorityPollingCount = 501
  const many = Array.from({ length: 501 }, (_, i) => ({ id: 'q' + i, serviceId: 'tg' }))
  state.cfg.pinned = many
  for (const pin of many) state.lastMsgAt[pin.id] = 100
  assert.equal(ctx.priorityPins(100).fast.length, 500, 'верхний зажим — 500')
})

test('0.5.6 polling: slow lane sweeps every chat within the slow SLA and repeats no earlier than 5 minutes', () => {
  const state = { cfg: { pinned: Array.from({ length: 121 }, (_, i) => ({ id: String(i), serviceId: 'tg' })) } }
  const ctx = vm.createContext({ state })
  vm.runInContext(extract('slowBatch'), ctx)
  if (!hasRendererCore) {
    // Базовая ветка 0.5.6 — прежние ожидания без изменений: порция ceil(n/60),
    // полный обход 60 тиков (300000 мс), повтор не раньше 5 минут.
    const first = ctx.slowBatch('tg', state.cfg.pinned.map(p => p.id), 0)
    assert.equal(first.length, Math.ceil(121 / 60), 'за тик берётся ceil(N/60) = 3 чата')
    const seen = new Set()
    for (let tick = 0; tick < 60; tick++) {
      const now = tick * UNREAD_POLL_BASE_MS
      for (const id of ctx.slowBatch('tg', state.cfg.pinned.map(p => p.id), now)) {
        assert.equal(seen.has(id), false, 'за 60 тиков ни один чат не опрашивается дважды')
        seen.add(id)
        state.prioritySlowAttempt.tg.set(id, now)
      }
    }
    assert.equal(seen.size, 121)
    assert.equal(60 * UNREAD_POLL_BASE_MS, 300000, 'окно slow-полосы 0.5.6 — 300000 мс (5 минут) при базовом цикле 5000 мс')
    assert.equal(ctx.slowBatch('tg', ['0'], 299999).length, 0, 'повтор раньше 300000 мс запрещён')
    assert.deepEqual(plain(ctx.slowBatch('tg', ['0'], 300000)), ['0'])
    return
  }
  // 0.6.x, намеренное изменение B3 (требование пользователя «хвост быстрее»,
  // README/CHANGELOG): SLA полного slow-обхода — 60 с вместо ~5 минут. Порция
  // считается от SLA и цикла сервиса: для TG/MAX/YDX цикл 5 с → 12 циклов,
  // ceil(121/12) = 11 чатов за тик; для Mattermost цикл 15 с → 4 цикла, 31 чат.
  const ids = state.cfg.pinned.map(p => p.id)
  assert.equal(ctx.slowBatch('tg', ids, 0).length, 11, 'порция от SLA: ceil(121 / (60000/5000)) = 11')
  const seen = new Set()
  let ticks = 0
  for (; ticks < 12 && seen.size < 121; ticks++) {
    const now = ticks * UNREAD_POLL_BASE_MS
    for (const id of ctx.slowBatch('tg', ids, now)) {
      assert.equal(seen.has(id), false, 'за 12 циклов ни один чат не опрашивается дважды')
      seen.add(id)
      state.prioritySlowAttempt.tg.set(id, now)
    }
  }
  assert.equal(seen.size, 121, 'весь хвост прочитан')
  assert.equal(ticks, 11, '11 циклов по 5 с — 55 с на весь хвост')
  assert.ok(ticks * UNREAD_POLL_BASE_MS <= 60000, 'SLA полного обхода — не больше 60 с')
  assert.equal(ctx.slowBatch('tg', ['0'], 299999).length, 0, 'повтор пина раньше 300000 мс запрещён')
  assert.deepEqual(plain(ctx.slowBatch('tg', ['0'], 300000)), ['0'])
  // Mattermost опрашивается реже (15 с), но SLA тот же: порция 31 за цикл,
  // 121 чат проходится за 4 цикла = 45 с.
  const mm = Array.from({ length: 121 }, (_, i) => ({ id: 'm' + i, serviceId: 'mm' }))
  state.cfg.pinned = mm
  const mmSeen = new Set()
  let mmTicks = 0
  for (; mmTicks < 4 && mmSeen.size < 121; mmTicks++) {
    const now = mmTicks * 15000
    for (const id of ctx.slowBatch('mm', mm.map(p => p.id), now)) {
      mmSeen.add(id)
      state.prioritySlowAttempt.mm.set(id, now)
    }
  }
  assert.equal(mmSeen.size, 121, 'MM: весь хвост прочитан')
  assert.equal(mmTicks, 4, 'MM: 4 цикла по 15 с — 45 с, SLA 60 с держится')
  assert.ok(mmTicks * 15000 <= 60000)
})

test('0.5.6 polling: base cycle is 5 s, event fastpath switches to a 30 s safety poll (5..300)', () => {
  const state = { cfg: {} }
  const coverage = { active: false }
  const ctx = vm.createContext(Object.assign({
    state,
    EVENT_FASTPATH_DEFAULTS,
    UNREAD_POLL_BASE_MS,
    // renderer-core/scheduler.js читает те же глобальные имена, что и браузер.
    EVENT_FASTPATH_SERVICES: hasRendererCore ? evalConst('EVENT_FASTPATH_SERVICES') : undefined,
    maxStallReloadSettings: () => ({ scans: 4 }),
    eventFastpathCoverage: () => coverage,
    // 0.6.x: каденция считается по сервисам (renderer-core/scheduler.js).
    eventFastpathArmed: () => coverage.active,
    eventFastpathBlindService: () => false,
    eventFastpathPartialService: () => false
  }, hasRendererCore ? { UNREAD_POLL_MM_MS: evalConst('UNREAD_POLL_MM_MS') } : {}))
  loadCore(ctx)
  for (const name of ['eventFastpathSettings', 'unreadPollIntervalMs']) vm.runInContext(extract(name), ctx)
  assert.equal(ctx.unreadPollIntervalMs(), 5000)
  if (!hasRendererCore) {
    // Базовая ветка 0.5.6 — прежняя проверка без изменений.
    coverage.active = true
    assert.equal(ctx.unreadPollIntervalMs(), 30000, 'страховочный опрос при активном событийном пути — 30 с')
    state.cfg.safetyPollSeconds = 45
    assert.equal(ctx.unreadPollIntervalMs(), 45000, 'значение из настроек')
    state.cfg.safetyPollSeconds = 1
    assert.equal(ctx.eventFastpathSettings().safetyPollSeconds, 5, 'нижний зажим 5 с')
    state.cfg.safetyPollSeconds = 999
    assert.equal(ctx.eventFastpathSettings().safetyPollSeconds, 300, 'верхний зажим 300 с')
    state.cfg.priorityEventDriven = false
    assert.equal(ctx.eventFastpathSettings().enabled, false)
    assert.equal(ctx.unreadPollIntervalMs(), 5000, 'событийный путь выключен — прежние 5 с')
    return
  }
  // 0.6.x (P2-06): глобального интервала больше нет — у сервиса свой срок.
  // Гарантии прежние: базовый цикл 5 с, покрытый событийным путём сервис с
  // достоверным счётчиком уходит на страховочные 30 с, Mattermost — 15 с
  // (его API троттлится раз в 30 с, 5-секундный цикл он не наследует).
  state.cfg.services = [{ id: 'tg' }]
  assert.equal(ctx.unreadServiceIntervalMs('tg'), 5000, 'базовый цикл — 5 с')
  coverage.active = true
  assert.equal(ctx.unreadServiceIntervalMs('tg'), 5000, 'без подтверждённого счётчика покрытие паузу не даёт')
  state.unreadCounterTrustedAt = { tg: Date.now() }
  assert.equal(ctx.unreadServiceIntervalMs('tg'), 30000, 'покрытый сервис с достоверным счётчиком — 30 с')
  assert.equal(ctx.unreadPollIntervalMs(), 30000)
  state.cfg.services = [{ id: 'mm' }]
  assert.equal(ctx.unreadServiceIntervalMs('mm'), 15000, 'Mattermost — собственный пол 15 с')
  state.cfg.services = [{ id: 'tg' }]
  state.cfg.safetyPollSeconds = 45
  assert.equal(ctx.unreadServiceIntervalMs('tg'), 45000, 'значение из настроек')
  state.cfg.safetyPollSeconds = 1
  assert.equal(ctx.eventFastpathSettings().safetyPollSeconds, 5, 'нижний зажим 5 с')
  state.cfg.safetyPollSeconds = 999
  assert.equal(ctx.eventFastpathSettings().safetyPollSeconds, 300, 'верхний зажим 300 с')
  state.cfg.priorityEventDriven = false
  assert.equal(ctx.eventFastpathSettings().enabled, false)
  assert.equal(ctx.unreadPollIntervalMs(), 5000, 'событийный путь выключен — прежние 5 с')
})

test('0.5.6 polling: one cycle calls every messenger exactly once and keeps priority lanes per service', async () => {
  const h = pollHarness(['mm', 'tg', 'max', 'ydx'], {
    pinned: [
      { id: 'a', serviceId: 'tg', url: 'https://fixture.invalid/tg/a' },
      { id: 'b', serviceId: 'tg', url: 'https://fixture.invalid/tg/b' },
      { id: 'c', serviceId: 'max', url: 'https://fixture.invalid/max/c' }
    ]
  })
  const seen = []
  h.ctx.pollUnreadService = async (svc, job, ids) => { seen.push([svc.id, ids === undefined ? null : Array.from(ids)]) }
  await h.ctx.pollUnread()
  assert.deepEqual(seen.map(x => x[0]).sort(), ['max', 'mm', 'tg', 'ydx'], 'каждый мессенджер опрошен ровно один раз')
  assert.deepEqual(seen.map(x => x[1]), [null, null, null, null], 'без приоритетного режима — полный список сервиса')

  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  h.state.lastMsgAt = { a: 10, b: 20, c: 5 }
  seen.length = 0
  await h.ctx.pollUnread()
  const scoped = Object.fromEntries(seen)
  assert.deepEqual(scoped.tg, ['b', 'a'], 'fast-полоса плюс slow-полоса сервиса')
  assert.deepEqual(scoped.max, ['c'])
  assert.deepEqual(scoped.mm, [])
})

test('0.5.6 polling: a blind event-fastpath service is polled in full, ignoring priority lanes', async () => {
  const h = pollHarness(['tg'], {
    pinned: [
      { id: 'a', serviceId: 'tg', url: 'https://fixture.invalid/tg/a' },
      { id: 'b', serviceId: 'tg', url: 'https://fixture.invalid/tg/b' }
    ],
    blind: () => true
  })
  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  h.state.lastMsgAt = { a: 10, b: 20 }
  let ids = 'not-called'
  h.ctx.pollUnreadService = async (svc, job, value) => { ids = value }
  await h.ctx.pollUnread()
  assert.equal(ids, undefined, 'слепой сервис читает все избранные, иначе бейдж вне TOP-N не появится')
})

for (const [service, url, pinId] of [
  ['tg', 'https://web.telegram.org/k/#-1001', 'pin-tg'],
  ['max', 'https://web.max.ru/-2002', 'pin-max'],
  ['ydx', 'https://telemost.yandex.ru/chats/3f4c', 'pin-ydx']
]) {
  test('0.5.6 polling: a new ' + service + ' row time updates lastMsgAt and re-sorts within one cycle', async () => {
    const freshAt = Date.now() - 60000
    const freshIso = new Date(freshAt).toISOString()
    const h = pollHarness([service], {
      pinned: [
        { id: 'older', serviceId: service, url: url + '?older=1', title: 'Старый' },
        { id: pinId, serviceId: service, url, title: 'Новый' }
      ]
    })
    h.state.lastMsgAt = { older: 200, [pinId]: 100 }
    h.state.rankAct = {}
    h.replies[service] = JSON.stringify({
      favs: [{ id: pinId, found: true, time: freshIso, count: 2, mentions: 1 }],
      svcTotals: { total: 2, mentions: 1 }
    })
    assert.equal(h.state.cfg.pinned[0].id, 'older')
    await h.ctx.pollUnread()
    assert.equal(h.state.lastMsgAt[pinId], freshAt, service + ': время строки записано в lastMsgAt')
    assert.deepEqual(plain(h.state.unreadTotals[pinId]), { c: 2, m: 1 }, service + ': счётчики непрочитанных обновлены')
    assert.equal(h.state.cfg.pinned[0].id, pinId, service + ': чат поднялся наверх за один цикл')
    assert.ok(h.renderChatList.calls.length >= 1, service + ': список перерисован')
    assert.ok(h.badges.some(b => b[0] === service && b[1] === 2 && b[2] === 1), service + ': бейдж вкладки обновлён')
    assert.deepEqual(plain(h.badges.at(-1)), ['combined', 2, 1], service + ': «Сборная» сложила избранное')
  })
}

test('0.5.6 polling: Mattermost API supplies last_post_at and ChannelUnread counters, D/G have no false @', async () => {
  const h = pollHarness(['mm'], {
    pinned: [
      { id: 'pA', serviceId: 'mm', url: 'https://fixture.invalid/alpha/channels/room', title: 'Канал' },
      { id: 'pB', serviceId: 'mm', url: 'https://fixture.invalid/alpha/messages/@other', title: 'Личка' }
    ]
  })
  const channels = [
    { id: 'chan', team_id: 'team', type: 'O', name: 'room', last_post_at: 1700000000000 },
    { id: 'dchan', team_id: 'team', type: 'D', name: 'self__u2', last_post_at: 1700000001000 }
  ]
  const table = {
    '/api/v4/users/me': { id: 'self' },
    '/api/v4/users/self/channels': channels,
    '/api/v4/users/self/teams': [{ id: 'team', name: 'alpha' }],
    '/api/v4/users/username/other': { username: 'other', id: 'u2' },
    '/api/v4/users/u2': { username: 'other' },
    '/api/v4/channels/chan/posts?per_page=1': { order: ['m1'], posts: { m1: { id: 'm1', message: 'привет', user_id: 'u2' } } },
    '/api/v4/channels/dchan/posts?per_page=1': { order: ['m2'], posts: { m2: { id: 'm2', message: 'личное', user_id: 'u2' } } },
    '/api/v4/users/self/channels/chan/unread': { team_id: 'team', channel_id: 'chan', msg_count: 4, mention_count: 2, msg_count_root: 1, mention_count_root: 1 },
    '/api/v4/users/self/channels/dchan/unread': { team_id: 'team', channel_id: 'dchan', msg_count: 3, mention_count: 2 },
    '/api/v4/users/me/teams/unread': [{ team_id: 'team', msg_count: 5, mention_count: 3 }]
  }
  const guest = vm.createContext({
    URL,
    location: { origin: 'https://fixture.invalid' },
    fetch: async url => {
      const data = table[url]
      if (data === undefined) throw new Error('непредусмотренный fixture-запрос: ' + url)
      return { ok: true, json: async () => data }
    }
  })
  h.view('mm').executeJavaScript = script => new vm.Script(script).runInContext(guest)
  vm.runInContext(extract('mmLastPosts'), h.ctx)
  vm.runInContext(extract('mmTabCounts'), h.ctx)
  await h.ctx.mmLastPosts(['pA', 'pB'])
  assert.equal(h.state.lastMsgAt.pA, 1700000000000, 'last_post_at канала стал временем последнего сообщения')
  assert.equal(h.state.lastMsgAt.pB, 1700000001000)
  assert.equal(h.state.mmPinCounts.pA.count, 4)
  assert.equal(h.state.mmPinCounts.pA.mentions, 2, 'канал: @-упоминания из mention_count')
  assert.equal(h.state.mmPinCounts.pB.mentions, 0, 'личный чат: mention_count не считается @')
  await h.ctx.mmTabCounts()
  assert.deepEqual(plain(h.badges.at(-1)), ['mm', 5, 3], 'два счётчика вкладки MM из API: всего и @')
  assert.deepEqual(plain(h.state.svcTabTotals.mm), { t: 5, m: 3 })
})

test('0.5.6 auth: MM login screen is recognised unless a live sidebar is present', () => {
  const ctx = vm.createContext({})
  vm.runInContext(extract('__chatHubMmAuthScreen'), ctx)
  const screen = (...selectors) => {
    const set = new Set(selectors)
    return { querySelector: selector => set.has(selector) ? {} : null }
  }
  assert.equal(ctx.__chatHubMmAuthScreen(screen('input[type="password"]')), false, 'функция читает document, а не аргумент')
  const run = (selectors) => {
    const local = vm.createContext({ document: screen(...selectors) })
    vm.runInContext(extract('__chatHubMmAuthScreen'), local)
    return local.__chatHubMmAuthScreen()
  }
  assert.equal(run(['input[type="password"]']), true)
  assert.equal(run(['#loginId']), true)
  assert.equal(run(['input[type="password"]', '#SidebarContainer']), false, 'живой сайдбар сильнее формы входа')
  assert.equal(run([]), false)
})

test('0.5.6 auth: TG, Telemost and MAX login screens are recognised by their real detectors', () => {
  const runTg = selectors => {
    const set = new Set(selectors)
    const ctx = vm.createContext({ document: { querySelector: s => set.has(s) ? {} : null } })
    vm.runInContext(extract('__chatHubTgAuthScreen'), ctx)
    return ctx.__chatHubTgAuthScreen()
  }
  assert.equal(runTg(['.auth-pages']), true)
  assert.equal(runTg(['canvas']), true)
  assert.equal(runTg(['input[type="tel"]']), true)
  assert.equal(runTg(['.auth-pages', 'a.row-clickable']), false, 'живой список чатов сильнее контейнера входа')
  assert.equal(runTg([]), false)

  const runYdx = selectors => {
    const set = new Set(selectors)
    const ctx = vm.createContext({ document: { querySelector: s => set.has(s) ? {} : null } })
    vm.runInContext(extract('__chatHubYdxAuthScreen'), ctx)
    return ctx.__chatHubYdxAuthScreen()
  }
  assert.equal(runYdx(['input[type="password"]']), true)
  assert.equal(runYdx(['#passp-field-login']), true)
  assert.equal(runYdx(['.passp-auth', '.yamb-chat-list-item']), false, 'строки списка = живой сеанс')
  assert.equal(runYdx([]), false)

  const runMax = ({ readyState = 'complete', counts = {}, text = '' }) => {
    const ctx = vm.createContext({
      document: {
        readyState,
        querySelectorAll: selector => Array.from({ length: counts[selector] || 0 }),
        body: { innerText: text }
      }
    })
    vm.runInContext(extract('__chatHubMaxSession'), ctx)
    return ctx.__chatHubMaxSession()
  }
  assert.equal(runMax({ counts: { 'input[type=tel]': 1 } }).state, 'auth')
  assert.equal(runMax({ counts: { 'aside div.item': 1 } }).state, 'ok')
  assert.equal(runMax({ readyState: 'loading', counts: { 'input[type=tel]': 1 } }).state, 'unknown')
  assert.equal(runMax({ text: 'Отсканируйте QR-код' }).state, 'auth')
})

test('0.5.6 auth: session state needs two consecutive observations, a live poll clears it', () => {
  let now = 1000000
  const state = stateFixture()
  const ctx = vm.createContext({
    state,
    Date: class extends Date { static now() { return now } },
    toast() {},
    noteServiceSession: null,
    SERVICE_SESSION_IDS: evalConst('SERVICE_SESSION_IDS'),
    SERVICE_SESSION_LOG_LIMIT: evalConst('SERVICE_SESSION_LOG_LIMIT'),
    writeThroughServiceActivity() {},
    scheduleActSave() {}
  })
  vm.runInContext(extract('noteServiceSession'), ctx)
  for (const name of ['serviceSessionLogStore', 'serviceSessionEntries', 'serviceSessionState', 'serviceSessionLastOkAt']) {
    vm.runInContext(extract(name), ctx)
  }
  vm.runInContext(extract('tgSessionInfo'), ctx)
  vm.runInContext(extract('noteTgSession'), ctx)
  const first = ctx.noteTgSession({ state: 'auth' })
  assert.equal(first.state, 'unknown', 'одиночный экран входа ещё не разлогин')
  now += 5000
  const second = ctx.noteTgSession({ state: 'auth' })
  assert.equal(second.state, 'auth')
  assert.equal(second.changed, true)
  assert.equal(second.announce, true, 'одно уведомление на переход')
  now += 5000
  const third = ctx.noteTgSession({ state: 'ok' })
  assert.equal(third.state, 'ok', 'живой список сразу снимает «сеанс завершён»')
  assert.deepEqual(plain(state.serviceSessionLog.tg.map(entry => entry.state)), ['unknown', 'auth', 'ok'],
    'журнал пишет смены: первое одиночное наблюдение — ещё unknown')
})

test('0.5.6 auth: a logged-out Telegram poll never turns into "no new messages"', async () => {
  const h = pollHarness(['tg'], {
    pinned: [{ id: 'p', serviceId: 'tg', url: 'https://web.telegram.org/k/#-1001', title: 'Чат' }],
    applyTgSession: observation => observation.state === 'auth'
      ? { state: 'auth', previous: 'unknown', changed: true, announce: false }
      : { state: 'ok', previous: 'unknown', changed: false, announce: false }
  })
  h.state.unreadTotals.p = { c: 7, m: 2 }
  h.state.unreadTotalsAt.p = 123
  h.state.lastMsgAt.p = 1700000000000
  h.state.unreadDots.p = true
  h.replies.tg = JSON.stringify({ favs: [{ id: 'p', found: true, count: 9, mentions: 9 }], auth: true })
  await h.ctx.pollUnread()
  assert.deepEqual(plain(h.state.unreadTotals.p), { c: 7, m: 2 }, 'строки экрана входа не затирают счётчики')
  assert.equal(h.state.lastMsgAt.p, 1700000000000)
  assert.equal(h.state.unreadDots.p, true)
})

test('0.5.6 auth: mm/ydx auth replies are journalled and keep the last known counters', async () => {
  for (const service of ['mm', 'ydx']) {
    const h = pollHarness([service], {
      pinned: [{ id: 'p', serviceId: service, url: 'https://fixture.invalid/chat/p', title: 'Чат' }]
    })
    h.state.unreadTotals.p = { c: 3, m: 0 }
    h.state.lastMsgAt.p = 1700000000000
    h.replies[service] = JSON.stringify({ favs: [], auth: true })
    await h.ctx.pollUnread()
    assert.deepEqual(plain(h.state.unreadTotals.p), { c: 3, m: 0 }, service + ': счётчики сохранены')
    assert.equal(h.state.lastMsgAt.p, 1700000000000, service + ': время сохранено')
    assert.equal(h.state.serviceSessionLog[service].at(-1).state, 'auth', service + ': журнал сеансов знает про вход')
  }
})

test('0.5.6 notifications: exactly one notification per unread 0→N transition, growth does not repeat it', () => {
  const state = {}
  const ctx = vm.createContext({ state, Date: class extends Date { static now() { return 1000 } } })
  vm.runInContext(extract('eventFastpathStats'), ctx)
  vm.runInContext(extract('eventFastpathNoteUnread'), ctx)
  assert.equal(ctx.eventFastpathNoteUnread('p', undefined, 0), false, 'ноль — не уведомление')
  assert.equal(ctx.eventFastpathNoteUnread('p', undefined, 2), false, 'первый замер без базы — не новый unread')
  assert.equal(ctx.eventFastpathNoteUnread('p', 0, 3), true, 'переход 0→3 уведомляет')
  assert.equal(ctx.eventFastpathNoteUnread('p', 0, 3), false, 'повтор того же непрочитанного молчит')
  assert.equal(ctx.eventFastpathNoteUnread('p', 3, 4), false, 'рост N→N+1 не уведомляет')
  assert.equal(ctx.eventFastpathNoteUnread('p', 0, 0), false, 'возврат в 0 снимает шлюз')
  assert.equal(ctx.eventFastpathNoteUnread('p', 0, 2), true, 'после возврата в 0 уведомление снова разрешено')
  // 0.6.x переименовал счётчик: доставки системных уведомлений нет, поэтому
  // notifications → unreadTransitions (P303: notificationDeliveryStatus).
  // Проверяется то же число — переходы 0→N, а не «показы».
  const stats = state.eventFastpathStats
  assert.equal('unreadTransitions' in stats ? stats.unreadTransitions : stats.notifications, 2)
})

test('0.5.6 notifications: event fastpath is TG/MAX/YDX only — Mattermost stays on API polling', () => {
  assert.deepEqual(plain(evalConst('EVENT_FASTPATH_SERVICES')), ['tg', 'max', 'ydx'])
  const targets = evalConst('EVENT_FASTPATH_TARGETS')
  for (const id of ['tg', 'max', 'ydx']) {
    assert.ok(Array.isArray(targets[id].containers) && targets[id].containers.length, id + ': контейнер списка известен')
    assert.ok(Array.isArray(targets[id].rows) && targets[id].rows.length, id + ': селекторы строк известны')
  }
  assert.equal(targets.mm, undefined, 'у Mattermost событийного наблюдателя нет — только API')
})

test('0.5.6 auth: a MAX login screen never overwrites the last known counters', async () => {
  const h = pollHarness(['max'], {
    pinned: [{ id: 'p', serviceId: 'max', url: 'https://web.max.ru/-7672', title: 'Чат' }],
    applyMaxSession: observation => observation && observation.state === 'auth'
      ? { state: 'auth', previous: 'ok', changed: true, announce: true }
      : { state: 'ok', previous: 'unknown', changed: false, announce: false }
  })
  h.state.unreadTotals.p = { c: 4, m: 1 }
  h.state.lastMsgAt.p = 1700000000000
  h.replies.max = JSON.stringify({ favs: [{ id: 'p', found: true, count: 9, mentions: 9 }], session: { state: 'auth' } })
  await h.ctx.pollUnread()
  assert.deepEqual(plain(h.state.unreadTotals.p), { c: 4, m: 1 })
  assert.equal(h.state.lastMsgAt.p, 1700000000000)
})

test('0.5.6 polling: Mattermost tab totals are throttled to one API read per 30 s and keep the old badge on failure', async () => {
  const h = pollHarness(['mm'], {})
  let fetches = 0
  let payload = [{ team_id: 'team', msg_count: 5, mention_count: 1 }]
  const guest = vm.createContext({
    URL,
    location: { origin: 'https://fixture.invalid' },
    fetch: async () => { fetches += 1; return { ok: true, json: async () => payload } }
  })
  h.view('mm').executeJavaScript = script => new vm.Script(script).runInContext(guest)
  vm.runInContext(extract('mmTabCounts'), h.ctx)
  await h.ctx.mmTabCounts()
  assert.equal(fetches, 1)
  assert.deepEqual(plain(h.badges.at(-1)), ['mm', 5, 1])
  await h.ctx.mmTabCounts()
  assert.equal(fetches, 1, 'повтор в пределах 30 с не читает API')
  h.state.mmTabCountsAt = Date.now() - 31000
  payload = null
  guest.fetch = async () => ({ ok: false, json: async () => null })
  await h.ctx.mmTabCounts()
  assert.equal(h.badges.at(-1)[0], 'mm', 'сбой API не стирает прежний бейдж')
  assert.deepEqual(plain(h.state.svcTabTotals.mm), { t: 5, m: 1 }, 'последний достоверный итог остаётся')
})
