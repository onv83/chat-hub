// P2-07: срок полного обхода двигает только ПОДТВЕРЖДЁННОЕ сканирование.
// Три уровня проверки на управляемых часах, без Electron, сети и реальных чатов:
//   1) гостевой проход (__chatHubScanRows) отдаёт didSweep/steps/reason;
//   2) экстракторы TG/MAX/YDX доводят этот исход до JSON для хоста;
//   3) хост (pollUnreadService) двигает scrollSweepAt только по didSweep:
//      событие без прокрутки и отказ по фокусу срок НЕ сдвигают.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import rendererCore from './renderer-core.cjs'
const { rendererSourceWithGuests } = rendererCore
const source = rendererSourceWithGuests()

function extractFunction(name) {
  const start = source.search(new RegExp('(?:async )?function ' + name + '\\('))
  if (start < 0) throw new Error('функция не найдена: ' + name)
  const end = source.slice(start + 1).search(/\n(?:async )?function /)
  return source.slice(start, end < 0 ? undefined : start + end + 1)
}

// Исход прохода приходит из другого realm, поэтому сверяем поля поимённо.
function assertSweep(list, expected, message) {
  assert.ok(list && list.sweep, (message || '') + ': исход прохода отсутствует')
  assert.equal(list.sweep.didSweep, expected.didSweep, (message || '') + ': didSweep')
  if (expected.steps !== undefined) assert.equal(list.sweep.steps, expected.steps, (message || '') + ': steps')
  if (expected.reason !== undefined) assert.equal(list.sweep.reason, expected.reason, (message || '') + ': reason')
}

/* ---------- 1. гостевой проход: попытка против подтверждённого сканирования ---------- */

// Управляемые часы: setTimeout двигает now ровно на запрошенную задержку.
function scanHarness({ scrollHeight = 400, clientHeight = 100, focus = () => false, afterMove = () => {} } = {}) {
  let now = 100000
  let top = 0
  const moves = []
  const scroller = {
    isConnected: true,
    clientHeight,
    scrollHeight,
    get scrollTop() { return top },
    set scrollTop(value) {
      top = Math.max(0, Math.min(value, scrollHeight - clientHeight))
      moves.push(top)
      afterMove(moves.length)
    },
    getBoundingClientRect() { return { width: 200, height: 100 } },
    dispatchEvent() {}
  }
  const ctx = vm.createContext({
    document: {
      hasFocus: () => focus(),
      querySelectorAll: selector => selector === '.synthetic-list' ? [scroller] : []
    },
    window: {},
    Event: class {},
    Date: class extends Date { static now() { return now } },
    setTimeout(fn, ms) { now += ms; setImmediate(fn); return {} },
    clearTimeout() {}
  })
  vm.runInContext(extractFunction('__chatHubScanRows'), ctx)
  // Каждая строка — текущее окно списка (виртуализация «переиспользует» строки).
  const collect = () => [{ key: 'window:' + Math.floor(top / clientHeight) }]
  return {
    moves,
    top: () => top,
    now: () => now,
    lead: ms => { now += ms },
    scan: (allowScroll, mode, steps) => ctx.__chatHubScanRows(collect, '.synthetic-list', 'synthetic',
      allowScroll, mode || 'full', steps || 0)
  }
}

test('гостевой проход: прокрутка запрещена — это не сканирование', async () => {
  const h = scanHarness()
  const out = await h.scan(false)
  assertSweep(out, { didSweep: false, steps: 0, reason: 'scroll-disabled' })
  assert.equal(h.moves.length, 0, 'список не двигали')
})

test('гостевой проход: отказ по фокусу не считается сканированием', async () => {
  const h = scanHarness({ focus: () => true })
  const out = await h.scan(true)
  assertSweep(out, { didSweep: false, steps: 0, reason: 'focus' })
  assert.equal(h.moves.length, 0)
})

test('гостевой проход: top-режим не подтверждает полный обход', async () => {
  const h = scanHarness()
  const out = await h.scan(true, 'top')
  assertSweep(out, { didSweep: false, steps: 0, reason: 'top-only' })
})

test('гостевой проход: реальный обход подтверждён и отдаёт число шагов', async () => {
  const h = scanHarness({ scrollHeight: 900 })
  const out = await h.scan(true)
  assertSweep(out, { didSweep: true })
  assert.ok(out.sweep.steps > 0, 'шаги прокрутки посчитаны: ' + out.sweep.steps)
  assert.ok(['bottom', 'step-limit', 'budget'].includes(out.sweep.reason), out.sweep.reason)
  assert.ok(h.moves.length > 0, 'прокрутка действительно была')
  assert.equal(h.top(), 0, 'позиция списка восстановлена')
})

test('гостевой проход: прерывание по фокусу не подтверждает обход', async () => {
  let focused = false
  // Пользователь забирает список уже после первого шага прокрутки.
  const h = scanHarness({ scrollHeight: 900, focus: () => focused, afterMove: n => { if (n >= 2) focused = true } })
  const out = await h.scan(true)
  assert.equal(out.sweep.didSweep, false, 'прерванный проход — не подтверждённое сканирование')
  assert.equal(out.sweep.reason, 'interrupted')
  assert.equal(out.sweep.steps, 1, 'учтён ровно один прочитанный шаг')
})

test('гостевой проход: троттлинг 10 с не считается сканированием', async () => {
  const h = scanHarness({ scrollHeight: 900 })
  const first = await h.scan(true)
  assertSweep(first, { didSweep: true })
  const second = await h.scan(true) // те же часы: прошло меньше 10 с
  assertSweep(second, { didSweep: false, steps: 0, reason: 'throttled' })
})

/* ---------- 2. экстракторы доводят исход прохода до хоста ---------- */

function extractorSandbox() {
  const ctx = vm.createContext({
    document: { querySelectorAll: () => [], querySelector: () => null, body: { innerText: '' }, hasFocus: () => false },
    window: {},
    location: { href: 'https://web.telegram.org/k/', pathname: '/k/' },
    URL,
    Date,
    setTimeout,
    clearTimeout,
    getComputedStyle: () => ({ backgroundColor: 'rgb(1,1,1)' }),
    Event: class {},
    AbortController,
    __chatHubGrabAvatar: async () => null,
    __chatHubBoundedAvatar: async () => null,
    formatMaxPreview: value => value
  })
  for (const name of ['__chatHubScanRows', '__chatHubTgUnread', '__chatHubMaxUnread', '__chatHubYdxUnread']) {
    vm.runInContext(extractFunction(name), ctx)
  }
  return ctx
}

for (const [service, name] of [['tg', '__chatHubTgUnread'], ['max', '__chatHubMaxUnread'], ['ydx', '__chatHubYdxUnread']]) {
  test(`${service}: ответ экстрактора содержит исход прохода`, async () => {
    const ctx = extractorSandbox()
    const reply = JSON.parse(await ctx[name]([], true))
    assert.ok(reply.sweep, 'sweep в JSON ответа')
    assert.equal(reply.sweep.didSweep, false)
    assert.equal(reply.sweep.reason, 'scroll-disabled', 'без watch-строк прокрутка не запрашивается')
  })
}

/* ---------- 3. хост: срок обхода двигает только подтверждённое сканирование ---------- */

function pollHarness() {
  let now = 100000
  const scripts = []
  let reply = { favs: [] }
  const state = {
    cfg: { services: [{ id: 'tg' }], pinned: [] },
    svcViews: {}, pinViews: {},
    pinAvatars: {}, unreadTotals: {}, unreadTotalsAt: {}, unreadBaseC: {}, unreadBaseM: {},
    prevUnread: {}, rankAct: {}, lastMsgAt: {}, lastMsgText: {}, lastMsgPreview: {}, liveAct: {},
    tgPeerOf: {}, svcTabTotals: {}, scrollSweepAt: {}
  }
  const view = {
    isConnected: true,
    async executeJavaScript(program) {
      scripts.push(program)
      new vm.Script(program) // сериализованная гостевая программа должна компилироваться
      return JSON.stringify(reply)
    }
  }
  state.svcViews.tg = view
  const noop = () => {}
  const sandbox = {
    console, JSON, Math, Number, String, Object, Array, RegExp, Map, Set, state,
    Date: class extends Date { static now() { return now } },
    document: { querySelector: () => null },
    // Гостевой экстрактор-заглушка: интересен только запрошенный allowScroll,
    // ответ на него подставляется извне (reply).
    UNREAD_EXTRACTORS: { tg: function syntheticExtract() {} },
    favoritesOf: (id, ids) => state.cfg.pinned.filter(p => p.serviceId === id && (ids === undefined || ids.includes(p.id))),
    svcViewFor: id => state.svcViews[id],
    unreadGuestCall: (cand, key, operation) => Promise.resolve().then(operation),
    unreadViewState: () => ({ epoch: 0, pending: new Map() }),
    tabBadgeTotal: () => null,
    updateBadge: noop, updateBadge2: noop, setRowBadge: noop,
    mergeActivePinViewMetadata: noop, mergeMaxChatTail: noop, maxStallNoteScan: noop,
    probeActivePinView: async () => null,
    applyTgSession: () => null, applyMaxSession: () => null,
    // Хост-функции, которые попадают в текст гостевой программы через .toString().
    __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null,
    __chatHubGrabAvatar: function () {}, formatMaxPreview: value => value
  }
  const ctx = vm.createContext(sandbox)
  vm.runInContext(extractFunction('pollUnreadService'), ctx)
  const job = () => ({ slowIds: [], check() {}, supersede() {}, wait: operation => Promise.resolve().then(operation) })
  // Запрошен ли прокрутке доступ: хвост гостевой программы — «,<allowScroll>)».
  const requestedScroll = () => {
    const program = scripts[scripts.length - 1] || ''
    assert.match(program, /,(?:true|false)\);\s*\}\)\(\)\s*$/, 'allowScroll читается из гостевого вызова')
    return /,true\);\s*\}\)\(\)\s*$/.test(program)
  }
  return {
    state, scripts,
    setReply: value => { reply = value },
    now: () => now,
    advance: ms => { now += ms },
    scan: options => ctx.pollUnreadService({ id: 'tg' }, job(), undefined, options),
    requestedScroll
  }
}

const confirmed = { favs: [], sweep: { didSweep: true, steps: 12, reason: 'step-limit' } }
const focusDenied = { favs: [], sweep: { didSweep: false, steps: 0, reason: 'focus' } }

test('хост: событие непосредственно перед плановым обходом не сдвигает срок', async () => {
  const h = pollHarness()
  const planned = h.now() - 59000 // плановый полный обход — через секунду
  h.state.scrollSweepAt.tg = planned
  // Худший случай: гость отчитался бы о полном проходе, но событию прокрутка запрещена.
  h.setReply(confirmed)
  await h.scan({ noScroll: true, eventFastpath: true, source: 'event' })
  assert.equal(h.requestedScroll(), false, 'событию прокрутка запрещена')
  assert.equal(h.state.scrollSweepAt.tg, planned, 'срок следующего полного обхода не сдвинут')
})

test('хост: отказ из-за фокуса не считается сканированием', async () => {
  const h = pollHarness()
  const lastSweep = h.now() - 120000 // плановый обход давно должный
  h.state.scrollSweepAt.tg = lastSweep
  h.setReply(focusDenied)
  await h.scan()
  assert.equal(h.requestedScroll(), true, 'прокрутка запрошена')
  assert.equal(h.state.scrollSweepAt.tg, lastSweep, 'отказ гостя срок не двигает')
})

test('хост: ответ без исхода прохода не подтверждает обход', async () => {
  const h = pollHarness()
  const lastSweep = h.now() - 120000
  h.state.scrollSweepAt.tg = lastSweep
  h.setReply({ favs: [] })
  await h.scan()
  assert.equal(h.state.scrollSweepAt.tg, lastSweep, 'без didSweep срок не двигается')
})

test('хост: реальный проход обновляет срок', async () => {
  const h = pollHarness()
  const lastSweep = h.now() - 120000
  h.state.scrollSweepAt.tg = lastSweep
  h.setReply(confirmed)
  await h.scan()
  assert.equal(h.state.scrollSweepAt.tg, h.now(), 'подтверждённый обход ставит новый срок')
  h.advance(30000)
  h.setReply(focusDenied)
  await h.scan()
  assert.equal(h.state.scrollSweepAt.tg, h.now() - 30000, 'последующий отказ срок не переписывает')
})
