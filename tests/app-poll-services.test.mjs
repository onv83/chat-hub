// Опрос каждого сервиса: MM API, TG/MAX/YDX webview-экстракторы и то, как их
// ответы превращаются в строки, упоминания, вкладки и журнал сеанса.
//
// Контракт:
//   • MM: канал — mention_count реальные @; D/G — mention_count равен числу
//     непрочитанных, поэтому @ для них принудительно 0; вкладка — из API
//     /users/me/teams/unread;
//   • TG: отдельного счётчика упоминаний нет — красный бейдж строки и есть @;
//   • MAX: только число, отдельных @ нет;
//   • YDX: badge и hasUnreadMentions из React-пропсов; badge=0 + флаг = 1;
//   • auth/unknown/stale не превращаются в «нет новых» и не затирают
//     последние достоверные счётчики.
//
// Синтетика: управляемые часы, поддельный DOM/HTTP, без сети и Electron.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {
  sandbox, makeClock, extractFunction, el, docWith, docWithSelectors,
  tabFixture, flush
} from './app-poll-support.mjs'
import { listFixture } from './synthetic-dom.mjs'

const plain = value => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

/* ================= MM API ================= */

function mmApiHarness(pins, routes) {
  const clock = makeClock(100000)
  const state = {
    cfg: { services: [{ id: 'mm' }], pinned: pins, activity: {} },
    svcViews: {}, pinViews: {}, mmPinCounts: {}, lastMsgPreview: {}, lastMsgAt: {},
    lastMsgText: {}, lastMsgDayOnly: {}, lastMsgSource: {}, msgAuth: {}, unreadJobs: new Map(),
    unreadRevisions: {}, mmChannelsAt: 0, mmTabCountsAt: 0, svcTabTotals: {}
  }
  const requests = []
  const view = {
    isConnected: true, addEventListener() {}, removeEventListener() {},
    executeJavaScript(script) { return new vm.Script(script).runInContext(guest) }
  }
  state.svcViews.mm = view
  const guest = vm.createContext({
    URL,
    location: { origin: 'https://fixture.invalid' },
    fetch: async (url, opts) => {
      requests.push(url)
      assert.ok(!opts || !opts.method || opts.method === 'GET', 'MM metadata is read-only')
      const data = routes(url)
      if (data instanceof Error) throw data
      if (data === undefined) throw new Error('unexpected MM request: ' + url)
      return { ok: true, json: async () => data }
    }
  })
  const badges2 = []
  const ctx = sandbox([
    'mmLastPosts', 'mmTabCounts', 'runUnreadJob', 'unreadViewState', 'unreadGuestCall',
    'recoverStaleMmGuest', 'restorePreviewAuthor', 'mergeLastMessageTime', 'favoritesOf', 'fmtChatWhen'
  ], {
    state, Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    document: { querySelector: () => null }, svcViewFor: () => view,
    saveConfig: async () => {}, noteServiceTimeFallback: () => {},
    updateBadge2: (...args) => badges2.push(args), updateBadge: () => {}
  })
  return { ctx, state, requests, badges2, clock }
}

function mmRoutes({ channels, teams = [{ id: 'team', name: 'alpha' }], unread }) {
  return url => {
    if (url === '/api/v4/users/me') return { id: 'self' }
    if (url === '/api/v4/users/self/channels') return channels
    if (url === '/api/v4/users/self/teams') return teams
    if (url === '/api/v4/users/username/peer') return { id: 'peer', username: 'peer' }
    let m = url.match(/^\/api\/v4\/users\/self\/channels\/([^/]+)\/unread$/)
    if (m) return unread[m[1]]
    m = url.match(/^\/api\/v4\/channels\/([^/]+)\/posts\?per_page=1$/)
    if (m) return { order: [], posts: {} }
    m = url.match(/^\/api\/v4\/users\/([^/]+)$/)
    if (m) return { id: m[1], username: 'user-' + m[1] }
    return undefined
  }
}

const MM_PINS = [
  { id: 'channel', serviceId: 'mm', title: 'Channel', url: 'https://fixture.invalid/alpha/channels/room' },
  { id: 'dm', serviceId: 'mm', title: 'DM', url: 'https://fixture.invalid/alpha/messages/@peer' },
  { id: 'group', serviceId: 'mm', title: 'Group', url: 'https://fixture.invalid/alpha/messages/group-name' }
]

test('SVC-MM-01 API: канал отдаёт настоящий mention_count', async () => {
  const channels = [
    { id: 'c-o', team_id: 'team', type: 'O', name: 'room', last_post_at: 1000 }
  ]
  const h = mmApiHarness([MM_PINS[0]], mmRoutes({
    channels,
    unread: { 'c-o': { channel_id: 'c-o', team_id: 'team', msg_count: 4, mention_count: 2 } }
  }))
  await h.ctx.mmLastPosts()
  assert.deepEqual(plain(h.state.mmPinCounts.channel) && {
    count: h.state.mmPinCounts.channel.count, mentions: h.state.mmPinCounts.channel.mentions
  }, { count: 4, mentions: 2 })
})

test('SVC-MM-02 API: D и G с mention_count == msg_count не дают ложного @', async () => {
  const channels = [
    { id: 'c-d', team_id: '', type: 'D', name: 'peer__self', last_post_at: 1000 },
    { id: 'c-g', team_id: '', type: 'G', name: 'group-name', last_post_at: 1000 }
  ]
  const h = mmApiHarness([MM_PINS[1], MM_PINS[2]], mmRoutes({
    channels,
    unread: {
      'c-d': { channel_id: 'c-d', team_id: '', msg_count: 5, mention_count: 5 },
      'c-g': { channel_id: 'c-g', team_id: '', msg_count: 6, mention_count: 6 }
    }
  }))
  await h.ctx.mmLastPosts()
  assert.equal(h.state.mmPinCounts.dm.count, 5)
  assert.equal(h.state.mmPinCounts.dm.mentions, 0, 'D: mention_count — это не @')
  assert.equal(h.state.mmPinCounts.group.count, 6)
  assert.equal(h.state.mmPinCounts.group.mentions, 0, 'G: mention_count — это не @')
})

test('SVC-MM-03 API: отсутствующий/битый unread не обнуляет последний снимок', async () => {
  const channels = [{ id: 'c-o', team_id: 'team', type: 'O', name: 'room', last_post_at: 1000 }]
  const h = mmApiHarness([MM_PINS[0]], mmRoutes({
    channels,
    unread: { 'c-o': { channel_id: 'c-o', team_id: 'team', msg_count: 4 } }
  }))
  h.state.mmPinCounts.channel = { count: 7, mentions: 1, observedAt: 90000 }
  await h.ctx.mmLastPosts()
  assert.deepEqual(plain(h.state.mmPinCounts.channel), { count: 7, mentions: 1, observedAt: 90000 })
})

test('SVC-MM-04 API вкладки: сумма по командам; дубль team_id — unknown, а не удвоение', async () => {
  const h = mmApiHarness([], () => undefined)
  let reply = [
    { team_id: 'a', msg_count: 3, mention_count: 1 },
    { team_id: 'b', msg_count: 2, mention_count: 0 }
  ]
  const guest = vm.createContext({
    fetch: async url => {
      assert.equal(url, '/api/v4/users/me/teams/unread')
      return { ok: true, json: async () => reply }
    }
  })
  h.state.svcViews.mm.executeJavaScript = script => new vm.Script(script).runInContext(guest)
  await h.ctx.mmTabCounts()
  assert.deepEqual(plain(h.state.svcTabTotals.mm), { t: 5, m: 1 })
  assert.deepEqual(plain(h.badges2.at(-1)), ['mm', 5, 1])
  // Прошло 30 с; повторный ответ с дублем команды обязан быть отброшен.
  const at = h.state.mmTabCountsAt
  await h.clock.tick(30001)
  reply = [
    { team_id: 'a', msg_count: 100, mention_count: 100 },
    { team_id: 'a', msg_count: 100, mention_count: 100 }
  ]
  await h.ctx.mmTabCounts()
  assert.deepEqual(plain(h.state.svcTabTotals.mm), { t: 5, m: 1 })
  assert.equal(h.state.mmTabCountsAt, at)
})

/* ================= MM webview ================= */

function mmDomHarness() {
  const sidebar = el('div', { id: 'SidebarContainer' })
  const channelLi = el('li', { class: 'unread' })
  channelLi.appendChild(el('a', { href: '/team/channels/town-square' }))
  const channelBadge = el('span', { class: 'badge' }); channelBadge.textContent = '2'
  channelLi.appendChild(channelBadge)
  sidebar.appendChild(channelLi)
  const dmLi = el('li', { class: 'unread' })
  dmLi.appendChild(el('a', { href: '/team/messages/@peer' }))
  const dmBadge = el('span', { class: 'badge' }); dmBadge.textContent = '5'
  dmLi.appendChild(dmBadge)
  sidebar.appendChild(dmLi)
  return { sidebar, doc: docWith(sidebar) }
}

test('SVC-MM-05 webview: канал — @, личный чат — число, D/G не превращаются в @', async () => {
  const { doc } = mmDomHarness()
  const ctx = sandbox(['__chatHubMmUnread', '__chatHubMmAuthScreen'], {
    document: doc, window: {}, __chatHubBoundedAvatar: async () => null
  })
  const favs = [
    { id: 'channel', url: 'https://fixture.invalid/team/channels/town-square', title: 'Channel' },
    { id: 'dm', url: 'https://fixture.invalid/team/messages/@peer', title: 'DM' }
  ]
  const payload = JSON.parse(await ctx.__chatHubMmUnread(favs))
  const channel = payload.favs.find(f => f.id === 'channel')
  const dm = payload.favs.find(f => f.id === 'dm')
  assert.deepEqual({ count: channel.count, mentions: channel.mentions }, { count: null, mentions: 2 })
  assert.deepEqual({ count: dm.count, mentions: dm.mentions }, { count: 5, mentions: 0 })
  // dmMentions — суммарный счётчик личных для резервного чипа вкладки; он не
  // должен попадать в строку как @ (это проверяет SVC-MM-02 и SVC-MM-09).
  assert.equal(payload.dmMentions, 5)
  assert.equal(payload.dmUnread, true)
  assert.equal(payload.auth, undefined)
})

test('SVC-MM-06 webview: экран входа — auth:true и пустые favs, а не нули', async () => {
  const doc = docWithSelectors({ 'input[type="password"]': el('input', { type: 'password' }) })
  const ctx = sandbox(['__chatHubMmUnread', '__chatHubMmAuthScreen'], {
    document: doc, window: {}, __chatHubBoundedAvatar: async () => null
  })
  const payload = JSON.parse(await ctx.__chatHubMmUnread([{ id: 'x', url: 'https://fixture.invalid/a/channels/b', title: 'X' }]))
  assert.deepEqual(payload.favs, [])
  assert.equal(payload.auth, true)
  assert.equal(payload.dmMentions, 0)
  assert.equal(payload.dmUnread, false)
})

/* ================= Telegram ================= */

function tgRow({ pid = '555', title = 'TG Room', badge = '', red = false, href = '#555' } = {}) {
  return {
    getAttribute(name) { return name === 'data-peer-id' ? pid : name === 'href' ? href : '' },
    getBoundingClientRect() { return { width: 120, height: 42 } },
    querySelector(selector) {
      if (selector === '.peer-title') return { textContent: title, getAttribute() { return pid } }
      if (selector === '.message-time') return { textContent: '10:00' }
      if (selector === '.dialog-subtitle-badge-unread') return { textContent: badge, className: red ? 'badge danger' : 'badge' }
      return null
    },
    cloneNode() { return this }
  }
}

function tgHarness(rows) {
  const doct = { querySelectorAll: selector => (selector === 'a.row-clickable[href^="#"]' ? rows : []), querySelector: () => null }
  return sandbox(['__chatHubTgUnread', '__chatHubTgAuthScreen'], {
    document: doct, window: {}, URL,
    getComputedStyle: node => ({
      display: 'block', visibility: 'visible',
      backgroundColor: node && node.className === 'badge danger' ? 'rgb(240, 50, 50)' : 'rgba(0, 0, 0, 0)'
    }),
    __chatHubScanRows: async collect => collect()
  })
}

test('SVC-TG-01 упоминания: красный бейдж строки — это @; серый бейдж — только число', async () => {
  const red = tgHarness([tgRow({ badge: '4', red: true })])
  const redOut = JSON.parse(await red.__chatHubTgUnread([{ id: 't', url: 'https://web.telegram.org/k/#555', title: 'TG Room', pid: '555' }], false))
  assert.equal(redOut.favs[0].count, 4)
  assert.equal(redOut.favs[0].mentions, 4)
  assert.equal(redOut.observedTotals.mentions, 4)

  const gray = tgHarness([tgRow({ badge: '7', red: false })])
  const grayOut = JSON.parse(await gray.__chatHubTgUnread([{ id: 't', url: 'https://web.telegram.org/k/#555', title: 'TG Room', pid: '555' }], false))
  assert.equal(grayOut.favs[0].count, 7)
  assert.equal(grayOut.favs[0].mentions, 0)
})

test('SVC-TG-02 упоминания: маркер «@» без числа считается одним упоминанием', async () => {
  const ctx = tgHarness([tgRow({ badge: '@', red: true })])
  const out = JSON.parse(await ctx.__chatHubTgUnread([{ id: 't', url: 'https://web.telegram.org/k/#555', title: 'TG Room', pid: '555' }], false))
  assert.equal(out.favs[0].count, 0)
  assert.equal(out.favs[0].mentions, 1)
  assert.equal(out.favs[0].unread, true)
})

test('SVC-TG-03 webview: экран входа — auth:true, без выдуманного нуля', async () => {
  const ctx = sandbox(['__chatHubTgUnread', '__chatHubTgAuthScreen'], {
    document: docWithSelectors({ 'input[type="tel"]': el('input', { type: 'tel' }) }),
    window: {}, URL, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    __chatHubScanRows: async collect => collect()
  })
  const out = JSON.parse(await ctx.__chatHubTgUnread([], false))
  assert.deepEqual(out.favs, [])
  assert.equal(out.auth, true)
  assert.deepEqual(out.observedTotals, null)
})

/* ================= MAX ================= */

function maxRow(name, count, preview = '') {
  return {
    cloneNode() { return this },
    getBoundingClientRect() { return { width: 120, height: 42 } },
    querySelector(selector) {
      if (selector === 'span.name' || selector === 'h3.title') return { textContent: name }
      if (selector === 'span.text.svelte-q2jdqb') return { textContent: preview }
      return null
    },
    querySelectorAll(selector) { return selector.includes('.indicator') ? [{ textContent: String(count) }] : [] }
  }
}

function maxHarness(rows, session = null) {
  // 0.6.1: __chatHubMaxUnread сам зовёт __chatHubMaxSession, поэтому подменить
  // его стабом нельзя — состояние задаём реальным DOM-признаком (поле tel на
  // завершённой странице).
  const document = {
    readyState: session ? 'complete' : '',
    querySelectorAll(selector) {
      if (selector === 'aside div.item') return rows
      if (session && selector === 'input[type=tel]') return [{}]
      return []
    },
    body: { innerText: '' }
  }
  return sandbox(['__chatHubMaxUnread'], {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null,
    formatMaxPreview: (text, author) => (author ? author + ': ' : '') + text
  })
}

test('SVC-MAX-01 только число: counter даёт count, mentions всегда 0', async () => {
  const ctx = maxHarness([maxRow('MAX room', 5, 'hello')])
  const out = JSON.parse(await ctx.__chatHubMaxUnread([{ id: 'm', title: 'MAX room' }], false))
  assert.equal(out.favs[0].count, 5)
  assert.equal(out.favs[0].mentions, 0)
  assert.equal(out.observedTotals.total, 5)
  assert.equal(out.observedTotals.mentions, 0)
  assert.equal(out.coverage.complete, false, 'MAX — нижняя граница N+')
})

test('SVC-MAX-02 одинаковые названия строк не выбирают пин и не дают ложного нуля', async () => {
  const ctx = maxHarness([maxRow('Same', 4), maxRow('Same', 7)])
  const out = JSON.parse(await ctx.__chatHubMaxUnread([{ id: 'm', title: 'Same' }], false))
  assert.equal(out.favs[0].found, false)
  assert.equal(out.observedTotals.total, 0)
})

test('SVC-MAX-03 состояние сессии отдаётся хосту в ответе', async () => {
  const ctx = maxHarness([], { state: 'auth' })
  const out = JSON.parse(await ctx.__chatHubMaxUnread([], false))
  assert.deepEqual(plain(out.session), {
    readyState: 'complete', profile: 0, rows: 0, cells: 0, tel: 1, qr: 0,
    authWords: false, state: 'auth'
  })
})

/* ================= Яндекс Чат (YDX) ================= */

function ydxRow(chatId, badge, mentions) {
  const fixture = listFixture('ydx', { title: 'YDX room', badge, chatId })
  const row = fixture.children[0].children[0]
  row.__reactFiber$fixture.return.memoizedProps = { chatId, badge, hasUnreadMentions: !!mentions }
  return row
}

function ydxHarness(rows) {
  return sandbox(['__chatHubYdxUnread', '__chatHubYdxAuthScreen'], {
    document: { querySelectorAll: selector => (selector === '.yamb-chat-list-item' ? rows : []) },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null
  })
}

const YDX_ID = '0/0/00000000-0000-4000-8000-000000000123'
const YDX_PIN = { id: 'y', url: 'https://telemost.yandex.ru/chats/0%2F0%2F00000000-0000-4000-8000-000000000123', title: 'YDX room' }

test('SVC-YDX-01 hasUnreadMentions: badge 3 + флаг → count 3 и mentions 3', async () => {
  const out = JSON.parse(await ydxHarness([ydxRow(YDX_ID, 3, true)]).__chatHubYdxUnread([YDX_PIN], false))
  assert.equal(out.favs[0].count, 3)
  assert.equal(out.favs[0].mentions, 3)
  assert.equal(out.favs[0].unread, true)
  assert.deepEqual(out.observedTotals, { total: 3, mentions: 3 })
})

test('SVC-YDX-02 hasUnreadMentions при badge 0: точка непрочитанного и одно @', async () => {
  const out = JSON.parse(await ydxHarness([ydxRow(YDX_ID, 0, true)]).__chatHubYdxUnread([YDX_PIN], false))
  assert.equal(out.favs[0].count, 0)
  assert.equal(out.favs[0].mentions, 1)
  assert.equal(out.favs[0].unread, true)
})

test('SVC-YDX-03 без флага упоминаний: только число, N+ как нижняя граница', async () => {
  const out = JSON.parse(await ydxHarness([ydxRow(YDX_ID, 4, false)]).__chatHubYdxUnread([YDX_PIN], false))
  assert.equal(out.favs[0].count, 4)
  assert.equal(out.favs[0].mentions, 0)
  assert.deepEqual(out.observedTotals, { total: 4, mentions: 0 })
  assert.equal(out.coverage.complete, false)
  assert.equal(out.svcTotals, null)
})

test('SVC-YDX-04 экран входа — auth:true и пустые favs', async () => {
  const ctx = sandbox(['__chatHubYdxUnread', '__chatHubYdxAuthScreen'], {
    document: docWithSelectors({ 'input[type="tel"]': el('input', { type: 'tel' }) }),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    __chatHubScanRows: async collect => collect(), __chatHubBoundedAvatar: async () => null
  })
  const out = JSON.parse(await ctx.__chatHubYdxUnread([], false))
  assert.deepEqual(out.favs, [])
  assert.equal(out.auth, true)
})

/* ================= опрос сервиса: auth / unknown / partial ================= */

function pollHarness(serviceId, reply, pinOverrides = {}) {
  const clock = makeClock(100000)
  const pin = {
    id: 'p1', serviceId,
    title: 'Synthetic',
    url: serviceId === 'mm' ? 'https://fixture.invalid/alpha/channels/room'
      : serviceId === 'ydx' ? YDX_PIN.url : 'https://fixture.invalid/-1',
    ...pinOverrides
  }
  const state = {
    cfg: { services: [{ id: serviceId }], pinned: [pin], activity: {} },
    svcViews: {}, pinViews: {}, activePinId: '', pinAvatars: { p1: 'cached' },
    unreadTotals: { p1: { c: 7, m: 2 } }, unreadTotalsAt: { p1: 90 },
    unreadBaseC: { p1: 5 }, unreadBaseM: { p1: 2 }, prevUnread: { p1: 9 },
    rankAct: {}, lastMsgAt: { p1: 1000 }, lastMsgText: { p1: 'x' }, lastMsgLastDayOnly: {},
    lastMsgPreview: {}, liveAct: {}, svcTabTotals: {}, unreadDots: {},
    prioritySlowAttempt: {}, scrollSweepAt: {}, tgPeerOf: {}, mmPinCounts: {}, mmChannelsAt: 0
  }
  const view = { isConnected: true, executeJavaScript: async source => {
    scripts.push(source)
    return typeof reply === 'function' ? reply() : JSON.stringify(reply)
  } }
  state.svcViews[serviceId] = view
  const badges = [], badges2 = [], rowBadges = [], notes = [], applySessions = [], scripts = []
  const noop = () => {}
  const ctx = sandbox(['pollUnreadService', 'tabBadgeTotal', 'noteMaxRemoteTitleScan'], {
    state, Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    document: { querySelector: selector => (String(selector).includes('data-pin="p1"') ? { dataset: { pin: 'p1' } } : null) },
    UNREAD_EXTRACTORS: { [serviceId]: function () {} },
    favoritesOf: () => [pin], svcViewFor: () => view,
    unreadGuestCall: (cand, key, op) => Promise.resolve().then(op),
    unreadViewState: () => ({ epoch: 0, pending: new Map() }),
    mmTabCounts: async () => {}, mmLastPosts: async () => {},
    setRowBadge: (...args) => rowBadges.push(args),
    updateBadge: (...args) => badges.push(args), updateBadge2: (...args) => badges2.push(args),
    mergeLastMessageTime: noop, mergeMaxLastMessageTime: noop, mergeMaxChatTail: noop,
    mergeActivePinViewMetadata: noop, applyTgIdentityObservation: noop,
    applyTgSession: obs => { applySessions.push(['tg', obs]); notes.push(['tg', obs && obs.state]); return { state: obs && obs.state || 'unknown' } },
    applyMaxSession: obs => { applySessions.push(['max', obs]); notes.push(['max', obs && obs.state]); return { state: obs && obs.state || 'unknown' } },
    probeActivePinView: async () => null, probeMaxChatTail: async () => null,
    shouldMergeDomTime: () => false, shouldBumpLiveAct: () => false,
    unreadDeltaFor: () => ({ dC: 0, dM: 0, dU: false }), restorePreviewAuthor: value => value,
    parseChatTime: () => ({ at: 0, dayOnly: false }), refreshUnreadPresentation: noop,
    tgPidSafe: () => true, grabAvatarFromPinView: async () => '', grabViewLastMsg: async () => null,
    grabViewLastMsgMax: async () => null, maxStallNoteScan: () => '', maxStallClassifyRows: () => 'neutral',
    saveConfig: async () => {}, eventFastpathCountExtract: noop, eventFastpathNoteUnread: () => false,
    noteServiceSession: (id, obs) => notes.push([id, obs && obs.state]), renderServiceSessionDiagnostics: noop,
    toast: noop, activateTab: noop, __chatHubGrabAvatar: function () {},
    __chatHubScanRows: async collect => collect(), __chatHubBoundedAvatar: async () => null,
    formatMaxPreview: value => value, __chatHubMaxSession: function () { return null },
    __chatHubTgAuthScreen: function () { return false }, __chatHubMmAuthScreen: function () { return false },
    __chatHubYdxAuthScreen: function () { return false }
  })
  const job = () => ({ slowIds: [], check() {}, supersede() {}, wait: operation => Promise.resolve().then(operation) })
  return {
    state, clock, badges, badges2, rowBadges, notes, applySessions, scripts, ctx,
    scan: options => ctx.pollUnreadService({ id: serviceId }, job(), undefined, options)
  }
}

test('SVC-POLL-01 auth не затирает счётчики и не рисует «нет новых» (MM/YDX/TG)', async () => {
  for (const id of ['mm', 'ydx', 'tg']) {
    const h = pollHarness(id, { favs: [], auth: true, observedTotals: null, coverage: { complete: false } })
    await h.scan()
    assert.deepEqual(plain(h.state.unreadTotals.p1), { c: 7, m: 2 }, id + ': последние достоверные счётчики сохранены')
    assert.deepEqual(h.badges, [], id + ': старый updateBadge не очищает вкладку')
    assert.deepEqual(h.badges2, [], id + ': бейдж вкладки не переписан')
    assert.equal(h.notes.at(-1)[1], 'auth', id + ': в журнал ушёл auth')
  }
})

test('SVC-POLL-02 MAX auth после перехода не сливает пустой список', async () => {
  const h = pollHarness('max', { favs: [], session: { state: 'auth' } })
  await h.scan()
  assert.deepEqual(plain(h.state.unreadTotals.p1), { c: 7, m: 2 })
  assert.deepEqual(plain(h.applySessions.at(-1)), ['max', { state: 'auth' }])
  assert.deepEqual(h.rowBadges, [], 'строки не тронуты')
})

test('SVC-POLL-03 неизвестный ответ — unknown в журнал, счётчики и бейдж сохранены', async () => {
  const h = pollHarness('mm', 'not-json')
  await h.scan()
  assert.deepEqual(plain(h.state.unreadTotals.p1), { c: 7, m: 2 })
  assert.equal(h.notes.at(-1)[1], 'unknown')
  assert.deepEqual(h.badges, [])
})

test('SVC-POLL-04 частичный снимок публикует N+ и не выдаёт его за точный ноль', async () => {
  const h = pollHarness('ydx', {
    favs: [{ id: 'p1', found: true, count: 0, mentions: 0 }],
    observedTotals: { total: 26, mentions: 0 },
    coverage: { complete: false }
  })
  await h.scan()
  assert.deepEqual(plain(h.state.svcTabTotals.ydx), { t: 26, m: 0, partial: true })
  assert.deepEqual(plain(h.badges2.at(-1)), ['ydx', 26, 0, true])
})

test('SVC-POLL-04b TG dialog metadata не зависит от title-derived blind/partial покрытия', async () => {
  const h = pollHarness('tg', { favs: [], svcTotals: null, observedTotals: null, coverage: { complete: false } })
  h.ctx.eventFastpathArmed = () => true
  h.ctx.eventFastpathBlindService = () => true
  h.ctx.eventFastpathPartialService = () => true
  await h.scan()
  const withMetadata = h.scripts.filter(source => source.includes('needDialogMetadata'))
  assert.ok(withMetadata.length > 0, 'параметры экстрактора отправлены')
  for (const source of withMetadata) {
    const match = /"needDialogMetadata":(true|false)/.exec(source)
    assert.ok(match, 'флаг присутствует в параметрах')
    assert.equal(match[1], 'true', 'живой service view даёт авторитетные dialog metadata')
  }
})

test('SVC-POLL-04c MAX remoteTitleStale: карта снимается после двух подтверждённых полных обходов', async () => {
  const reply = {
    favs: [{ id: 'p1', found: false, remoteTitleStale: true, remoteTitleMissing: true }],
    svcTotals: null, observedTotals: null, coverage: { complete: false },
    sweep: { didSweep: true, steps: 3, reason: 'bottom' }
  }
  const h = pollHarness('max', reply)
  h.state.maxRemoteTitle = { p1: 'Прежнее имя' }
  h.state.maxRemoteTitlePath = { p1: '/-1' }
  await h.scan()
  assert.equal(h.state.maxRemoteTitle.p1, 'Прежнее имя', 'один полный обход — только кандидат')
  assert.equal(h.state.maxRemoteTitlePath.p1, '/-1')
  assert.equal(h.state.maxRemoteTitleMissing.p1, 1)
  await h.scan()
  assert.equal(h.state.maxRemoteTitle.p1, undefined)
  assert.equal(h.state.maxRemoteTitlePath.p1, undefined)
  assert.equal(h.state.maxRemoteTitleMissing.p1, undefined)
})

test('SVC-POLL-04c2 MAX top/event-проход сохраняет карту даже при remoteTitleStale', async () => {
  for (const options of [undefined, { eventFastpath: true, source: 'event' }]) {
    const h = pollHarness('max', {
      favs: [{ id: 'p1', found: false, remoteTitleStale: true, remoteTitleMissing: true }],
      svcTotals: null, observedTotals: null, coverage: { complete: false },
      sweep: { didSweep: false, steps: 0, reason: 'top-only' }
    })
    h.state.maxRemoteTitle = { p1: 'Прежнее имя' }
    h.state.maxRemoteTitlePath = { p1: '/-1' }
    await h.scan(options)
    await h.scan(options)
    assert.equal(h.state.maxRemoteTitle.p1, 'Прежнее имя')
    assert.equal(h.state.maxRemoteTitlePath.p1, '/-1')
    assert.equal(h.state.maxRemoteTitleMissing.p1, undefined)
  }
})

test('SVC-POLL-04c3 MAX pin-view fallback не старит карту даже с полным sweep', async () => {
  const h = pollHarness('max', {
    favs: [], svcTotals: null, observedTotals: null, coverage: { complete: false }
  })
  h.state.maxRemoteTitle = { p1: 'Прежнее имя' }
  h.state.maxRemoteTitlePath = { p1: '/-1' }
  h.state.pinViews.p1 = {
    isConnected: true,
    executeJavaScript: async () => JSON.stringify({
      favs: [{ id: 'p1', found: true, count: 0, mentions: 0, rank: 0, remoteTitleStale: true, remoteTitleMissing: true }],
      svcTotals: null, observedTotals: null, coverage: { complete: false },
      sweep: { didSweep: true, steps: 3, reason: 'bottom' }
    })
  }
  await h.scan()
  await h.scan()
  assert.equal(h.state.maxRemoteTitle.p1, 'Прежнее имя')
  assert.equal(h.state.maxRemoteTitlePath.p1, '/-1')
  assert.equal(h.state.maxRemoteTitleMissing.p1, undefined)
})

test('SVC-POLL-04d trusted: полный ответ сервисной вкладки обновляет; pin-view fallback — нет', async () => {
  const serviceReply = {
    favs: [{ id: 'p1', found: true, count: 1, mentions: 0, rank: 0 }],
    svcTotals: null, observedTotals: null, coverage: { complete: false }
  }
  const h = pollHarness('max', serviceReply)
  const trusted = []
  h.ctx.unreadCounterNoteTrusted = (...args) => trusted.push(args)
  await h.scan()
  assert.deepEqual(trusted, [['max']])

  const eventTrusted = []
  const eventHarness = pollHarness('max', serviceReply)
  eventHarness.ctx.unreadCounterNoteTrusted = (...args) => eventTrusted.push(args)
  await eventHarness.scan({ eventFastpath: true, source: 'event' })
  assert.deepEqual(eventTrusted, [], 'событийный проход trusted-время не двигает')

  const fallback = pollHarness('max', {
    favs: [], svcTotals: null, observedTotals: null, coverage: { complete: false }
  })
  const fallbackTrusted = []
  fallback.ctx.unreadCounterNoteTrusted = (...args) => fallbackTrusted.push(args)
  fallback.state.pinViews.p1 = {
    isConnected: true,
    executeJavaScript: async () => JSON.stringify({
      favs: [{ id: 'p1', found: true, count: 2, mentions: 0, rank: 0 }],
      svcTotals: null, observedTotals: null, coverage: { complete: false }
    })
  }
  await fallback.scan()
  assert.deepEqual(fallbackTrusted, [], 'пин-вьюха подтверждает только свой пин, не весь сервис')
})

test('SVC-POLL-04e B-23: занятая сервисная вкладка не подменяется pin-view, опрос переносится', async () => {
  const h = pollHarness('max', {
    favs: [], svcTotals: null, observedTotals: null, coverage: { complete: false }
  })
  let pinCalls = 0
  const deferred = []
  h.state.pinViews.p1 = {
    isConnected: true,
    executeJavaScript: async () => {
      pinCalls += 1
      return JSON.stringify({ favs: [{ id: 'p1', found: true, count: 1, mentions: 0 }] })
    }
  }
  h.ctx.unreadGuestCall = (cand, key, op) => cand === h.state.svcViews.max
    ? Promise.reject(new Error('Unread guest still busy'))
    : Promise.resolve().then(op)
  h.ctx.scheduleDeferredUnreadPoll = id => deferred.push(id)
  const result = await h.scan()
  assert.equal(result, false)
  assert.equal(pinCalls, 0, 'пин-вьюха не читается при занятой сервисной вкладке')
  assert.deepEqual(deferred, ['max'], 'опрос перенесён')
})

test('SVC-POLL-04f B-23: параллельный опрос того же сервиса не запускается', async () => {
  const h = pollHarness('max', {
    favs: [], svcTotals: null, observedTotals: null, coverage: { complete: false }
  })
  let release = null
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  h.ctx.unreadGuestCall = (cand, key, op) => { calls += 1; return gate.then(op) }
  const first = h.scan()
  await flush()
  const secondPromise = h.scan()
  const second = await Promise.race([
    secondPromise,
    new Promise(resolve => setTimeout(() => resolve('pending'), 20))
  ])
  assert.equal(second, false, 'второй вызов отклонён single-flight')
  assert.equal(calls, 1, 'второй вызов не пошёл в гостя')
  release()
  await Promise.all([first, secondPromise])
})

test('SVC-POLL-05 MM D/G: API-снимок с mentions=0 доходит до строки как число, без @', async () => {
  const h = pollHarness('mm', {
    favs: [{ id: 'p1', found: true, count: 99, mentions: 99 }],
    svcTotals: { total: 0, mentions: 0 }
  })
  h.state.mmPinCounts.p1 = { count: 5, mentions: 0, observedAt: 100001 }
  h.state.unreadTotalsAt.p1 = 90
  await h.scan()
  assert.deepEqual(plain(h.state.unreadTotals.p1), { c: 5, m: 0 })
  assert.deepEqual(plain(h.rowBadges.at(-1)[1]), { count: 5, mentions: 0, unread: true })
})

test('SVC-POLL-06 YDX hasUnreadMentions доходит до строки как @, а не теряется', async () => {
  const h = pollHarness('ydx', {
    favs: [{ id: 'p1', found: true, count: 0, mentions: 1, unread: true }],
    observedTotals: { total: 0, mentions: 1 },
    coverage: { complete: false }
  })
  await h.scan()
  assert.deepEqual(plain(h.state.unreadTotals.p1), { c: 0, m: 1 })
  assert.deepEqual(plain(h.rowBadges.at(-1)[1]), { count: 0, mentions: 1, unread: true })
  assert.deepEqual(plain(h.state.svcTabTotals.ydx), { t: 0, m: 1, partial: true })
})

test('SVC-POLL-07 TG красный бейдж доходит как count+mentions и в бейдж «Сборной»', async () => {
  const h = pollHarness('tg', {
    favs: [{ id: 'p1', found: true, count: 4, mentions: 4 }],
    observedTotals: { total: 4, mentions: 4 },
    coverage: { complete: false }
  })
  h.state.svcTabTotals = {}
  await h.scan()
  assert.deepEqual(plain(h.state.unreadTotals.p1), { c: 4, m: 4 })
  assert.deepEqual(plain(h.rowBadges.at(-1)[1]), { count: 4, mentions: 4, unread: true })
  assert.deepEqual(plain(h.state.svcTabTotals.tg), { t: 4, m: 4, partial: true })
})

test('SVC-POLL-08 точный svcTotals важнее наблюдаемой нижней границы', async () => {
  const h = pollHarness('max', {
    favs: [{ id: 'p1', found: true, count: 2, mentions: 0 }],
    svcTotals: { total: 10, mentions: 0 },
    observedTotals: { total: 2, mentions: 0 },
    coverage: { complete: false }
  })
  await h.scan()
  assert.deepEqual(plain(h.state.svcTabTotals.max), { t: 10, m: 0, partial: false })
  assert.deepEqual(plain(h.badges2.at(-1)), ['max', 10, 0, false])
})

test('SVC-POLL-09 нулевой частичный снимок сохраняет прежнюю нижнюю границу N+', async () => {
  const h = pollHarness('max', {
    favs: [],
    observedTotals: { total: 0, mentions: 0 },
    coverage: { complete: false }
  })
  h.state.svcTabTotals = { max: { t: 20, m: 3, partial: true } }
  await h.scan()
  // 0.6.1: нулевой частичный снимок не доказывает ноль по сервису — прежняя
  // нижняя граница «N+» сохраняется и помечается неподтверждённой.
  assert.deepEqual(plain(h.state.svcTabTotals.max), { t: 20, m: 3, partial: true })
  assert.deepEqual(plain(h.badges2.at(-1)), ['max', 20, 3, true, {
    unknown: false,
    note: 'Данные не подтверждены последним опросом: показан минимум.'
  }])
})

