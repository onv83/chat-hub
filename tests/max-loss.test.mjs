// MAX: сохранность свежих сообщений в больших чатах.
//
// Проверяется реальный сборщик renderer.js (__chatHubCollectMaxHistory) на
// синтетической виртуализованной ленте MAX:
//   1) много сообщений в окне — все попадают в результат;
//   2) копия-источник недорисовала ленту — хвост берётся из живой вьюхи;
//   3) копия вообще не отрисовала ленту — живая вьюха даёт данные, а не пустоту;
//   4) обрыв посреди обхода — частичный результат с причиной, без молчаливой
//      потери и без ложного «полно»;
//   5) стабильный чат — не HISTORY_UNCONFIRMED.
//
// Ни Electron, ни сети, ни живых переписок: только фикстуры.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const requireApp = createRequire(path.join(root, 'main.js'))
const rendererCore = requireApp('./tests/renderer-core.cjs')
const SRC = rendererCore.rendererSourceWithGuests(path.join(root, 'renderer.js'))

const MAX_COLLECT_FUNCTIONS = [
  '__chatHubMaxTimeout', '__chatHubMaxWithin', '__chatHubMaxDelay',
  '__chatHubMaxChatId', '__chatHubMaxStamp', '__chatHubMaxLinks', '__chatHubMaxSleep',
  '__chatHubMaxChatIdentity', '__chatHubMaxClickRow', '__chatHubMaxReadWindow',
  '__chatHubMaxWaitSwitch', '__chatHubCollectMaxHistory',
  '__chatHubMaxSession', '__chatHubMaxJson', '__chatHubMaxEval', '__chatHubMaxViewUrl', '__chatHubMaxProbeView',
  '__chatHubMaxProbe', '__chatHubMaxChooseView', '__chatHubMaxEnsureLoaded', '__chatHubMaxRevealService',
  '__chatHubMaxHistoryRoots', '__chatHubMaxWaitHistory', '__chatHubMaxReloadHistory',
  '__chatHubMaxFeedMetrics', '__chatHubMaxScrollFeedTo',
  '__chatHubMaxFeedState', '__chatHubMaxWindowKey', '__chatHubMaxPickLiveView',
  '__chatHubMaxJumpToNewest', '__chatHubMaxNudgeFeed',
  '__chatHubMaxPinnedPath', 'mcpExportDomService', 'mcpExportSourceAllowed',
  'mcpExportSourceView', 'mcpExportSourceAcquire', 'mcpExportSourceRelease',
  'mcpExportSourceReleaseAll', 'normalizeMaxObservation', 'trackGuestDocumentGeneration'
]

function extractFunction(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const match = re.exec(SRC)
  if (!match) throw new Error('функция не найдена в renderer.js: ' + name)
  let depth = 0
  let index = match.index + match[0].length - 1
  for (; index < SRC.length; index += 1) {
    if (SRC[index] === '{') depth += 1
    else if (SRC[index] === '}') { depth -= 1; if (depth === 0) break }
  }
  return SRC.slice(match.index, index + 1)
}

// --- синтетический DOM: только селекторы, которые реально использует сборщик ---
class Node {
  constructor(tag, { classes = '', attrs = {}, text = '', children = [], height = 0 } = {}) {
    this.tag = String(tag || 'div').toLowerCase()
    this.classes = String(classes || '').split(/\s+/).filter(Boolean)
    this.attrs = attrs || {}
    this.text = text
    this.children = []
    this.height = height
    for (const child of children) this.appendChild(child)
  }
  appendChild(child) { child.parent = this; this.children.push(child); return child }
  get textContent() { return this.text + this.children.map(child => child.textContent).join('') }
  get className() { return this.classes.join(' ') }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) }
  getBoundingClientRect() { return { width: 480, height: this.height, top: 0, left: 0 } }
  click() { if (typeof this.onClick === 'function') this.onClick() }
  matches(selector) {
    const text = String(selector).trim()
    if (text === '*') return true
    const match = /^([a-zA-Z0-9]*)((?:\.[\w-]+)*)((?:\[[^\]]+\])*)$/.exec(text)
    if (!match) throw new Error('неподдерживаемый селектор: ' + selector)
    if (match[1] && this.tag !== match[1].toLowerCase()) return false
    for (const cls of match[2].split('.').filter(Boolean)) if (!this.classes.includes(cls)) return false
    for (const attr of match[3].match(/\[[^\]]+\]/g) || []) {
      const body = attr.slice(1, -1)
      const eq = body.indexOf('=')
      const name = eq >= 0 ? body.slice(0, eq) : body
      if (!Object.prototype.hasOwnProperty.call(this.attrs, name)) return false
      if (eq >= 0 && String(this.attrs[name]) !== body.slice(eq + 1).replace(/^["']|["']$/g, '')) return false
    }
    return true
  }
  querySelectorAll(selector) {
    const chains = String(selector).split(',').map(part => part.trim().split(/\s+/))
    const found = []
    const visit = node => {
      for (const child of node.children) {
        const hit = chains.some(chain => {
          if (!child.matches(chain[chain.length - 1])) return false
          let index = chain.length - 2
          let ancestor = node
          while (index >= 0 && ancestor) {
            if (ancestor.matches(chain[index])) index -= 1
            ancestor = ancestor.parent
          }
          return index < 0
        })
        if (hit) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}

function messageNode(message, rowHeight) {
  const meta = new Node('span', { classes: 'meta', children: [new Node('span', { classes: 'text', text: message.time })] })
  const bubble = [
    new Node('span', { classes: 'text', attrs: { 'data-message-markup': '' }, text: message.text }),
    meta
  ]
  const wrapper = []
  if (message.author) wrapper.push(new Node('div', { classes: 'author', children: [new Node('span', { classes: 'name', text: message.author })] }))
  wrapper.push(new Node('div', { classes: 'message', attrs: { role: 'article' }, children: [
    new Node('div', { classes: 'bubble', children: [new Node('div', { classes: 'bubbleContent', children: bubble })] })
  ] }))
  return new Node('div', { classes: 'messageWrapper', attrs: { role: 'article' }, children: wrapper, height: rowHeight })
}

function historyNode(items, rowHeight) {
  const children = []
  let lastDate = null
  for (const message of items) {
    if (message.date && message.date !== lastDate) {
      children.push(new Node('span', { classes: 'capsule', text: message.date }))
      lastDate = message.date
    }
    children.push(messageNode(message, rowHeight))
  }
  return new Node('div', { classes: 'history history--withBottomMargin', attrs: { 'data-scale': '1' }, children })
}

function makeMessages(count, { day = '16 декабря', startHour = 8 } = {}) {
  const items = []
  for (let index = 0; index < count; index += 1) {
    const minutes = startHour * 60 + index
    const hours = String(Math.floor(minutes / 60) % 24).padStart(2, '0')
    const mins = String(minutes % 60).padStart(2, '0')
    items.push({ author: index % 2 ? 'Пётр' : 'Иван', text: 'сообщение ' + index, time: hours + ':' + mins, date: day })
  }
  return items
}

// Виртуализованная лента: в DOM только окно вокруг scrollTop, как в MAX.
// renderDelayMs — задержка перерисовки (живой webk рисует окно не мгновенно).
// stuck — лента не перерисовывается вовсе (зависший виртуализатор).
function makePage({ messages, title = 'Большой чат', pathname = '/-777', windowSize = 8, rowHeight = 60, clientHeight = 480, renderDelayMs = 0, stuck = false, emptyFeed = false, failAfterWrites = null }) {
  const page = { title, pathname, messages, top: 0, renders: [], done: false, writes: 0, lost: false }
  const feed = new Node('div', { classes: 'scrollable scrollListScrollable' })
  const chatList = new Node('div', { classes: 'scrollable scrollListScrollable' })
  const history = new Node('div', { classes: 'history history--withBottomMargin', attrs: { 'data-scale': '1' } })
  feed.appendChild(history)
  let timer = null
  const render = () => {
    history.children = []
    if (emptyFeed) return
    const start = Math.max(0, Math.floor(page.top / rowHeight))
    const slice = messages.slice(start, start + windowSize)
    let rendered = historyNode(slice, rowHeight)
    for (const child of rendered.children) history.appendChild(child)
    page.renders.push(page.top)
  }
  const scroller = {
    isConnected: true,
    parent: feed,
    clientHeight,
    get scrollHeight() { return Math.max(clientHeight, messages.length * rowHeight) },
    get scrollTop() { return page.top },
    set scrollTop(value) {
      page.writes += 1
      const max = Math.max(0, this.scrollHeight - clientHeight)
      page.top = Math.max(0, Math.min(Number(value) || 0, max))
      if (failAfterWrites !== null && page.writes >= failAfterWrites) { page.lost = true; return }
      if (stuck) return
      if (renderDelayMs > 0) {
        if (timer) clearTimeout(timer)
        timer = setTimeout(render, renderDelayMs)
      } else render()
    },
    querySelector(selector) { return feed.querySelector(selector) },
    querySelectorAll(selector) { return feed.querySelectorAll(selector) },
    getBoundingClientRect() { return { width: 480, height: clientHeight } },
    dispatchEvent() {}
  }
  const listScroller = { isConnected: true, clientHeight: 300, scrollHeight: 600, scrollTop: 0, querySelector() { return null }, querySelectorAll() { return [] } }
  render()

  const row = new Node('button', { classes: 'cell', children: [
    new Node('h3', { classes: 'title', children: [new Node('span', { classes: 'name', children: [new Node('span', { classes: 'text', text: title })] })] })
  ] })
  row.onClick = () => { page.clicked = true }
  const header = new Node('button', { classes: 'main', attrs: { 'aria-label': 'Открыть профиль ' + title } })
  const tree = new Node('document', { children: [chatList, feed, header, row] })
  const document = {
    readyState: 'complete',
    querySelectorAll(selector) {
      // Обрыв ленты: контейнеры и корень истории исчезли, шапка и список чатов
      // остались — identity продолжает подтверждаться.
      if (page.lost) {
        if (selector.includes('scrollListScrollable') || selector.includes('.history')) return []
        return tree.querySelectorAll(selector)
      }
      if (selector === '.scrollable.scrollListScrollable') return [listScroller, scroller]
      return tree.querySelectorAll(selector)
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  }
  page.document = document
  page.tree = tree
  page.feed = feed
  page.scroller = scroller
  page.location = { pathname, href: 'https://web.max.ru' + pathname }
  page.ctx = vm.createContext({ document, location: page.location, JSON, String, Number, Date, Math, Object, Array, RegExp, setTimeout, clearTimeout })
  page.view = { isConnected: true, executeJavaScript: async code => vm.runInContext(code, page.ctx), getURL: () => 'https://web.max.ru' + pathname }
  page.dispose = () => { if (timer) clearTimeout(timer); page.done = true }
  return page
}

function sandbox(extra = {}) {
  const ctx = { Date, Math, JSON, String, Number, parseInt, parseFloat, RegExp, console }
  vm.createContext(ctx)
  Object.assign(ctx, extra)
  if (!ctx.window) ctx.window = {}
  for (const name of MAX_COLLECT_FUNCTIONS) {
    try { vm.runInContext(extractFunction(name), ctx) } catch (e) {}
  }
  return ctx
}

const CUTOFF_MS = Date.parse('2026-12-16T23:59:00+07:00')

async function collect({ exportPage = null, livePage = null, title = 'Большой чат', timeoutMs = 9000, cutoffMs = CUTOFF_MS } = {}) {
  const state = {
    cfg: { pinned: [{ id: 'p1', serviceId: 'max', url: 'https://web.max.ru' + (livePage ? livePage.pathname : '/-777'), title }] },
    pinViews: livePage ? { p1: livePage.view } : {},
    activePinId: livePage ? 'p1' : null,
    svcViews: { max: livePage ? livePage.view : (exportPage ? exportPage.view : null) }
  }
  const ctx = sandbox({ state, setTimeout, clearTimeout, URL, window: {} })
  // Копия-источник готовится приложением; в стенде это отдельная страница.
  ctx.mcpExportSourceAcquire = exportPage ? () => exportPage.view : () => null
  const view = exportPage ? exportPage.view : livePage.view
  const report = JSON.parse(await ctx.__chatHubCollectMaxHistory(JSON.stringify({
    scope: 'all_history', cutoffMs, runId: 'max-loss-run',
    chats: [{ pinId: 'p1', url: 'https://web.max.ru' + (livePage ? livePage.pathname : '/-777'), title }],
    chatTimeoutMs: timeoutMs,
    windowStartMs: cutoffMs - 30 * 24 * 60 * 60 * 1000
  })))
  return { report, chat: report.chats[0] }
}

test('MAX: виртуализованная лента с задержкой отрисовки — все сообщения в результате', async () => {
  const messages = makeMessages(120)
  const page = makePage({ messages, windowSize: 8, renderDelayMs: 30 })
  try {
    const { chat } = await collect({ livePage: page })
    assert.equal(chat.status, 'ok')
    assert.equal(chat.code, null, 'стабильный чат не получает HISTORY_UNCONFIRMED')
    assert.equal(chat.messages.length, 120, 'каждое сообщение окна попало в результат')
    assert.deepEqual(chat.messages.map(message => message.text), messages.map(message => message.text))
    assert.equal(new Set(chat.messages.map(message => message.text)).size, 120, 'дублей нет')
    assert.equal(chat.coverage, 'full')
    assert.equal(chat.acquisition, 'complete', 'полное покрытие без stopReason даёт положительный acquisition')
  } finally { page.dispose() }
})

test('MAX: зависшая копия-источник — свежий хвост берётся из живой вьюхи', async () => {
  const messages = makeMessages(37)
  const stale = makePage({ messages, windowSize: 8, stuck: true })
  const live = makePage({ messages, windowSize: 8 })
  live.scroller.scrollTop = 100000 // живая вьюха стоит на свежих сообщениях
  try {
    const { chat } = await collect({ exportPage: stale, livePage: live })
    assert.equal(chat.status, 'ok')
    assert.equal(chat.code, null)
    // Копия отдала только первый экран; хвост добирает живое окно.
    assert.ok(chat.messages.length > 8, 'хвост из живой вьюхи добавлен: ' + chat.messages.length)
    assert.equal(chat.messages.some(message => message.text === 'сообщение 36'), true, 'самое свежее сообщение на месте')
    assert.equal(chat.reasons.includes('MAX_LIVE_VIEW_MERGED'), true, JSON.stringify(chat.reasons))
    assert.equal(chat.coverage, 'truncated', 'после слияния «полно» не заявляется')
  } finally { stale.dispose(); live.dispose() }
})

test('MAX: копия не отрисовала ленту — данные из живой вьюхи, а не пустой HISTORY_UNCONFIRMED', async () => {
  const messages = makeMessages(37)
  const empty = makePage({ messages, emptyFeed: true })
  const live = makePage({ messages })
  live.scroller.scrollTop = 100000
  try {
    const { chat } = await collect({ exportPage: empty, livePage: live })
    assert.equal(chat.status, 'ok')
    assert.equal(chat.code, null)
    assert.ok(chat.messages.length > 0, 'сообщения есть')
    assert.equal(chat.reasons.includes('MAX_LIVE_VIEW_FALLBACK'), true, JSON.stringify(chat.reasons))
    assert.equal(chat.reasons.includes('HISTORY_ROOT_MISSING'), true, 'причина копии названа')
  } finally { empty.dispose(); live.dispose() }
})

test('MAX: обрыв посреди обхода — частичный результат с причиной, без ложного «полно»', async () => {
  const messages = makeMessages(80)
  // Лента исчезает после нескольких прокруток: обход обрывается на середине.
  const page = makePage({ messages, windowSize: 8, failAfterWrites: 5 })
  try {
    const { chat } = await collect({ livePage: page, timeoutMs: 6000 })
    assert.equal(chat.status, 'ok', 'прочитанное не теряется')
    assert.ok(chat.messages.length > 0, 'частичный результат не пуст')
    assert.ok(chat.messages.length < 80, 'невиденное не выдаётся за собранное')
    assert.equal(chat.coverage !== 'full', true, 'обрыв не выдаётся за полный обход')
    const causes = ['MAX_WINDOW_UNAVAILABLE', 'MAX_METRICS_UNAVAILABLE', 'MAX_SCROLL_STALLED', 'MAX_CHAT_TIMEOUT', 'HISTORY_ROOT_MISSING']
    assert.equal(chat.reasons.some(reason => causes.includes(reason)), true, JSON.stringify(chat.reasons))
  } finally { page.dispose() }
})

test('MAX wire: кадры виртуализованного обхода идут по порядку, без потери окон', async () => {
  const messages = makeMessages(30)
  const page = makePage({ messages, windowSize: 8, renderDelayMs: 20 })
  try {
    const ctx = sandbox({
      state: { cfg: { pinned: [] }, pinViews: {}, svcViews: { max: page.view } },
      setTimeout, clearTimeout, URL, window: {}
    })
    ctx.window.chathubMaxWireRuns = new Map()
    const base = {
      schemaVersion: 2, scope: 'all_history', cutoffMs: CUTOFF_MS, runId: 'wire-run', generation: 'gen-1',
      hostBatch: true, chatTimeoutMs: 9000, windowStartMs: CUTOFF_MS - 30 * 24 * 60 * 60 * 1000,
      chats: [{ pinId: 'p1', url: 'https://web.max.ru' + page.pathname, title: page.title }]
    }
    let ack = 0
    const batches = []
    let response = JSON.parse(await ctx.__chatHubCollectMaxHistory(JSON.stringify({ ...base, action: 'start', ack })))
    for (let guard = 0; guard < 300; guard += 1) {
      if (response.batch) {
        assert.equal(response.batch.seq, ack + 1, 'seq растёт на единицу')
        assert.equal(response.batch.observationWindow.index, batches.length, 'окно наблюдения идёт по порядку')
        batches.push(response.batch)
        ack = response.batch.seq
      } else if (response.result) break
      else if (!response.pending) throw new Error('неожиданный ответ: ' + JSON.stringify(response).slice(0, 200))
      await new Promise(resolve => setTimeout(resolve, 20))
      response = JSON.parse(await ctx.__chatHubCollectMaxHistory(JSON.stringify({ ...base, action: 'poll', ack })))
    }
    assert.ok(response.result, 'сборщик вернул итог')
    assert.equal(response.result.status, 'ok')
    assert.equal(response.result.coverage, 'full', 'wire сохраняет coverage сборщика')
    assert.equal(response.result.acquisition, 'complete', 'wire сохраняет положительный acquisition')
    const total = batches.reduce((sum, batch) => sum + batch.messages.length, 0)
    assert.equal(total, 30, 'все сообщения переданы кадрами: ' + total)
    assert.ok(batches.length >= 3, 'обход шёл окнами: ' + batches.length)
  } finally { page.dispose() }
})

test('MAX wire: запасной путь через живую вьюху тоже отдаёт данные кадром', async () => {
  const messages = makeMessages(37)
  const empty = makePage({ messages, emptyFeed: true })
  const live = makePage({ messages })
  live.scroller.scrollTop = 100000
  try {
    const state = {
      cfg: { pinned: [{ id: 'p1', serviceId: 'max', url: 'https://web.max.ru/-777', title: live.title }] },
      pinViews: { p1: live.view }, activePinId: 'p1', svcViews: { max: live.view }
    }
    const ctx = sandbox({ state, setTimeout, clearTimeout, URL, window: {} })
    ctx.mcpExportSourceAcquire = () => empty.view
    ctx.window.chathubMaxWireRuns = new Map()
    const base = {
      schemaVersion: 2, scope: 'all_history', cutoffMs: CUTOFF_MS, runId: 'wire-fallback', generation: 'gen-2',
      hostBatch: true, chatTimeoutMs: 9000, windowStartMs: CUTOFF_MS - 30 * 24 * 60 * 60 * 1000,
      chats: [{ pinId: 'p1', url: 'https://web.max.ru' + live.pathname, title: live.title }]
    }
    let ack = 0
    const batches = []
    let response = JSON.parse(await ctx.__chatHubCollectMaxHistory(JSON.stringify({ ...base, action: 'start', ack })))
    for (let guard = 0; guard < 300; guard += 1) {
      if (response.batch) {
        assert.equal(response.batch.seq, ack + 1)
        assert.equal(response.batch.observationWindow.index, batches.length)
        batches.push(response.batch)
        ack = response.batch.seq
      } else if (response.result) break
      await new Promise(resolve => setTimeout(resolve, 20))
      response = JSON.parse(await ctx.__chatHubCollectMaxHistory(JSON.stringify({ ...base, action: 'poll', ack })))
    }
    assert.ok(response.result, 'итог получен')
    assert.equal(response.result.status, 'ok')
    assert.equal(response.result.reasons.includes('MAX_LIVE_VIEW_FALLBACK'), true, JSON.stringify(response.result.reasons))
    const total = batches.reduce((sum, batch) => sum + batch.messages.length, 0)
    assert.ok(total > 0, 'живая вьюха отдала сообщения кадром, а не только в отчёте')
    assert.equal(total, new Set(batches.flatMap(batch => batch.messages.map(message => message.text))).size, 'дублей между кадрами нет')
  } finally { empty.dispose(); live.dispose() }
})

test('MAX: полностью отрисованная лента — одно окно и честное «полно»', async () => {
  const messages = makeMessages(6)
  const page = makePage({ messages, windowSize: 20, clientHeight: 2000 })
  try {
    const { chat } = await collect({ livePage: page })
    assert.equal(chat.status, 'ok')
    assert.equal(chat.code, null)
    assert.equal(chat.messages.length, 6)
    assert.equal(chat.coverage, 'full')
  } finally { page.dispose() }
})

// MAX держит в DOM все загруженные сообщения, а старые страницы догружает при
// движении вверх. Это живой режим больших чатов: совпадение окна у верха и низа
// после первой страницы не означает конец истории.
function makeAccumulatingPage({ messages, pageSize = 30, rowHeight = 60, clientHeight = 480, loadDelayMs = 10, title = 'Догружаемый чат', pathname = '/-778', initialLoaded = pageSize, loadOn = 'top', maxLoads = Infinity }) {
  const page = {
    title, pathname, top: 0, loadedStart: Math.max(0, messages.length - initialLoaded),
    loading: false, writes: 0, disposed: false, loads: 0
  }
  const feed = new Node('div', { classes: 'scrollable scrollListScrollable' })
  const history = new Node('div', { classes: 'history history--withBottomMargin', attrs: { 'data-scale': '1' } })
  feed.appendChild(history)
  const loaded = () => messages.slice(page.loadedStart)
  const render = () => {
    history.children = []
    const rendered = historyNode(loaded(), rowHeight)
    for (const child of rendered.children) history.appendChild(child)
  }
  const scrollHeight = () => Math.max(clientHeight, loaded().length * rowHeight)
  const clamp = value => Math.min(Math.max(0, Number(value) || 0), Math.max(0, scrollHeight() - clientHeight))
  const maybeLoad = () => {
    if (page.loading || page.loadedStart <= 0 || page.disposed || page.loads >= maxLoads) return
    const atTop = page.top <= clientHeight
    const atBottom = page.top >= Math.max(0, scrollHeight() - clientHeight) - 1
    if (loadOn === 'top' ? !atTop : !atBottom) return
    page.loading = true
    page.loads += 1
    setTimeout(() => {
      if (page.disposed) return
      const added = Math.min(pageSize, page.loadedStart)
      page.loadedStart -= added
      render()
      // Как MAX: после prepend сохраняем видимую часть ленты.
      page.top = clamp(page.top + added * rowHeight)
      page.loading = false
    }, loadDelayMs)
  }
  const scroller = {
    isConnected: true,
    parent: feed,
    clientHeight,
    get scrollHeight() { return scrollHeight() },
    get scrollTop() { return page.top },
    set scrollTop(value) {
      page.writes += 1
      page.top = clamp(value)
      render()
      maybeLoad()
    },
    querySelector(selector) { return feed.querySelector(selector) },
    querySelectorAll(selector) { return feed.querySelectorAll(selector) },
    getBoundingClientRect() { return { width: 480, height: clientHeight } },
    dispatchEvent() {}
  }
  const listScroller = { isConnected: true, clientHeight: 300, scrollHeight: 600, scrollTop: 0, querySelector() { return null }, querySelectorAll() { return [] } }
  const row = new Node('button', { classes: 'cell', children: [
    new Node('h3', { classes: 'title', children: [new Node('span', { classes: 'name', children: [new Node('span', { classes: 'text', text: title })] })] })
  ] })
  row.onClick = () => {}
  const header = new Node('button', { classes: 'main', attrs: { 'aria-label': 'Открыть профиль ' + title } })
  const tree = new Node('document', { children: [feed, header, row] })
  const document = {
    readyState: 'complete',
    querySelectorAll(selector) {
      if (selector === '.scrollable.scrollListScrollable') return [listScroller, scroller]
      return tree.querySelectorAll(selector)
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  }
  page.document = document
  page.tree = tree
  page.feed = feed
  page.scroller = scroller
  page.location = { pathname, href: 'https://web.max.ru' + pathname }
  page.ctx = vm.createContext({ document, location: page.location, JSON, String, Number, Date, Math, Object, Array, RegExp, setTimeout, clearTimeout })
  page.view = { isConnected: true, executeJavaScript: async code => vm.runInContext(code, page.ctx), getURL: () => 'https://web.max.ru' + pathname }
  page.dispose = () => { page.disposed = true }
  render()
  return page
}

test('MAX: старые страницы догружаются при движении вверх — сбор не останавливается на первой странице', async () => {
  const messages = makeMessages(95)
  const page = makeAccumulatingPage({ messages, pageSize: 30 })
  try {
    const { chat } = await collect({ livePage: page, title: 'Догружаемый чат', timeoutMs: 20000 })
    assert.equal(chat.status, 'ok')
    assert.equal(chat.code, null)
    assert.equal(chat.messages.length, 95, 'собраны все страницы, а не только первые 30')
    assert.deepEqual(chat.messages.map(message => message.text).sort(), messages.map(message => message.text).sort(), 'все страницы без потерь и дублей')
    assert.equal(chat.coverage, 'full')
    assert.equal(chat.acquisition, 'complete')
    assert.equal(chat.reasons.includes('MAX_WINDOW_UNSTABLE'), false, JSON.stringify(chat.reasons))
  } finally { page.dispose() }
})

test('MAX: догрузка между пробами верха и низа не даёт ложный MAX_WINDOW_UNSTABLE', async () => {
  const messages = makeMessages(41)
  // Первая страница — 30 сообщений. Ещё 11 догружаются только при пробе низа:
  // окна верха и низа различаются, но после возврата вверх совпадают.
  const page = makeAccumulatingPage({
    messages, pageSize: 11, initialLoaded: 30, loadOn: 'bottom', maxLoads: 1
  })
  try {
    const { chat } = await collect({ livePage: page, title: 'Догружаемый чат', timeoutMs: 15000 })
    assert.equal(chat.status, 'ok')
    assert.equal(chat.code, null)
    assert.equal(chat.messages.length, 41, 'догруженная страница не потеряна')
    assert.equal(chat.coverage, 'full')
    assert.equal(chat.reasons.includes('MAX_WINDOW_UNSTABLE'), false, JSON.stringify(chat.reasons))
  } finally { page.dispose() }
})

test('MAX: пустая глубина после догрузки подтверждается флагом emptyWindowConfirmed', async () => {
  const messages = makeMessages(41, { day: '13 августа' })
  const page = makeAccumulatingPage({
    messages, pageSize: 11, initialLoaded: 30, loadOn: 'bottom', maxLoads: 1
  })
  try {
    const { chat } = await collect({ livePage: page, title: 'Догружаемый чат', timeoutMs: 15000 })
    assert.equal(chat.status, 'ok')
    assert.equal(chat.code, null)
    assert.equal(chat.messages.length, 41)
    assert.equal(chat.emptyWindowConfirmed, true, 'все сообщения старше окна, обход покрыл окно')
    assert.equal(chat.acquisition, 'complete')
  } finally { page.dispose() }
})

// Чат открыт на якоре последнего прочитанного: в DOM только старая страница
// вокруг якоря. Новейшие сообщения лежат ниже и программно не догружаются —
// MAX отдаёт их только после явного перехода «В конец». Старые страницы
// догружаются при движении вверх, как в makeAccumulatingPage.
function makeAnchoredPage({ messages, anchorStart, pageSize = 30, rowHeight = 60, clientHeight = 480, loadDelayMs = 5, title = 'Якорный чат', pathname = '/-779', jumpAfterNudges = 0 }) {
  const page = {
    title, pathname, loadedStart: anchorStart, loadedEnd: Math.min(messages.length, anchorStart + pageSize),
    top: 0, loading: false, loads: 0, jumps: 0, nudges: 0, wrongJumps: 0, disposed: false
  }
  const feed = new Node('div', { classes: 'scrollable scrollListScrollable' })
  const history = new Node('div', { classes: 'history history--withBottomMargin', attrs: { 'data-scale': '1' } })
  feed.appendChild(history)
  const loaded = () => messages.slice(page.loadedStart, page.loadedEnd)
  const render = () => {
    history.children = []
    const rendered = historyNode(loaded(), rowHeight)
    for (const child of rendered.children) history.appendChild(child)
  }
  const scrollHeight = () => Math.max(clientHeight, loaded().length * rowHeight)
  const clamp = value => Math.min(Math.max(0, Number(value) || 0), Math.max(0, scrollHeight() - clientHeight))
  const maybeLoadOlder = () => {
    if (page.loading || page.loadedStart <= 0 || page.disposed) return
    if (page.top > clientHeight) return
    page.loading = true
    page.loads += 1
    setTimeout(() => {
      if (page.disposed) return
      const added = Math.min(pageSize, page.loadedStart)
      page.loadedStart -= added
      render()
      page.top = clamp(page.top + added * rowHeight)
      page.loading = false
    }, loadDelayMs)
  }
  const jumpToNewest = () => {
    page.jumps += 1
    page.loadedStart = Math.max(0, messages.length - pageSize)
    page.loadedEnd = messages.length
    render()
    page.top = Math.max(0, scrollHeight() - clientHeight)
  }
  const scroller = {
    isConnected: true,
    parent: feed,
    clientHeight,
    get scrollHeight() { return scrollHeight() },
    get scrollTop() { return page.top },
    set scrollTop(value) {
      page.top = clamp(value)
      render()
      maybeLoadOlder()
    },
    querySelector(selector) { return feed.querySelector(selector) },
    querySelectorAll(selector) { return feed.querySelectorAll(selector) },
    getBoundingClientRect() { return { width: 480, height: clientHeight } },
    dispatchEvent(event) {
      if (!event || event.type !== 'scroll' || jumpAfterNudges <= 0) return
      page.nudges += 1
      if (page.nudges >= jumpAfterNudges && jumpButton.parent !== buttonBox) buttonBox.appendChild(jumpButton)
    }
  }
  const listScroller = { isConnected: true, clientHeight: 300, scrollHeight: 600, scrollTop: 0, querySelector() { return null }, querySelectorAll() { return [] } }
  const row = new Node('button', { classes: 'cell', children: [
    new Node('h3', { classes: 'title', children: [new Node('span', { classes: 'name', children: [new Node('span', { classes: 'text', text: title })] })] })
  ] })
  row.onClick = () => {}
  const header = new Node('button', { classes: 'main', attrs: { 'aria-label': 'Открыть профиль ' + title } })
  const jumpButton = new Node('button', { classes: 'fab-icon-button', attrs: { 'aria-label': 'В конец' } })
  jumpButton.onClick = jumpToNewest
  const unreadButton = new Node('button', { classes: 'button', text: 'Новые 18' })
  unreadButton.onClick = () => { page.wrongJumps += 1 }
  const buttonBox = new Node('div', { children: [unreadButton] })
  if (jumpAfterNudges === 0) buttonBox.appendChild(jumpButton)
  const tree = new Node('document', { children: [feed, header, row, buttonBox] })
  const document = {
    readyState: 'complete',
    querySelectorAll(selector) {
      if (selector === '.scrollable.scrollListScrollable') return [listScroller, scroller]
      return tree.querySelectorAll(selector)
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  }
  class DomEvent {
    constructor(type, init = {}) { this.type = type; this.bubbles = !!(init && init.bubbles) }
  }
  page.document = document
  page.tree = tree
  page.feed = feed
  page.scroller = scroller
  page.location = { pathname, href: 'https://web.max.ru' + pathname }
  page.ctx = vm.createContext({
    document, location: page.location, JSON, String, Number, Date, Math, Object, Array, RegExp,
    setTimeout, clearTimeout, Event: DomEvent, WheelEvent: DomEvent
  })
  page.view = { isConnected: true, executeJavaScript: async code => vm.runInContext(code, page.ctx), getURL: () => 'https://web.max.ru' + pathname }
  page.dispose = () => { page.disposed = true }
  render()
  page.top = Math.max(0, scrollHeight() - clientHeight)
  return page
}

test('MAX: чат открыт на якоре прочитанного — сбор начинается с новейшего края', async () => {
  const messages = makeMessages(100)
  const page = makeAnchoredPage({ messages, anchorStart: 40, pageSize: 30 })
  try {
    const { chat } = await collect({ livePage: page, title: 'Якорный чат', timeoutMs: 20000 })
    assert.equal(chat.status, 'ok')
    assert.equal(chat.code, null)
    assert.equal(page.jumps, 1, 'сборщик один раз перешёл на новейший край')
    assert.equal(page.wrongJumps, 0, 'кнопка «Новые N» не нажата')
    assert.equal(chat.messages.length, 100, 'собраны и новейшие, и старые страницы')
    assert.equal(chat.messages.some(message => message.text === 'сообщение 99'), true, 'самое свежее сообщение на месте')
    assert.deepEqual(chat.messages.map(message => message.text).sort(), messages.map(message => message.text).sort(), 'все сообщения без потерь и дублей')
    assert.equal(chat.coverage, 'full')
    assert.equal(chat.acquisition, 'complete')
  } finally { page.dispose() }
})

test('MAX: кнопка «В конец» появляется после догрузки — сборщик повторяет переход', async () => {
  const messages = makeMessages(100)
  // Кнопка появляется только после двух прокруток вверх. Одна прокрутка
  // догружает старую страницу, но ещё не открывает новейший край.
  const page = makeAnchoredPage({ messages, anchorStart: 40, pageSize: 30, jumpAfterNudges: 4 })
  try {
    const { chat } = await collect({ livePage: page, title: 'Якорный чат', timeoutMs: 25000 })
    assert.equal(chat.status, 'ok')
    assert.equal(chat.code, null)
    assert.equal(page.nudges >= 4, true, 'сборщик догрузил старые страницы перед переходом')
    assert.equal(page.jumps, 1, 'переход на новейший край выполнен один раз')
    assert.equal(page.wrongJumps, 0, 'кнопка «Новые N» не нажата')
    assert.equal(chat.messages.length, 100, 'собраны все страницы')
    assert.equal(chat.messages.some(message => message.text === 'сообщение 99'), true, 'самое свежее сообщение на месте')
    assert.deepEqual(chat.messages.map(message => message.text).sort(), messages.map(message => message.text).sort(), 'все сообщения без потерь и дублей')
    assert.equal(chat.coverage, 'full')
  } finally { page.dispose() }
})
