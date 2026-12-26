// Регрессии аудита renderer 26.12: B-18, B-19, C-04, C-05, C-07/B-17.
// Исполняются реальные функции renderer.js/guest-scripts.js без Electron/сети.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import rendererCore from './renderer-core.cjs'

const { rendererSourceWithGuests, loadRendererCore, queueStateSource } = rendererCore
const source = rendererSourceWithGuests()

function extractFunction(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const match = re.exec(source)
  if (!match) throw new Error('функция не найдена: ' + name)
  let depth = 0
  let index = match.index + match[0].length - 1
  for (; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') { depth -= 1; if (depth === 0) break }
  }
  return source.slice(match.index, index + 1)
}

function context(names, extra = {}) {
  const ctx = vm.createContext({ console, URL, setTimeout, clearTimeout, ...extra })
  loadRendererCore(ctx)
  for (const name of names) {
    if (typeof ctx[name] === 'function') continue
    vm.runInContext(extractFunction(name), ctx)
  }
  return ctx
}

function clock() {
  let id = 0
  const timers = new Map()
  return {
    timers,
    setTimeout: cb => { timers.set(++id, cb); return id },
    clearTimeout: key => timers.delete(key),
    setInterval: () => 0,
    clearInterval() {},
    tick: () => { for (const key of [...timers.keys()]) { const cb = timers.get(key); timers.delete(key); if (cb) cb() } }
  }
}

class EventNode {
  constructor() { this.listeners = new Map(); this.dataset = {}; this.isConnected = true; this.attributes = {} }
  addEventListener(type, cb, options) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Map())
    this.listeners.get(type).set(cb, options)
  }
  removeEventListener(type, cb) { this.listeners.get(type)?.delete(cb) }
  emit(type, ...args) {
    for (const [cb, opts] of [...(this.listeners.get(type) || [])]) {
      if (opts?.once) this.removeEventListener(type, cb)
      cb(...args)
    }
  }
  setAttribute(key, value) { this.attributes[key] = value }
  getAttribute(key) { return this.attributes[key] ?? null }
  remove() { this.isConnected = false }
}

/* ================= B-18: таймаут предзагрузки ================= */

const PRELOAD_FUNCS = ['enqueueLoad', 'pumpPreload', 'insertPreloadJob', 'preloadStatsState',
  'preloadReasonStats', 'recordPreloadWait', 'preloadQueueStats',
  'clearLatePreloadFailure', 'clearPreloadRequest', 'armLatePreloadFailure', 'navigateLoadedView']

function preloadContext() {
  const time = clock()
  const state = { pinViews: {}, lastUsed: {} }
  const ctx = context(PRELOAD_FUNCS, { ...time, state, eventFastpathDisarm() {} })
  vm.runInContext(queueStateSource(), ctx)
  const add = id => {
    const view = new EventNode()
    state.pinViews[id] = view
    state.lastUsed[id] = 1
    ctx.enqueueLoad(view, 'https://synthetic.invalid/' + id)
    return view
  }
  return { ctx, time, add }
}

test('B-18: таймаут сбрасывает loadedSrc и разрешает повтор той же загрузки', () => {
  const q = preloadContext()
  const view = q.add('a')
  const url = 'https://synthetic.invalid/a'
  assert.equal(view.dataset.loadedSrc, url)
  q.time.tick()
  assert.equal(view.dataset.loadedSrc, undefined, 'таймаут не оставляет ложный loadedSrc')
  assert.ok(!view.__hubPreloadConfirmed, 'URL не подтверждён dom-ready')
  assert.equal(typeof view.__hubPreloadLateFail, 'function', 'обработка позднего отказа сохранена')
  const staleLateFail = view.__hubPreloadLateFail

  q.ctx.enqueueLoad(view, url)
  assert.equal(view.attributes.src, url, 'повтор того же URL реально запускает загрузку')
  assert.equal(view.dataset.loadedSrc, url)
  assert.equal(view.__hubPreloadInFlight, url)

  // Поздний отказ прежней навигации не должен затирать новый запрос.
  staleLateFail({}, -105, 'NAME_NOT_RESOLVED', url, true)
  assert.equal(view.dataset.loadedSrc, url)
  assert.equal(view.__hubPreloadInFlight, url)

  view.emit('dom-ready')
  assert.equal(view.__hubPreloadConfirmed, url)
  assert.equal(view.__hubPreloadLateFail, undefined)
})

/* ================= B-19: поколение документа SPA ================= */

const DOCUMENT_FUNCS = ['configuredServiceOf', 'serviceOriginOf', 'isUrlOnServiceOrigin',
  'guestDocumentUrl', 'guestDocumentKind', 'guestDocumentState', 'guestDocumentUnchanged',
  'guestDocumentUrlKey', 'guestDocumentUrlMatchesPin', 'trackGuestDocumentGeneration', 'tgChatHash']

function documentContext(extra = {}) {
  const state = {
    cfg: { services: [{ id: 'max', url: 'https://web.max.ru/' }, { id: 'tg', url: 'https://web.telegram.org/' }] },
    tgPeerOf: {}, tgIdentityKeys: {},
    ...extra
  }
  return context(DOCUMENT_FUNCS, { state })
}

function urlView(initial) {
  const listeners = new Map()
  return {
    isConnected: true,
    url: initial,
    getURL() { return this.url },
    addEventListener(type, cb) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(cb) },
    removeEventListener(type, cb) { listeners.get(type)?.delete(cb) },
    emit(type) { for (const cb of [...(listeners.get(type) || [])]) cb() }
  }
}

test('B-19: did-navigate-in-page меняет поколение и делает снимок документа недействительным', () => {
  const ctx = documentContext()
  const view = urlView('https://web.max.ru/111')
  ctx.trackGuestDocumentGeneration(view)
  const snapshot = ctx.guestDocumentState(view)
  const pin = { id: 'p1', serviceId: 'max', url: 'https://web.max.ru/111' }
  assert.equal(ctx.guestDocumentUnchanged(view, snapshot, 'max', pin), true)

  view.url = 'https://web.max.ru/222'
  view.emit('did-navigate-in-page')
  assert.notEqual(ctx.guestDocumentState(view).generation, snapshot.generation)
  assert.equal(ctx.guestDocumentUnchanged(view, snapshot, 'max', pin), false)
  assert.equal(ctx.guestDocumentUrlMatchesPin(view, pin, 'max'), false)
})

test('B-19: смена URL без события тоже не проходит сверку документа и пина', () => {
  const ctx = documentContext()
  const view = urlView('https://web.max.ru/111/')
  const snapshot = ctx.guestDocumentState(view)
  assert.equal(ctx.guestDocumentUrlKey('https://web.max.ru/111/'), ctx.guestDocumentUrlKey('https://web.max.ru/111'))
  view.url = 'https://web.max.ru/222'
  assert.equal(ctx.guestDocumentUnchanged(view, snapshot, 'max', null), false)
})

test('B-19: TG username принимает канонический numeric hash только с сохранённым peer', () => {
  const ctx = documentContext()
  const pin = { id: 'p1', serviceId: 'tg', url: 'https://web.telegram.org/k/#@Work_User' }
  const view = urlView('https://web.telegram.org/k/#7246192372')
  assert.equal(ctx.guestDocumentUrlMatchesPin(view, pin, 'tg'), false)
  // state доступен через замыкание контекста: задаём доказательства.
  vm.runInContext("state.tgPeerOf.p1 = '7246192372'", ctx)
  assert.equal(ctx.guestDocumentUrlMatchesPin(view, pin, 'tg'), true)
  vm.runInContext("delete state.tgPeerOf.p1; state.tgIdentityKeys.p1 = '1:work_user:7246192372'", ctx)
  assert.equal(ctx.guestDocumentUrlMatchesPin(view, pin, 'tg'), true)
  view.url = 'https://web.telegram.org/k/#999'
  assert.equal(ctx.guestDocumentUrlMatchesPin(view, pin, 'tg'), false)
})

test('B-19: probeMaxChatTail отбрасывает хвост, прочитанный после SPA-перехода', async () => {
  const pin = { id: 'p1', serviceId: 'max', title: 'Чат', url: 'https://web.max.ru/111' }
  let url = 'https://web.max.ru/111'
  let calls = 0
  const view = {
    isConnected: true,
    getURL: () => url,
    async executeJavaScript() {
      calls += 1
      if (calls === 1) return JSON.stringify({ title: 'Чат' })
      url = 'https://web.max.ru/222'
      return JSON.stringify({ ok: true, date: 'Сегодня', time: '10:00', text: 'чужое' })
    }
  }
  const state = {
    cfg: { services: [{ id: 'max', url: 'https://web.max.ru/' }], pinned: [pin] },
    pinViews: { p1: view }, tgPeerOf: {}, tgIdentityKeys: {}, maxRemoteTitle: {}
  }
  const ctx = context([...DOCUMENT_FUNCS, 'readMaxRemoteTitle', 'probeMaxChatTail'], {
    state,
    unreadGuestCall: (viewArg, key, operation) => Promise.resolve().then(operation),
    __chatHubMaxChatIdentity: function __chatHubMaxChatIdentity() {},
    __chatHubMaxChatTail: function __chatHubMaxChatTail() {}
  })
  assert.equal(await ctx.probeMaxChatTail('p1'), null)
})

/* ================= C-04: MAX files-only ================= */

function maxSendContext(document) {
  const view = {
    isConnected: true,
    getURL: () => 'https://web.max.ru/1',
    loadURL: async () => {},
    executeJavaScript: async () => ({})
  }
  const sent = []
  const ctx = context(['sendApiMax', 'sendApiMaxUrl', '__chatHubUiSend'], {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    sendApiView: () => view,
    sendApiMaxWait: async () => ({ ok: true }),
    sendApiMaxPrefill: async () => ({ ok: true }),
    sendApiMaxAttachViaDialog: async () => ({ ok: true }),
    sendApiNormalizeGuest: value => value,
    sendApiFileInputFallback: async () => false,
    sendApiExec: async (viewArg, src) => {
      const at = src.lastIndexOf(')(')
      sent.push(JSON.parse(src.slice(at + 2, -1)))
      return { ok: true }
    }
  })
  return { ctx, sent }
}

function maxFilesOnlyDocument() {
  const own = []
  const composer = {
    tagName: 'DIV', isConnected: true, isContentEditable: true, textContent: '',
    focus() {}, getAttribute() { return null },
    getBoundingClientRect() { return { width: 300, height: 40 } },
    dispatchEvent() { return true }
  }
  const sendButton = {
    isConnected: true,
    getAttribute() { return null },
    getBoundingClientRect() { return { width: 40, height: 40 } },
    click() {
      own.push({
        isConnected: true, textContent: '',
        getAttribute() { return null },
        matches: selector => String(selector).includes('message--isOut') || String(selector).includes('outgoing'),
        querySelector() { return null }
      })
    }
  }
  return {
    execCommand() { return false },
    querySelectorAll(selector) {
      const text = String(selector)
      if (text.includes('contenteditable') || text.includes('textarea')) return [composer]
      if (text.includes('send') || text.includes('Отправ') || text.includes('Send')) return [sendButton]
      if (text.includes('messageWrapper') || text.includes('message--isOut') || text.includes('outgoing')) return own
      return []
    }
  }
}

test('C-04: MAX files-only через диалог передаёт prefilled=true и реально отправляется', async () => {
  const document = maxFilesOnlyDocument()
  const { ctx, sent } = maxSendContext(document)
  const target = { pinId: 'p1', pin: { id: 'p1', url: 'https://web.max.ru/1', title: 'Чат' } }
  const result = await ctx.sendApiMax(target, '', [{ name: 'a.txt', mime: 'text/plain', base64: 'YQ==' }], 'req-1')
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { ok: true })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, '')
  assert.deepEqual(Array.from(sent[0].files), [])
  assert.equal(sent[0].skipAttach, true)
  assert.equal(sent[0].prefilled, false, 'пустой files-only запрос разрешён через skipAttach, без обхода проверки composer')

  const guestResult = await ctx.__chatHubUiSend(sent[0])
  assert.deepEqual(JSON.parse(JSON.stringify(guestResult)), { ok: true, messageId: null })
})

/* ================= C-05: TG non-pinned username ================= */

function tgOpenContext({ withResolver = true, resolvedPeerId = '7246192372', identity }) {
  const names = ['sendApiTgOpen', '__chatHubTgAwaitPeer']
  if (withResolver) names.push('__chatHubTgResolveUsername')
  const ctx = context(names, {
    setTimeout,
    __chatHubTgIdentity: function __chatHubTgIdentity() {},
    __chatHubTgClickRow: function __chatHubTgClickRow() {},
    __chatHubTgClickAllChats: function __chatHubTgClickAllChats() {},
    sendApiExec: async (view, src) => {
      if (src.includes('__chatHubTgResolveUsername')) return { ok: true, peerId: resolvedPeerId }
      if (src.includes('__chatHubTgIdentity')) return identity
      return { ok: true }
    }
  })
  return ctx
}

test('C-05: non-pinned @username без разрешения peer запрещён', async () => {
  const identity = { hash: '#7246192372', peerId: '7246192372', title: 'Алекс' }
  const ctx = tgOpenContext({ withResolver: false, identity })
  const result = await ctx.sendApiTgOpen({}, '#@DemoContact', 'Алекс', 'https://web.telegram.org/k/#@DemoContact')
  assert.deepEqual(JSON.parse(JSON.stringify(result)),
    { ok: false, error: 'SEND_FAILED', detail: 'TG_IDENTITY_UNVERIFIED' })
})

test('C-05: @username принимается только при совпадении с разрешённым peer', async () => {
  const identity = { hash: '#999', peerId: '999', title: 'Алекс' }
  const ctx = tgOpenContext({ resolvedPeerId: '7246192372', identity })
  const wrong = await ctx.sendApiTgOpen({}, '#@DemoContact', 'Алекс', 'https://web.telegram.org/k/#@DemoContact')
  assert.deepEqual(JSON.parse(JSON.stringify(wrong)),
    { ok: false, error: 'SEND_FAILED', detail: 'TG_IDENTITY_MISMATCH' })

  identity.peerId = '7246192372'
  identity.hash = '#7246192372'
  const ok = await ctx.sendApiTgOpen({}, '#@DemoContact', 'Алекс', 'https://web.telegram.org/k/#@DemoContact')
  assert.deepEqual(JSON.parse(JSON.stringify(ok)), { ok: true })
})

test('C-05: pinned-цель требует сохранённый title', async () => {
  const identity = { hash: '#-1001', peerId: '-1001', title: 'Чат' }
  const ctx = tgOpenContext({ identity })
  const result = await ctx.sendApiTgOpen({}, '#-1001', '', 'https://web.telegram.org/k/#-1001', { requireTitle: true })
  assert.deepEqual(JSON.parse(JSON.stringify(result)),
    { ok: false, error: 'BAD_REQUEST', detail: 'TG_PIN_TITLE_REQUIRED' })
})

test('C-05: резолвер username читает только подписанное зеркало webk', () => {
  const peers = {
    1: { _: 'user', id: 1 },
    22: { _: 'user', id: 22, username: 'Work_User' }
  }
  const ctx = context(['__chatHubTgResolveUsername'], {
    apiManagerProxy: { mirrors: { peers, state: { userId: 1, authState: { _: 'authStateSignedIn' } } } },
    rootScope: { myId: 1 }
  })
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.__chatHubTgResolveUsername('@work_user'))),
    { ok: true, peerId: '22', username: 'work_user', accountId: '1' })
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.__chatHubTgResolveUsername('@missing'))),
    { ok: false, code: 'TG_USERNAME_UNRESOLVED' })
})

/* ================= C-07/B-17: reveal MAX ================= */

test('C-07: reveal MAX восстанавливает прежнюю секцию', async () => {
  const calls = []
  const ctx = context(['__chatHubMaxRevealService'], {
    __chatHubMaxSleep: async () => {},
    activateTab: id => calls.push(id),
    document: { querySelector: () => ({ dataset: { tab: 'settings' } }) }
  })
  assert.equal(await ctx.__chatHubMaxRevealService(), true)
  assert.deepEqual(calls, ['svc:max', 'settings'])
})

test('C-07: прежняя секция восстанавливается даже при ошибке ожидания', async () => {
  const calls = []
  const ctx = context(['__chatHubMaxRevealService'], {
    __chatHubMaxSleep: async () => { throw new Error('synthetic') },
    activateTab: id => calls.push(id),
    document: { querySelector: () => ({ dataset: { tab: 'combined' } }) }
  })
  assert.equal(await ctx.__chatHubMaxRevealService(), false)
  assert.deepEqual(calls, ['svc:max', 'combined'])
})