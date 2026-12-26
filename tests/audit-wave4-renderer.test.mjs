// Волна 4 аудита 26.12: D-06…D-09.
// D-06 TG fastpath: verified account-scoped peer вместо title/legacy tgPeerOf.
// D-07 Telemost fastpath: chatId из URL и React-пропсов строки.
// D-08 TG legacy: восстановленный peer не теряется при переименовании,
//          пин мигрирует на canonical numeric URL; новых title-угадываний нет.
// D-09 rankAct входит в снимок активности и восстанавливается после рестарта.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sandbox, makeClock } from './app-poll-support.mjs'

const plain = value => JSON.parse(JSON.stringify(value))

/* ================= D-06 ================= */

test('D-06 TG fastpath: verified account-scoped peer вместо title и legacy tgPeerOf', () => {
  const state = {
    cfg: { pinned: [
      { id: 'u', serviceId: 'tg', url: 'https://web.telegram.org/k/#@alice', title: 'Alice' },
      { id: 'd1', serviceId: 'tg', url: 'https://web.telegram.org/k/#@dup1', title: 'Same' },
      { id: 'd2', serviceId: 'tg', url: 'https://web.telegram.org/k/#@dup2', title: 'Same' }
    ] },
    tgPeerOf: { u: '999', d1: '888' },
    tgIdentityKeys: { u: '7:alice:123' }
  }
  const ctx = sandbox(['eventFastpathWatch', 'eventFastpathExpectedPins', 'eventFastpathPinsFor'], { state })
  const watch = ctx.eventFastpathWatch('tg')
  assert.ok(watch.pids.includes('123'), 'verified peer — pid watch key')
  assert.equal(watch.pids.includes('999'), false, 'legacy tgPeerOf не watch key')
  assert.equal(watch.titles.includes('Alice'), false, 'после verified identity title не fallback')
  assert.equal(ctx.eventFastpathExpectedPins('tg'), 1, 'дубли без verified peer не входят в знаменатель')
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('tg', [{ pid: '123', href: '#123', title: 'Alice' }])), ['u'])
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('tg', [{ pid: '999', href: '#999', title: 'Alice' }])), [],
    'чужой pid не будит пин даже при совпадении title')
})

/* ================= D-07 ================= */

const YDX_ID_1 = '0/11/aaaaaaaa-1111-4111-8111-111111111111'
const YDX_ID_2 = 'bbbbbbbb-2222-4222-8222-222222222222_cccccccc-3333-4333-8333-333333333333'

test('D-07 Telemost fastpath: watch и выбор пинов строятся по chatId из URL', () => {
  const state = {
    cfg: { pinned: [
      { id: 'y1', serviceId: 'ydx', url: 'https://telemost.yandex.ru/chats/' + encodeURIComponent(YDX_ID_1), title: 'Dup' },
      { id: 'y2', serviceId: 'ydx', url: 'https://telemost.yandex.ru/chats/' + encodeURIComponent(YDX_ID_2), title: 'Dup' }
    ] }
  }
  const ctx = sandbox([
    'telemostChatIdFromUrl', 'eventFastpathWatch', 'eventFastpathExpectedPins', 'eventFastpathPinsFor'
  ], { state })
  assert.equal(ctx.telemostChatIdFromUrl(state.cfg.pinned[0].url), YDX_ID_1)
  assert.equal(ctx.telemostChatIdFromUrl(state.cfg.pinned[1].url), YDX_ID_2)
  const watch = ctx.eventFastpathWatch('ydx')
  assert.deepEqual(Array.from(watch.chatIds).sort(), [YDX_ID_1, YDX_ID_2].sort())
  assert.deepEqual(Array.from(watch.titles), [], 'дубли title не нужны при chatId')
  assert.equal(ctx.eventFastpathExpectedPins('ydx'), 2)
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('ydx', [
    { chatId: YDX_ID_1, title: 'Dup' },
    { chatId: YDX_ID_2, title: 'Dup' }
  ])).sort(), ['y1', 'y2'])
  assert.deepEqual(Array.from(ctx.eventFastpathPinsFor('ydx', [{ chatId: 'other', title: 'Dup' }])), [],
    'у пина с chatId title-fallback запрещён')
})

function ydxGuestHarness() {
  const clock = makeClock(100000)
  const title = { textContent: 'Dup' }
  const row = {
    nodeType: 1,
    isConnected: true,
    getAttribute() { return '' },
    querySelector(selector) { return selector === '.yamb-chat-list-item__name' ? title : null },
    closest(selector) { return selector === '.yamb-chat-list-item' ? row : null }
  }
  const fiber = {
    stateNode: row,
    memoizedProps: {},
    alternate: null,
    return: {
      type: function ListItem() {},
      memoizedProps: { chatId: YDX_ID_1 },
      return: { type: 'div', memoizedProps: {}, return: null }
    }
  }
  row.__reactFiber$test = fiber
  const container = {
    isConnected: true,
    scrollHeight: 500,
    clientHeight: 100,
    querySelectorAll(selector) { return selector === '.yamb-chat-list-item' ? [row] : [] },
    querySelector(selector) { return selector === '.yamb-chat-list-item' ? row : null }
  }
  const doc = {
    body: {}, documentElement: {},
    querySelectorAll(selector) { return selector === '.ui-scroller' ? [container] : [] },
    querySelector() { return null }
  }
  const instances = []
  class FakeObserver {
    constructor(callback) { this.callback = callback; instances.push(this) }
    observe() {}
    disconnect() {}
  }
  const ctx = sandbox(['__chatHubFastpathWait'], {
    window: {}, document: doc, MutationObserver: FakeObserver,
    Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout
  })
  const config = (extra = {}) => ({
    serviceId: 'ydx',
    containers: ['.ui-scroller'],
    rows: ['.yamb-chat-list-item'],
    rowProbe: '.yamb-chat-list-item',
    titleSelectors: ['.yamb-chat-list-item__name'],
    signature: [['.yamb-chat-list-item__name']],
    watch: { pids: [], hrefs: [], titles: [], chatIds: [YDX_ID_1] },
    debounceMs: 250,
    idleMs: 30000,
    ...extra
  })
  return { ctx, clock, config, row, title, instances }
}

test('D-07 Telemost guest: chatId из React-пропсов — watch-ключ и ключ события', async () => {
  const h = ydxGuestHarness()
  const installed = await h.ctx.__chatHubFastpathWait(h.config({ installOnly: true }))
  assert.deepEqual(plain(installed), { ok: true, installed: true, rows: 1 })
  const pending = h.ctx.__chatHubFastpathWait(h.config())
  h.title.textContent = 'Dup changed'
  h.instances[0].callback([{ target: h.row, addedNodes: [] }])
  await h.clock.tick(250)
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.keys.length, 1)
  assert.equal(result.keys[0].chatId, YDX_ID_1)
  assert.equal(result.rows, 1)
})

/* ================= D-08 ================= */

test('D-08 legacy TG: переименование не сбрасывает peer, пин мигрирует на canonical URL', () => {
  const pin = { id: 'p', serviceId: 'tg', url: 'https://web.telegram.org/k/', title: 'Старое имя' }
  const state = {
    cfg: { pinned: [pin] },
    tgPeerOf: { p: '-5' },
    tgIdentityKeys: {}
  }
  let saves = 0
  const ctx = sandbox(['applyTgPeerCacheObservation', 'tgPidSafe', 'tgLegacyPin', 'migrateLegacyTgPeer'], {
    state,
    saveConfig: () => { saves += 1; return Promise.resolve() }
  })
  assert.equal(ctx.tgPidSafe(pin, '-5', 'Новое имя'), false, 'title больше не доказательство peer')
  const outcome = ctx.applyTgPeerCacheObservation(pin, { pid: '-5', exact: true, pidStale: true, rowTitle: 'Новое имя' })
  assert.equal(outcome, 'migrated')
  assert.equal(state.tgPeerOf.p, '-5', 'восстановленный peer сохранён')
  assert.equal(pin.url, 'https://web.telegram.org/k/#-5')
  assert.equal(pin.key, 'tg|https://web.telegram.org/k/#-5')
  assert.equal(saves, 1)
})

test('D-08 legacy TG: новый peer по title не кэшируется и не мигрирует', () => {
  const pin = { id: 'p2', serviceId: 'tg', url: 'https://web.telegram.org/k/', title: 'Чат' }
  const state = { cfg: { pinned: [pin] }, tgPeerOf: {}, tgIdentityKeys: {} }
  const ctx = sandbox(['applyTgPeerCacheObservation'], { state, saveConfig: () => Promise.resolve() })
  const outcome = ctx.applyTgPeerCacheObservation(pin, { pid: '-6', exact: true, pidStale: false, rowTitle: 'Чат' })
  assert.equal(outcome, 'ignored')
  assert.equal(state.tgPeerOf.p2, undefined)
  assert.equal(pin.url, 'https://web.telegram.org/k/')
})

/* ================= D-09 ================= */

function activityState() {
  const state = {
    cfg: {
      pinned: [{ id: 'p1' }, { id: 'p2' }],
      activity: { rankAct: { p1: 2, p2: 5, removed: 9 } },
      actReset1: true, actReset2: true, actReset3: true,
      actReset4: true, actReset5: true, actReset6: true
    }
  }
  for (const key of [
    'lastMsgAt', 'lastMsgDayOnly', 'lastMsgSource', 'lastMsgText', 'lastMsgPreview',
    'msgAuth', 'liveAct', 'rankAct', 'tgPeerOf', 'tgIdentityKeys', 'maxRemoteTitle',
    'maxRemoteTitlePath', 'prevUnread', 'unreadBaseC', 'unreadBaseM', 'unreadTotals',
    'unreadTotalsAt', 'unreadDots', 'svcTabTotals', 'pinAvatars', 'mmPinCounts',
    '__prevLastMsgAt', 'serviceSessionLog', 'serviceTimeFallbackLog'
  ]) state[key] = {}
  return state
}

test('D-09 rankAct входит в activitySnapshot и восстанавливается только для живых пинов', () => {
  const state = activityState()
  const ctx = sandbox(['activitySnapshot', 'ensureKeys'], { state })
  ctx.ensureKeys(state.cfg)
  assert.equal(state.rankAct.p1, 2)
  assert.equal(state.rankAct.p2, 5)
  assert.equal(state.rankAct.removed, undefined, 'удалённая запись не воскресает')
  const snapshot = ctx.activitySnapshot()
  assert.deepEqual({ ...snapshot.rankAct }, { p1: 2, p2: 5 })
})