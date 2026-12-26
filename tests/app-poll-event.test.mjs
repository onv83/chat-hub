// Событийный быстрый путь: MutationObserver в гостевой странице, дебаунс,
// сопоставление изменившихся строк с избранным, батч-экстрактор без прокрутки,
// повтор при занятом госте и экспоненциальный отказ наблюдателя.
//
// Синтетика: управляемые часы, fake DOM/MutationObserver, без Electron/сети.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sandbox, makeClock } from './app-poll-support.mjs'

const plain = value => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

const TARGETS = {
  tg: {
    containers: ['.chatlist-parts'], rows: ['a.row-clickable[href^="#"]'],
    rowProbe: 'a.row-clickable[href^="#"]', titleSelectors: ['.peer-title'], signature: [['.peer-title']]
  }
}

/* ================= гостевой наблюдатель ================= */

function guestHarness({ rows = [], containerFound = true, observerThrows = false, target = TARGETS.tg } = {}) {
  const clock = makeClock(100000)
  const title = { textContent: target === TARGETS.tg ? 'Room A' : 'YDX room' }
  const row = {
    nodeType: 1, isConnected: true, pid: '555',
    getAttribute(name) { return name === 'data-peer-id' ? this.pid : name === 'href' ? '#' + this.pid : '' },
    querySelector(selector) { return selector === target.titleSelectors[0] ? title : null },
    closest(selector) { return String(selector) === String(target.rows[0]) ? this : null }
  }
  rows = rows.length ? rows : [row]
  const container = {
    isConnected: true, scrollHeight: 500, clientHeight: 100,
    querySelectorAll(selector) { return String(selector) === String(target.rows[0]) ? rows : [] },
    querySelector(selector) { return String(selector) === String(target.rowProbe) ? rows[0] : null }
  }
  const doc = {
    body: {}, documentElement: {},
    querySelectorAll(selector) { return containerFound && selector === target.containers[0] ? [container] : [] },
    querySelector() { return null }
  }
  const instances = []
  class FakeObserver {
    constructor(callback) { if (observerThrows) throw new Error('observer unavailable'); this.callback = callback; instances.push(this) }
    observe() {}
    disconnect() {}
  }
  const ctx = sandbox(['__chatHubFastpathWait'], {
    window: {}, document: doc, MutationObserver: FakeObserver,
    Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout
  })
  const config = (extra = {}) => ({
    serviceId: 'tg', containers: target.containers, rows: target.rows,
    rowProbe: target.rowProbe, titleSelectors: target.titleSelectors,
    signature: target.signature, watch: { pids: ['555'], hrefs: ['#555'], titles: [] },
    debounceMs: 250, idleMs: 30000, ...extra
  })
  return { ctx, clock, config, row, title, rows, instances }
}

test('EVT-01 гость: installOnly отдаёт число watched-строк; нет контейнера — NO_CONTAINER', async () => {
  const h = guestHarness()
  const installed = await h.ctx.__chatHubFastpathWait(h.config({ installOnly: true }))
  assert.deepEqual(plain(installed), { ok: true, installed: true, rows: 1 })
  assert.equal(h.instances.length, 1)

  const missing = guestHarness({ containerFound: false })
  const failed = await missing.ctx.__chatHubFastpathWait(missing.config({ installOnly: true }))
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'NO_CONTAINER')
  assert.equal(failed.rows, 0)
})

test('EVT-02 гость: исключение MutationObserver — честный OBSERVE_FAILED', async () => {
  const h = guestHarness({ observerThrows: true })
  const result = await h.ctx.__chatHubFastpathWait(h.config({ installOnly: true }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'OBSERVE_FAILED')
  assert.equal(result.rows, 0)
  assert.equal(result.message, 'observer unavailable')
})

test('EVT-03 дебаунс: пять мутаций одной строки дают один батч и один ключ', async () => {
  const h = guestHarness()
  await h.ctx.__chatHubFastpathWait(h.config({ installOnly: true }))
  const pending = h.ctx.__chatHubFastpathWait(h.config())
  const observer = h.instances[0]
  h.title.textContent = 'Room A updated'
  for (let i = 0; i < 5; i++) observer.callback([{ target: h.row, addedNodes: [] }])
  await h.clock.tick(249)
  assert.equal((await Promise.race([pending, Promise.resolve('waiting')])), 'waiting', 'до дебаунса не отдаёт')
  await h.clock.tick(1)
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.keys.length, 1)
  assert.equal(result.keys[0].pid, '555')
  assert.equal(result.rows, 1)
  assert.equal(h.clock.timers.size, 0)
})

test('EVT-04 чужая строка не будит шелл; ожидание завершается idle', async () => {
  const h = guestHarness()
  await h.ctx.__chatHubFastpathWait(h.config({ installOnly: true }))
  const pending = h.ctx.__chatHubFastpathWait(h.config())
  h.row.pid = '999'
  h.instances[0].callback([{ target: h.row, addedNodes: [] }])
  await h.clock.tick(29999)
  assert.equal((await Promise.race([pending, Promise.resolve('waiting')])), 'waiting')
  await h.clock.tick(1)
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.idle, true)
  assert.equal(result.keys, undefined)
})

test('EVT-05 строка выпала из DOM — rows=0 (сервис «слеп»), а не «покрыт»', async () => {
  const h = guestHarness()
  await h.ctx.__chatHubFastpathWait(h.config({ installOnly: true }))
  const foreign = { ...h.row, pid: '999' }
  h.rows.length = 0
  h.rows.push(foreign)
  const result = await h.ctx.__chatHubFastpathWait(h.config({ installOnly: true }))
  assert.equal(result.ok, true)
  assert.equal(result.rows, 0)
})

/* ================= строка → пин ================= */

function pinCtx(state) {
  return sandbox(['eventFastpathPinsFor', 'eventFastpathPinKeys'], {
    state,
    eventFastpathTitleKey: title => String(title || '').trim().toLowerCase()
  })
}

test('EVT-06 TG: pid, href, verified peer и уникальное название; дубли названий не выбирают чужой пин', () => {
  const state = {
    cfg: { pinned: [
      { id: 't1', serviceId: 'tg', url: 'https://web.telegram.org/k/#-100', title: 'Numeric' },
      { id: 't2', serviceId: 'tg', url: 'https://web.telegram.org/k/#@alice', title: 'Alice' },
      { id: 't3', serviceId: 'tg', url: 'https://web.telegram.org/k/#@bob', title: 'Bob' },
      { id: 't4', serviceId: 'tg', url: 'https://web.telegram.org/k/#@carol', title: 'Same' },
      { id: 't5', serviceId: 'tg', url: 'https://web.telegram.org/k/#@dave', title: 'Same' },
      { id: 't6', serviceId: 'tg', url: 'https://web.telegram.org/k/#@cached', title: 'Cached' }
    ] },
    // D-06: verified account-scoped peer важнее legacy-кэша. Отравленный
    // tgPeerOf не должен становиться watch-ключом username-пина.
    tgPeerOf: { t6: '999' },
    tgIdentityKeys: { t6: '1:cached:777' }
  }
  const ctx = pinCtx(state)
  const rows = [
    { pid: '-100', href: '#-100', title: 'Numeric' },
    { pid: '9', href: '#@alice', title: 'Alice' },
    { pid: '3', href: '#3', title: 'Bob' },
    { pid: '2', href: '#2', title: 'Same' },
    { pid: '777', href: '#777', title: 'Cached' }
  ]
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('tg', rows)).sort(), ['t1', 't2', 't3', 't6'])
  // Числовой пин не матчится по названию, если pid в строке другой.
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('tg', [{ pid: '5', href: '#5', title: 'Numeric' }])), [])
  // Legacy-кэш без verified identity не является pid-ключом: только title.
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('tg', [{ pid: '999', href: '#999', title: 'Cached' }])), [])
})

test('EVT-07 MAX: уникальное название и remoteTitle; дубли пинов/строк не выбирают никого', () => {
  const state = {
    cfg: { pinned: [
      { id: 'm1', serviceId: 'max', title: 'One', url: 'https://web.max.ru/-1' },
      { id: 'm2', serviceId: 'max', title: 'Same', url: 'https://web.max.ru/-2' },
      { id: 'm3', serviceId: 'max', title: 'Same', url: 'https://web.max.ru/-3' },
      { id: 'm4', serviceId: 'max', title: 'Local', url: 'https://web.max.ru/-4' },
      { id: 'm5', serviceId: 'max', title: 'Twin', url: 'https://web.max.ru/-5' },
      { id: 'm6', serviceId: 'max', title: 'Twin', url: 'https://web.max.ru/-6' }
    ] },
    maxRemoteTitle: { m4: 'Remote', m5: 'Remote C', m6: 'Remote D' },
    maxRemoteTitlePath: { m4: '/-4', m5: '/-5', m6: '/-6' }
  }
  const ctx = pinCtx(state)
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('max', [
    { title: 'One' }, { title: 'Remote' }, { title: 'Same' }, { title: 'Same' },
    { title: 'Remote C' }, { title: 'Remote D' }
  ])).sort(), ['m1', 'm4', 'm5', 'm6'])
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('max', [{ title: 'Local' }, { title: 'Local' }])), [], 'дубль строки Local неоднозначен')
})

test('EVT-07b MAX: общий набор алиасов local+remote исключает коллизии между пинами', () => {
  const state = {
    cfg: { pinned: [
      { id: 'a', serviceId: 'max', title: 'Local A', url: 'https://web.max.ru/-1' },
      { id: 'b', serviceId: 'max', title: 'Remote A', url: 'https://web.max.ru/-2' }
    ] },
    maxRemoteTitle: { a: 'Remote A' },
    maxRemoteTitlePath: { a: '/-1' }
  }
  const ctx = pinCtx(state)
  // remoteTitle пина a совпадает с локальным title пина b: алиас неоднозначен.
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('max', [{ title: 'Remote A' }])), [])
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('max', [{ title: 'Local A' }])), ['a'])
  // Уникальные алиасы работают в обе стороны.
  state.cfg.pinned[1].title = 'Local B'
  state.maxRemoteTitle.b = 'Remote B'
  state.maxRemoteTitlePath.b = '/-2'
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('max', [
    { title: 'Remote A' }, { title: 'Remote B' }
  ])).sort(), ['a', 'b'])
  // Оба алиаса одного пина в пачке — неоднозначность, пин не выбираем.
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('max', [
    { title: 'Remote A' }, { title: 'Local B' }, { title: 'Remote B' }
  ])), ['a'])
})

test('EVT-08 YDX: только уникальное название, дубли не выбирают', () => {
  const state = {
    cfg: { pinned: [
      { id: 'y1', serviceId: 'ydx', title: 'Alpha' },
      { id: 'y2', serviceId: 'ydx', title: 'Dup' },
      { id: 'y3', serviceId: 'ydx', title: 'Dup' }
    ] }
  }
  const ctx = pinCtx(state)
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('ydx', [{ title: 'Alpha' }, { title: 'Dup' }])), ['y1'])
})

/* ================= батч-экстрактор ================= */

function sweepHarness(rows = []) {
  const clock = makeClock()
  const pin = { id: 'p1', serviceId: 'max', title: 'One' }
  const state = {
    cfg: { services: [{ id: 'max' }], pinned: [pin] },
    svcViews: { max: { isConnected: true, executeJavaScript: async () => '{}' } },
    unreadViews: new WeakMap(), eventFastpathSweepRetry: {}, maxRemoteTitle: {}
  }
  const calls = []
  let refreshes = 0
  const ctx = sandbox(['eventFastpathSweep', 'eventFastpathPinsFor', 'eventFastpathGuestBusy', 'eventFastpathStats'], {
    state, Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    eventFastpathTitleKey: title => String(title || '').trim().toLowerCase(),
    unreadViewState: () => ({ epoch: 0, pending: new Map() }),
    runUnreadJob: (key, serviceId, work) => Promise.resolve().then(() => work({ slowIds: [], check() {}, wait: op => Promise.resolve().then(op) })),
    pollUnreadService: async (svc, job, ids, options) => { calls.push({ ids: Array.from(ids), options }) },
    refreshUnreadPresentation: () => { refreshes++ }
  })
  return { ctx, state, clock, calls, refreshes: () => refreshes, pin }
}

test('EVT-09 событие выбирает пины и вызывает ОДИН экстрактор без прокрутки, затем refresh', async () => {
  const h = sweepHarness()
  const swept = await h.ctx.eventFastpathSweep('max', [{ title: 'One' }])
  assert.deepEqual(Array.from(swept), ['p1'])
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls[0].ids, ['p1'])
  assert.deepEqual(plain(h.calls[0].options), { noScroll: true, eventFastpath: true, source: 'event' })
  assert.equal(h.refreshes(), 1)
})

test('EVT-10 MAX: дублирующееся название строки отбрасывается до выбора пина', async () => {
  const h = sweepHarness()
  const swept = await h.ctx.eventFastpathSweep('max', [{ title: 'One' }, { title: 'One' }], ['One'])
  assert.deepEqual(Array.from(swept), [])
  assert.equal(h.calls.length, 0)
})

test('EVT-11 занятой гость: ровно один отложенный повтор через 700 мс, затем опрос', async () => {
  const h = sweepHarness()
  const view = h.state.svcViews.max
  h.state.unreadViews = new WeakMap([[view, { pending: new Map([['extract', {}]]) }]])
  assert.deepEqual(Array.from(await h.ctx.eventFastpathSweep('max', [{ title: 'One' }])), [])
  assert.equal(h.clock.timers.size, 1)
  assert.equal(h.calls.length, 0)
  // Второе событие, пока повтор уже запланирован, не копит таймеры.
  await h.ctx.eventFastpathSweep('max', [{ title: 'One' }])
  assert.equal(h.clock.timers.size, 1)
  h.state.unreadViews.get(view).pending.clear()
  await h.clock.tick(700)
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls[0].ids, ['p1'])
})

test('EVT-11b B-23: sweep при single-flight переносится, а не теряется', async () => {
  const h = sweepHarness()
  h.ctx.pollUnreadService = async () => false
  const swept = await h.ctx.eventFastpathSweep('max', [{ title: 'One' }])
  assert.deepEqual(Array.from(swept), [])
  assert.equal(h.clock.timers.size, 1, 'запланирован повтор')
  h.ctx.pollUnreadService = async (svc, job, ids, options) => { h.calls.push({ ids: Array.from(ids), options }) }
  await h.clock.tick(700)
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls[0].ids, ['p1'])
})

test('EVT-12 eventFastpathUnavailable: пауза 3→6 с, затем успешный arm сбрасывает серию', async () => {
  const clock = makeClock()
  const state = { svcViews: { max: { isConnected: true } }, eventFastpathFailures: {}, eventFastpathRetry: {} }
  const arms = []
  const ctx = sandbox(['eventFastpathUnavailable', 'eventFastpathStats'], {
    state, Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    eventFastpathReschedule: () => {},
    eventFastpathArm: async serviceId => { arms.push(serviceId) },
    maxStallNoteScan: () => {},
    EVENT_FASTPATH_DEFAULTS: { retryMs: 3000 }
  })
  ctx.eventFastpathUnavailable('max', 'NO_CONTAINER')
  assert.equal(state.eventFastpathFailures.max, 1)
  assert.equal(clock.timers.size, 1)
  await clock.tick(2999)
  assert.equal(arms.length, 0)
  await clock.tick(1)
  assert.deepEqual(arms, ['max'])
  ctx.eventFastpathUnavailable('max', 'NO_CONTAINER')
  await clock.tick(5999)
  assert.deepEqual(arms, ['max'], 'вторая пауза — 6 с')
  await clock.tick(1)
  assert.deepEqual(arms, ['max', 'max'])
})

test('EVT-14 гость YDX: установка по названию и событие по изменению строки', async () => {
  const target = {
    containers: ['.ui-scroller.ui-virtual-list__scroller'],
    rows: ['.yamb-chat-list-item'], rowProbe: '.yamb-chat-list-item',
    titleSelectors: ['.ui-text'], signature: [['.ui-text']]
  }
  const h = guestHarness({ target })
  const config = extra => h.config({
    serviceId: 'ydx', watch: { pids: [], hrefs: [], titles: ['YDX room'] }, ...extra
  })
  const installed = await h.ctx.__chatHubFastpathWait(config({ installOnly: true }))
  assert.equal(installed.ok, true)
  assert.equal(installed.rows, 1, 'ydx-строка в DOM считается watched')
  const pending = h.ctx.__chatHubFastpathWait(config())
  h.row.pid = '556'
  h.instances[0].callback([{ target: h.row, addedNodes: [] }])
  await h.clock.tick(250)
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.keys.length, 1)
  assert.equal(result.keys[0].title, 'YDX room')
  assert.equal(result.rows, 1)
})

test('EVT-13 eventFastpathAttach: один наблюдатель на вьюху, повторная привязка не плодит таймеры', async () => {
  const clock = makeClock()
  const listeners = new Map()
  const view = {
    isConnected: true,
    addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn) }
  }
  const state = { cfg: { pinned: [{ id: 'p1', serviceId: 'tg', title: 'One', url: 'https://web.telegram.org/k/#-1' }] }, eventFastpathArmTimers: {}, svcViews: { tg: view } }
  const rearmed = []
  const ctx = sandbox(['eventFastpathAttach', 'eventFastpathScheduleArm', 'eventFastpathDisarm'], {
    state, Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    EVENT_FASTPATH_TARGETS: TARGETS,
    eventFastpathRearm: async serviceId => { rearmed.push(serviceId) },
    eventFastpathDisarm: () => {}
  })
  // eventFastpathAttach ссылается на EVENT_FASTPATH_TARGETS; заменим disarm на реальный
  assert.equal(ctx.eventFastpathAttach('tg', view), true)
  assert.equal(ctx.eventFastpathAttach('tg', view), true, 'повторная привязка — no-op')
  assert.equal([...listeners.values()].reduce((sum, arr) => sum + arr.length, 0), 4)
  assert.equal(clock.timers.size, 1, 'один отложенный arm, не два')
  await clock.tick(0)
  assert.deepEqual(rearmed, ['tg'])
})
