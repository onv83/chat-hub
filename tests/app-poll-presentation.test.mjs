// Бейджи вкладок и «Сборной», строки избранного, сортировка по lastMsgAt,
// слияние времени, очистка при прочтении и антидребезг auth-состояния.
//
// Синтетика: управляемые часы, поддельный DOM, без Electron/сети.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  sandbox, makeClock, fakeBadge, tabFixture
} from './app-poll-support.mjs'

const plain = value => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

/* ================= бейджи вкладок ================= */

test('PRES-01 updateBadge2: точное число, частичное N+, @-чип и подсказки', () => {
  const { tab, badge, mention } = tabFixture()
  const ctx = sandbox(['updateBadge2'], {
    document: { querySelector: selector => (selector.includes('combined') || selector.includes('svc:max') ? tab.badge : null) }
  })
  ctx.updateBadge2('max', 5, 2, false)
  assert.equal(badge.textContent, '5')
  assert.equal(mention.textContent, '@2')
  assert.equal(badge.title, '')
  assert.equal(mention.title, '')
  assert.equal(badge.classList.contains('on'), true)
  assert.equal(mention.classList.contains('on'), true)
  assert.equal(mention.classList.contains('mention'), true)

  ctx.updateBadge2('max', 26, 3, true)
  assert.equal(badge.textContent, '26+')
  assert.equal(mention.textContent, '@3+')
  assert.equal(badge.title, 'Не менее 26 непрочитанных')
  assert.equal(mention.title, 'Не менее 3 упоминаний')

  ctx.updateBadge2('max', 0, 0, false)
  assert.equal(badge.textContent, '')
  assert.equal(mention.textContent, '')
  assert.equal(badge.classList.contains('on'), false)
  assert.equal(mention.classList.contains('on'), false)
})

test('PRES-02 updateBadge (legacy): старый @-бейдж и очистка второго чипа', () => {
  const { tab, badge, mention } = tabFixture()
  mention.textContent = '@9'; mention.classList.add('on')
  const ctx = sandbox(['updateBadge'], {
    document: { querySelector: () => tab.badge }
  })
  ctx.updateBadge('tg', '@4', true)
  assert.equal(badge.textContent, '@4')
  assert.equal(badge.classList.contains('mention'), true)
  assert.equal(mention.textContent, '')
  assert.equal(mention.classList.contains('on'), false)
  ctx.updateBadge('tg', '', false)
  assert.equal(badge.textContent, '')
  assert.equal(badge.classList.contains('on'), false)
})

test('PRES-03 tabBadgeTotal: точный ноль — ноль; пустой частичный — null; наблюдаемый — N+', () => {
  const ctx = sandbox(['tabBadgeTotal'], {})
  assert.deepEqual(plain(ctx.tabBadgeTotal({ svcTotals: { total: 0, mentions: 0 } })), { t: 0, m: 0, partial: false })
  assert.equal(ctx.tabBadgeTotal({ observedTotals: { total: 0, mentions: 0 }, coverage: { complete: false } }), null)
  assert.deepEqual(plain(ctx.tabBadgeTotal({ observedTotals: { total: 26, mentions: 3 }, coverage: { complete: false } })), { t: 26, m: 3, partial: true })
  assert.deepEqual(plain(ctx.tabBadgeTotal({ svcTotals: { total: 7, mentions: 1 }, observedTotals: { total: 2, mentions: 0 } })), { t: 7, m: 1, partial: false }, 'точный итог важнее наблюдаемого')
  assert.equal(ctx.tabBadgeTotal({ observedTotals: { total: 0, mentions: 0 } }), null, 'нулевой частичный не публикуется')
})

test('PRES-04 «Сборная»: только избранное, точка считается за 1, @ суммируются, taskbar — то же число', () => {
  const combined = [], app = []
  const state = {
    cfg: { pinned: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], services: [] },
    unreadTotals: { a: { c: 3, m: 2 }, b: { c: 0, m: 0 } },
    unreadDots: { b: true }, lastMsgAt: {}, lastMsgDayOnly: {}, lastMsgPreview: {}
  }
  const ctx = sandbox(['refreshUnreadPresentation'], {
    state, document: { querySelector: () => null },
    updateBadge2: (...args) => combined.push(args),
    navigator: {
      setAppBadge: value => { app.push(['set', value]); return Promise.resolve() },
      clearAppBadge: () => { app.push(['clear']); return Promise.resolve() }
    },
    sortFavoritesByActivity: () => {}, scheduleActSave: () => {}
  })
  ctx.refreshUnreadPresentation()
  assert.deepEqual(combined, [['combined', 4, 2]])
  assert.deepEqual(app, [['set', 4]], 'taskbar повторяет число избранного, а не всех чатов')
  state.unreadTotals = {}; state.unreadDots = {}
  ctx.refreshUnreadPresentation()
  assert.deepEqual(app.at(-1), ['clear'])
})

/* ================= строки избранного ================= */

function rowFixture(pinId) {
  const badge = fakeBadge()
  const mentions = fakeBadge()
  return {
    badge, mentions,
    dataset: { pin: pinId },
    querySelector(selector) {
      if (selector === '.row-badge') return badge
      if (selector === '.row-mentions') return mentions
      return null
    }
  }
}

function badgeContext(pins) {
  const state = { cfg: { pinned: pins, favoritesMentionBadge: false } }
  return sandbox(['setRowBadge'], { state })
}

test('PRES-05 setRowBadge: @N вместо числа для MM/TG/YDX', () => {
  const pins = [
    { id: 'mm', serviceId: 'mm' }, { id: 'tg', serviceId: 'tg' }, { id: 'ydx', serviceId: 'ydx' }
  ]
  const ctx = badgeContext(pins)
  for (const id of ['mm', 'tg', 'ydx']) {
    const row = rowFixture(id)
    ctx.setRowBadge(row, { count: 3, mentions: 2, unread: true })
    assert.equal(row.badge.textContent, '@2', id + ': при выключенной настройке @ вместо числа')
    assert.equal(row.badge.classList.contains('mention'), true)
  }
})

test('PRES-05b MAX: у сервиса без источника упоминаний @ не рисуется', () => {
  // MAX-экстрактор всегда отдаёт mentions=0, но и защита на месте: setRowBadge
  // пропускает @ только для MM/TG/YDX (mentionService), поэтому утёкший
  // mentions>0 у MAX не подменяет число непрочитанных на @.
  const ctx = badgeContext([{ id: 'max', serviceId: 'max' }])
  const row = rowFixture('max')
  ctx.setRowBadge(row, { count: 3, mentions: 2, unread: true })
  assert.equal(row.badge.textContent, '3', 'MAX: только число непрочитанных')
  assert.equal(row.badge.classList.contains('mention'), false)
})

test('PRES-06 setRowBadge: отдельный @-бейдж включён — число отдельно, MAX без @', () => {
  const pins = [{ id: 'mm', serviceId: 'mm' }, { id: 'max', serviceId: 'max' }, { id: 'ydx', serviceId: 'ydx' }]
  const state = { cfg: { pinned: pins, favoritesMentionBadge: true } }
  const ctx = sandbox(['setRowBadge'], { state })
  const mmRow = rowFixture('mm')
  ctx.setRowBadge(mmRow, { count: 3, mentions: 2, unread: true })
  assert.equal(mmRow.badge.textContent, '3')
  assert.equal(mmRow.mentions.textContent, '@2')
  assert.equal(mmRow.mentions.dataset.mentions, '2')
  assert.equal(mmRow.mentions.title, 'Упоминания: 2')

  const maxRow = rowFixture('max')
  ctx.setRowBadge(maxRow, { count: 3, mentions: 2, unread: true })
  assert.equal(maxRow.badge.textContent, '3')
  assert.equal(maxRow.mentions.classList.contains('hidden'), true, 'MAX: отдельного @ нет')
  assert.equal(maxRow.mentions.textContent, '')

  const ydxRow = rowFixture('ydx')
  ctx.setRowBadge(ydxRow, { count: 0, mentions: 1, unread: true })
  assert.equal(ydxRow.badge.textContent, '•')
  assert.equal(ydxRow.mentions.textContent, '@1')
})

test('PRES-07 setRowBadge: точка и полное снятие бейджа', () => {
  const ctx = badgeContext([{ id: 'p', serviceId: 'tg' }])
  const row = rowFixture('p')
  ctx.setRowBadge(row, { count: 0, mentions: 0, unread: true })
  assert.equal(row.badge.textContent, '•')
  assert.equal(row.badge.classList.contains('hidden'), false)
  ctx.setRowBadge(row, { count: 0, mentions: 0, unread: false })
  assert.equal(row.badge.textContent, '')
  assert.equal(row.badge.classList.contains('hidden'), true)
})

/* ================= сортировка и lastMsgAt ================= */

function sortCtx(state, now = 1_000_000) {
  const clock = makeClock(now)
  return sandbox(['sortFavoritesByActivity'], {
    state, Date: clock.Date,
    renderChatList: () => {}
  })
}

test('PRES-08 sortFavoritesByActivity: priority → lastMsgAt → rank строки → порядок добавления', () => {
  const now = 1_000_000
  const pins = [
    { id: 'p2', serviceId: 'tg' }, { id: 'p3', serviceId: 'tg' },
    { id: 'p1', serviceId: 'tg', priority: true }, { id: 'p4', serviceId: 'tg' },
    { id: 'p5', serviceId: 'tg' }, { id: 'p6', serviceId: 'tg' }
  ]
  const state = {
    cfg: { pinned: pins }, lastMsgAt: { p2: 200000, p3: 100000 },
    lastMsgDayOnly: {}, rankAct: { p4: 2, p5: 50 }
  }
  const ctx = sortCtx(state, now)
  ctx.sortFavoritesByActivity()
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'])
})

test('PRES-09 sortFavoritesByActivity: равное время — порядок добавления; будущее время не считается активностью', () => {
  const now = 1_000_000
  const state = {
    cfg: { pinned: [{ id: 'a' }, { id: 'b' }, { id: 'future' }, { id: 'old' }] },
    lastMsgAt: { a: 300000, b: 300000, future: now + 120000, old: 100000 },
    lastMsgDayOnly: {}, rankAct: {}
  }
  const ctx = sortCtx(state, now)
  ctx.sortFavoritesByActivity()
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['a', 'b', 'old', 'future'])
})

test('PRES-10 mergeLastMessageTime: новее — принимается, старше — нет; день без часа не затирает точное время', () => {
  const now = new Date(2026, 11, 16, 18, 0, 0).getTime()
  const earlierSameDay = new Date(2026, 11, 16, 10, 0, 0).getTime()
  const exact = new Date(2026, 11, 16, 12, 0, 0).getTime()
  const state = {
    lastMsgAt: { p: exact }, lastMsgDayOnly: { p: false }, lastMsgText: { p: '16.12 12:00' },
    lastMsgSource: {}
  }
  const clock = makeClock(now)
  const ctx = sandbox(['mergeLastMessageTime', 'fmtChatWhen'], { state, Date: clock.Date })
  ctx.mergeLastMessageTime('p', { at: exact - 1000, dayOnly: false })
  assert.equal(state.lastMsgAt.p, exact, 'старше при известном точном времени — отказ')
  // Точность до дня того же дня уточняется более ранним точным временем.
  state.lastMsgDayOnly.p = true
  state.lastMsgText.p = '16.12'
  ctx.mergeLastMessageTime('p', { at: earlierSameDay, dayOnly: false })
  assert.equal(state.lastMsgAt.p, earlierSameDay, 'dayOnly→точное время того же дня уточняет, даже если раньше полудня')
  assert.equal(state.lastMsgDayOnly.p, false)
  ctx.mergeLastMessageTime('p', { at: exact, dayOnly: true })
  assert.equal(state.lastMsgAt.p, earlierSameDay, 'день без часа не затирает точное время')
  ctx.mergeLastMessageTime('p', { at: exact, dayOnly: false, source: 'dom', serviceId: 'tg', canonicalUrl: 'https://x' })
  assert.equal(state.lastMsgAt.p, exact)
  assert.equal(state.lastMsgSource.p.source, 'dom')
  ctx.mergeLastMessageTime('p', { at: exact + 1000, dayOnly: false })
  assert.equal(state.lastMsgSource.p, undefined, 'источник снят при обычном обновлении')
})

test('PRES-11 mergeMaxLastMessageTime: неразобранное время — фолбэк только на первом росте, DOM важнее', () => {
  const clock = makeClock(new Date(2026, 11, 16, 12, 0, 0).getTime())
  const start = clock.now
  const state = {
    lastMsgAt: {}, lastMsgDayOnly: {}, lastMsgText: {}, lastMsgSource: {}, prevUnread: {}, msgAuth: {}
  }
  const ctx = sandbox(['mergeMaxLastMessageTime', 'mergeLastMessageTime', 'parseChatTime', 'fmtChatWhen'], {
    state, Date: clock.Date, noteServiceTimeFallback: () => {}
  })
  assert.equal(ctx.mergeMaxLastMessageTime({ found: true, unread: true, count: 2 }, 'p', 'https://x'), 'fallback')
  assert.equal(state.lastMsgAt.p, start)
  assert.equal(state.lastMsgSource.p.source, 'max-unread-fallback')
  // Повторный опрос с тем же непрочитанным время не двигает.
  clock.tick(1000)
  assert.equal(ctx.mergeMaxLastMessageTime({ found: true, unread: true, count: 2 }, 'p', 'https://x'), '')
  assert.equal(state.lastMsgAt.p, start)
  // Реальное время строки важнее прошлого фолбэка, даже если оно раньше.
  clock.tick(1000)
  assert.equal(ctx.mergeMaxLastMessageTime({ found: true, unread: true, count: 3, time: '10:00' }, 'p', 'https://x'), 'dom')
  assert.equal(state.lastMsgAt.p < start, true)
  assert.equal(state.lastMsgSource.p, undefined)
})

test('PRES-11b mergeMaxChatTail: точное время ленты заменяет max-unread-fallback даже если раньше', () => {
  const now = new Date(2026, 11, 16, 12, 0, 0).getTime()
  const exact = new Date(2026, 11, 16, 10, 0, 0).getTime()
  const clock = makeClock(now)
  const state = {
    cfg: { pinned: [{ id: 'p', serviceId: 'max', url: 'https://max.ru/-1' }] },
    activePinId: 'p',
    lastMsgAt: { p: now }, lastMsgDayOnly: { p: false }, lastMsgText: { p: '16.12 12:00' },
    lastMsgSource: { p: { source: 'max-unread-fallback', serviceId: 'max', canonicalUrl: 'https://max.ru/-1', at: now } },
    lastMsgPreview: {}
  }
  const ctx = sandbox(['mergeMaxChatTail', 'maxTailStamp', 'mergeLastMessageTime', 'fmtChatWhen'], {
    state, Date: clock.Date, scheduleUnreadPresentation: () => {}
  })
  const tail = { ok: true, date: 'сегодня', time: '10:00', text: 'Точное сообщение', author: 'Автор В' }
  assert.equal(ctx.mergeMaxChatTail('p', tail), true)
  assert.equal(state.lastMsgAt.p, exact)
  assert.equal(state.lastMsgSource.p.source, 'max-chat-tail')
  assert.equal(state.lastMsgPreview.p, 'Автор В: Точное сообщение')

  const realAt = new Date(2026, 11, 16, 11, 0, 0).getTime()
  const realState = {
    cfg: { pinned: [{ id: 'p', serviceId: 'max', url: 'https://max.ru/-1' }] },
    activePinId: 'p',
    lastMsgAt: { p: realAt }, lastMsgDayOnly: { p: false }, lastMsgText: { p: '16.12 11:00' },
    lastMsgSource: { p: { source: 'max-chat-tail', serviceId: 'max', canonicalUrl: 'https://max.ru/-1', at: realAt } },
    lastMsgPreview: {}
  }
  const realCtx = sandbox(['mergeMaxChatTail', 'maxTailStamp', 'mergeLastMessageTime', 'fmtChatWhen'], {
    state: realState, Date: clock.Date, scheduleUnreadPresentation: () => {}
  })
  assert.equal(realCtx.mergeMaxChatTail('p', tail), false, 'реальное время не откатывается')
  assert.equal(realState.lastMsgAt.p, realAt)
})

test('PRES-12 shouldBumpLiveAct: только рост непрочитанных И новое время сообщения', () => {
  const ctx = sandbox(['shouldBumpLiveAct'], {})
  assert.equal(ctx.shouldBumpLiveAct(1, 2, 100, 200), true)
  assert.equal(ctx.shouldBumpLiveAct(2, 2, 100, 200), false, 'тот же счётчик не двигает')
  assert.equal(ctx.shouldBumpLiveAct(1, 2, 100, 100), false, 'время не выросло')
  assert.equal(ctx.shouldBumpLiveAct(undefined, 2, 100, 200), false, 'первое наблюдение — не бамп')
  assert.equal(ctx.shouldBumpLiveAct(0, 1, 100, 0), false)
})

test('PRES-13 unreadDeltaFor: показываем прирост от базы, не backlog', () => {
  const state = { unreadBaseC: { p: 5 }, unreadBaseM: { p: 2 } }
  const ctx = sandbox(['unreadDeltaFor'], { state })
  assert.deepEqual(plain(ctx.unreadDeltaFor('p', 8, 4)), { dC: 3, dM: 2, dU: true })
  assert.deepEqual(plain(ctx.unreadDeltaFor('p', 3, 1)), { dC: 0, dM: 0, dU: false })
  assert.deepEqual(plain(ctx.unreadDeltaFor('new', 7, 0)), { dC: 0, dM: 0, dU: false }, 'первый замер — база, а не «+7»')
})

/* ================= очистка при прочтении ================= */

function readHarness(result) {
  const clock = makeClock(200000)
  const pin = { id: 'p1', serviceId: 'tg', title: 'Synthetic', url: 'https://fixture.invalid/#-1' }
  const state = {
    cfg: { services: [{ id: 'tg' }], pinned: [pin], activity: {} },
    svcViews: { tg: { isConnected: true, addEventListener() {}, executeJavaScript: async () => JSON.stringify(result) } },
    pinViews: { p1: { isConnected: true, addEventListener() {}, executeJavaScript: async () => JSON.stringify(result) } },
    activePinId: 'p1', unreadTotals: { p1: { c: 7, m: 1 } }, unreadTotalsAt: { p1: 100 },
    unreadDots: {}, unreadJobs: new Map(), unreadRevisions: {}, tgPeerOf: {}
  }
  const rowBadges = [], refreshed = []
  const ctx = sandbox(['refreshSelectedUnread', 'runUnreadJob', 'unreadViewState', 'unreadGuestCall'], {
    state, Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    UNREAD_EXTRACTORS: { tg: function () {} },
    document: { querySelector: selector => (String(selector).includes('data-pin="p1"') ? { dataset: { pin: 'p1' } } : null) },
    setRowBadge: (...args) => rowBadges.push(args),
    unreadGuestCall: (view, key, operation) => Promise.resolve().then(operation),
    refreshUnreadPresentation: () => refreshed.push(true),
    applyTgIdentityObservation: () => {},
    __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null,
    formatMaxPreview: value => value,
    __chatHubGrabAvatar: function () {}
  })
  return { ctx, state, rowBadges, refreshed, clock }
}

test('PRES-14 чтение: подтверждённый ноль очищает счётчик и строку', async () => {
  const h = readHarness({ favs: [{ id: 'p1', found: true, count: 0, mentions: 0 }] })
  await h.ctx.refreshSelectedUnread('p1')
  assert.deepEqual(plain(h.state.unreadTotals.p1), { c: 0, m: 0 })
  assert.equal(h.state.unreadDots.p1, false)
  assert.deepEqual(plain(h.rowBadges.at(-1)[1]), { count: 0, mentions: 0, unread: false })
  assert.equal(h.refreshed.length, 1)
})

test('PRES-15 чтение: отсутствующая строка не подтверждает ноль и не стирает бейдж', async () => {
  const h = readHarness({ favs: [{ id: 'p1', found: false, count: 0, mentions: 0 }] })
  await h.ctx.refreshSelectedUnread('p1')
  assert.deepEqual(plain(h.state.unreadTotals.p1), { c: 7, m: 1 })
  assert.equal(h.state.unreadTotalsAt.p1, 100)
  assert.deepEqual(h.rowBadges, [])
})

test('PRES-16 чтение: ответ для уже неактивного чата отбрасывается', async () => {
  const h = readHarness({ favs: [{ id: 'p1', found: true, count: 0, mentions: 0 }] })
  h.state.activePinId = 'other'
  await h.ctx.refreshSelectedUnread('p1')
  assert.deepEqual(plain(h.state.unreadTotals.p1), { c: 7, m: 1 })
  assert.deepEqual(h.rowBadges, [])
})

/* ================= auth/unknown антидребезг ================= */

test('PRES-17 noteTgSession: один auth-кадр — не разлогин; два подряд — auth; ok сбрасывает', () => {
  const clock = makeClock(100000)
  const notes = []
  const state = { tgSession: undefined }
  const ctx = sandbox(['tgSessionInfo', 'noteTgSession'], {
    state, Date: clock.Date, noteServiceSession: (id, obs) => notes.push([id, obs.state])
  })
  assert.equal(ctx.noteTgSession({ state: 'auth' }).state, 'unknown', 'первый кадр — антидребезг')
  assert.equal(ctx.noteTgSession({ state: 'auth' }).state, 'auth', 'второй подряд — подтверждено')
  assert.deepEqual(notes.slice(-1), [['tg', 'auth']])
  assert.equal(ctx.noteTgSession({ state: 'ok' }).state, 'ok')
  assert.equal(ctx.tgSessionInfo().streak, 0)
  assert.equal(ctx.tgSessionInfo().lastOkAt, clock.now)
})

test('PRES-18 noteTgSession: auth, удержанный 20 с, подтверждается и одним кадром', () => {
  const clock = makeClock(100000)
  const state = { tgSession: undefined }
  const ctx = sandbox(['tgSessionInfo', 'noteTgSession'], {
    state, Date: clock.Date, noteServiceSession: () => {}
  })
  assert.equal(ctx.noteTgSession({ state: 'auth' }).state, 'unknown')
  clock.tick(20000)
  assert.equal(ctx.noteTgSession({ state: 'auth' }).state, 'auth')
})

test('PRES-19 noteMaxSession: та же защита от одного кадра и возврат ok', () => {
  const clock = makeClock(100000)
  const state = { maxSession: undefined }
  const ctx = sandbox(['maxSessionInfo', 'noteMaxSession'], {
    state, Date: clock.Date, noteServiceSession: () => {}
  })
  assert.equal(ctx.noteMaxSession({ state: 'auth' }).state, 'unknown')
  assert.equal(ctx.noteMaxSession({ state: 'auth' }).state, 'auth')
  assert.equal(ctx.noteMaxSession({ state: 'ok' }).state, 'ok')
})

test('PRES-20 B-26: unknown не подтверждает одиночный auth-кадр через 20 с', () => {
  // Антидребезг подтверждается только auth в текущем кадре. Unknown разрывает
  // серию и сбрасывает since, поэтому старый признак не «дожимается» по времени.
  for (const [info, note] of [['tgSessionInfo', 'noteTgSession'], ['maxSessionInfo', 'noteMaxSession']]) {
    const clock = makeClock(100000)
    const state = {}
    const ctx = sandbox([info, note], { state, Date: clock.Date, noteServiceSession: () => {} })
    assert.equal(ctx[note]({ state: 'auth' }).state, 'unknown')
    clock.tick(20000)
    const result = ctx[note]({ state: 'unknown' })
    assert.notEqual(result.state, 'auth')
    assert.equal(ctx[info]().streak, 0)
    assert.equal(ctx[info]().since, 0)
    assert.notEqual(ctx[note]({ state: 'auth' }).state, 'auth', 'новая серия начинается заново')
  }
})


/* ================= B-24: selected fastpath и общие алиасы MAX ================= */

function maxSelectedHarness(pins, activePinId) {
  const clock = makeClock(200000)
  const state = {
    cfg: { services: [{ id: 'max' }], pinned: pins, activity: {} },
    svcViews: { max: { isConnected: true, addEventListener() {},
      executeJavaScript: async () => JSON.stringify({ favs: [{ id: activePinId, found: true, count: 0, mentions: 0 }] }) } },
    pinViews: {}, activePinId,
    unreadTotals: {}, unreadTotalsAt: {}, unreadDots: {},
    unreadJobs: new Map(), unreadRevisions: {}, tgPeerOf: {},
    maxRemoteTitle: {}, maxRemoteTitlePath: {}
  }
  const calls = []
  const ctx = sandbox(['refreshSelectedUnread', 'runUnreadJob', 'unreadViewState', 'unreadGuestCall'], {
    state, Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    UNREAD_EXTRACTORS: { max: function () {} },
    document: { querySelector: () => null },
    setRowBadge: () => {},
    unreadGuestCall: (view, key, operation) => { calls.push(key); return Promise.resolve().then(operation) },
    refreshUnreadPresentation: () => {},
    __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null,
    formatMaxPreview: value => value,
    __chatHubGrabAvatar: function () {},
    applyTgIdentityObservation: () => {}
  })
  return { ctx, state, calls }
}

test('B-24 refreshSelectedUnread: remote/local коллизия с другим пином закрывает fastpath', async () => {
  const pins = [
    { id: 'p1', serviceId: 'max', title: 'Local A', url: 'https://max.ru/-1' },
    { id: 'p2', serviceId: 'max', title: 'Remote A', url: 'https://max.ru/-2' }
  ]
  const h = maxSelectedHarness(pins, 'p1')
  h.state.maxRemoteTitle = { p1: 'Remote A' }
  h.state.maxRemoteTitlePath = { p1: '/-1' }
  await h.ctx.refreshSelectedUnread('p1')
  assert.deepEqual(h.calls, [], 'общий алиас Remote A неоднозначен — быстрый путь пропущен')
})

test('B-24 refreshSelectedUnread: уникальные local+remote алиасы разрешают fastpath', async () => {
  const pins = [
    { id: 'p1', serviceId: 'max', title: 'Local A', url: 'https://max.ru/-1' },
    { id: 'p2', serviceId: 'max', title: 'Local B', url: 'https://max.ru/-2' }
  ]
  const h = maxSelectedHarness(pins, 'p1')
  h.state.maxRemoteTitle = { p1: 'Remote A', p2: 'Remote B' }
  h.state.maxRemoteTitlePath = { p1: '/-1', p2: '/-2' }
  await h.ctx.refreshSelectedUnread('p1')
  assert.deepEqual(h.calls, ['read'])
})

test('B-24 refreshSelectedUnread: дубль локального title остаётся закрытым даже при разных remote', async () => {
  const pins = [
    { id: 'p1', serviceId: 'max', title: 'Same', url: 'https://max.ru/-1' },
    { id: 'p2', serviceId: 'max', title: 'Same', url: 'https://max.ru/-2' }
  ]
  const h = maxSelectedHarness(pins, 'p1')
  h.state.maxRemoteTitle = { p1: 'Remote A', p2: 'Remote B' }
  h.state.maxRemoteTitlePath = { p1: '/-1', p2: '/-2' }
  await h.ctx.refreshSelectedUnread('p1')
  assert.deepEqual(h.calls, [], 'локальный fallback неоднозначен — полный коллектор решит сам')
})
