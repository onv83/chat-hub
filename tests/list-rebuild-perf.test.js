// tests/list-rebuild-perf.test.mjs
// P2-08: стоимость обновления списка избранного не растёт квадратично.
//   (1) запросы «обновить представление» из finally каждого сервиса и из
//       события складываются в один пересчёт за кадр;
//   (2) строки и повторяющиеся подписи ищутся по индексу: на один пересчёт
//       приходится постоянное число обращений к документу, а не по одному на пин;
//   (3) смена порядка переставляет существующие DOM-узлы, а полная пересборка
//       списка остаётся только для изменившегося набора строк; фокус (P2-15)
//       и значения строк при этом сохраняются;
//   (4) подпись unread-задачи сериализуется один раз на поколение значимых
//       полей, а не на каждый job.wait;
//   (5) статический код гостя собирается один раз на поколение документа, а
//       повторный опрос передаёт только параметры.
// Стенд offline: срезы renderer.js в vm с синтетическим DOM. Без Electron,
// сети, профилей и сессий мессенджеров.
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { loadRendererCore } = require('./renderer-core.cjs')

const ROOT = path.resolve(__dirname, '..')
const SOURCE = fs.readFileSync(path.join(ROOT, 'renderer.js'), 'utf8')

function extractFunction(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const match = re.exec(SOURCE)
  if (!match) throw new Error('renderer.js function not found: ' + name)
  let depth = 0
  let end = match.index + match[0].length - 1
  for (; end < SOURCE.length; end++) {
    if (SOURCE[end] === '{') depth++
    else if (SOURCE[end] === '}') { depth--; if (depth === 0) break }
  }
  return SOURCE.slice(match.index, end + 1)
}

/* ---------- минимальный DOM: только то, что читает список ---------- */

class ClassList {
  constructor(el) { this.el = el; this.set = new Set() }
  add(...names) { for (const name of names) if (name) this.set.add(name) }
  remove(...names) { for (const name of names) this.set.delete(name) }
  contains(name) { return this.set.has(name) }
  toggle(name, force) {
    const on = force === undefined ? !this.contains(name) : !!force
    if (on) this.add(name); else this.remove(name)
    return on
  }
}

function matches(el, selector) {
  if (!el || el.tag === '#text') return false
  const head = /^([a-zA-Z0-9-]*)((?:[.#][\w-]+|\[[^\]]+\])*)$/.exec(String(selector).trim())
  if (!head) return false
  if (head[1] && head[1].toLowerCase() !== el.tag) return false
  let rest = head[2] || ''
  while (rest.length) {
    if (rest[0] === '.') {
      const part = /^\.([\w-]+)/.exec(rest)
      if (!el.classList.contains(part[1])) return false
      rest = rest.slice(part[0].length)
    } else if (rest[0] === '#') {
      const part = /^#([\w-]+)/.exec(rest)
      if (el.attributes.id !== part[1]) return false
      rest = rest.slice(part[0].length)
    } else {
      const part = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/.exec(rest)
      if (!part) return false
      if (part[1].indexOf('data-') === 0) {
        const key = part[1].slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
        if (part[2] === undefined ? el.dataset[key] === undefined : String(el.dataset[key]) !== part[2]) return false
      } else if (el.attributes[part[1]] !== part[2]) return false
      rest = rest.slice(part[0].length)
    }
  }
  return true
}

class Element {
  constructor(doc, tag) {
    this.doc = doc
    this.tag = String(tag).toLowerCase()
    this.children = []
    this.parent = null
    this.dataset = {}
    this.attributes = {}
    this.classList = new ClassList(this)
    this.textContent = ''
    this.title = ''
    this.style = {}
    this.listeners = new Map()
    this.scrollTop = 0
    this.scrollHeight = 0
    this.clientHeight = 0
    this.focusCount = 0
  }
  get className() { return Array.from(this.classList.set).join(' ') }
  set className(value) {
    this.classList.set.clear()
    for (const part of String(value || '').split(/\s+/)) if (part) this.classList.set.add(part)
  }
  get id() { return this.attributes.id || '' }
  set id(value) { this.attributes.id = String(value) }
  get firstChild() { return this.children[0] || null }
  get innerHTML() { return '' }
  set innerHTML(value) {
    // Как в браузере: содержимое заменяется, а не дополняется.
    if (this.doc && this.doc.activeElement && this.contains(this.doc.activeElement)) this.doc.activeElement = null
    for (const child of this.children) child.parent = null
    this.children = []
    this.textContent = ''
  }
  contains(node) {
    let walk = node
    while (walk) { if (walk === this) return true; walk = walk.parent }
    return false
  }
  get nextSibling() {
    if (!this.parent) return null
    const index = this.parent.children.indexOf(this)
    return index < 0 ? null : (this.parent.children[index + 1] || null)
  }
  appendChild(child) {
    if (child.parent) child.parent.removeChild(child)
    child.parent = this
    this.children.push(child)
    return child
  }
  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index >= 0) this.children.splice(index, 1)
    child.parent = null
    return child
  }
  insertBefore(node, reference) {
    if (!reference) return this.appendChild(node)
    const index = this.children.indexOf(reference)
    if (index < 0) return this.appendChild(node)
    if (node.parent) node.parent.removeChild(node)
    node.parent = this
    this.children.splice(index, 0, node)
    return node
  }
  matches(selector) { return matches(this, selector) }
  closest(selector) {
    let node = this
    while (node) {
      if (matches(node, selector)) return node
      node = node.parent
    }
    return null
  }
  querySelectorAll(selector) {
    const found = []
    const visit = node => {
      for (const child of node.children) {
        if (matches(child, selector)) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  focus() { this.focusCount += 1; this.doc.activeElement = this }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(handler)
  }
}

function createDocument() {
  const doc = { activeElement: null, queries: 0 }
  doc.createElement = tag => new Element(doc, tag)
  const root = doc.createElement('html')
  doc.body = doc.createElement('body')
  root.appendChild(doc.body)
  const raw = {
    getElementById: id => root.querySelectorAll('#' + id)[0] || null,
    querySelector: selector => root.querySelector(selector),
    querySelectorAll: selector => root.querySelectorAll(selector)
  }
  doc.getElementById = id => { doc.queries += 1; return raw.getElementById(id) }
  doc.querySelector = selector => { doc.queries += 1; return raw.querySelector(selector) }
  doc.querySelectorAll = selector => { doc.queries += 1; return raw.querySelectorAll(selector) }
  return doc
}

/* ---------- стенд списка избранного ---------- */

const SERVICES = [{ id: 'mm', name: 'Mattermost', url: 'https://mm.fixture.invalid/' }]

function favouritesPins(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: 'p' + i, serviceId: 'mm', title: i === 0 ? 'Same' : (i === 1 ? 'Same' : 'Чат ' + i),
    url: 'https://mm.fixture.invalid/' + i
  }))
}

function createListEnv(count) {
  const doc = createDocument()
  const content = doc.createElement('section')
  doc.body.appendChild(content)
  const list = doc.createElement('div')
  list.className = 'chat-list'
  list.id = 'chat-list'
  content.appendChild(list)
  const rows = new Map()
  const state = {
    cfg: { services: SERVICES, pinned: favouritesPins(count) },
    svcIcons: {}, lastMsgPreview: {}, lastMsgAt: {}, lastMsgDayOnly: {},
    unreadTotals: {}, unreadDots: {}, pinViews: {}, activePinId: '',
    rankAct: {}, lastUsed: {}, msgAuth: {}
  }
  const badges = []
  const ctx = vm.createContext({
    console, Date, Math, JSON, String, Number, Boolean, Object, Array, Set, Map,
    Promise, RegExp, Error, parseInt, parseFloat, isFinite,
    document: doc,
    window: {},
    state,
    // Строка строится коротким стендом: проверяется не разметка, а стоимость
    // пересборки/перестановки и то, что индекс подписей передаётся строке.
    makeChatRow: (pin, labels) => {
      const row = doc.createElement('div')
      row.className = 'chat-row'
      row.dataset.pin = pin.id
      row.dataset.search = String(pin.title || '').toLowerCase()
      row.dataset.duplicates = String(labels && typeof labels.duplicates === 'function' ? labels.duplicates(pin.serviceId, pin.title) : -1)
      for (const [tag, cls] of [['button', 'chat-row-main'], ['button', 'row-more'], ['span', 'row-time'],
        ['span', 'chat-row-src'], ['div', 'chat-row-preview'], ['span', 'row-badge']]) {
        const el = doc.createElement(tag)
        el.className = cls
        row.appendChild(el)
      }
      rows.set(pin.id, row)
      return row
    },
    applyFavFilter: () => {},
    syncChatSelection: () => {},
    trimPinViews: () => {},
    destroyPinView: () => {},
    restoreFavFocus: (saved) => {
      if (!saved) return
      const row = list.querySelectorAll('.chat-row').find(item => item.dataset.pin === saved.pinId)
      if (!row) return
      const target = saved.isMore ? row.querySelector('.row-more') : row.querySelector('.chat-row-main')
      if (target) target.focus()
    },
    setRowPreview: (el, text) => { if (el) el.textContent = String(text || '') },
    fmtRowTime: at => 'T' + String(at),
    updateBadge2: (...args) => { badges.push(args) },
    scheduleActSave: () => {},
    toast: () => {}
  })
  loadRendererCore(ctx)
  for (const name of [
    'listPerfStats', 'listPerfReset', 'scheduleUnreadPresentation', 'chatRowIndex',
    'favoritesLabelIndex', 'reorderChatRows', 'favFocusSnapshot', 'restoreFavFocus',
    'renderChatList', 'sortFavoritesByActivity', 'refreshUnreadPresentation'
  ]) vm.runInContext(extractFunction(name), ctx)

  return {
    doc, list, state, ctx, rows, badges,
    stats: () => ctx.listPerfStats(),
    render: () => ctx.renderChatList(),
    order: () => list.querySelectorAll('.chat-row').map(row => row.dataset.pin),
    rowFor: id => rows.get(id)
  }
}

const flushMicrotasks = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }

/* ---------- 1. один пересчёт на кадр ---------- */

test('серия ответов сервисов даёт один пересчёт представления за кадр', async () => {
  const env = createListEnv(3)
  env.render()
  const before = env.stats()
  assert.equal(before.builds, 1, 'первичная отрисовка — одна пересборка')
  assert.equal(before.paints, 0, 'пересчёт до запросов не выполнялся')

  for (let i = 0; i < 6; i++) env.ctx.scheduleUnreadPresentation()
  assert.equal(env.stats().requests, 6, 'запросы посчитаны все')
  assert.equal(env.stats().paints, 0, 'до кадра пересчёта нет')

  await flushMicrotasks()
  assert.equal(env.stats().paints, 1, 'шесть запросов — один пересчёт')

  // Следующий кадр снова начинается с чистого листа.
  env.ctx.scheduleUnreadPresentation()
  await flushMicrotasks()
  assert.equal(env.stats().paints, 2, 'новый кадр — новый пересчёт')
})

/* ---------- 2. перестановка вместо пересборки ---------- */

test('смена порядка переставляет существующие строки и сохраняет фокус', () => {
  const env = createListEnv(3)
  env.render()
  const first = env.rowFor('p0')
  const focusedRow = env.rowFor('p2')
  const focusedButton = focusedRow.querySelector('.chat-row-main')
  focusedButton.focus()
  assert.equal(env.doc.activeElement, focusedButton)

  // Свежее сообщение в последнем чате: он обязан подняться наверх.
  env.state.lastMsgAt = { p2: 5000 }
  env.ctx.refreshUnreadPresentation()

  assert.deepEqual(env.order(), ['p2', 'p0', 'p1'], 'порядок по активности')
  assert.equal(env.stats().builds, 1, 'полной пересборки не было')
  assert.equal(env.stats().reorders, 1, 'перестановка засчитана')
  assert.equal(env.rowFor('p2'), focusedRow, 'строка переиспользована, а не пересоздана')
  assert.equal(env.rowFor('p0'), first, 'остальные строки тоже те же узлы')
  assert.equal(env.doc.activeElement, focusedButton, 'фокус остался на строке')
  assert.equal(focusedButton.focusCount, 2, 'фокус вернули на ту же кнопку')

  // Значения строк переживают перестановку: пересчёт не стирает бейджи и время.
  const time = focusedRow.querySelector('.row-time')
  assert.equal(time.textContent, 'T5000', 'время последнего сообщения обновлено')
  const badge = focusedRow.querySelector('.row-badge')
  badge.textContent = '@2'
  env.state.lastMsgAt = { p2: 5000, p1: 9000 }
  env.ctx.refreshUnreadPresentation()
  assert.deepEqual(env.order(), ['p1', 'p2', 'p0'])
  assert.equal(env.rowFor('p2').querySelector('.row-badge').textContent, '@2', 'бейдж не потерян')
})

test('исчезнувшая строка требует полной пересборки, лишняя — тоже', () => {
  const env = createListEnv(3)
  env.render()
  // Набор строк разошёлся с избранным: одной перестановкой узлов не обойтись.
  env.state.cfg.pinned = env.state.cfg.pinned.slice(0, 2)
  env.state.lastMsgAt = { p1: 9000 } // порядок тоже меняется
  env.ctx.refreshUnreadPresentation()
  assert.equal(env.stats().builds, 2, 'список пересобран под новый набор')
  assert.equal(env.stats().reorders, 0, 'перестановка не применялась')
  assert.deepEqual(env.order(), ['p1', 'p0'])
})

/* ---------- 3. обращения к документу не растут с числом строк ---------- */

test('пересчёт строки не перебирает документ на каждый пин', () => {
  const measure = count => {
    const env = createListEnv(count)
    env.render()
    const beforeStats = env.stats()
    const beforeQueries = env.doc.queries
    for (let i = 0; i < 5; i++) {
      env.state.lastMsgAt['p' + (i % count)] = 1000 + i
      env.ctx.refreshUnreadPresentation()
    }
    return { queries: env.doc.queries - beforeQueries, builds: env.stats().builds - beforeStats.builds }
  }
  const small = measure(4)
  const large = measure(40)
  assert.equal(small.builds, 0, 'порядок не менялся — пересборок нет')
  assert.equal(large.builds, 0)
  assert.ok(small.queries <= 15, 'на пять пересчётов — единицы обращений: ' + small.queries)
  assert.ok(large.queries <= 15, 'число строк не влияет на обращения к документу: ' + large.queries)
  assert.ok(large.queries <= small.queries + 5, 'рост не квадратичный: ' + small.queries + ' → ' + large.queries)
})

test('индекс подписей один раз на пересборку: дубликаты названий видны строке', () => {
  const env = createListEnv(4)
  env.render()
  // Первые две строки называются одинаково — у обеих суффикс-различитель.
  assert.equal(env.rowFor('p0').dataset.duplicates, '2')
  assert.equal(env.rowFor('p1').dataset.duplicates, '2')
  assert.equal(env.rowFor('p2').dataset.duplicates, '1')
  const before = env.doc.queries
  env.ctx.refreshUnreadPresentation()
  assert.ok(env.doc.queries - before <= 3, 'пересчёт не пересобирает индекс подписей перебором пинов')
})

/* ---------- 4. подпись unread-задачи ---------- */

function createJobEnv() {
  const state = {
    cfg: { services: SERVICES, pinned: favouritesPins(3) },
    svcViews: {}, unreadRevisions: {}, activePinId: ''
  }
  const view = { isConnected: true, addEventListener() {} }
  state.svcViews.mm = view
  const ctx = vm.createContext({
    console, Date, Math, JSON, String, Number, Boolean, Object, Array, Set, Map,
    Promise, RegExp, Error, parseInt, isFinite, state,
    setTimeout, clearTimeout,
    document: { querySelector: () => null }
  })
  for (const name of ['listPerfStats', 'noteUnreadSignatureFields', 'unreadJobSignature',
    'runUnreadJob', 'unreadViewState']) vm.runInContext(extractFunction(name), ctx)
  return { state, ctx, view }
}

test('подпись задачи сериализуется один раз, а не на каждый job.wait', async () => {
  const env = createJobEnv()
  env.ctx.noteUnreadSignatureFields()
  let waits = 0
  await env.ctx.runUnreadJob('poll:mm', 'mm', async job => {
    for (let i = 0; i < 25; i++) await job.wait(() => { waits += 1 })
  })
  assert.equal(waits, 25, 'все шаги задачи выполнены')
  const stats = env.ctx.listPerfStats()
  assert.equal(stats.signatures, 1, 'JSON.stringify подписи — один раз')
  assert.ok(stats.signatureCacheHits >= 25, 'проверки актуальности идут по кэшу: ' + stats.signatureCacheHits)
})

test('поколение подписи меняется только при изменении значимых полей', async () => {
  const env = createJobEnv()
  env.ctx.noteUnreadSignatureFields()
  await env.ctx.runUnreadJob('poll:mm', 'mm', async job => { await job.wait(() => 1) })
  const first = env.ctx.listPerfStats().signatures
  // Пересборка списка без изменений полей не двигает поколение.
  assert.equal(env.ctx.noteUnreadSignatureFields(), env.state.cfgGeneration, 'ключ полей не изменился')
  await env.ctx.runUnreadJob('poll:mm', 'mm', async job => { await job.wait(() => 1) })
  assert.equal(env.ctx.listPerfStats().signatures, first, 'подпись взята из кэша')
  // Название избранного изменилось — подпись пересчитана.
  env.state.cfg.pinned[1].title = 'Переименован'
  env.ctx.noteUnreadSignatureFields()
  await env.ctx.runUnreadJob('poll:mm', 'mm', async job => { await job.wait(() => 1) })
  assert.equal(env.ctx.listPerfStats().signatures, first + 1, 'значимое поле изменилось — новая подпись')
})

/* ---------- 5. статический код гостя ---------- */

function createGuestEnv() {
  const scripts = []
  const view = {
    isConnected: true,
    addEventListener() {},
    getURL() { return 'https://mm.fixture.invalid/channels/room' },
    async executeJavaScript(source) {
      scripts.push(source)
      new vm.Script(source) // настоящий сериализованный скрипт должен компилироваться
      return JSON.stringify({ favs: [{ id: 'p0', found: true, count: 1, mentions: 0 }] })
    }
  }
  const state = {
    cfg: { services: SERVICES, pinned: [favouritesPins(2)[0]] },
    svcViews: { mm: view }, pinViews: {}, pinAvatars: {}, unreadTotals: {}, unreadTotalsAt: {},
    unreadBaseC: {}, unreadBaseM: {}, prevUnread: {}, rankAct: {}, lastMsgAt: {}, lastMsgText: {},
    lastMsgPreview: {}, tgPeerOf: {}, tgIdentityKeys: {}, maxRemoteTitle: {}
  }
  const ctx = vm.createContext({
    console, Date, Math, JSON, String, Number, Boolean, Object, Array, Set, Map,
    Promise, RegExp, Error, parseInt, isFinite, URL, state,
    document: { querySelector: () => null },
    favoritesOf: () => state.cfg.pinned,
    svcViewFor: id => state.svcViews[id],
    updateBadge: () => {}, updateBadge2: () => {},
    tabBadgeTotal: () => ({ total: 1, mentions: 0 }),
    unreadDeltaFor: () => ({ dC: 0, dM: 0, dU: false }),
    shouldBumpLiveAct: () => false,
    shouldMergeDomTime: () => false,
    mergeLastMessageTime: () => {},
    mergeMaxLastMessageTime: () => {},
    fmtChatWhen: () => '', fmtRowTime: () => '',
    restorePreviewAuthor: value => value,
    noteServiceTimeFallback: () => {},
    mmTabCounts: async () => {}, mmLastPosts: async () => {},
    mergeActivePinViewMetadata: () => {},
    // Помощники, текст которых уезжает в гостевой скрипт (как в живом окне).
    __chatHubGrabAvatar: function () { return null },
    __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null,
    formatMaxPreview: value => value,
    UNREAD_EXTRACTORS: { mm: function (favs, allowScroll) { return JSON.stringify({ favs: [] }) } }
  })
  for (const name of ['listPerfStats', 'guestDocumentUrl', 'unreadViewState', 'unreadGuestCall', 'pollUnreadService']) {
    vm.runInContext(extractFunction(name), ctx)
  }
  const job = () => ({ slowIds: [], check() {}, supersede() {}, wait: operation => Promise.resolve().then(operation) })
  return { ctx, state, view, scripts, job }
}

test('статический код гостя собирается один раз на поколение документа', async () => {
  const env = createGuestEnv()
  const svc = env.state.cfg.services[0]
  await env.ctx.pollUnreadService(svc, env.job())
  await env.ctx.pollUnreadService(svc, env.job())
  await env.ctx.pollUnreadService(svc, env.job())

  const stats = env.ctx.listPerfStats()
  assert.equal(env.scripts.length, 3, 'гостевой вызов на каждый опрос')
  assert.equal(stats.guestScriptBuilds, 1, 'текст функций собран один раз')
  assert.equal(stats.guestScriptReuses, 2, 'дальше только параметры')
  assert.equal(env.state.guestStaticScripts.size, 1, 'одна актуальная запись на вьюху')

  // Статическая часть у всех вызовов одна и та же, различаются только параметры.
  const staticOf = script => script.slice(0, script.indexOf('return (', script.indexOf('const __chatHubYdxAuthScreen')))
  assert.equal(staticOf(env.scripts[1]), staticOf(env.scripts[0]), 'статический код переиспользован')
  assert.equal(staticOf(env.scripts[2]), staticOf(env.scripts[0]))
  assert.match(env.scripts[0], /"id":"p0"/, 'параметры передаются в каждом вызове')

  // Новое поколение документа (навигация/перезагрузка) — статический код
  // собирается заново. Эпоха вьюхи растёт ровно на смене документа.
  env.ctx.unreadViewState(env.view).epoch += 1
  await env.ctx.pollUnreadService(svc, env.job())
  assert.equal(env.ctx.listPerfStats().guestScriptBuilds, 2, 'смена документа сбрасывает кэш')
  assert.equal(env.state.guestStaticScripts.size, 1, 'запись старого поколения заменена, а не накоплена')
})
