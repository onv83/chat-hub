// E-04: прямые тесты гостевых экстракторов mm/tg/max/ydx и send/resolve-веток.
// Реальный renderer-core/guest-scripts.js, только синтетический DOM/fetch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const guest = require('../renderer-core/guest-scripts.js')

function installGlobals(t, values) {
  const saved = new Map()
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
}

function element(text = '', options = {}) {
  const attrs = { ...(options.attrs || {}) }
  const classes = new Set(options.classes || [])
  const query = options.query || {}
  const all = options.all || {}
  const node = {
    textContent: text,
    innerText: options.innerText !== undefined ? options.innerText : text,
    className: options.className || '',
    isConnected: options.isConnected !== false,
    attrs,
    classList: { contains: name => classes.has(name) },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? String(attrs[name]) : null },
    querySelector(selector) { return query[selector] || null },
    querySelectorAll(selector) { return all[selector] || [] },
    closest(selector) { return (options.closest && options.closest[selector]) || null },
    cloneNode() { return element(text, options) },
    appendChild(child) { this.children = [...(this.children || []), child]; return child },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    getBoundingClientRect() { return options.rect || { width: 200, height: 40 } },
    remove() {},
    ...options.extra
  }
  return node
}

function baseGuestGlobals(extra = {}) {
  return {
    window: {},
    document: { querySelector: () => null, querySelectorAll: () => [], hasFocus: () => false, body: { innerText: '' } },
    location: { href: 'https://example.test/', origin: 'https://example.test' },
    getComputedStyle: () => ({ backgroundColor: '', backgroundImage: '', display: 'block', visibility: 'visible' }),
    URL,
    Date,
    setTimeout,
    clearTimeout,
    Event: class { constructor(type) { this.type = type } },
    AbortController,
    ...extra
  }
}

/* ---------- общие помощники ---------- */

test('parseChatTime: ISO, вчера/weekday, месяцы, даты и мусор', () => {
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [new Date(2026, 10, 16, 12, 0, 0)])) }
    static now() { return new Date(2026, 10, 16, 12, 0, 0).getTime() }
  }
  const original = globalThis.Date
  globalThis.Date = Clock
  try {
    assert.equal(guest.parseChatTime('').at, 0)
    assert.equal(guest.parseChatTime('2026-11-16T10:15').at, new Date(2026, 10, 16, 10, 15).getTime())
    assert.equal(guest.parseChatTime('2026-99-99T99:99').at, 0)
    assert.equal(guest.parseChatTime('вчера').dayOnly, true)
    assert.equal(guest.parseChatTime('yesterday').dayOnly, true)
    assert.equal(guest.parseChatTime('пн').dayOnly, true)
    assert.equal(guest.parseChatTime('mon').dayOnly, true)
    assert.equal(guest.parseChatTime('10 нояб.').dayOnly, true)
    assert.equal(guest.parseChatTime('Nov 8').dayOnly, true)
    assert.equal(guest.parseChatTime('10.11.2025').dayOnly, true)
    assert.equal(guest.parseChatTime('11/10/2025').dayOnly, true)
    assert.equal(guest.parseChatTime('31.04').at, 0)
    assert.equal(guest.parseChatTime('24:00').at, 0)
    assert.equal(guest.parseChatTime('23:59').dayOnly, false)
    assert.equal(guest.parseChatTime('not a date').at, 0)
  } finally {
    globalThis.Date = original
  }
})

test('formatMaxPreview: author, вшитый автор и URL', () => {
  assert.equal(guest.formatMaxPreview('  текст   с пробелами ', 'Иван:'), 'Иван: текст с пробелами')
  assert.equal(guest.formatMaxPreview('Иван: привет', 'Иван'), 'Иван: привет')
  assert.equal(guest.formatMaxPreview('Иван: привет', ''), 'Иван: привет')
  assert.equal(guest.formatMaxPreview('https://example.test/a', ''), 'https://example.test/a')
  assert.equal(guest.formatMaxPreview('коротко', ''), 'коротко')
  assert.equal(guest.formatMaxPreview('', 'Иван'), '')
})

test('__chatHubScanRows: отказ, фокус, busy, no-list и top-режим', async t => {
  const scroller = element('', {
    rect: { width: 200, height: 100 },
    extra: {
      isConnected: true,
      clientHeight: 100,
      scrollHeight: 400,
      scrollTop: 0,
      dispatchEvent() {}
    }
  })
  const scans = { busy: { cursor: 0, at: 0, busy: true } }
  installGlobals(t, baseGuestGlobals({
    document: {
      hasFocus: () => false,
      querySelectorAll: selector => selector === '.list' ? [scroller] : []
    },
    window: { __hubVirtualScans: scans },
    setTimeout: fn => { fn(); return 1 }
  }))
  const collect = () => [{ key: 'a' }]
  let out = await guest.__chatHubScanRows(collect, '.list', 'busy', true)
  assert.equal(out.sweep.reason, 'busy')
  out = await guest.__chatHubScanRows(collect, '.list', 'fresh', false)
  assert.equal(out.sweep.reason, 'scroll-disabled')
  out = await guest.__chatHubScanRows(collect, '.list', 'fresh', true, 'top')
  assert.equal(out.sweep.reason, 'top-only')
  installGlobals(t, { document: { hasFocus: () => false, querySelectorAll: () => [] } })
  out = await guest.__chatHubScanRows(collect, '.missing', 'none', true)
  assert.equal(out.sweep.reason, 'no-list')
  installGlobals(t, { document: { hasFocus: () => true, querySelectorAll: () => [scroller] } })
  out = await guest.__chatHubScanRows(collect, '.list', 'focus', true)
  assert.equal(out.sweep.reason, 'focus')
})

test('__chatHubBoundedAvatar: лимиты, успех и сбой __grabAvatar', async t => {
  assert.equal(await guest.__chatHubBoundedAvatar(null, { attempts: 0 }), null)
  assert.equal(await guest.__chatHubBoundedAvatar({}, { attempts: 4 }), null)
  installGlobals(t, {
    window: { __hubAvatarWork: { pending: 4 } },
    location: { href: 'https://example.test/' },
    setTimeout,
    clearTimeout
  })
  assert.equal(await guest.__chatHubBoundedAvatar({ querySelector: () => null }, { attempts: 0 }), null)
  const row = { querySelector: () => null }
  installGlobals(t, {
    window: {},
    __grabAvatar: async () => 'data:image/png;base64,AA',
    location: { href: 'https://example.test/' },
    setTimeout,
    clearTimeout
  })
  assert.equal(await guest.__chatHubBoundedAvatar(row, { attempts: 0 }), 'data:image/png;base64,AA')
  installGlobals(t, {
    window: {},
    __grabAvatar: async () => { throw new Error('нет изображения') },
    location: { href: 'https://example.test/' },
    setTimeout,
    clearTimeout
  })
  assert.equal(await guest.__chatHubBoundedAvatar(row, { attempts: 0 }), null)
})

/* ---------- Mattermost ---------- */

test('__chatHubMmAuthScreen: сайдбар сильнее формы, вход без сайдбара', () => {
  const doc = selector => {
    const present = new Set(selector)
    return { querySelector: value => present.has(value) ? {} : null }
  }
  assert.equal(guest.__chatHubMmAuthScreen(), false)
  globalThis.document = doc(['#SidebarContainer', 'input[type="password"]'])
  try { assert.equal(guest.__chatHubMmAuthScreen(), false) } finally { delete globalThis.document }
  globalThis.document = doc(['input[type="password"]'])
  try { assert.equal(guest.__chatHubMmAuthScreen(), true) } finally { delete globalThis.document }
  globalThis.document = doc(['.login-body'])
  try { assert.equal(guest.__chatHubMmAuthScreen(), true) } finally { delete globalThis.document }
  globalThis.document = { querySelector() { throw new Error('DOM недоступен') } }
  try { assert.equal(guest.__chatHubMmAuthScreen(), false) } finally { delete globalThis.document }
})

test('__chatHubMmUnread: auth, личные/каналы и общая сумма DM', async t => {
  const authDoc = {
    querySelector: selector => selector === 'input[type="password"]' ? {} : null,
    querySelectorAll: () => []
  }
  installGlobals(t, baseGuestGlobals({ document: authDoc }))
  assert.deepEqual(JSON.parse(await guest.__chatHubMmUnread([])), {
    favs: [], auth: true, dmMentions: 0, dmUnread: false
  })

  const dmBadge = element('3')
  const dmLink = element('', { closest: { li: element('', { query: { '.badge': dmBadge } }) } })
  const dmRowBadge = element('2')
  const dmRow = element('', { query: { '.badge': dmRowBadge } })
  const dmFavLink = element('', { closest: { li: dmRow } })
  const channelBadge = element('4', { className: 'badge' })
  const channelRow = element('', {
    classes: ['unread'],
    query: { '.badge': channelBadge }
  })
  const channelLink = element('', { closest: { li: channelRow } })
  const root = element('', {
    all: { 'a[href*="/messages/"]': [dmLink] },
    query: {
      'a[href$="/messages/@alice"]': dmFavLink,
      'a[href$="/channels/town-square"]': channelLink
    }
  })
  const doc = {
    querySelector: selector => selector === '#SidebarContainer' ? root : null,
    querySelectorAll: () => []
  }
  installGlobals(t, baseGuestGlobals({ document: doc, window: {} }))
  const result = JSON.parse(await guest.__chatHubMmUnread([
    { id: 'dm', url: 'https://mm.example/team/messages/@alice' },
    { id: 'ch', url: 'https://mm.example/team/channels/town-square' },
    { id: 'missing', url: 'https://mm.example/team/channels/none' }
  ]))
  assert.equal(result.dmMentions, 3)
  assert.equal(result.dmUnread, true)
  assert.deepEqual(result.favs.map(item => ({
    id: item.id, found: item.found, unread: item.unread, count: item.count, mentions: item.mentions
  })), [
    { id: 'dm', found: true, unread: true, count: 2, mentions: 0 },
    { id: 'ch', found: true, unread: true, count: null, mentions: 4 },
    { id: 'missing', found: false, unread: false, count: null, mentions: 0 }
  ])
})

test('__chatHubMmUnread: needAvatar берёт изображение и двигает курсор', async t => {
  const row = element('', {
    query: {
      'img[src]': {},
      'img[loading="lazy"][src]': null
    }
  })
  const link = element('', { closest: { li: row } })
  const root = element('', {
    all: { 'a[href*="/messages/"]': [] },
    query: { 'a[href$="/channels/photo"]': link }
  })
  installGlobals(t, baseGuestGlobals({
    document: { querySelector: () => root, querySelectorAll: () => [] },
    window: {},
    __grabAvatar: async () => 'data:image/png;base64,AA',
    location: { href: 'https://mm.example/', origin: 'https://mm.example' }
  }))
  const result = JSON.parse(await guest.__chatHubMmUnread([
    { id: 'photo', url: 'https://mm.example/team/channels/photo', needAvatar: true }
  ]))
  assert.equal(result.favs[0].avatar, 'data:image/png;base64,AA')
  assert.equal(globalThis.window.__hubMmAvatarCursor, 0)
})

test('__chatHubMmParseRoute: protocol/credentials/сегменты/битый URL', () => {
  assert.deepEqual(guest.__chatHubMmParseRoute('https://mm.example/team/channels/town-square'),
    { origin: 'https://mm.example', team: 'team', kind: 'channels', slug: 'town-square' })
  assert.deepEqual(guest.__chatHubMmParseRoute('http://mm.example/team/messages/@alice'),
    { origin: 'http://mm.example', team: 'team', kind: 'messages', slug: '@alice' })
  assert.equal(guest.__chatHubMmParseRoute('ftp://mm.example/team/channels/x'), null)
  assert.equal(guest.__chatHubMmParseRoute('https://user:pass@mm.example/team/channels/x'), null)
  assert.equal(guest.__chatHubMmParseRoute('https://mm.example/team/unknown/x'), null)
  assert.equal(guest.__chatHubMmParseRoute('https://mm.example/team/channels'), null)
  assert.equal(guest.__chatHubMmParseRoute(''), null)
  assert.equal(guest.__chatHubMmParseRoute(null), null)
})

test('__chatHubMmResolveChannel: фильтр каналов, DM/G/группы/команды', async () => {
  const me = { id: 'u1' }
  const channels = [
    { id: 'c1', name: 'town-square', type: 'O', team_id: 't1' },
    { id: 'p1', name: 'private', type: 'P', team_id: 't1' },
    { id: 'd1', name: 'u1__u2', type: 'D' },
    { id: 'g1', name: 'group', type: 'G' },
    { id: 'bad', name: 'bad', type: 'O', team_id: 't1', delete_at: 1 },
    { id: '', name: 'empty', type: 'O' },
    null
  ]
  const teams = [{ id: 't1', name: 'team' }]
  assert.equal(await guest.__chatHubMmResolveChannel(null, me, channels, teams), null)
  assert.equal(await guest.__chatHubMmResolveChannel({ kind: 'channels' }, null, channels, teams), null)
  assert.equal((await guest.__chatHubMmResolveChannel({ kind: 'channels', team: 'team', slug: 'town-square' }, me, channels, teams)).id, 'c1')
  assert.equal((await guest.__chatHubMmResolveChannel({ kind: 'channels', team: 'team', slug: 'private' }, me, channels, teams)).id, 'p1')
  assert.equal(await guest.__chatHubMmResolveChannel({ kind: 'channels', team: 'missing', slug: 'town-square' }, me, channels, teams), null)
  assert.equal((await guest.__chatHubMmResolveChannel({ kind: 'messages', slug: 'group' }, me, channels, teams)).id, 'g1')
  assert.equal((await guest.__chatHubMmResolveChannel({ kind: 'messages', slug: '@alice' }, me, channels, teams, async () => 'u2')).id, 'd1')
  assert.equal(await guest.__chatHubMmResolveChannel({ kind: 'messages', slug: '@alice' }, me, channels, teams), null)
  assert.equal(await guest.__chatHubMmResolveChannel({ kind: 'messages', slug: '@alice' }, me, channels, teams, async () => ''), null)
  assert.equal(await guest.__chatHubMmResolveChannel({ kind: 'messages', slug: '@' }, me, channels, teams, async () => 'u2'), null)
  assert.equal(await guest.__chatHubMmResolveChannel({ kind: 'unknown' }, me, channels, teams), null)
})

test('__chatHubMmResolveTarget: direct/route, ошибки metadata и same-origin', async t => {
  assert.deepEqual(await guest.__chatHubMmResolveTarget({ channelId: 'abc123' }), { ok: true, channelId: 'abc123', meId: '' })
  assert.deepEqual(await guest.__chatHubMmResolveTarget({ channelId: 'bad id!' }), { ok: false, code: 'BAD_REQUEST' })
  assert.deepEqual(await guest.__chatHubMmResolveTarget({}), { ok: false, code: 'NOT_FOUND' })
  const oldLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  globalThis.location = { origin: 'https://mm.example' }
  const oldFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = oldFetch
    if (oldLocation) Object.defineProperty(globalThis, 'location', oldLocation)
    else delete globalThis.location
  })
  assert.deepEqual(await guest.__chatHubMmResolveTarget({ route: { origin: 'https://evil.example' } }, async () => ({ id: 'c' })), { ok: false, code: 'NOT_FOUND' })
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) })
  assert.deepEqual(await guest.__chatHubMmResolveTarget({ route: { kind: 'channels', origin: 'https://mm.example' } }, async () => ({ id: 'c' })), { ok: false, code: 'SEND_FAILED' })
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })
  assert.deepEqual(await guest.__chatHubMmResolveTarget({ route: { kind: 'channels', origin: 'https://mm.example' } }, async () => ({ id: 'c' })), { ok: false, code: 'SEND_FAILED' })

  const calls = []
  globalThis.fetch = async path => {
    calls.push(String(path))
    if (String(path) === '/api/v4/users/me') return { ok: true, json: async () => ({ id: 'u1' }) }
    if (String(path) === '/api/v4/users/u1/channels') return { ok: true, json: async () => ({ not: 'array' }) }
    return { ok: true, json: async () => ({}) }
  }
  assert.deepEqual(await guest.__chatHubMmResolveTarget({ route: { kind: 'channels', origin: 'https://mm.example' } }, async () => ({ id: 'c' })), { ok: false, code: 'SEND_FAILED' })

  globalThis.fetch = async path => {
    const value = String(path)
    if (value === '/api/v4/users/me') return { ok: true, json: async () => ({ id: 'u1' }) }
    if (value === '/api/v4/users/u1/channels') return { ok: true, json: async () => [{ id: 'c1', name: 'chan', type: 'O', team_id: 't1' }] }
    if (value === '/api/v4/users/u1/teams') return { ok: true, json: async () => [{ id: 't1', name: 'team' }] }
    if (value === '/api/v4/users/username/alice') return { ok: true, json: async () => ({ id: 'u2', username: 'alice' }) }
    return { ok: true, json: async () => ({}) }
  }
  const route = { kind: 'channels', team: 'team', slug: 'chan', origin: 'https://mm.example' }
  assert.deepEqual(await guest.__chatHubMmResolveTarget({ route }, guest.__chatHubMmResolveChannel), { ok: true, channelId: 'c1', meId: 'u1' })
  const usernameRoute = { kind: 'messages', slug: '@alice', origin: 'https://mm.example' }
  assert.deepEqual(await guest.__chatHubMmResolveTarget({ route: usernameRoute }, async (r, me, channels, teams, resolve) => {
    assert.equal(await resolve('alice'), 'u2')
    assert.equal(await resolve('missing'), null)
    return null
  }), { ok: false, code: 'NOT_FOUND' })
})

test('__chatHubMmSend: валидация, resolve и HTTP-ошибки', async t => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  assert.deepEqual(await guest.__chatHubMmSend({ text: 'x', files: Array.from({ length: 6 }, () => ({ base64: 'AA', name: 'x' })) }),
    { ok: false, code: 'BAD_REQUEST', detail: 'TOO_MANY_FILES' })
  assert.deepEqual(await guest.__chatHubMmSend({ channelId: 'abc', text: '   ' }), { ok: false, code: 'BAD_REQUEST' })
  assert.deepEqual(await guest.__chatHubMmSend({ channelId: 'bad!', text: 'x' }), { ok: false, code: 'BAD_REQUEST' })
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) })
  assert.deepEqual(await guest.__chatHubMmSend({ channelId: 'abc', text: 'x' }),
    { ok: false, code: 'SEND_FAILED', detail: 'HTTP_503' })
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
  assert.deepEqual(await guest.__chatHubMmSend({ channelId: 'abc', text: 'x' }), { ok: false, code: 'SEND_FAILED' })
  globalThis.fetch = async () => { throw new Error('сеть') }
  assert.deepEqual(await guest.__chatHubMmSend({ channelId: 'abc', text: 'x' }), { ok: false, code: 'SEND_FAILED' })
})

test('__chatHubMmRead: limit, fallback posts endpoint и кэш авторов', async t => {
  const oldLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const oldFetch = globalThis.fetch
  globalThis.location = { origin: 'https://mm.example' }
  t.after(() => {
    globalThis.fetch = oldFetch
    if (oldLocation) Object.defineProperty(globalThis, 'location', oldLocation)
    else delete globalThis.location
  })
  assert.deepEqual(await guest.__chatHubMmRead({ channelId: 'bad!' }), { ok: false, code: 'BAD_REQUEST' })
  const calls = []
  globalThis.fetch = async path => {
    const value = String(path)
    calls.push(value)
    if (value === '/api/v4/users/me') return { ok: true, json: async () => ({ id: 'me' }) }
    if (value.includes('/users/me/channels/chan/posts')) return { ok: false, status: 404, json: async () => ({}) }
    if (value === '/api/v4/channels/chan/posts?per_page=2') {
      return { ok: true, json: async () => ({
        order: ['p2', 'p1', 'bad'],
        posts: {
          p1: { id: 'p1', user_id: 'u2', message: 'первый', create_at: 1000 },
          p2: { id: 'p2', user_id: 'me', message: 'второй', create_at: 2000 },
          bad: null
        }
      }) }
    }
    if (value === '/api/v4/users/u2') return { ok: true, json: async () => ({ username: 'alice', first_name: 'Alice' }) }
    throw new Error('unexpected ' + value)
  }
  const read = await guest.__chatHubMmRead({ channelId: 'chan', limit: 2 })
  assert.equal(read.ok, true)
  assert.deepEqual(read.messages, [
    { id: 'p1', ts: new Date(1000).toISOString(), author: 'alice', out: false, text: 'первый' },
    { id: 'p2', ts: new Date(2000).toISOString(), author: 'Я', out: true, text: 'второй' }
  ])
  assert.deepEqual(calls.slice(0, 3), [
    '/api/v4/users/me',
    '/api/v4/users/me/channels/chan/posts?per_page=2',
    '/api/v4/channels/chan/posts?per_page=2'
  ])
})

/* ---------- Telegram ---------- */

test('__chatHubTgAuthScreen: список сильнее auth, QR/телефон без списка', () => {
  const doc = present => ({ querySelector: selector => present.has(selector) ? {} : null })
  assert.equal(guest.__chatHubTgAuthScreen(), false)
  globalThis.document = doc(new Set(['.chatlist-parts', '.auth-pages']))
  try { assert.equal(guest.__chatHubTgAuthScreen(), false) } finally { delete globalThis.document }
  globalThis.document = doc(new Set(['.auth-pages']))
  try { assert.equal(guest.__chatHubTgAuthScreen(), true) } finally { delete globalThis.document }
  globalThis.document = doc(new Set(['canvas']))
  try { assert.equal(guest.__chatHubTgAuthScreen(), true) } finally { delete globalThis.document }
  globalThis.document = doc(new Set(['input[type="tel"]']))
  try { assert.equal(guest.__chatHubTgAuthScreen(), true) } finally { delete globalThis.document }
  globalThis.document = doc(new Set())
  try { assert.equal(guest.__chatHubTgAuthScreen(), false) } finally { delete globalThis.document }
})

test('__chatHubTgUnread: auth и пустой список', async t => {
  installGlobals(t, baseGuestGlobals({
    document: {
      querySelector: selector => selector === '.auth-pages' ? {} : null,
      querySelectorAll: () => [],
      hasFocus: () => false
    },
    window: {}
  }))
  assert.deepEqual(JSON.parse(await guest.__chatHubTgUnread([], false)), {
    favs: [], auth: true, svcTotals: null, observedTotals: null, coverage: { complete: false }
  })
  installGlobals(t, baseGuestGlobals({ window: {} }))
  const empty = JSON.parse(await guest.__chatHubTgUnread([], false))
  assert.deepEqual(empty.favs, [])
  assert.deepEqual(empty.observedTotals, { total: 0, mentions: 0 })
  assert.equal(empty.auth, false)
  assert.equal(empty.sweep.didSweep, false)
})

test('__chatHubTgUnread: точный peer и username/title fallback', async t => {
  const makeRow = ({ href, pid, title, badge = '', time = '10:20' }) => {
    const titleNode = element(title, { attrs: { 'data-peer-id': pid } })
    const badgeNode = badge ? element(badge, { className: 'dialog-subtitle-badge-unread' }) : null
    const timeNode = time ? element(time) : null
    const row = element('', {
      attrs: { href, 'data-peer-id': pid },
      query: {
        '.peer-title': titleNode,
        '.message-time': timeNode,
        '.dialog-subtitle-badge-unread': badgeNode,
        '.dialog-avatar': null,
        '.dialog-subtitle': null
      },
      extra: {
        cloneNode() {
          return element('', { query: { '.peer-title': titleNode }, extra: { appendChild() {} } })
        }
      }
    })
    return row
  }
  const row = makeRow({ href: '#42', pid: '42', title: 'Team', badge: '3' })
  const doc = {
    hasFocus: () => false,
    querySelector: () => null,
    querySelectorAll: selector => selector === 'a.row-clickable[href^="#"]' ? [row] : []
  }
  const computed = {
    backgroundColor: 'rgb(1, 2, 3)',
    backgroundImage: '',
    display: 'block',
    visibility: 'visible'
  }
  installGlobals(t, baseGuestGlobals({
    document: doc,
    window: {},
    getComputedStyle: () => computed
  }))
  const exact = JSON.parse(await guest.__chatHubTgUnread([
    { id: 'p', title: 'Team', url: 'https://web.telegram.org/k/#42' }
  ], false))
  assert.equal(exact.favs[0].found, true)
  assert.equal(exact.favs[0].pid, '42')
  assert.equal(exact.favs[0].unread, true)
  assert.equal(exact.favs[0].count, 3)
  assert.equal(exact.favs[0].time, '10:20')
  assert.deepEqual(exact.observedTotals, { total: 3, mentions: 0 })

  const usernameRow = makeRow({ href: '#42', pid: '42', title: 'Team' })
  installGlobals(t, baseGuestGlobals({
    document: {
      hasFocus: () => false,
      querySelector: () => null,
      querySelectorAll: selector => selector === 'a.row-clickable[href^="#"]' ? [usernameRow] : []
    },
    window: {},
    getComputedStyle: () => computed
  }))
  const byTitle = JSON.parse(await guest.__chatHubTgUnread([
    { id: 'p2', title: 'Team', url: 'https://web.telegram.org/k/#@team' }
  ], false))
  assert.equal(byTitle.favs[0].found, true)
  assert.equal(byTitle.favs[0].exact, true)
})

/* ---------- MAX ---------- */

test('__chatHubMaxSession: unknown/loading, ok и auth', () => {
  const doc = (readyState, counts, text = '') => ({
    readyState,
    body: { innerText: text },
    querySelectorAll(selector) {
      if (selector === 'button.main[aria-label]') return Array(counts.profile || 0).fill({})
      if (selector === 'aside div.item') return Array(counts.rows || 0).fill({})
      if (selector === 'button.cell') return Array(counts.cells || 0).fill({})
      if (selector === 'input[type=tel]') return Array(counts.tel || 0).fill({})
      if (selector === 'canvas,img[alt*="QR" i]') return Array(counts.qr || 0).fill({})
      return []
    }
  })
  globalThis.document = doc('loading', { profile: 1 })
  try { assert.equal(guest.__chatHubMaxSession().state, 'unknown') } finally { delete globalThis.document }
  globalThis.document = doc('complete', { rows: 1 })
  try { assert.equal(guest.__chatHubMaxSession().state, 'ok') } finally { delete globalThis.document }
  globalThis.document = doc('complete', { tel: 1 })
  try { assert.equal(guest.__chatHubMaxSession().state, 'auth') } finally { delete globalThis.document }
  globalThis.document = doc('complete', {}, 'Войти по QR-коду')
  try {
    const session = guest.__chatHubMaxSession()
    assert.equal(session.authWords, true)
    assert.equal(session.state, 'auth')
  } finally { delete globalThis.document }
  globalThis.document = doc('complete', { cells: 1 })
  try { assert.equal(guest.__chatHubMaxSession().state, 'unknown') } finally { delete globalThis.document }
})

test('__chatHubMaxUnread: строка, время, счётчик, preview и session', async t => {
  const name = element('Рабочий чат')
  const meta = element('10:20')
  const text = element('привет')
  const indicator = element('4')
  const row = element('Рабочий чат\nпривет\n10:20\n4', {
    innerText: 'Рабочий чат\nпривет\n10:20\n4',
    query: {
      'span.name': name,
      'h3.title': null,
      '.meta': meta,
      '.meta .text': null,
      'span.time': null,
      '[datetime]': null,
      '[title*=":"]': null,
      '.indicator': indicator,
      'span.text': text,
      'span.text.svelte-q2jdqb': null,
      'span.author': null
    },
    all: { '.indicator': [indicator], '.counter': [], '.indicator, .counter': [indicator] }
  })
  const clone = row.cloneNode()
  row.cloneNode = () => clone
  installGlobals(t, baseGuestGlobals({
    document: {
      readyState: 'complete',
      body: { innerText: '' },
      hasFocus: () => false,
      querySelector: () => null,
      querySelectorAll: selector => {
        if (selector === 'aside div.item') return [row]
        if (selector === 'button.main[aria-label]') return [{}]
        return []
      }
    },
    window: {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', backgroundColor: '' })
  }))
  const result = JSON.parse(await guest.__chatHubMaxUnread([
    { id: 'm', title: 'Рабочий чат', url: 'https://max.ru/chat/42' }
  ], false))
  assert.equal(result.favs[0].found, true)
  assert.equal(result.favs[0].count, 4)
  assert.equal(result.favs[0].unread, true)
  assert.equal(result.favs[0].time, '10:20')
  assert.equal(result.favs[0].preview, 'привет')
  assert.equal(result.observedTotals.total, 4)
  assert.equal(result.session.state, 'ok')
  assert.equal(result.sweep.didSweep, false)
})

/* ---------- Яндекс Телемост ---------- */

test('__chatHubYdxAuthScreen: список сильнее полей входа', () => {
  const doc = present => ({ querySelector: selector => present.has(selector) ? {} : null })
  assert.equal(guest.__chatHubYdxAuthScreen(), false)
  globalThis.document = doc(new Set(['.yamb-chat-list-item', 'input[type="tel"]']))
  try { assert.equal(guest.__chatHubYdxAuthScreen(), false) } finally { delete globalThis.document }
  globalThis.document = doc(new Set(['input[type="tel"]']))
  try { assert.equal(guest.__chatHubYdxAuthScreen(), true) } finally { delete globalThis.document }
  globalThis.document = doc(new Set(['#passp-field-login']))
  try { assert.equal(guest.__chatHubYdxAuthScreen(), true) } finally { delete globalThis.document }
  globalThis.document = doc(new Set())
  try { assert.equal(guest.__chatHubYdxAuthScreen(), false) } finally { delete globalThis.document }
})

test('__chatHubYdxUnread: auth и пустой список', async t => {
  installGlobals(t, baseGuestGlobals({
    document: {
      querySelector: selector => selector === 'input[type="tel"]' ? {} : null,
      querySelectorAll: () => [],
      hasFocus: () => false
    },
    window: {}
  }))
  assert.deepEqual(JSON.parse(await guest.__chatHubYdxUnread([], false)), {
    favs: [], auth: true, svcTotals: null, observedTotals: null, coverage: { complete: false }
  })
  installGlobals(t, baseGuestGlobals({ window: {} }))
  const empty = JSON.parse(await guest.__chatHubYdxUnread([], false))
  assert.deepEqual(empty.favs, [])
  assert.deepEqual(empty.observedTotals, { total: 0, mentions: 0 })
})

test('__chatHubYdxUnread: React chatId, badge/mentions и preview', async t => {
  const chatId = 'aaaaaaaa-1111-4111-8111-111111111111_aaaaaaaa-1111-4111-8111-111111111111'
  const preview = element('последнее сообщение')
  const cloned = element('', {
    query: { '.yamb-chat-list-item__preview': preview }
  })
  const row = element('', {
    query: {
      '.yamb-chat-list-item__badges': element(''),
      '[id$="_text"]': null,
      '.yamb-chat-list-item__preview, .yamb-chat-list-item__last-message, .ui-entity-block-text': null
    },
    extra: {
      cloneNode: () => cloned
    }
  })
  const fiber = {
    stateNode: row,
    memoizedProps: {},
    return: {
      type: function ChatRow() {},
      memoizedProps: { chatId, badge: 5, hasUnreadMentions: true },
      return: null
    }
  }
  Object.defineProperty(row, '__reactFiber$test', { value: fiber, enumerable: true })
  installGlobals(t, baseGuestGlobals({
    document: {
      hasFocus: () => false,
      querySelector: () => null,
      querySelectorAll: selector => selector === '.yamb-chat-list-item' ? [row] : []
    },
    window: {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', backgroundColor: '' })
  }))
  const result = JSON.parse(await guest.__chatHubYdxUnread([
    { id: 'y', title: 'Чат', url: 'https://telemost.yandex.ru/chats/' + chatId }
  ], false))
  assert.equal(result.favs[0].found, true)
  assert.equal(result.favs[0].count, 5)
  assert.equal(result.favs[0].unread, true)
  assert.equal(result.favs[0].mentions, 5)
  assert.deepEqual(result.observedTotals, { total: 5, mentions: 5 })
})

/* ---------- UI send: ранняя валидация ---------- */

test('__chatHubUiSend: неизвестный сервис, ydx files и пустой запрос', async () => {
  assert.deepEqual(await guest.__chatHubUiSend({ service: 'unknown', text: 'x' }),
    { ok: false, code: 'UNSUPPORTED_SERVICE' })
  assert.deepEqual(await guest.__chatHubUiSend({ service: 'ydx', text: 'x', files: [{ base64: 'AA', name: 'a' }] }),
    { ok: false, code: 'UNSUPPORTED_SERVICE' })
  assert.deepEqual(await guest.__chatHubUiSend({ service: 'tg' }), { ok: false, code: 'BAD_REQUEST' })
  assert.deepEqual(await guest.__chatHubUiSend({ service: 'tg', text: 'x'.repeat(4001) }), { ok: false, code: 'BAD_REQUEST' })
})
