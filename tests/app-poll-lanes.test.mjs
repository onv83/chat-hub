// Полосы опроса, каденция, страховочный интервал и таймеры.
//
// Пользовательский контракт:
//   TOP-N избранных опрашивается быстрым циклом (5 с), хвост доходит
//   порциями не реже 300 с; при подтверждённом событийном покрытии
//   страховка идёт реже (safetyPollSeconds, 30 с по умолчанию), а
//   «слепой»/«частичный» наблюдатель немедленно возвращает 5 с.
//   Один физический опрос на сервис, один таймер расписания, без утечек.
//
// Синтетика: управляемые часы, без Electron, сети и реальных данных.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sandbox, makeClock } from './app-poll-support.mjs'

const EVENT_CONSTS = {
  EVENT_FASTPATH_SERVICES: ['tg', 'max', 'ydx'],
  UNREAD_POLL_BASE_MS: 5000,
  EVENT_FASTPATH_DEFAULTS: Object.freeze({ debounceMs: 250, safetyPollSeconds: 30, idleMs: 30000, retryMs: 3000 })
}

function laneContext(extra = {}, clock = makeClock(100000)) {
  const ctx = sandbox([
    'priorityPins', 'slowBatch', 'runUnreadJob', 'unreadViewState', 'unreadGuestCall',
    'pollUnread',
    'eventFastpathSettings', 'eventFastpathStats', 'eventFastpathEntries',
    'eventFastpathEntry', 'eventFastpathArmed', 'eventFastpathBlindService',
    'eventFastpathTrackWatchedRows', 'eventFastpathPinKeys', 'eventFastpathTitleKey',
    'eventFastpathExpectedPins', 'eventFastpathPartialService', 'eventFastpathWatch',
    'eventFastpathPinsFor', 'eventFastpathCoverage', 'unreadPollIntervalMs', 'eventFastpathDisarm',
    'eventFastpathScheduleArm', 'eventFastpathRearm', 'eventFastpathNoteUnread'
  ], {
    Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    maxStallReloadSettings: () => ({ scans: 3 }),
    eventFastpathReschedule: () => {},
    recoverPriorityGuest: () => false,
    refreshSelectedUnread: async () => {},
    refreshUnreadPresentation: () => {},
    ...EVENT_CONSTS,
    ...extra
  })
  return { ctx, clock }
}

function baseState(pins = [], services = ['tg', 'max', 'ydx']) {
  return {
    cfg: { services: services.map(id => ({ id })), pinned: pins, priorityPollingCount: 2 },
    lastMsgAt: {}, rankAct: {}, svcViews: {}, eventFastpath: {}
  }
}

function armAll(state, watched = { tg: 5, max: 5, ydx: 5 }) {
  // 0.6.1: «взведён» ≠ «покрыт». Наблюдатель обязан недавно ответить
  // (lastOkAt в пределах двух idle-периодов), а ydx — отдать хотя бы одну
  // пачку событий. Фикстура даёт здоровый наблюдатель на момент часов 100000,
  // иначе coverage/интервал справедливо падают в 5 с.
  state.unreadCounterTrustedAt = { tg: 100000, max: 100000, ydx: 100000 }
  for (const id of ['tg', 'max', 'ydx']) {
    const view = { isConnected: true }
    state.svcViews[id] = view
    state.eventFastpath[id] = {
      serviceId: id, view, active: true, armed: true, watchedRows: watched[id],
      lastOkAt: 100000, events: 1
    }
  }
}

/* ================= приоритетные полосы ================= */

test('LANE-01 priorityPins: глобальный порядок по lastMsgAt, затем priority/rank/порядок', () => {
  const state = baseState([
    { id: 'a', serviceId: 'mm' }, { id: 'b', serviceId: 'tg', priority: true },
    { id: 'c', serviceId: 'max' }, { id: 'd', serviceId: 'tg' }
  ])
  state.lastMsgAt = { a: 10, b: 10, c: 20, d: 10 }
  state.rankAct = { a: 2, b: 1, c: 0, d: 1 }
  const { ctx } = laneContext({ state })
  const lanes = ctx.priorityPins(100)
  assert.deepEqual(Array.from(lanes.fast), ['c', 'b'])
  assert.deepEqual(Array.from(lanes.slow), ['d', 'a'])
})

test('LANE-02 priorityPins: нулевые, неизвестные и нечисловые метки остаются в slow', () => {
  const state = baseState([
    { id: 'known', serviceId: 'tg' }, { id: 'unknown', serviceId: 'max' },
    { id: 'zero', serviceId: 'ydx' }, { id: 'negative', serviceId: 'tg' },
    { id: 'infinite', serviceId: 'max' }
  ])
  state.cfg.priorityPollingCount = 50
  state.lastMsgAt = { known: 100, zero: 0, negative: -5, infinite: Infinity }
  const { ctx } = laneContext({ state })
  const lanes = ctx.priorityPins(100)
  assert.deepEqual(Array.from(lanes.fast), ['known'])
  assert.deepEqual(Array.from(lanes.slow), ['unknown', 'zero', 'negative', 'infinite'])
})

test('LANE-03 priorityPins: count зажимается 1..500, нецелое — прежние 50', () => {
  const pins = Array.from({ length: 60 }, (_, i) => ({ id: 'p' + i, serviceId: 'tg' }))
  const state = baseState(pins)
  state.lastMsgAt = Object.fromEntries(pins.map((p, i) => [p.id, 1000 + i]))
  const { ctx } = laneContext({ state })
  state.cfg.priorityPollingCount = 0
  assert.equal(ctx.priorityPins(2000).fast.length, 1)
  state.cfg.priorityPollingCount = 999
  assert.equal(ctx.priorityPins(2000).fast.length, 60) // пинов всего 60, но клампится до 500
  state.cfg.priorityPollingCount = 2.5
  assert.equal(ctx.priorityPins(2000).fast.length, 50)
  state.cfg.priorityPollingCount = '7'
  assert.equal(ctx.priorityPins(2000).fast.length, 50)
})

test('LANE-04 slowBatch: порция ceil(n/12) под SLA 60 с, без повторов; окно повтора 300 с', () => {
  // Срез 0.6.1: SLA хвоста 60 с (было ~5 минут). TG/MAX/YDX идут циклом 5 с,
  // поэтому порция = ceil(n / ceil(60000/5000)) = ceil(121/12) = 11.
  const pins = Array.from({ length: 121 }, (_, i) => ({ id: 'p' + i, serviceId: 'tg' }))
  const state = baseState(pins)
  const { ctx, clock } = laneContext({ state })
  const slow = pins.map(p => p.id)
  const first = Array.from(ctx.slowBatch('tg', slow, clock.now))
  assert.equal(first.length, 11)
  for (const id of first) state.prioritySlowAttempt.tg.set(id, clock.now)
  const second = Array.from(ctx.slowBatch('tg', slow, clock.now))
  assert.equal(second.length, 11)
  assert.equal(second.some(id => first.includes(id)), false)
  for (const id of second) state.prioritySlowAttempt.tg.set(id, clock.now)
  const third = Array.from(ctx.slowBatch('tg', slow, clock.now))
  assert.equal(third.length, 11)
  assert.equal(third.some(id => first.includes(id) || second.includes(id)), false)

  // Окно повтора — ровно 300 с; проверяем на коротком списке (size = 1),
  // иначе более давние неопросмотренные пины законно идут первыми.
  const shortPins = [{ id: 'q0', serviceId: 'tg' }, { id: 'q1', serviceId: 'tg' }, { id: 'q2', serviceId: 'tg' }]
  const shortState = baseState(shortPins)
  shortState.prioritySlowAttempt = { tg: new Map([['q0', 0], ['q1', 0], ['q2', 0]]) }
  const shortCtx = laneContext({ state: shortState }).ctx
  assert.deepEqual(Array.from(shortCtx.slowBatch('tg', ['q0', 'q1', 'q2'], 299999)), [])
  assert.deepEqual(Array.from(shortCtx.slowBatch('tg', ['q0', 'q1', 'q2'], 300000)), ['q0'])
})

test('LANE-05 slowBatch: сначала ни разу не опрошенные, затем самые давние; чужой сервис не трогается', () => {
  const pins = Array.from({ length: 61 }, (_, i) => ({ id: 'p' + i, serviceId: 'tg' }))
  pins.push({ id: 'other', serviceId: 'max' })
  const state = baseState(pins)
  state.prioritySlowAttempt = { tg: new Map(Array.from({ length: 60 }, (_, i) => ['p' + i, i * 10])) }
  const { ctx } = laneContext({ state })
  const batch = Array.from(ctx.slowBatch('tg', [...pins.map(p => p.id)], 300000))
  assert.deepEqual(batch, ['p60', 'p0'])
})

/* ================= настройки и покрытие событий ================= */

test('LANE-06 eventFastpathSettings: defaults, зажимы 100..2000 / 5..300, выключение только false', () => {
  const state = { cfg: {}, svcViews: {}, eventFastpath: {} }
  const { ctx } = laneContext({ state })
  assert.deepEqual({ ...ctx.eventFastpathSettings() }, { enabled: true, debounceMs: 250, safetyPollSeconds: 30, maxStallReloadScans: 3 })
  state.cfg = { priorityEventDriven: false, priorityEventDebounceMs: 5000, safetyPollSeconds: 1 }
  assert.deepEqual({ ...ctx.eventFastpathSettings() }, { enabled: false, debounceMs: 2000, safetyPollSeconds: 5, maxStallReloadScans: 3 })
  state.cfg = { priorityEventDriven: 0, priorityEventDebounceMs: 50, safetyPollSeconds: 9999 }
  assert.equal(ctx.eventFastpathSettings().enabled, true, 'только явный false выключает путь')
  assert.equal(ctx.eventFastpathSettings().debounceMs, 100)
  assert.equal(ctx.eventFastpathSettings().safetyPollSeconds, 300)
})

test('LANE-07 coverage: active только когда все сервисы с избранным взведены и не слепые/частичные', () => {
  const pins = [
    { id: 't1', serviceId: 'tg', url: 'https://web.telegram.org/k/#-100', title: 'T' },
    { id: 'm1', serviceId: 'max', title: 'M' },
    { id: 'm2', serviceId: 'max', title: 'M2' },
    { id: 'y1', serviceId: 'ydx', title: 'Y' }
  ]
  const state = baseState(pins)
  armAll(state)
  const { ctx } = laneContext({ state })
  assert.equal(ctx.eventFastpathCoverage().active, true)
  assert.deepEqual(Array.from(ctx.eventFastpathCoverage().armed), ['tg', 'max', 'ydx'])
  state.eventFastpath.ydx.watchedRows = 0
  assert.deepEqual(Array.from(ctx.eventFastpathCoverage().blind), ['ydx'])
  assert.equal(ctx.eventFastpathCoverage().active, false)
  state.eventFastpath.ydx.watchedRows = 1
  state.eventFastpath.max.watchedRows = 1 // expected max = 2, half = 1 → не partial, но active требует watched>0
  assert.deepEqual(Array.from(ctx.eventFastpathCoverage().partial), [])
  state.eventFastpath.max.watchedRows = 0
  assert.equal(ctx.eventFastpathCoverage().active, false)
})

test('LANE-08 coverage: частичный сервис — меньше половины ожидаемых пинов; ровно половина — покрыт', () => {
  const pins = Array.from({ length: 5 }, (_, i) => ({ id: 't' + i, serviceId: 'tg', title: 'T' + i, url: 'https://web.telegram.org/k/#-' + (100 + i) }))
  const state = baseState(pins, ['tg'])
  armAll(state, { tg: 2 })
  const { ctx } = laneContext({ state })
  assert.equal(ctx.eventFastpathExpectedPins('tg'), 5)
  assert.equal(ctx.eventFastpathPartialService('tg'), true, '2 < ceil(5/2)=3')
  state.eventFastpath.tg.watchedRows = 3
  assert.equal(ctx.eventFastpathPartialService('tg'), false)
  state.eventFastpath.tg.watchedRows = 0
  assert.equal(ctx.eventFastpathBlindService('tg'), true)
  assert.equal(ctx.eventFastpathPartialService('tg'), false)
})

test('LANE-09 expectedPins/watch: дубли названий не наблюдаются и не входят в знаменатель', () => {
  const pins = [
    { id: 'tg-num', serviceId: 'tg', url: 'https://web.telegram.org/k/#-100', title: 'Numeric' },
    { id: 'tg-user', serviceId: 'tg', url: 'https://web.telegram.org/k/#@alice', title: 'Alice' },
    { id: 'tg-dup1', serviceId: 'tg', url: 'https://web.telegram.org/k/#@dup', title: 'Same Name' },
    { id: 'tg-dup2', serviceId: 'tg', url: 'https://web.telegram.org/k/#@dup2', title: 'Same Name' },
    { id: 'max1', serviceId: 'max', title: 'MAX one' },
    { id: 'ydx1', serviceId: 'ydx', title: 'YDX one' },
    { id: 'ydx2', serviceId: 'ydx', title: 'YDX duplicate' },
    { id: 'ydx3', serviceId: 'ydx', title: 'YDX duplicate' }
  ]
  const state = baseState(pins)
  state.tgPeerOf = { 'tg-num': '777' }
  armAll(state, { tg: 1 })
  const { ctx } = laneContext({ state })
  const tgWatch = ctx.eventFastpathWatch('tg')
  assert.equal(ctx.eventFastpathExpectedPins('tg'), 2, 'numeric + unique username; дубли username без наблюдаемого href не входят')
  // B-29: TG-пины с дублирующимся названием и username-ссылкой не входят в
  // знаменатель — в watch.titles их нет, а href '#@name' в строках webk не
  // встречается. Раньше они навсегда оставляли сервис «частичным».
  state.eventFastpath.tg.watchedRows = 1
  assert.equal(ctx.eventFastpathPartialService('tg'), false, '1 watched из 2 ожидаемых — покрыт')
  assert.equal(tgWatch.titles.includes('Same Name'), false, 'дубль названия не будит чужой пин')
  assert.ok(tgWatch.hrefs.includes('#@alice'))
  assert.equal(ctx.eventFastpathExpectedPins('max'), 1)
  assert.equal(ctx.eventFastpathExpectedPins('ydx'), 1, 'дубли YDX исключены из знаменателя')
  const ydxWatch = ctx.eventFastpathWatch('ydx')
  assert.deepEqual(Array.from(ydxWatch.titles), ['YDX one'])
})

test('LANE-09b MAX с дублем названий не входит в покрытие: события не выбирают ни один пин', () => {
  const pins = [
    { id: 'm1', serviceId: 'max', title: 'Same' },
    { id: 'm2', serviceId: 'max', title: 'Same' }
  ]
  const state = baseState(pins, ['max'])
  armAll(state, { max: 2 })
  const { ctx } = laneContext({ state })
  // B-29: знаменатель, watch и выбор пинов используют одно множество
  // однозначных алиасов. Дубль не наблюдаем и покрытием не считаем.
  assert.equal(ctx.eventFastpathExpectedPins('max'), 0)
  assert.deepEqual(Array.from(ctx.eventFastpathWatch('max').titles), [])
  assert.equal(ctx.eventFastpathCoverage().active, false)
  assert.deepEqual(Array.from(ctx.eventFastpathCoverage().partial), ['max'])
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('max', [{ title: 'Same' }, { title: 'Same' }])), [])
})

test('LANE-20 pollUnread: каждый сервис получает свой fast/slow набор; слепой — все пины', async () => {
  const pins = [
    { id: 'mm1', serviceId: 'mm', url: 'https://fixture.invalid/a/channels/b' },
    { id: 'tg1', serviceId: 'tg', url: 'https://fixture.invalid/#-1' },
    { id: 'tg2', serviceId: 'tg', url: 'https://fixture.invalid/#-2' },
    { id: 'max1', serviceId: 'max', url: 'https://fixture.invalid/-3' },
    { id: 'ydx1', serviceId: 'ydx', url: 'https://fixture.invalid/4' }
  ]
  const state = baseState(pins, ['mm', 'tg', 'max', 'ydx'])
  state.cfg.priorityPollingEnabled = true
  state.cfg.priorityPollingCount = 4
  state.lastMsgAt = { mm1: 10, tg1: 20, tg2: 5, max1: 30, ydx1: 40 }
  for (const id of ['mm', 'tg', 'max', 'ydx']) state.svcViews[id] = { isConnected: true }
  const calls = []
  const { ctx, clock } = laneContext({
    state,
    pollUnreadService: async (svc, job, ids) => { calls.push([svc.id, ids === undefined ? null : Array.from(ids)]) },
    eventFastpathBlindService: id => id === 'max'
  })
  await ctx.pollUnread()
  assert.equal(clock.timers.size, 0, 'после цикла не остаётся таймеров дедлайнов')
  const byService = Object.fromEntries(calls)
  assert.deepEqual(byService.mm, ['mm1'])
  assert.deepEqual(byService.tg, ['tg1', 'tg2'])
  assert.equal(byService.max, null, 'слепой сервис читает все свои пины')
  assert.deepEqual(byService.ydx, ['ydx1'])
})

test('LANE-10 trackWatchedRows: сигнал пересчёта только на переходе 0↔>0', () => {
  const state = { cfg: {}, svcViews: {}, eventFastpath: {} }
  const { ctx } = laneContext({ state })
  const entry = { watchedRows: 0 }
  assert.equal(ctx.eventFastpathTrackWatchedRows(entry, { rows: 3 }), true)
  assert.equal(entry.watchedRows, 3)
  assert.equal(ctx.eventFastpathTrackWatchedRows(entry, { rows: 3 }), false)
  assert.equal(ctx.eventFastpathTrackWatchedRows(entry, { rows: 0 }), true)
  assert.equal(entry.watchedRows, 0)
  assert.equal(ctx.eventFastpathTrackWatchedRows(entry, {}), false)
  assert.equal(ctx.eventFastpathTrackWatchedRows(entry, { rows: 'x' }), false)
  assert.equal(ctx.eventFastpathTrackWatchedRows(null, { rows: 1 }), false)
})

/* ================= интервал и расписание ================= */

function intervalState() {
  const pins = [
    { id: 't1', serviceId: 'tg', url: 'https://web.telegram.org/k/#-100', title: 'T' },
    { id: 'm1', serviceId: 'max', title: 'M' },
    { id: 'y1', serviceId: 'ydx', title: 'Y' }
  ]
  const state = baseState(pins)
  armAll(state)
  return state
}

test('LANE-11 unreadPollIntervalMs: 5 с без покрытия, 30 с с покрытием, safetyPollSeconds настраивается', () => {
  const state = intervalState()
  const { ctx } = laneContext({ state })
  assert.equal(ctx.unreadPollIntervalMs(), 30000)
  state.cfg.safetyPollSeconds = 45
  assert.equal(ctx.unreadPollIntervalMs(), 45000)
  state.cfg.priorityEventDriven = false
  assert.equal(ctx.unreadPollIntervalMs(), 5000)
  delete state.cfg.priorityEventDriven
  state.cfg.safetyPollSeconds = 30
  assert.equal(ctx.unreadPollIntervalMs(), 30000)
  state.eventFastpath.max.watchedRows = 0
  assert.equal(ctx.unreadPollIntervalMs(), 5000, 'слепой сервис — прежние 5 с')
  state.eventFastpath.max.watchedRows = 5
  state.eventFastpath.ydx.watchedRows = 0
  assert.equal(ctx.unreadPollIntervalMs(), 5000)
  state.eventFastpath.ydx.watchedRows = 1
  state.eventFastpath.tg.watchedRows = 0
  assert.equal(ctx.unreadPollIntervalMs(), 5000)
  state.eventFastpath.tg.watchedRows = 1
  assert.equal(ctx.unreadPollIntervalMs(), 30000)
})

test('LANE-12 unreadPollIntervalMs: сервис без избранного не ускоряет покрытые; MM — свой 15 с', () => {
  const state = intervalState()
  state.cfg.services.push({ id: 'mm' })
  const { ctx } = laneContext({ state })
  // P2-06: интервал считается ПО СЕРВИСУ, общий минимум — самый короткий.
  // MM не входит в событийные сервисы и живёт на UNREAD_POLL_MM_MS (15 с),
  // поэтому минимум плана 15 с, а не 30 с покрытых TG/MAX/YDX.
  assert.equal(ctx.unreadPollIntervalMs(), 15000, 'MM не входит в событийные сервисы')
  state.cfg.pinned = state.cfg.pinned.filter(p => p.serviceId !== 'tg' && p.serviceId !== 'max' && p.serviceId !== 'ydx')
  assert.equal(ctx.unreadPollIntervalMs(), 15000, 'у MM без избранного остаётся собственный интервал 15 с')
})

test('LANE-12b P2-06: покрытие TG/MAX/YDX не задаёт общий интервал для MM API-опроса', () => {
  const state = intervalState()
  state.cfg.services.push({ id: 'mm' })
  state.cfg.pinned.push({ id: 'mm1', serviceId: 'mm', url: 'https://fixture.invalid/a/channels/b' })
  const { ctx } = laneContext({ state })
  // 0.6.1 (P2-06): раньше unreadPollIntervalMs был один глобальный, и при
  // активном событийном покрытии MM тоже опрашивался раз в 30 с. Теперь у MM
  // свой интервал 15 с, а минимум плана = 15000 (MM), не 30000 покрытых.
  assert.equal(ctx.unreadPollIntervalMs(), 15000)
  assert.equal(ctx.eventFastpathCoverage().active, true)
})

test('LANE-13 scheduleUnreadPolling: ровно один таймер, опрос и перепланирование после завершения', async () => {
  const clock = makeClock(100000)
  const state = { cfg: { services: [{ id: 'mm' }], pinned: [] }, unreadPollTimer: null }
  let polls = 0
  let arms = 0
  const ctx = sandbox(['scheduleUnreadPolling', 'unreadPollIntervalMs'], {
    state, Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    pollUnread: async () => {
      polls++
      // Реальный pollUnread отмечает время опроса сервиса; без этого
      // per-service планировщик P2-06 видит mm «ни разу не опрошенным» и
      // ставит нулевой таймер.
      state.unreadPollLastAt = { mm: clock.now }
    },
    eventFastpathEnsureArmed: () => { arms++ },
    EVENT_FASTPATH_SERVICES: ['tg', 'max', 'ydx'], UNREAD_POLL_BASE_MS: 5000,
    EVENT_FASTPATH_DEFAULTS: { safetyPollSeconds: 30 },
    eventFastpathSettings: () => ({ enabled: true }),
    eventFastpathCoverage: () => ({ active: false })
  })
  ctx.scheduleUnreadPolling()
  assert.equal(clock.timers.size, 1)
  ctx.scheduleUnreadPolling(1000)
  assert.equal(clock.timers.size, 1, 'повторный вызов не копит таймеры')
  await clock.tick(999)
  assert.equal(polls, 0)
  await clock.tick(1)
  assert.equal(polls, 1)
  assert.equal(arms, 1)
  assert.equal(clock.timers.size, 1, 'после опроса расписание снова одно')
  // P2-06: MM опрашивается своим интервалом 15 с, а не общим 5 с.
  await clock.tick(14999)
  assert.equal(polls, 1)
  await clock.tick(1)
  assert.equal(polls, 2)
})

test('LANE-14 eventFastpathNoteUnread: ровно один переход 0→N, возврат в 0 снова разрешает', () => {
  const state = { eventFastpathStats: { startedAt: 100, unreadTransitions: 0 } }
  const { ctx } = laneContext({ state })
  assert.equal(ctx.eventFastpathNoteUnread('p', 0, 3), true)
  assert.equal(ctx.eventFastpathNoteUnread('p', 0, 3), false, 'повторное наблюдение не дублирует')
  assert.equal(ctx.eventFastpathNoteUnread('p', 3, 4), false, 'рост N→N+1 не уведомляет')
  assert.equal(ctx.eventFastpathNoteUnread('p', undefined, 1), false, 'неизвестный предыдущий итог не уведомляет')
  assert.equal(ctx.eventFastpathNoteUnread('p', 4, 0), false)
  assert.equal(ctx.eventFastpathNoteUnread('p', 0, 1), true, 'после прочтения 0 снова разрешает')
  // 0.6.1: счётчик называется unreadTransitions — это переходы 0→N для
  // интерфейса, а не подтверждённые показы системных уведомлений.
  assert.equal(ctx.eventFastpathStats().unreadTransitions, 2)
})

/* ================= уборка таймеров ================= */

test('LANE-15 eventFastpathDisarm: снимает entry и retry/sweep-таймеры, планировщик пересчитывается', () => {
  const clock = makeClock()
  const state = { cfg: {}, svcViews: {}, eventFastpath: {}, eventFastpathRetry: {}, eventFastpathSweepRetry: {} }
  state.eventFastpath.tg = { serviceId: 'tg', view: {}, active: true, armed: true }
  state.eventFastpathRetry.tg = clock.setTimeout(() => { throw new Error('retry must be cleared') }, 3000)
  state.eventFastpathSweepRetry.tg = clock.setTimeout(() => { throw new Error('sweep retry must be cleared') }, 700)
  let reschedules = 0
  const { ctx } = laneContext({ state, eventFastpathReschedule: () => { reschedules++ } }, clock)
  assert.equal(ctx.eventFastpathDisarm('tg'), true)
  assert.equal(state.eventFastpath.tg, undefined)
  assert.equal(state.eventFastpathRetry.tg, undefined)
  assert.equal(state.eventFastpathSweepRetry.tg, undefined)
  assert.equal(clock.timers.size, 0)
  assert.equal(reschedules, 1)
  assert.equal(ctx.eventFastpathDisarm('tg'), false)
})

test('LANE-16 eventFastpathDisarm снимает отложенный arm-таймер', async () => {
  const clock = makeClock()
  const state = { cfg: {}, svcViews: {}, eventFastpath: {}, eventFastpathArmTimers: {} }
  let rearmed = 0
  const { ctx } = laneContext({ state, eventFastpathArm: () => { rearmed++; return Promise.resolve() } }, clock)
  ctx.eventFastpathScheduleArm('tg', 150)
  assert.equal(clock.timers.size, 1)
  ctx.eventFastpathDisarm('tg')
  assert.equal(clock.timers.size, 0, 'arm-таймер снят вместе с retry/sweep')
  await clock.tick(150)
  assert.equal(rearmed, 0, 'уничтоженная вьюха не переармируется')
})

test('LANE-16b отложенный arm проверяет актуальность вьюхи', async () => {
  const clock = makeClock()
  const view = { isConnected: true }
  const state = { cfg: {}, svcViews: { tg: view }, eventFastpath: {}, eventFastpathArmTimers: {} }
  let rearmed = 0
  const { ctx } = laneContext({ state, eventFastpathArm: () => { rearmed++; return Promise.resolve() } }, clock)
  ctx.eventFastpathScheduleArm('tg', 150)
  state.svcViews.tg = { isConnected: true }
  await clock.tick(150)
  assert.equal(rearmed, 0, 'вьюха заменена — старый таймер не армирует новую')

  const current = state.svcViews.tg
  ctx.eventFastpathScheduleArm('tg', 150)
  current.isConnected = false
  await clock.tick(150)
  assert.equal(rearmed, 0, 'вьюха уничтожена — arm не выполняется')
})

test('LANE-17 runUnreadJob: single-flight по ключу, дедлайн освобождает job и таймер', async () => {
  const clock = makeClock(100000)
  const state = {
    cfg: { services: [{ id: 'max' }], pinned: [{ id: 'p', serviceId: 'max', url: 'https://fixture.invalid/-1', title: 'P' }] },
    svcViews: { max: { isConnected: true, addEventListener() {} } }, unreadJobs: new Map(), unreadRevisions: {}
  }
  let workStarted = 0
  const { ctx } = laneContext({ state }, clock)
  let release
  const held = new Promise(resolve => { release = resolve })
  const first = ctx.runUnreadJob('poll:max', 'max', async () => { workStarted++; await held }, 4500)
  const second = ctx.runUnreadJob('poll:max', 'max', async () => { workStarted++ }, 4500)
  assert.equal(first, second, 'тот же ключ возвращает тот же promise')
  await clock.settle()
  assert.equal(workStarted, 1)
  await clock.tick(4500)
  await first
  assert.equal(state.unreadJobs.size, 0)
  assert.equal(clock.timers.size, 0)
  release()
})

test('LANE-18 unreadGuestCall: при priority любые два ключа на одной вьюхе не идут параллельно; stale epoch отбрасывается', async () => {
  const clock = makeClock()
  const state = { cfg: { priorityPollingEnabled: true }, svcViews: {} }
  const view = { isConnected: true, addEventListener() {}, executeJavaScript: async () => 1 }
  state.svcViews.max = view
  const { ctx } = laneContext({ state }, clock)
  let release
  const held = new Promise(resolve => { release = resolve })
  const first = ctx.unreadGuestCall(view, 'a', () => held)
  await clock.settle()
  await assert.rejects(ctx.unreadGuestCall(view, 'b', async () => 2), /still busy/)
  release()
  assert.equal(await first, undefined)
  // Смена эпохи (навигация) отбрасывает уже начатый ответ.
  const stale = ctx.unreadGuestCall(view, 'c', async () => 7)
  ctx.unreadViewState(view).epoch++
  await assert.rejects(stale, /Stale unread guest/)
})
