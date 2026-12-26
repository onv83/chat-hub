import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import rendererCore from './renderer-core.cjs'
import { element } from './synthetic-dom.mjs'
const { loadRendererCore, rendererSourceWithGuests } = rendererCore
const source = rendererSourceWithGuests()
function extract(name) {
  const start = source.search(new RegExp('(?:async )?function ' + name + '\\('))
  if (start < 0) return ''
  const end = source.slice(start + 1).search(/\n(?:async )?function /)
  return source.slice(start, end < 0 ? undefined : start + 1 + end)
}
test('priority polling ranks globally by confirmed activity with stable tie breakers', () => {
  const state = { cfg: { priorityPollingCount: 2, pinned: [
    { id: 'a', serviceId: 'mm' }, { id: 'b', serviceId: 'tg', priority: true },
    { id: 'c', serviceId: 'max' }, { id: 'unknown', serviceId: 'mm', priority: true }
  ] }, lastMsgAt: { a: 10, b: 10, c: 20 }, rankAct: {} }
  const ctx = vm.createContext({ state })
  vm.runInContext(extract('priorityPins'), ctx)
  assert.deepEqual(Array.from(ctx.priorityPins(100).fast), ['c', 'b'])
  assert.deepEqual(Array.from(ctx.priorityPins(100).slow), ['a', 'unknown'])
})
test('priority unknown and invalid timestamps remain slow even when global fast capacity is unused', () => {
  const state = { cfg: { priorityPollingCount: 50, pinned: [
    { id: 'known', serviceId: 'mm' }, { id: 'unknown', serviceId: 'tg' },
    { id: 'zero', serviceId: 'max' }, { id: 'invalid', serviceId: 'ydx' }
  ] }, lastMsgAt: { known: 100, zero: 0, invalid: Infinity }, rankAct: {} }
  const ctx = vm.createContext({ state })
  vm.runInContext(extract('priorityPins'), ctx)
  assert.deepEqual(Array.from(ctx.priorityPins(100).fast), ['known'])
  assert.deepEqual(Array.from(ctx.priorityPins(100).slow), ['unknown', 'zero', 'invalid'])
})
test('priority ranking promotes and demotes when confirmed activity changes', () => {
  const state = { cfg: { priorityPollingCount: 1, pinned: [{ id: 'a' }, { id: 'b' }] }, lastMsgAt: { a: 10, b: 5 }, rankAct: {} }
  const ctx = vm.createContext({ state })
  vm.runInContext(extract('priorityPins'), ctx)
  assert.deepEqual(Array.from(ctx.priorityPins(100).fast), ['a'])
  state.lastMsgAt.b = 11
  assert.deepEqual(Array.from(ctx.priorityPins(100).fast), ['b'])
  state.lastMsgAt.a = 12
  assert.deepEqual(Array.from(ctx.priorityPins(100).fast), ['a'])
})
test('priority slow batch schedules each pin within sixty ticks and waits until due', () => {
  const state = { cfg: { pinned: Array.from({ length: 121 }, (_, i) => ({ id: String(i), serviceId: 'tg' })) } }
  const ctx = vm.createContext({ state })
  vm.runInContext(extract('slowBatch'), ctx)
  const seen = new Set()
  for (let tick = 0; tick < 60; tick++) {
    for (const id of ctx.slowBatch('tg', state.cfg.pinned.map(p => p.id), tick * 5000)) {
      assert.equal(seen.has(id), false)
      seen.add(id)
      state.prioritySlowAttempt.tg.set(id, tick * 5000)
    }
  }
  assert.equal(seen.size, 121)
})
test('ADR pin-view must single-flight different keys', async () => {
  const h = harness(['max']); h.state.cfg.priorityPollingEnabled = true
  const pin = h.view('pin'); h.state.pinViews.p = pin
  const held = deferred(); let second = 0
  const first = h.ctx.unreadGuestCall(pin, 'a', () => held.promise); first.catch(() => {})
  await flush()
  await assert.rejects(h.ctx.unreadGuestCall(pin, 'b', () => { second++; return 1 }))
  assert.equal(second, 0); held.resolve(); await first
})

test('ADR loading event alone does not release physical operation', async () => {
  const h = harness(['max']); h.state.cfg.priorityPollingEnabled = true
  const view = h.state.svcViews.max; const held = deferred(); let second = 0
  const first = h.ctx.unreadGuestCall(view, 'a', () => held.promise); first.catch(() => {})
  await flush(); view.emit('did-start-loading')
  await assert.rejects(h.ctx.unreadGuestCall(view, 'b', () => { second++; return 1 }))
  assert.equal(second, 0); held.resolve(); await first.catch(() => {})
})

test('ADR MM unknown visibility must never reload', async () => {
  const h = harness(['mm']); h.state.cfg.priorityPollingEnabled = true
  const view = h.state.svcViews.mm
  h.ctx.unreadGuestCall(view, 'mm:posts', () => new Promise(() => {})); await h.tick(61000)
  assert.equal(h.ctx.recoverStaleMmGuest(view, 'mm:posts'), false)
  assert.equal(h.reloads.mm, undefined)
})

const flush = async () => { for (let i = 0; i < 35; i++) await Promise.resolve() }
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b }); return { promise, resolve, reject } }
function harness(ids = ['mm', 'max']) {
  let now = 100000, sequence = 0
  const timers = new Map(), badges = [], calls = {}, replies = {}, reloads = {}
  const state = { cfg: { services: ids.map(id => ({ id })), pinned: ids.map(id => ({ id, serviceId: id, url: 'https://fixture.invalid/channels/room' })) }, svcViews: {}, pinViews: {} }
  for (const key of ['pinAvatars','unreadTotals','unreadTotalsAt','unreadBaseC','unreadBaseM','prevUnread','rankAct','lastMsgAt','lastMsgText','lastMsgPreview','liveAct','tgPeerOf']) state[key] = {}
  const view = id => {
    const events = new Map()
    return { isConnected: true, addEventListener(n, fn) { events.set(n, fn) }, emit(n) { events.get(n)?.() }, reload() { reloads[id] = (reloads[id] || 0) + 1; events.get('did-start-loading')?.() }, executeJavaScript(js) {
      new vm.Script(js) // always compile the real serialized production script
      calls[id] = (calls[id] || 0) + 1
      return replies[id]()
    } }
  }
  for (const id of ids) { state.svcViews[id] = view(id); replies[id] = () => Promise.resolve(result(id, 2)) }
  const ctx = vm.createContext({ state, URL, Date: class extends Date { static now() { return now } }, console,
    setTimeout(fn, delay) { const id = ++sequence; timers.set(id, { fn, at: now + delay }); return id }, clearTimeout(id) { timers.delete(id) },
    favoritesOf: (id, ids) => state.cfg.pinned.filter(p => p.serviceId === id && (ids === undefined || ids.includes(p.id))), svcViewFor: id => state.svcViews[id],
    document: { querySelector() { return null } }, updateBadge2: (...args) => badges.push(args), updateBadge: (...args) => badges.push(args),
    sortFavoritesByActivity() {}, scheduleActSave() {}, mmTabCounts: async () => {}, mmLastPosts: async () => {},
    mergeActivePinViewMetadata() {},
    __chatHubGrabAvatar: function () {}, formatMaxPreview: function () {}, tgSearchResolve: async () => null,
    UNREAD_EXTRACTORS: Object.fromEntries(ids.map(id => [id, function () {}])) })
  // Проверка partition — реальный renderer-core/webview-lifecycle.js;
  // извлечённая ниже обёртка guestSessionMatches вызывает его глобально.
  loadRendererCore(ctx, ['webview-lifecycle.js'])
  for (const name of ['__chatHubScanRows','__chatHubBoundedAvatar','tabBadgeTotal','runUnreadJob','unreadViewState','unreadGuestCall','recoverStaleMmGuest','priorityPins','slowBatch','recoverPriorityGuest','pollUnread','pollUnreadService','refreshUnreadPresentation','refreshSelectedUnread','queueSelectedUnread','unreadDeltaFor','shouldBumpLiveAct','shouldMergeDomTime','mmTabCounts','mmLastPosts','fmtChatWhen','mergeLastMessageTime','restorePreviewAuthor','configuredServiceOf','serviceOriginOf','isUrlOnServiceOrigin','guestDocumentUrl','guestDocumentKind','guestSessionMatches','guestDocumentState','guestDocumentUnchanged','guestDocumentUrlKey','guestDocumentUrlMatchesPin','tgChatHash','trackGuestDocumentGeneration','guestLoginHost','probeGuestLoginState','maxPathnameOf','maxRemoteTitleFor','maxEffectiveName']) {
    if (name.startsWith('mm')) continue
    vm.runInContext(extract(name), ctx)
  }
  return { ctx, state, calls, replies, reloads, badges, timers, view, loadMM() { for (const n of ['mmTabCounts','mmLastPosts']) vm.runInContext(extract(n), ctx) }, async tick(ms) {
    now += ms
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn() }
    await flush()
  } }
}
test('virtual partial service totals never replace a cached service badge with favourite subtotals', async () => {
  const h = harness(['max'])
  h.state.svcTabTotals = { max: { t: 20, m: 3 } }
  h.replies.max = async () => JSON.stringify({ favs: [{ id: 'max', found: false }], svcTotals: null,
    coverage: { complete: false }, observedTotals: { total: 1, mentions: 0 } })
  await h.ctx.pollUnread()
  assert.equal(h.badges.some(b => b[0] === 'max'), false)
  assert.deepEqual(h.state.svcTabTotals.max, { t: 20, m: 3 })
})

test('Mattermost authoritative zero clears an inherited sidebar unread marker', async () => {
  const h = harness(['mm'])
  h.state.unreadTotals.mm = { c: 7, m: 0 }
  h.state.unreadTotalsAt.mm = 123
  h.state.unreadDots = { mm: true }
  h.state.mmPinCounts = { mm: { count: 0, mentions: 0, observedAt: 1000 } }
  h.replies.mm = async () => JSON.stringify({
    favs: [{ id: 'mm', found: true, count: 0, mentions: 0, unread: true }],
    svcTotals: { total: 0, mentions: 0 }
  })
  await h.ctx.pollUnread()
  assert.equal(h.state.unreadTotals.mm.c, 0)
  assert.equal(h.state.unreadTotals.mm.m, 0)
  assert.equal(h.state.unreadDots.mm, false)
})

test('Telegram search merge preserves a partial service lower bound', async () => {
  const h = harness(['tg'])
  h.state.svcTabTotals = { tg: { t: 26, m: 0, partial: true } }
  h.replies.tg = async () => JSON.stringify({
    favs: [{ id: 'tg', found: false }],
    svcTotals: null,
    observedTotals: { total: 26, mentions: 0 },
    coverage: { complete: false }
  })
  h.ctx.tgSearchResolve = async () => ({ favs: [{ id: 'tg', found: true, count: 7, mentions: 0 }] })
  await h.ctx.pollUnread()
  assert.equal(JSON.stringify(h.state.svcTabTotals.tg), JSON.stringify({ t: 26, m: 0, partial: true }))
  assert.ok(h.badges.some(b => JSON.stringify(b) === JSON.stringify(['tg', 26, 0, true])))
})

function result(id, count) { return JSON.stringify({ favs: [{ id, count, mentions: 0, found: true }], svcTotals: { total: count, mentions: 0 } }) }

test('priority polling invokes only selected fast and due slow favourites', async () => {
  const h = harness(['tg'])
  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  h.state.cfg.pinned = Array.from({ length: 4 }, (_, i) => ({ id: 'p' + i, serviceId: 'tg', url: 'https://fixture.invalid/#-' + i }))
  h.state.lastMsgAt.p0 = 100
  let captured
  h.ctx.pollUnreadService = async (svc, job, ids) => { captured = ids }
  await h.ctx.pollUnread()
  assert.deepEqual(Array.from(captured), ['p0', 'p1'])
})

test('priority scoped favourites do not leak other pins to extractor', async () => {
  const h = harness(['max'])
  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  h.state.cfg.pinned = Array.from({ length: 4 }, (_, i) => ({ id: 'p' + i, serviceId: 'max', url: 'https://fixture.invalid/' + i }))
  h.state.lastMsgAt.p0 = 100
  let source = ''
  h.state.svcViews.max.executeJavaScript = async js => { source = js; return JSON.stringify({ favs: [] }) }
  await h.ctx.pollUnread()
  assert.match(source, /"id":"p0"/)
  assert.match(source, /"id":"p1"/)
  assert.doesNotMatch(source, /"id":"p2"/)
})

test('priority slow attempt advances only after actual guest invocation', async () => {
  const h = harness(['max'])
  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  h.state.cfg.pinned = Array.from({ length: 3 }, (_, i) => ({ id: 'p' + i, serviceId: 'max', url: 'https://fixture.invalid/' + i }))
  h.state.lastMsgAt.p0 = 100
  await h.ctx.pollUnread()
  assert.equal(h.state.prioritySlowAttempt.max.has('p1'), true)
  assert.equal(h.state.prioritySlowAttempt.max.has('p2'), false)
})

test('MM scoped metadata executes only requested favourite routes', async () => {
  const h = harness(['mm']); h.loadMM()
  h.state.cfg.pinned = [
    { id: 'one', serviceId: 'mm', url: 'https://fixture.invalid/alpha/channels/room' },
    { id: 'two', serviceId: 'mm', url: 'https://fixture.invalid/alpha/channels/other' }
  ]
  mmFixture(h)
  await h.ctx.mmLastPosts(['one'])
  assert.ok(h.state.mmPinCounts?.one)
  assert.equal(h.state.mmPinCounts?.two, undefined)
})

test('priority polling recovers a stale hidden service view once per cooldown', async () => {
  const h = harness(['max'])
  h.state.cfg.priorityPollingEnabled = true
  h.ctx.document.querySelector = () => ({ classList: { contains: () => false } })
  h.ctx.unreadGuestCall(h.state.svcViews.max, 'extract', () => new Promise(() => {}))
  await h.tick(61000)
  await h.ctx.pollUnread()
  await h.ctx.pollUnread()
  assert.equal(h.reloads.max, 1)
})

test('priority polling never reloads a visible service pane', async () => {
  const h = harness(['max'])
  h.state.cfg.priorityPollingEnabled = true
  h.ctx.document.querySelector = () => ({ classList: { contains: () => true } })
  h.ctx.unreadGuestCall(h.state.svcViews.max, 'extract', () => new Promise(() => {}))
  await h.tick(61000)
  await h.ctx.pollUnread()
  assert.equal(h.reloads.max, undefined)
})

test('priority timeout is retried only after hidden recovery finishes', async () => {
  const h = harness(['max'])
  h.state.cfg.priorityPollingEnabled = true
  h.ctx.document.querySelector = () => ({ classList: { contains: () => false } })
  const view = h.state.svcViews.max
  h.state.prioritySlowAttempt = { max: new Map([['slow', 100000]]) }
  h.ctx.unreadGuestCall(view, 'extract', () => new Promise(() => {}))
  const pending = h.ctx.unreadViewState(view).pending.get('extract')
  pending.slowIds = ['slow']
  await h.tick(61000)
  assert.equal(h.ctx.recoverPriorityGuest('max', 161000), true)
  assert.equal(h.state.prioritySlowAttempt.max.has('slow'), true)
  view.emit('did-finish-load')
  assert.equal(h.state.prioritySlowAttempt.max.has('slow'), false)
})

test('priority fast lane requests unread even when a recent snapshot exists', async () => {
  const h = harness(['max'])
  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  h.state.unreadTotals.max = { c: 1, m: 0 }
  h.state.unreadTotalsAt.max = 99000
  let source = ''
  h.state.svcViews.max.executeJavaScript = async js => { source = js; return result('max', 1) }
  await h.ctx.pollUnread()
  assert.match(source, /"needUnread":true/)
})

test('MM stale recovery never reloads an active pin view', async () => {
  const h = harness(['mm'])
  const view = h.state.svcViews.mm
  h.state.pinViews.mm = view
  h.ctx.unreadGuestCall(view, 'mm:posts', () => new Promise(() => {}))
  await h.tick(61000)
  assert.equal(h.ctx.recoverStaleMmGuest(view, 'mm:posts'), false)
  assert.equal(h.reloads.mm, undefined)
})

test('priority polling prevents physical overlap across task keys on one service view', async () => {
  const h = harness(['mm'])
  h.state.cfg.priorityPollingEnabled = true
  const held = deferred()
  let calls = 0
  h.ctx.unreadGuestCall(h.state.svcViews.mm, 'mm:totals', () => held.promise)
  await flush()
  await assert.rejects(h.ctx.unreadGuestCall(h.state.svcViews.mm, 'mm:posts', () => { calls++; return 1 }))
  assert.equal(calls, 0)
  held.resolve()
})

test('priority fast lane cannot starve slow real guest attempts over sixty ticks', async () => {
  const h = harness(['max'])
  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  h.state.cfg.pinned = Array.from({ length: 121 }, (_, i) => ({ id: 'p' + i, serviceId: 'max', url: 'https://fixture.invalid/' + i }))
  h.state.lastMsgAt.p0 = 100
  const seen = new Set()
  h.state.svcViews.max.executeJavaScript = async script => {
    for (const match of script.matchAll(/"id":"(p\d+)"/g)) seen.add(match[1])
    return JSON.stringify({ favs: [] })
  }
  for (let i = 0; i < 60; i++) { await h.ctx.pollUnread(); await h.tick(5000) }
  assert.equal(seen.size, 121)
})

test('disabling priority polling returns to legacy full-sweep input', async () => {
  const h = harness(['max'])
  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  h.state.cfg.pinned = Array.from({ length: 4 }, (_, i) => ({ id: 'p' + i, serviceId: 'max', url: 'https://fixture.invalid/' + i }))
  h.state.lastMsgAt.p0 = 100
  const scripts = []
  h.state.svcViews.max.executeJavaScript = async js => { scripts.push(js); return JSON.stringify({ favs: [] }) }
  await h.ctx.pollUnread()
  h.state.cfg.priorityPollingEnabled = false
  await h.ctx.pollUnread()
  assert.doesNotMatch(scripts[0], /"id":"p3"/)
  assert.match(scripts[1], /"id":"p3"/)
})

test('priority scheduler isolates a failed service while another still runs', async () => {
  const h = harness(['max', 'tg'])
  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  const ran = []
  h.ctx.pollUnreadService = async svc => { ran.push(svc.id); if (svc.id === 'max') throw Error('fixture failure') }
  await h.ctx.pollUnread()
  assert.deepEqual(ran.sort(), ['max', 'tg'])
})

test('priority scheduler applies activity promotion and count changes on the next tick', async () => {
  const h = harness(['max', 'tg'])
  h.state.cfg.priorityPollingEnabled = true
  h.state.cfg.priorityPollingCount = 1
  h.state.cfg.pinned = [
    { id: 'm', serviceId: 'max', url: 'https://fixture.invalid/m' },
    { id: 't', serviceId: 'tg', url: 'https://fixture.invalid/t' },
    { id: 'u', serviceId: 'tg', url: 'https://fixture.invalid/u' }
  ]
  h.state.lastMsgAt = { m: 20, t: 10, u: 5 }
  h.state.prioritySlowAttempt = { max: new Map([['m', 100000]]), tg: new Map([['t', 100000], ['u', 100000]]) }
  const scope = {}
  h.ctx.pollUnreadService = async (svc, job, ids) => { scope[svc.id] = Array.from(ids) }
  await h.ctx.pollUnread()
  assert.deepEqual(scope.max, ['m'])
  assert.deepEqual(scope.tg, [])
  h.state.lastMsgAt.t = 30
  await h.ctx.pollUnread()
  assert.deepEqual(scope.max, [])
  assert.deepEqual(scope.tg, ['t'])
  h.state.cfg.priorityPollingCount = 2
  await h.ctx.pollUnread()
  assert.deepEqual(scope.tg, ['t'])
  assert.deepEqual(scope.max, ['m'])
})

test('priority hidden recovery retries after a failed reload and cooldown', async () => {
  const h = harness(['max'])
  h.state.cfg.priorityPollingEnabled = true
  h.ctx.document.querySelector = () => ({ classList: { contains: () => false } })
  const view = h.state.svcViews.max
  h.state.prioritySlowAttempt = { max: new Map([['slow', 100000]]) }
  h.ctx.unreadGuestCall(view, 'extract', () => new Promise(() => {}))
  h.ctx.unreadViewState(view).pending.get('extract').slowIds = ['slow']
  await h.tick(61000)
  assert.equal(h.ctx.recoverPriorityGuest('max', 161000), true)
  view.emit('did-fail-load')
  assert.equal(h.ctx.recoverPriorityGuest('max', 162000), false)
  assert.equal(h.ctx.recoverPriorityGuest('max', 221001), true)
  view.emit('did-finish-load')
  assert.equal(h.state.prioritySlowAttempt.max.has('slow'), false)
  assert.equal(h.reloads.max, 2)
})

// Synthetic HTTP only: execute the production-generated guest, never an account.
function mmFixture(h, override = () => undefined, delayMs = 0, metrics = null) {
  const requests = []
  const channel = { id: 'chan', team_id: 'team', type: 'O', name: 'room', last_post_at: 1000 }
  const defaults = {
    '/api/v4/users/me': { id: 'self' },
    '/api/v4/users/me/teams': [{ id: 'team', name: 'alpha' }],
    '/api/v4/users/self/teams': [{ id: 'team', name: 'alpha' }],
    '/api/v4/users/me/teams/team/channels': [channel],
    '/api/v4/users/self/channels': [channel],
    '/api/v4/users/me/teams/team/channels/members': [{ channel_id: 'chan', msg_count: 900, last_viewed_at: 100 }],
    '/api/v4/users/self/channels/chan/unread': { team_id: 'team', channel_id: 'chan', msg_count: 4, mention_count: 2, msg_count_root: 1, mention_count_root: 1 },
    '/api/v4/channels/chan/posts?per_page=1': { order: [], posts: {} },
    '/api/v4/channels/chan/posts?since=100&per_page=1000': { order: ['edited','own'], posts: { edited: { create_at: 1, update_at: 200 }, own: { create_at: 200, user_id: 'self' } } }
  }
  const guest = vm.createContext({ URL, location: { origin: 'https://fixture.invalid' }, fetch: async (url, opts) => {
    requests.push(url)
    if (metrics && /\/channels\/(?:c\d+)\/(?:posts|unread)/.test(url)) {
      metrics.active++
      metrics.max = Math.max(metrics.max, metrics.active)
      await new Promise(resolve => globalThis.setTimeout(resolve, delayMs || 5))
      metrics.active--
    } else if (delayMs) await new Promise(resolve => globalThis.setTimeout(resolve, delayMs))
    assert.ok(!opts?.method || opts.method === 'GET', 'metadata requests must be read-only')
    let data = override(url)
    if (data === undefined) data = defaults[url]
    if (data instanceof Error) throw data
    if (data?.httpError) return { ok: false, status: 403, json: async () => data }
    if (data === undefined) throw Error('Unexpected fixture request: ' + url)
    return { ok: true, json: async () => data }
  } })
  h.state.svcViews.mm.executeJavaScript = script => new vm.Script(script).runInContext(guest)
  h.state.cfg.pinned[0].url = 'https://fixture.invalid/alpha/channels/room'
  return requests
}

test('MM scoped metadata preserves pin order and caps actual concurrent jobs at eight', async () => {
  const h = harness(['mm']); h.loadMM()
  const channels = Array.from({ length: 12 }, (_, i) => ({ id: 'c' + i, team_id: 'team', type: 'O', name: 'room' + i, last_post_at: 1000 }))
  h.state.cfg.pinned = channels.map((c, i) => ({ id: 'p' + i, serviceId: 'mm', url: 'https://fixture.invalid/alpha/channels/' + c.name }))
  const metrics = { active: 0, max: 0 }
  mmFixture(h, url => {
    if (url === '/api/v4/users/self/channels') return channels
    if (/\/posts\?per_page=1$/.test(url)) return { order: [], posts: {} }
    const match = /\/channels\/(c\d+)\/unread$/.exec(url)
    if (match) return { team_id: 'team', channel_id: match[1], msg_count: 1, mention_count: 0 }
  }, 5, metrics)
  h.state.cfg.pinned[0].url = 'https://fixture.invalid/alpha/channels/room0'
  await h.ctx.mmLastPosts(h.state.cfg.pinned.map(p => p.id))
  assert.ok(metrics.max > 1 && metrics.max <= 8)
  assert.deepEqual(Object.keys(h.state.mmPinCounts), h.state.cfg.pinned.map(p => p.id))
})

test('MM exact last_post_at refines an imprecise same-day noon placeholder', async () => {
  const h = harness(['mm']); h.loadMM()
  h.state.lastMsgAt.mm = 5000
  h.state.lastMsgText.mm = '01.01'
  h.state.lastMsgDayOnly = {mm:true}
  mmFixture(h)
  await h.ctx.mmLastPosts()
  assert.equal(h.state.lastMsgAt.mm,1000)
  assert.equal(h.state.lastMsgDayOnly.mm,false)
})

test('MM post identity prevents legacy cached attribution of repeated body text', async () => {
  const h = harness(['mm']); h.loadMM()
  h.state.msgAuth = {mm:{text:'repeated body',out:true}}
  mmFixture(h, url => url.endsWith('/posts?per_page=1') ? {order:['new-post'],posts:{'new-post':{id:'new-post',message:'repeated body'}}} : undefined)
  await h.ctx.mmLastPosts()
  assert.equal(h.state.lastMsgPreview.mm,'repeated body')
})

for (const count of [0, 4]) test(`MM authoritative unread ${count}: ignores edited/own since-posts and read-position counters`, async () => {
  const h = harness(['mm']); h.loadMM()
  const requests = mmFixture(h, url => url.endsWith('/unread') ? { team_id: 'team', channel_id: 'chan', msg_count: count, mention_count: 0, msg_count_root: 0, mention_count_root: 0 } : undefined)
  await h.ctx.mmLastPosts()
  assert.equal(h.state.mmPinCounts?.mm?.count, count)
  assert.equal(h.state.mmPinCounts.mm.mentions, 0)
  assert.ok(requests.includes('/api/v4/users/self/channels/chan/unread'))
  assert.equal(requests.some(url => url.includes('since=') || url.endsWith('/members')), false)
})

test('MM identity: exact team, own DM pair, group name, duplicates and no-team accounts', async () => {
  const h = harness(['mm']); h.loadMM()
  const channels = [
    { id: 'wrong-team', team_id: 'beta', type: 'O', name: 'room', last_post_at: 1000 },
    { id: 'chan', team_id: 'team', type: 'P', name: 'room', last_post_at: 0 },
    { id: 'foreign-dm', team_id: '', type: 'D', name: 'other__peer', last_post_at: 1000 },
    { id: 'dm', team_id: '', type: 'D', name: 'peer__self', last_post_at: 1000 },
    { id: 'group', team_id: '', type: 'G', name: 'group-name', last_post_at: 1000 }
  ]
  const requests = mmFixture(h, url => {
    if (url.endsWith('/teams')) return [{ id: 'team', name: 'alpha' }, { id: 'beta', name: 'beta' }]
    if (url.endsWith('/channels')) return [...channels, channels[3]]
    if (url.endsWith('/username/peer')) return { id: 'peer', username: 'peer' }
    const m = url.match(/channels\/([^/]+)\/unread$/)
    if (m) return { channel_id: m[1], team_id: channels.find(c => c.id === m[1]).team_id, msg_count: 4, mention_count: 2, msg_count_root: 1, mention_count_root: 1 }
  })
  h.state.cfg.pinned.push(...[
    ['dm', 'alpha/messages/@peer'], ['dm-alias', 'beta/messages/@peer'],
    ['group', 'alpha/messages/group-name'], ['wrong-origin', 'alpha/channels/room'],
    ['unknown-team', 'missing/channels/room'], ['no-team', 'channels/room']
  ].map(([id,path]) => ({ id, serviceId: 'mm', url: `https://${id === 'wrong-origin' ? 'other.invalid' : 'fixture.invalid'}/${path}` })))
  await h.ctx.mmLastPosts()
  assert.equal(h.state.mmPinCounts?.mm?.count, 4, 'empty channel still has authoritative unread snapshot')
  assert.equal(h.state.mmPinCounts?.dm?.count, 4)
  assert.equal(h.state.mmPinCounts?.group?.count, 4)
  assert.equal(requests.filter(u => u.endsWith('/dm/unread')).length, 1, 'duplicate pins/channel listings share one unread request')
  assert.equal(requests.some(u => /\/(wrong-team|foreign-dm)\/unread$/.test(u)), false)
  for (const id of ['wrong-origin','unknown-team','no-team']) assert.equal(h.state.mmPinCounts?.[id], undefined)
  assert.equal(h.state.mmPinCounts.mm.rootCount, 1, 'root-only count stays separate, never added to total')
  assert.equal(h.state.mmPinCounts.mm.rootMentions, 1)

  await h.tick(31000)
  mmFixture(h, url => url.endsWith('/teams') ? [] : url.endsWith('/channels') ? [channels[3]] : url.endsWith('/username/peer') ? { id: 'peer', username: 'peer' } : url.endsWith('/dm/unread') ? { channel_id: 'dm', team_id: '', msg_count: 0, mention_count: 0 } : undefined)
  await h.ctx.mmLastPosts('dm')
  assert.equal(h.state.mmPinCounts.dm.count, 0, 'DM lookup does not require a team membership')
})

for (const failure of ['http','network','missing-mentions','wrong-channel','wrong-team','negative','string-count','account-changed']) test(`MM ${failure} keeps unread snapshot and freshness`, async () => {
  const h = harness(['mm']); h.loadMM()
  h.state.mmPinCounts = { mm: { count: 7, mentions: 1, observedAt: 90000 } }
  let meReads = 0
  mmFixture(h, url => {
    if (url === '/api/v4/users/me' && failure === 'account-changed') return { id: ++meReads === 1 ? 'self' : 'different' }
    if (!url.endsWith('/unread')) return undefined
    if (failure === 'http') return { httpError: true }
    if (failure === 'network') return Error('offline')
    const d = { channel_id: 'chan', team_id: 'team', msg_count: 0, mention_count: 0 }
    if (failure === 'missing-mentions') delete d.mention_count
    if (failure === 'wrong-channel') d.channel_id = 'another'
    if (failure === 'wrong-team') d.team_id = 'another'
    if (failure === 'negative') d.msg_count = -1
    if (failure === 'string-count') d.msg_count = '0'
    return d
  })
  await h.ctx.mmLastPosts()
  assert.deepEqual(h.state.mmPinCounts.mm, { count: 7, mentions: 1, observedAt: 90000 })
})

test('MM pin matching rejects same slug in different team, origin or route kind', () => {
  const ctx = vm.createContext({ URL })
  vm.runInContext(extract('pinMatches'), ctx)
  const svc = { id: 'mm' }, pin = { serviceId: 'mm', url: 'https://fixture.invalid/alpha/channels/room' }
  assert.equal(ctx.pinMatches(pin, svc, pin.url + '?x=1'), true)
  for (const url of ['https://fixture.invalid/beta/channels/room', 'https://other.invalid/alpha/channels/room', 'https://fixture.invalid/alpha/messages/room', 'https://fixture.invalid/channels/room']) {
    assert.equal(ctx.pinMatches(pin, svc, url), false, url)
  }
  assert.equal(ctx.pinMatches({ ...pin, url: 'https://fixture.invalid/alpha/messages/@peer' }, svc, 'https://fixture.invalid/beta/messages/@peer'), true, 'DM identity is account-wide within an origin')
})

for (const failure of ['http', 'missing-count', 'duplicate-team']) test(`MM totals ${failure} is unknown, not a partial fresh aggregate`, async () => {
  const h = harness(['mm']); h.loadMM()
  h.state.svcTabTotals = { mm: { t: 7, m: 1 } }; h.state.mmTabCountsAt = 50000
  const guest = vm.createContext({ fetch: async () => ({ ok: failure !== 'http', json: async () => failure === 'missing-count' ? [{ team_id: 'a', mention_count: 0 }] : [{ team_id: 'a', msg_count: 0, mention_count: 0 }, { team_id: 'a', msg_count: 0, mention_count: 0 }] }) })
  h.state.svcViews.mm.executeJavaScript = script => new vm.Script(script).runInContext(guest)
  await h.ctx.mmTabCounts()
  assert.deepEqual(h.state.svcTabTotals.mm, { t: 7, m: 1 })
  assert.equal(h.state.mmTabCountsAt, 50000)
})

test('MM partial batch publishes only verified channels, preserving failed/missing pins', async () => {
  const h = harness(['mm']); h.loadMM()
  h.state.mmPinCounts = { failed: { count: 8, mentions: 1, observedAt: 90000 }, missing: { count: 6, mentions: 0, observedAt: 90000 } }
  const requests = mmFixture(h, url => {
    if (url.endsWith('/channels')) return [
      { id: 'chan', team_id: 'team', name: 'room', type: 'O', last_post_at: 1000 },
      { id: 'failed', team_id: 'team', name: 'failed', type: 'P', last_post_at: 1000 }
    ]
    if (url.endsWith('/failed/unread')) return { httpError: true }
  })
  for (const id of ['failed','missing']) h.state.cfg.pinned.push({ id, serviceId: 'mm', url: `https://fixture.invalid/alpha/channels/${id}` })
  await h.ctx.mmLastPosts()
  assert.equal(h.state.mmPinCounts.mm.count, 4)
  assert.equal(h.state.mmPinCounts.mm.accountId, 'self')
  assert.equal(h.state.mmPinCounts.mm.channelId, 'chan')
  assert.deepEqual(h.state.mmPinCounts.failed, { count: 8, mentions: 1, observedAt: 90000 })
  assert.deepEqual(h.state.mmPinCounts.missing, { count: 6, mentions: 0, observedAt: 90000 })
  assert.equal(requests.some(url => url.endsWith('/missing/unread')), false)
})

for (const count of [0, 5]) test(`MM totals verified ${count} publishes the documented team aggregate`, async () => {
  const h = harness(['mm']); h.loadMM()
  const guest = vm.createContext({ fetch: async url => {
    assert.equal(url, '/api/v4/users/me/teams/unread')
    return { ok: true, json: async () => [{ team_id: 'team', msg_count: count, mention_count: 0 }] }
  } })
  h.state.svcViews.mm.executeJavaScript = script => new vm.Script(script).runInContext(guest)
  await h.ctx.mmTabCounts()
  assert.equal(h.state.svcTabTotals.mm.t, count)
  assert.equal(h.state.mmTabCountsAt, 100000)
})

test('poll: stalled first service cannot block healthy service; repeated ticks do not overlap', async () => {
  const h = harness(), stuck = deferred()
  h.replies.mm = () => stuck.promise
  const first = h.ctx.pollUnread()
  await flush()
  assert.equal(h.state.unreadTotals.max?.c, 2, 'healthy service publishes without waiting for stalled MM')
  const second = h.ctx.pollUnread()
  await flush()
  assert.equal(h.calls.mm, 1, 'coalesce active service job')
  await h.tick(5000)
  await Promise.all([first, second])
  await h.ctx.pollUnread()
  assert.equal(h.calls.mm, 1, 'timed-out unresolved guest must not accumulate executions')
  stuck.resolve(result('mm', 9)); await flush()
  assert.equal(h.state.unreadTotals.mm, undefined, 'late timed-out reply is discarded')
  assert.equal(h.timers.size, 0)
})

test('100 stalled-service ticks retain one physical call and no scheduler timers', async () => {
  const h = harness(), stuck = deferred()
  h.replies.mm = () => stuck.promise
  const first = h.ctx.pollUnread(); await flush(); await h.tick(5000); await first
  for (let i = 0; i < 100; i++) { await h.tick(5000); await h.ctx.pollUnread() }
  assert.equal(h.calls.mm, 1)
  assert.equal(h.state.unreadJobs.size, 0)
  assert.equal(h.timers.size, 0)
  assert.equal(h.state.unreadViews.get(h.state.svcViews.mm).pending.size, 1)
  stuck.reject(Error('late failure')); await flush()
  assert.equal(h.state.unreadViews.get(h.state.svcViews.mm).pending.size, 0)
})

for (const service of ['tg','max','ydx','mm']) {
  test(`${service}: priority read refresh bypasses stalled sweep; only confirmed zero clears, stale reply cannot resurrect`, async () => {
    const h = harness([service]), old = deferred(), read = deferred()
    h.state.unreadTotals[service] = { c: 7, m: 0 }
    h.state.unreadTotalsAt[service] = 90000
    h.state.mmPinCounts = { mm: { count: 7, mentions: 0, observedAt: 90000 } }
    h.replies[service] = () => old.promise
    const poll = h.ctx.pollUnread(); await flush()
    h.state.activePinId = service
    let fastCalls = 0
    if (service === 'mm') {
      h.ctx.mmLastPosts = async pinId => {
        if (!pinId) return
        fastCalls++; await read.promise
        h.state.mmPinCounts.mm = { count: 0, mentions: 0, observedAt: 100000 }
      }
    } else {
      h.state.pinViews[service] = { executeJavaScript: async code => {
        new vm.Script(code)
        fastCalls++
        assert.ok(code.includes('false'), 'priority extraction must not scroll')
        return read.promise
      } }
    }
    const fast = h.ctx.refreshSelectedUnread(service)
    await flush()
    assert.equal(fastCalls, 1, 'priority probe starts before sweep resolves')
    assert.equal(h.state.unreadTotals[service].c, 7, 'opening alone never zeroes unread')
    read.resolve(result(service, 0)); await fast
    assert.equal(h.state.unreadTotals[service].c, 0, 'confirmed read clears immediately without 5s tick')
    old.resolve(result(service, 7)); await poll
    assert.equal(h.state.unreadTotals[service].c, 0, 'older sweep cannot restore cleared badge')
  })
}

test('switching selected pins supersedes old priority work immediately', async () => {
  const h = harness(['max']), old = deferred()
  h.state.cfg.pinned.push({ id: 'second', serviceId: 'max', url: 'https://fixture.invalid/-456' })
  h.state.activePinId = 'max'
  h.state.pinViews.max = { executeJavaScript: () => old.promise }
  h.state.pinViews.second = { executeJavaScript: async () => result('second',0) }
  const first = h.ctx.refreshSelectedUnread('max'); await flush()
  h.state.activePinId = 'second'
  const second = h.ctx.refreshSelectedUnread('second'); await flush()
  assert.equal(h.state.unreadTotals.second?.c, 0)
  old.resolve(result('max',7)); await Promise.all([first,second])
  assert.equal(h.state.unreadTotals.max, undefined)
})

test('priority queue retries confirmed state with bounded timers and stops after selection changes', async () => {
  const h = harness(['max'])
  h.state.activePinId = 'max'
  await h.ctx.queueSelectedUnread('max')
  assert.equal(h.calls.max, 1)
  assert.equal(h.timers.size, 1)
  await h.tick(1000)
  assert.equal(h.calls.max, 2)
  await h.tick(1000)
  assert.equal(h.calls.max, 3)
  assert.equal(h.timers.size, 0)
  await h.ctx.queueSelectedUnread('max')
  h.state.activePinId = ''
  await h.tick(1000)
  assert.equal(h.calls.max, 4)
  assert.equal(h.timers.size, 0)
})

for (const outcome of ['absent','unread','failure']) {
  test(`priority ${outcome} never invents a read acknowledgment`, async () => {
    const h = harness(['tg'])
    h.state.activePinId = 'tg'
    h.state.unreadTotals.tg = { c: 7, m: 1 }; h.state.unreadTotalsAt.tg = 90000
    h.replies.tg = () => outcome === 'failure' ? Promise.reject(Error('offline')) : Promise.resolve(JSON.stringify({ favs: [
      { id: 'tg', found: outcome !== 'absent', count: outcome === 'unread' ? 7 : 0, mentions: outcome === 'unread' ? 1 : 0 }
    ] }))
    await h.ctx.refreshSelectedUnread('tg')
    assert.equal(h.state.unreadTotals.tg.c, 7)
    assert.equal(h.state.unreadTotals.tg.m, 1)
    if (outcome !== 'unread') assert.equal(h.state.unreadTotalsAt.tg, 90000)
  })
}

test('selected chat keeps verified pin read state while service DOM is still stale', async () => {
  const h = harness(['max'])
  h.state.activePinId = 'max'
  h.state.pinViews.max = { executeJavaScript: async () => result('max', 0) }
  h.replies.max = () => Promise.resolve(result('max', 7))
  await h.ctx.pollUnread()
  assert.equal(h.state.unreadTotals.max.c, 0)
})

test('active-chat fast probe does not starve normal metadata collection', async () => {
  const h = harness(['max'])
  h.state.activePinId = 'max'
  h.state.pinViews.max = { executeJavaScript: async () => result('max', 0) }
  h.replies.max = () => Promise.resolve(JSON.stringify({ favs: [{ id: 'max', found: true, count: 0, mentions: 0, preview: 'metadata' }] }))
  await h.ctx.pollUnread()
  assert.equal(h.state.lastMsgPreview.max, 'metadata')
})

test('MM hidden stale physical guest reloads once and next poll publishes current unread', async () => {
  const h = harness(['mm']); h.loadMM()
  // Видимость панели: сервисная вкладка скрыта. Без панели код не имеет права
  // перезагружать вьюху (видимость неизвестна), но этот сценарий — ровно
  // «скрытая сервисная вкладка с зависшим гостем».
  h.ctx.document.querySelector = () => ({ classList: { contains: () => false } })
  const stuck = deferred()
  h.replies.mm = () => stuck.promise
  const first = h.ctx.mmLastPosts()
  await flush()
  assert.equal(h.calls.mm, 1)
  await h.tick(46000)
  await first
  await h.tick(61000)
  h.replies.mm = () => Promise.resolve(JSON.stringify({ res: [{ id: 'mm', accountId: 'self', channelId: 'chan', at: 200000, count: 3, mentions: 3, rootCount: 3, rootMentions: 3 }] }))
  await h.ctx.mmLastPosts()
  assert.equal(h.reloads.mm, 1, 'only hidden service view is reloaded to retire its stuck physical guest')
  await h.ctx.mmLastPosts()
  assert.equal(h.calls.mm, 2)
  assert.equal(h.state.mmPinCounts.mm.count, 3)
  assert.equal(h.state.mmPinCounts.mm.mentions, 3)
})

test('MM normal metadata batch publishes every favourite before its scheduler deadline', async () => {
  const h = harness(['mm']); h.loadMM()
  const n = 16
  const channels = Array.from({ length: n }, (_, i) => ({ id: 'chan-' + i, team_id: 'team', type: 'O', name: 'room-' + i, last_post_at: 200000 + i }))
  h.state.cfg.pinned = channels.map((channel, i) => ({ id: 'mm-' + i, serviceId: 'mm', url: 'https://fixture.invalid/alpha/channels/' + channel.name }))
  mmFixture(h, url => {
    if (url.endsWith('/channels')) return channels
    const post = url.match(/^\/api\/v4\/channels\/(chan-\d+)\/posts\?per_page=1$/)
    if (post) return { order: [], posts: {} }
    const unread = url.match(/^\/api\/v4\/users\/self\/channels\/(chan-\d+)\/unread$/)
    if (unread) return { team_id: 'team', channel_id: unread[1], msg_count: 0, mention_count: 0 }
  }, 15)
  h.state.cfg.pinned[0].url = 'https://fixture.invalid/alpha/channels/room-0'
  const originalExecute = h.state.svcViews.mm.executeJavaScript
  let guestError = '', guestOutput = ''
  h.state.svcViews.mm.executeJavaScript = async script => {
    try { guestOutput = await originalExecute(script); return guestOutput } catch (error) { guestError = String(error?.stack || error); throw error }
  }
  const run = h.ctx.runUnreadJob
  h.ctx.runUnreadJob = (key, service, work, budget) => run(key, service, work, key === 'mm:posts' ? 350 : budget)
  const task = h.ctx.mmLastPosts()
  await flush()
  assert.equal([...h.timers.values()][0]?.at, 100350, 'test deadline must replace the production 45-second budget')
  // Ограниченное ожидание условия вместо фиксированных 400 мс: под нагрузкой
  // 16 фикстур успевают не всегда. Ждём непустой guestOutput до 5000 мс, шаг 25 мс.
  const guestDeadline = Date.now() + 5000
  while (!guestOutput && !guestError && Date.now() < guestDeadline) {
    await new Promise(resolve => globalThis.setTimeout(resolve, 25))
  }
  await h.tick(351)
  await task
  assert.equal(guestError, '')
  assert.deepEqual(JSON.parse(guestOutput).res.map(r => r.id).sort(), channels.map((_, i) => 'mm-' + i).sort())
  assert.deepEqual(Object.keys(h.state.mmPinCounts || {}).sort(), channels.map((_, i) => 'mm-' + i).sort())
})

test('MM normal metadata batch may exceed 15 seconds and still publish', async () => {
  const h = harness(['mm']); h.loadMM()
  const slow = deferred()
  h.replies.mm = () => slow.promise
  const task = h.ctx.mmLastPosts()
  await flush()
  await h.tick(16000)
  slow.resolve(JSON.stringify({ res: [{ id: 'mm', accountId: 'self', channelId: 'chan', at: 200000, count: 3, mentions: 0, rootCount: 3, rootMentions: 0 }] }))
  await task
  await flush()
  assert.equal(h.state.mmPinCounts.mm.count, 3)
  assert.equal(h.state.lastMsgAt.mm, 200000)
})

for (const task of ['mmTabCounts', 'mmLastPosts']) {
  test(`${task}: single-flight, deadline and late-reply rejection`, async () => {
    const h = harness(['mm']); h.loadMM()
    const old = deferred()
    h.replies.mm = () => old.promise
    const a = h.ctx[task](), b = h.ctx[task]()
    await flush()
    assert.equal(h.calls.mm, 1)
    await h.tick(task === 'mmLastPosts' ? 46000 : 16000)
    await Promise.all([a,b])
    await h.ctx[task]()
    assert.equal(h.calls.mm, 1, 'no repeated execution on stuck guest')
    h.state.svcViews.mm = h.view('mm')
    h.replies.mm = () => Promise.resolve(task === 'mmTabCounts' ? '{"t":0,"m":0}' : '{"res":[{"id":"mm","count":0,"mentions":0}]}')
    await h.ctx[task]()
    old.resolve(task === 'mmTabCounts' ? '{"t":7,"m":0}' : '{"res":[{"id":"mm","count":7,"mentions":0}]}')
    await flush()
    assert.equal(task === 'mmTabCounts' ? h.state.svcTabTotals.mm.t : h.state.mmPinCounts.mm.count, 0)
    assert.equal(h.timers.size, 0)
  })
}

test('MM priority executes the real targeted guest, bypasses throttle and rejects older full API snapshot', async () => {
  const h = harness(['mm']); h.loadMM()
  h.state.cfg.pinned.push({ id: 'other', serviceId: 'mm', url: 'https://fixture.invalid/channels/other' })
  const old = deferred(), scripts = []
  const requests = mmFixture(h, url => {
    if (url.endsWith('/posts?per_page=1')) return { order: ['latest'], posts: { latest: { id: 'latest', user_id: 'self', message: 'fresh preview' } } }
    if (url.endsWith('/unread')) return { team_id: 'team', channel_id: 'chan', msg_count: 0, mention_count: 0 }
  })
  const execute = h.state.svcViews.mm.executeJavaScript
  h.state.svcViews.mm.executeJavaScript = script => {
    scripts.push(script)
    return scripts.length === 1 ? old.promise : execute(script)
  }
  const full = h.ctx.mmLastPosts(); await flush()
  h.state.mmChannelsAt = 100000 // ordinary jobs would be throttled
  h.state.activePinId = 'mm'
  await h.ctx.refreshSelectedUnread('mm')
  assert.equal(scripts.length, 2)
  assert.ok(requests.some(url => url.endsWith('?per_page=1')), 'priority refreshes the selected chat preview')
  assert.ok(!scripts[1].includes('"id":"other"'), 'priority guest gets only selected pin')
  assert.equal(h.state.lastMsgPreview.mm, 'fresh preview')
  assert.equal(h.state.unreadTotals.mm.c, 0)
  old.resolve('{"res":[{"id":"mm","count":7,"mentions":0}]}'); await full
  assert.equal(h.state.mmPinCounts.mm.count, 0)
  assert.equal(h.state.unreadTotals.mm.c, 0)
})

for (const failure of ['unread', 'channels']) {
  test(`MM guest ${failure} failure is unknown, not fresh zero`, async () => {
    const h = harness(['mm']); h.loadMM()
    h.state.mmPinCounts = { mm: { count: 7, mentions: 1, observedAt: 90000 } }
    h.state.unreadTotals.mm = { c: 7, m: 1 }; h.state.unreadTotalsAt.mm = 90000
    mmFixture(h, url => url.endsWith('/' + failure) ? Error('offline') : undefined)
    await h.ctx.mmLastPosts()
    assert.equal(h.state.mmPinCounts.mm.count, 7)
    assert.equal(h.state.mmPinCounts.mm.observedAt, 90000)
    // Re-reading cached MM data must not advance the observation timestamp.
    h.state.svcViews.mm.executeJavaScript = async () => result('mm', 0)
    h.ctx.mmLastPosts = async () => {}; h.ctx.mmTabCounts = async () => {}
    await h.ctx.pollUnread()
    assert.equal(h.state.unreadTotals.mm.c, 7)
    assert.equal(h.state.unreadTotalsAt.mm, 90000)
  })
}

for (const failure of ['throw', 'reject', 'invalid', 'error-object']) {
  test(`poll: ${failure} preserves prior totals, timestamps and combined count`, async () => {
    const h = harness(['max','ydx'])
    await h.ctx.pollUnread()
    const at = h.state.unreadTotalsAt.max
    h.replies.max = () => { if (failure === 'throw') throw Error('sync'); return failure === 'reject' ? Promise.reject(Error('async')) : Promise.resolve(failure === 'error-object' ? '{"error":"offline"}' : 'not-json') }
    await h.tick(5000)
    await h.ctx.pollUnread()
    assert.equal(h.state.unreadTotals.max.c, 2)
    assert.equal(h.state.unreadTotalsAt.max, at)
    assert.equal(h.state.svcTabTotals.max.t, 2)
    assert.equal(h.badges.some(b => b[0] === 'max' && b[1] === ''), false, 'failed extraction must not clear the service badge')
    assert.deepEqual(h.badges.at(-1), ['combined', 4, 0])
  })
}

test('sorting favourites during a pending poll does not invalidate its unchanged identities', async () => {
  const h = harness(['max']), response = deferred()
  h.state.cfg.pinned.push({ id: 'second', serviceId: 'max', url: 'https://fixture.invalid/-456' })
  h.replies.max = () => response.promise
  const poll = h.ctx.pollUnread(); await flush()
  h.state.cfg.pinned.reverse()
  response.resolve(result('max',4)); await poll
  assert.equal(h.state.unreadTotals.max?.c, 4)
})

for (const change of ['replace', 'navigate', 'remove-pin', 'config']) {
  test(`poll: ${change} invalidates old generation`, async () => {
    const h = harness(['max']), old = deferred()
    h.replies.max = () => old.promise
    const first = h.ctx.pollUnread(); await flush()
    if (change === 'replace') h.state.svcViews.max = h.view('max')
    if (change === 'navigate') h.state.svcViews.max.emit('did-start-loading')
    if (change === 'remove-pin') h.state.cfg.pinned = []
    if (change === 'config') h.state.cfg.services[0].url = 'https://different.invalid/'
    if (change === 'replace' || change === 'navigate') {
      h.replies.max = () => Promise.resolve(result('max',0))
      await h.ctx.pollUnread()
    }
    old.resolve(result('max',7)); await first
    assert.equal(h.state.unreadTotals.max?.c, change === 'replace' || change === 'navigate' ? 0 : undefined)
  })
}

test('login page stops the guest list transfer and keeps prior counters', async () => {
  const h = harness(['max'])
  h.state.cfg.services = [{ id: 'max', url: 'https://max.example/', partition: 'persist:max' }]
  h.state.cfg.pinned = [{ id: 'p1', serviceId: 'max', url: 'https://max.example/-1' }]
  h.state.unreadTotals.p1 = { c: 5, m: 1 }
  h.state.unreadTotalsAt.p1 = 50000
  const view = h.state.svcViews.max
  let url = 'https://login.example/sso'
  view.getURL = () => url
  view.getAttribute = name => name === 'partition' ? 'persist:max' : null
  let extracts = 0
  view.executeJavaScript = async script => {
    extracts++
    assert.doesNotMatch(script, /"id":"p1"/)
    return JSON.stringify({ favs: [] })
  }
  await h.ctx.pollUnread()
  assert.equal(extracts, 0, 'login page must not receive the favourites list')
  assert.equal(JSON.stringify(h.state.unreadTotals.p1), JSON.stringify({ c: 5, m: 1 }))
  assert.equal(h.state.unreadTotalsAt.p1, 50000)

  // Возврат на страницу сервиса возобновляет передачу списка и счётчики.
  url = 'https://max.example/'
  view.executeJavaScript = async script => {
    extracts++
    assert.match(script, /"id":"p1"/)
    return JSON.stringify({ favs: [{ id: 'p1', count: 3, mentions: 0, found: true }], svcTotals: { total: 3, mentions: 0 } })
  }
  await h.ctx.pollUnread()
  assert.equal(extracts, 1)
  assert.equal(JSON.stringify(h.state.unreadTotals.p1), JSON.stringify({ c: 3, m: 0 }))

  // Другая сессия (partition) того же адреса — не документ этого раздела.
  view.getAttribute = name => name === 'partition' ? 'persist:other' : null
  await h.ctx.pollUnread()
  assert.equal(extracts, 1, 'foreign partition must not receive the favourites list')
  assert.equal(JSON.stringify(h.state.unreadTotals.p1), JSON.stringify({ c: 3, m: 0 }))
})

test('result from a previous document does not change counters', async () => {
  const h = harness(['max'])
  h.state.cfg.services = [{ id: 'max', url: 'https://max.example/', partition: 'persist:max' }]
  h.state.cfg.pinned = [{ id: 'p1', serviceId: 'max', url: 'https://max.example/-1' }]
  h.state.unreadTotals.p1 = { c: 4, m: 0 }
  h.state.unreadTotalsAt.p1 = 50000
  const view = h.state.svcViews.max
  let url = 'https://max.example/'
  view.getURL = () => url
  view.getAttribute = name => name === 'partition' ? 'persist:max' : null
  let release
  view.executeJavaScript = () => new Promise(resolve => { release = resolve })
  const poll = h.ctx.pollUnread()
  await flush()
  // Документ перезагрузился, пока результат экстрактора ещё в пути:
  // поколение выросло, хотя адрес остался тем же.
  view.__chatHubDocumentGeneration = 1
  release(JSON.stringify({ favs: [{ id: 'p1', count: 9, mentions: 2, found: true }], svcTotals: { total: 9, mentions: 2 } }))
  await poll
  assert.equal(JSON.stringify(h.state.unreadTotals.p1), JSON.stringify({ c: 4, m: 0 }))
  assert.equal(h.state.unreadTotalsAt.p1, 50000)
})

/* ---------- P2-06: каденция опроса по сервисам ----------
   Один сервис без событийного покрытия не должен ускорять опрос остальных:
   у каждого свой интервал и своё ближайшее время проверки, таймер просыпается
   к самому раннему сроку и опрашивает только должные сервисы. */
function cadenceHarness(options = {}) {
  let now = Number.isFinite(options.now) ? options.now : 1000000
  let sequence = 0
  const timers = new Map(), polls = []
  const armed = Object.assign({}, options.armed || {})
  const blind = Object.assign({}, options.blind || {})
  const partial = Object.assign({}, options.partial || {})
  const healthy = Object.assign({}, options.healthy || {})
  const visibleTabs = new Set(options.visibleTabs || [])
  const combinedVisible = options.combinedVisible === true
  const state = {
    cfg: { services: (options.services || ['tg', 'max', 'mm']).map(id => ({ id })), pinned: [] },
    svcViews: {}, pinViews: {},
    unreadPollLastAt: Object.assign({}, options.lastAt || {}),
    unreadCounterTrustedAt: Object.assign({}, options.trustedAt || {})
  }
  for (const svc of state.cfg.services) state.svcViews[svc.id] = { isConnected: true }
  const ctx = vm.createContext({
    state, URL, console,
    document: { querySelector(selector) {
      const pane = /^section\[data-tab="svc:([a-z]+)"\]$/.exec(selector)
      if (pane && visibleTabs.has(pane[1])) return { classList: { contains: name => name === 'visible' } }
      if (selector === 'section[data-tab="combined"]' && combinedVisible) return { classList: { contains: name => name === 'visible' } }
      return null
    } },
    Date: class extends Date { static now() { return now } },
    setTimeout(fn, delay) { const id = ++sequence; timers.set(id, { fn, at: now + delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    EVENT_FASTPATH_SERVICES: ['tg', 'max', 'ydx'],
    UNREAD_POLL_BASE_MS: 5000,
    UNREAD_POLL_MM_MS: 15000,
    eventFastpathSettings: () => Object.assign({ enabled: true, debounceMs: 250, safetyPollSeconds: 30, maxStallReloadScans: 3 }, options.settings || {}),
    eventFastpathArmed: id => armed[id] === true,
    eventFastpathBlindService: id => blind[id] === true,
    eventFastpathPartialService: id => partial[id] === true,
    eventFastpathWatcherHealthy: id => healthy[id] !== false,
    eventFastpathEnsureArmed() {},
    pollUnreadService: async svc => { polls.push(svc.id) },
    refreshUnreadPresentation() {},
    refreshSelectedUnread: async () => {}
  })
  // Реальный расчёт каденции из renderer-core/scheduler.js, а не копии из
  // текста renderer.js: стенд проверяет тот же файл, что грузит index.html.
  loadRendererCore(ctx, ['scheduler.js'])
  const names = [
    'scheduleUnreadPolling', 'pollUnread', 'runUnreadJob', 'unreadViewState',
    'eventFastpathStats', 'eventFastpathEntry', 'eventFastpathEntries', 'eventFastpathWatch',
    'eventFastpathPinKeys', 'eventFastpathTitleKey', 'tgVerifiedPeerId', 'telemostChatIdFromUrl',
    'eventFastpathGuestBusy', 'eventFastpathPinsFor',
    'eventFastpathSweep', 'eventFastpathCoverage', 'eventFastpathReport', 'notificationDeliveryStatus',
    'maxStallState', 'maxStallReloadSettings', 'maxStallReport',
    'maxPinAliases', 'maxPinAliasCounts', 'maxPinSafeAliases'
  ]
  for (const name of names) vm.runInContext(extract(name), ctx)
  return {
    ctx, state, timers, polls, coverage: { armed, blind, partial, healthy },
    async tick(ms) {
      now += ms
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn() }
      await flush()
    }
  }
}

test('P2-06: неполный список одного сервиса не ускоряет остальные', () => {
  const h = cadenceHarness({ armed: { tg: true, max: true }, partial: { tg: true }, trustedAt: { max: 999000 } })
  h.state.unreadPollLastAt = { tg: 999000, max: 999000, mm: 999000 }
  // Частичный список TG — короткий интервал только у него.
  assert.equal(h.ctx.unreadServiceIntervalMs('tg'), 5000)
  // Покрытый MAX со свежим достоверным счётчиком — страховочная пауза.
  assert.equal(h.ctx.unreadServiceIntervalMs('max'), 30000)
  // Mattermost не наследует чужой частый цикл: у него свой пол (API 30 с).
  assert.equal(h.ctx.unreadServiceIntervalMs('mm'), 15000)
  // Ближайший срок — у TG; остальные ждут своего часа и не попадают в проход.
  assert.equal(h.ctx.unreadPollWaitMs(999000), 5000)
  assert.deepEqual(Array.from(h.ctx.unreadPollDueServices(999000)), [], 'чужие сроки ещё не наступили')
  assert.deepEqual(Array.from(h.ctx.unreadPollDueServices(1004000)), ['tg'])
  assert.deepEqual(Array.from(h.ctx.unreadPollDueServices(1010000)), ['tg'])
  assert.deepEqual(Array.from(h.ctx.unreadPollDueServices(1014000)), ['tg', 'mm'])
  assert.deepEqual(Array.from(h.ctx.unreadPollDueServices(1029000)), ['tg', 'max', 'mm'])
  // TG «прозрел»: его интервал становится страховочным, каденция остальных та же.
  h.coverage.partial.tg = false
  h.ctx.unreadCounterNoteTrusted('tg', 999000)
  assert.equal(h.ctx.unreadServiceIntervalMs('tg'), 30000)
  assert.equal(h.ctx.unreadServiceIntervalMs('mm'), 15000)
  assert.equal(h.ctx.unreadPollIntervalMs(), 15000, 'ближайший срок теперь у MM')
})

test('P2-06: покрытый сервис без достоверного счётчика ускоряется один', () => {
  const h = cadenceHarness({ armed: { tg: true, max: true }, trustedAt: { tg: 995000 } })
  // MAX покрыт наблюдателем, но достоверного ответа от него ещё не было:
  // длинная пауза не подтверждена.
  assert.equal(h.ctx.unreadServiceIntervalMs('max'), 5000)
  h.ctx.unreadCounterNoteTrusted('max')
  assert.equal(h.ctx.unreadServiceIntervalMs('max'), 30000)
  // Счётчик постарел (61 с > 2 × 30 с) — короткий интервал снова только у MAX.
  h.state.unreadCounterTrustedAt.max = 1000000 - 61000
  assert.equal(h.ctx.unreadServiceIntervalMs('max'), 5000)
  assert.equal(h.ctx.unreadServiceIntervalMs('tg'), 30000, 'у TG свой свежий счётчик')
  h.state.unreadPollLastAt = { tg: 999000, max: 999000, mm: 999000 }
  assert.deepEqual(Array.from(h.ctx.unreadPollDueServices(1004000)), ['max'], 'ускорен только MAX')
  assert.deepEqual(Array.from(h.ctx.unreadPollDueServices(1029000)), ['tg', 'max', 'mm'], 'страховочные сроки наступают у каждого свои')
  assert.equal(h.ctx.unreadPollPlan(999000).find(p => p.serviceId === 'mm').nextAt, 1014000, 'MM ждёт свои 15 с, а не чужой 5-секундный цикл')
})

test('P2-06: возраст последнего достоверного счётчика виден и растёт', () => {
  const h = cadenceHarness({ services: ['tg', 'max'] })
  assert.equal(h.ctx.unreadCounterAgeMs('tg'), null, 'до ответа возраст неизвестен, а не ноль')
  h.ctx.unreadCounterNoteTrusted('tg', 999000)
  assert.equal(h.ctx.unreadCounterAgeMs('tg'), 1000)
  assert.equal(h.ctx.unreadCounterAgeMs('tg', 1044000), 45000, 'счётчик стареет без новых ответов')
  assert.deepEqual({ ...h.ctx.unreadCounterAges(1044000) }, { tg: 45000, max: null })
  // Метрика доступна в диагностическом отчёте и не содержит идентификаторов чатов.
  const report = h.ctx.eventFastpathReport()
  assert.equal(report.counterAgeMs.tg, 1000)
  assert.equal(report.counterAgeMs.max, null)
  assert.deepEqual(report.pollPlan.map(p => [p.serviceId, p.intervalMs, p.covered]), [['tg', 5000, false], ['max', 5000, false]])
})

test('P2-06: видимая вкладка и открытый чат «Сборной» читаются коротким интервалом', () => {
  const h = cadenceHarness({ armed: { tg: true, max: true }, trustedAt: { tg: 1000000, max: 1000000 }, visibleTabs: ['max'] })
  // Видимая вкладка: пользователь видит бейдж, редкая страховка неуместна.
  assert.equal(h.ctx.unreadServiceIntervalMs('max'), 5000)
  assert.equal(h.ctx.unreadServiceIntervalMs('tg'), 30000, 'скрытый покрытый — страховочная пауза')
  // «Сборная» с выбранным чатом MAX — тот же видимый случай, без чужого цикла.
  const c = cadenceHarness({ services: ['max'], armed: { max: true }, trustedAt: { max: 1000000 }, combinedVisible: true })
  c.state.cfg.pinned = [{ id: 'p1', serviceId: 'max' }]
  c.state.activePinId = 'p1'
  assert.equal(c.ctx.unreadServiceIntervalMs('max'), 5000)
  c.state.activePinId = ''
  assert.equal(c.ctx.unreadServiceIntervalMs('max'), 30000, 'без выбранного чата — снова страховка')
})

test('P2-06: ydx без подтверждённого наблюдателя не уходит на страховочную паузу', () => {
  const h = cadenceHarness({
    services: ['tg', 'ydx'],
    armed: { tg: true, ydx: true },
    trustedAt: { tg: 1000000, ydx: 1000000 },
    healthy: { tg: true, ydx: false }
  })
  h.state.unreadPollLastAt = { tg: 999000, ydx: 999000 }
  // TG покрыт здоровым наблюдателем — страховочная пауза.
  assert.equal(h.ctx.unreadServiceCovered('tg'), true)
  assert.equal(h.ctx.unreadServiceIntervalMs('tg'), 30000)
  // ydx взведён, но событий не даёт — короткий интервал, не больше 10 с.
  assert.equal(h.ctx.unreadServiceCovered('ydx'), false)
  assert.equal(h.ctx.unreadServiceIntervalMs('ydx'), 5000)
  assert.ok(h.ctx.unreadServiceIntervalMs('ydx') <= 10000)
  // Ближайший срок — ydx: он один просыпается каждые 5 с, TG ждёт свои 30 с.
  assert.equal(h.ctx.unreadPollWaitMs(999000), 5000)
  assert.deepEqual(Array.from(h.ctx.unreadPollDueServices(1004000)), ['ydx'])
  // Наблюдатель подтвердил себя событием — сервис переходит на общую страховку.
  h.coverage.healthy.ydx = true
  assert.equal(h.ctx.unreadServiceCovered('ydx'), true)
  assert.equal(h.ctx.unreadServiceIntervalMs('ydx'), 30000)
})

test('P2-06: здоровье наблюдателя — свежий ответ, отказ и первое событие ydx', () => {
  let now = 1000000
  class Clock extends Date { static now() { return now } }
  const state = {
    eventFastpath: {
      tg: { active: true, armed: true, armedAt: now - 1000, lastOkAt: now - 500, events: 0 },
      ydx: { active: true, armed: true, armedAt: now - 1000, lastOkAt: now - 500, events: 0 },
      max: { active: true, armed: false, lastOkAt: now - 500, events: 5 }
    }
  }
  const ctx = vm.createContext({ state, Date: Clock, EVENT_FASTPATH_DEFAULTS: { idleMs: 30000 } })
  for (const name of ['eventFastpathEntries', 'eventFastpathEntry', 'eventFastpathWatcherHealthy']) vm.runInContext(extract(name), ctx)
  assert.equal(ctx.eventFastpathWatcherHealthy('tg'), true, 'тихий TG с живым idle-ответом покрыт')
  assert.equal(ctx.eventFastpathWatcherHealthy('ydx'), false, 'ydx без событий не подтверждён')
  state.eventFastpath.ydx.events = 1
  assert.equal(ctx.eventFastpathWatcherHealthy('ydx'), true, 'первая пачка событий подтверждает наблюдатель')
  state.eventFastpath.ydx.lastOkAt = now - 61000
  assert.equal(ctx.eventFastpathWatcherHealthy('ydx'), false, 'зависший цикл (молчит дольше 2×idle) не покрытие')
  state.eventFastpath.tg.lastFailureAt = now
  assert.equal(ctx.eventFastpathWatcherHealthy('tg'), false, 'отказ новее последнего ответа не покрытие')
  assert.equal(ctx.eventFastpathWatcherHealthy('max'), false, 'невзведённый наблюдатель не покрыт')
})

test('P2-06: отказ наблюдателя снимает мёртвый entry и не глушит повторный арм', () => {
  const state = { eventFastpath: { ydx: { active: true, armed: true, lastOkAt: 995000, events: 3 } } }
  const retries = []
  const ctx = vm.createContext({
    state, Date, console,
    setTimeout(fn, delay) { retries.push({ fn, delay }); return retries.length },
    clearTimeout() {},
    EVENT_FASTPATH_DEFAULTS: { retryMs: 3000 },
    eventFastpathReschedule() {},
    maxStallNoteScan() {}
  })
  for (const name of ['eventFastpathStats', 'eventFastpathEntries', 'eventFastpathEntry', 'eventFastpathUnavailable']) vm.runInContext(extract(name), ctx)
  ctx.eventFastpathUnavailable('ydx', 'NO_CONTAINER')
  // Раньше active/armed оставались true, повторный арм возвращал true и ничего
  // не переустанавливал — событийный путь был мёртв, а coverage полным.
  assert.equal(state.eventFastpath.ydx, undefined, 'мёртвый наблюдатель снят')
  assert.equal(state.eventFastpathStats.failures, 1)
  assert.equal(state.eventFastpathStats.lastFailure, 'NO_CONTAINER')
  assert.equal(retries.length, 1, 'повторный арм запланирован')
  assert.equal(retries[0].delay, 3000)
})

test('фокус окна, возврат видимости и вкладка «Избранное» дают немедленный опрос всех сервисов', async () => {
  const timers = []
  let sequence = 0
  const polls = []
  const listeners = { window: {}, document: {} }
  const state = { cfg: { services: [{ id: 'tg' }, { id: 'max' }, { id: 'ydx' }] }, foregroundUnreadTimer: null }
  const ctx = vm.createContext({
    state, Date, console,
    setTimeout(fn, delay) { const id = ++sequence; timers.push({ id, fn, delay }); return id },
    clearTimeout(id) { const index = timers.findIndex(timer => timer.id === id); if (index >= 0) timers.splice(index, 1) },
    pollUnread: async options => { polls.push(options.services) },
    scheduleUnreadPolling() {},
    eventFastpathEnsureArmed() {},
    window: { addEventListener(type, fn) { listeners.window[type] = fn } },
    document: { addEventListener(type, fn) { listeners.document[type] = fn }, visibilityState: 'visible', hidden: false }
  })
  for (const name of ['scheduleForegroundUnreadPoll', 'initForegroundUnreadPolling']) vm.runInContext(extract(name), ctx)
  vm.runInContext('const UNREAD_FOREGROUND_DEBOUNCE_MS = 400', ctx)
  ctx.initForegroundUnreadPolling()
  // Возврат фокуса и visibilitychange приходят парой — debounce склеивает их
  // в один проход, а не в два опроса всех сервисов.
  listeners.window.focus()
  listeners.document.visibilitychange()
  assert.equal(timers.length, 1, 'серия событий даёт один опрос')
  assert.ok(timers[0].delay >= 300 && timers[0].delay <= 500, 'debounce 300–500 мс')
  state.foregroundUnreadTimer = null
  timers.shift().fn()
  await flush()
  assert.equal(polls.length, 1)
  assert.deepEqual(Array.from(polls[0]), ['tg', 'max', 'ydx'], 'опрос всех сервисов, без ожидания сроков')
})

test('фокус внутри гостя (webview) не запускает опрос всех сервисов', async () => {
  const timers = []
  let sequence = 0
  const listeners = { window: {}, document: {} }
  const state = { cfg: { services: [{ id: 'tg' }] }, foregroundUnreadTimer: null }
  const doc = { addEventListener(type, fn) { listeners.document[type] = fn }, visibilityState: 'visible', hidden: false, activeElement: { tagName: 'WEBVIEW' } }
  const ctx = vm.createContext({
    state, Date, console,
    setTimeout(fn, delay) { const id = ++sequence; timers.push({ id, fn, delay }); return id },
    clearTimeout() {},
    pollUnread: async () => {},
    scheduleUnreadPolling() {},
    eventFastpathEnsureArmed() {},
    window: { addEventListener(type, fn) { listeners.window[type] = fn } },
    document: doc
  })
  for (const name of ['scheduleForegroundUnreadPoll', 'initForegroundUnreadPolling']) vm.runInContext(extract(name), ctx)
  vm.runInContext('const UNREAD_FOREGROUND_DEBOUNCE_MS = 400', ctx)
  ctx.initForegroundUnreadPolling()
  // Клик в гостя: фокус на <webview>, оболочка не «вернулась». Тяжёлый опрос
  // всех сервисов здесь блокировал бы отрисовку активной пин-вьюхи.
  listeners.window.focus()
  listeners.document.visibilitychange()
  assert.equal(timers.length, 0, 'фокус гостя не заказывает опрос')
  // Возврат в оболочку (фокус на DOM-элементе) снова разрешает опрос.
  doc.activeElement = { tagName: 'BODY' }
  listeners.window.focus()
  assert.equal(timers.length, 1, 'обычный фокус оболочки опрос заказывает')
})

test('переключение на вкладку «Избранное» запрашивает немедленный опрос', () => {
  const calls = []
  const section = { dataset: { tab: 'combined' }, classList: { toggle() {} } }
  const content = {
    children: [section],
    querySelector: selector => selector === 'section[data-tab="combined"]' ? section : null,
    appendChild(child) { this.children.push(child); return child }
  }
  const state = { cfg: { services: [], pinned: [] }, svcViews: {}, pinViews: {}, combinedBuilt: true, settingsActive: false }
  const ctx = vm.createContext({
    state, document: {
      getElementById: id => id === 'content' ? content : null,
      querySelectorAll: () => [],
      querySelector: () => null
    },
    buildSection: id => ({ dataset: { tab: id }, classList: { toggle() {} } }),
    buildSettings() {},
    scheduleForegroundUnreadPoll: reason => calls.push(reason),
    renderChatList() {}
  })
  vm.runInContext(extract('activateTab'), ctx)
  ctx.activateTab('combined')
  assert.deepEqual(calls, ['combined'])
  // Переключение на вкладку сервиса ручной опрос не заказывает: это делает
  // focus/visible или сама каденция сервиса.
  calls.length = 0
  ctx.activateTab('settings')
  assert.deepEqual(calls, [])
})

test('гостевой код fastpath собирается с поиском контейнера и парсится', async () => {
  let captured = ''
  const entry = { view: { executeJavaScript: async source => { captured = source; return '{"ok":true,"rows":0}' } } }
  const ctx = vm.createContext({ entry, JSON, Promise, console })
  for (const name of ['__chatHubFastpathFindContainer', '__chatHubFastpathWait', 'eventFastpathGuestCall']) {
    vm.runInContext(extract(name), ctx)
  }
  await ctx.eventFastpathGuestCall(entry, {
    serviceId: 'ydx', containers: ['.x'], rows: ['.yamb-chat-list-item'],
    rowProbe: '.yamb-chat-list-item', watch: { titles: ['chat'] }, installOnly: true
  })
  // Без сериализованного помощника гость падал бы ReferenceError уже после
  // установки — событийный путь молчал бы, как на живом DEV.
  assert.match(captured, /const __chatHubFastpathFindContainer = function/)
  new vm.Script(captured)
})

test('ydx: контейнер списка находится и при смене класса (NO_CONTAINER не возвращается)', () => {
  const ctx = vm.createContext({})
  vm.runInContext(extract('__chatHubFastpathFindContainer'), ctx)
  const cfg = {
    containers: ['.ui-scroller.ui-virtual-list__scroller', '.yamb-sidebar__chat-list', '.ui-virtual-list__scroller'],
    rows: ['.yamb-chat-list-item'],
    rowProbe: '.yamb-chat-list-item'
  }
  const doc = root => ({ body: {}, documentElement: {}, querySelectorAll: selector => root.querySelectorAll(selector), querySelector: selector => root.querySelector(selector) })
  // Живой DEV: в DOM есть .yamb-chat-list-item и .ui-virtual-list__scroller
  // (без составного .ui-scroller.ui-virtual-list__scroller).
  const rows = Array.from({ length: 4 }, (_, index) => element('div', 'yamb-chat-list-item', 'chat ' + index))
  const scroller = element('div', 'ui-virtual-list__scroller', '', rows)
  scroller.scrollHeight = 500; scroller.clientHeight = 300
  const live = doc(element('document', '', '', [element('aside', '', '', [scroller])]))
  assert.equal(ctx.__chatHubFastpathFindContainer(cfg, live), scroller, 'класс .ui-virtual-list__scroller найден')
  // Разметка переименована: классы контейнера не совпадают ни с одним
  // кандидатом. Раньше это давало NO_CONTAINER; теперь фолбэк поднимается от
  // строки к прокручиваемому родителю.
  const renamedRows = Array.from({ length: 4 }, (_, index) => element('div', 'yamb-chat-list-item', 'chat ' + index))
  const renamed = element('div', 'yamb-chat-list', '', renamedRows)
  renamed.scrollHeight = 800; renamed.clientHeight = 300
  renamed.parentElement = element('aside')
  for (const row of renamedRows) row.parentElement = renamed
  const renamedDoc = doc(element('document', '', '', [renamed]))
  assert.equal(ctx.__chatHubFastpathFindContainer(cfg, renamedDoc), renamed, 'фолбэк по строкам, а не NO_CONTAINER')
  // Пустая страница (вход/скелет) — честный NO_CONTAINER, не выдуманный список.
  assert.equal(ctx.__chatHubFastpathFindContainer(cfg, doc(element('document', '', '', [element('aside')]))), null)
})

test('P2-06: событие обновляет только свой сервис и не двигает чужой срок', async () => {
  const h = cadenceHarness({ services: ['tg', 'max'], armed: { tg: true, max: true }, trustedAt: { tg: 1000000, max: 1000000 } })
  h.state.cfg.pinned = [{ id: 'p1', serviceId: 'tg', url: 'https://fixture.invalid/k/#111' }]
  h.state.unreadPollLastAt = { tg: 999000, max: 999000 }
  const swept = await h.ctx.eventFastpathSweep('tg', [{ pid: '111', title: 'chat' }])
  assert.deepEqual(Array.from(swept), ['p1'])
  assert.deepEqual(h.polls, ['tg'], 'событие читает только свой сервис')
  assert.equal(h.state.unreadPollLastAt.max, 999000, 'чужой срок не сдвинут')
  assert.equal(h.state.unreadPollLastAt.tg, 999000, 'событие не заменяет страховочный скан')
  // Событие не создаёт «должный» проход: оба сервиса ждут своих сроков, и
  // ближайшая проверка остаётся страховочной, а не событийной.
  assert.deepEqual(Array.from(h.ctx.unreadPollDueServices(1000000)), [], 'событие не двигает расписание')
  assert.equal(h.ctx.unreadPollWaitMs(1000000), 29000)
})

test('P2-06: планировщик просыпается к ближайшему сроку и опрашивает только должные сервисы', async () => {
  const h = cadenceHarness({ now: 999000, armed: { tg: true, max: true }, partial: { tg: true }, trustedAt: { max: 999000 } })
  h.state.unreadPollLastAt = { tg: 999000, max: 999000, mm: 999000 }
  h.ctx.scheduleUnreadPolling()
  assert.equal(h.timers.size, 1)
  assert.equal([...h.timers.values()][0].at, 1004000, 'таймер — на ближайший срок TG')
  await h.tick(5000)
  assert.deepEqual(h.polls, ['tg'], 'в проход попал только неполный источник')
  assert.equal(h.state.unreadPollLastAt.tg, 1004000, 'своя проверка отмечена')
  assert.equal(h.state.unreadPollLastAt.max, 999000)
  assert.equal(h.state.unreadPollLastAt.mm, 999000)
  assert.equal([...h.timers.values()][0].at, 1009000, 'следующий срок — снова TG')
  await h.tick(5000)
  assert.deepEqual(h.polls, ['tg', 'tg'])
  await h.tick(5000)
  assert.deepEqual(h.polls, ['tg', 'tg', 'tg', 'mm'], 'MM приходит по своему сроку, а не по чужому')
})

test('P2-06: должный сервис не получает второй физический вызов и укладывается в бюджет', async () => {
  const h = harness(['max']), stuck = deferred()
  h.replies.max = () => stuck.promise
  const first = h.ctx.pollUnread({ services: ['max'] })
  await flush()
  const second = h.ctx.pollUnread({ services: ['max'] })
  await flush()
  assert.equal(h.calls.max, 1, 'повторный проход ждёт тот же физический вызов')
  await h.tick(5000)
  await Promise.all([first, second])
  assert.equal(h.state.unreadJobs.size, 0, 'бюджет задачи освобождает планировщик')
  stuck.reject(Error('late')); await flush()
  assert.equal(h.state.unreadTotals.max, undefined, 'поздний ответ снятой задачи не применяется')
})
