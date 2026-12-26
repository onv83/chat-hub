// Telegram: разлогин — это не «тишина».
//
// Пользовательский дефект: Telegram-web (webk) завершает сеанс и показывает
// экран входа/QR, а ChatHub продолжал опрос как обычно — строки не приходили,
// бейджи обнулялись, и в «Избранном» было тихо. Для MAX такой сценарий уже
// закрыт (маркер «!», одно уведомление, устаревшие строки, пропуск слияния
// счётчиков). Здесь проверяется ЗЕРКАЛО для TG.
//
// Контракт:
//   1) auth-экран Telegram распознаётся по DOM: контейнер .auth-pages/#auth-pages
//      ЛИБО (нет .chatlist-parts/a.row-clickable И есть canvas или input[type=tel]);
//      живой, но пустой список чатов признаком разлогина не является;
//   2) антидребезг: одно наблюдение → «неизвестно», два подряд → «auth»;
//      успешный опрос сбрасывает отсчёт;
//   3) одно уведомление на переход в разлогин; тост при возврате связи;
//   4) при подтверждённом auth опрос TG не доходит до слияния строк и
//      счётчиков: бейджи не обнуляются, строки помечаются устаревшими;
//   5) маркер «!» на вкладке svc:tg и диагностическая строка #tg-session-status;
//      полос-панелей «требуется вход» в сервисной вкладке и «Сборной» НЕТ, зато
//      «!» появляется в КАЖДОЙ строке TG в избранном — в том числе там, где
//      маркера не было при отрисовке;
//   6) MAX-поведение не изменилось.
//
// Синтетика: ни Electron, ни сети, ни реальных чатов и ни одного реального
// имени переписки. Из renderer.js берутся реальные функции, DOM — фейковый.
//
// Запуск:
//   node --test tests/tg-session-auth.test.mjs
// Переменная CHATHUB_RENDERER позволяет указать другой renderer.js.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import rendererCore from './renderer-core.cjs'
const { loadRendererCore } = rendererCore

const RENDERER = process.env.CHATHUB_RENDERER
  ? new URL('file://' + process.env.CHATHUB_RENDERER.replace(/\\/g, '/'))
  : new URL('../renderer.js', import.meta.url)
const source = rendererCore.rendererSourceWithGuests(RENDERER)

function marker(begin, end) {
  const start = source.indexOf(begin)
  const finish = source.indexOf(end, start + begin.length)
  assert.ok(start >= 0, 'в renderer нет маркера ' + begin)
  assert.ok(finish > start, 'в renderer нет маркера ' + end)
  return source.slice(start + begin.length, finish)
}
function extractFunction(name) {
  const start = source.search(new RegExp('(?:async )?function ' + name + '\\('))
  assert.ok(start >= 0, 'в renderer нет функции ' + name)
  const end = source.slice(start + 1).search(/\n(?:async )?function /)
  return source.slice(start, end < 0 ? undefined : start + 1 + end)
}


const TG_SESSION = marker('/* TG_SESSION_BEGIN */', '/* TG_SESSION_END */')
const TG_AUTH_SCREEN = extractFunction('__chatHubTgAuthScreen')
const TG_EXTRACTOR = extractFunction('__chatHubTgUnread')
const SHELL = marker('/* EVENT_FASTPATH_SHELL_BEGIN */', '/* EVENT_FASTPATH_SHELL_END */')
const GUEST = marker('/* EVENT_FASTPATH_GUEST_BEGIN */', '/* EVENT_FASTPATH_GUEST_END */')
const MAX_BLOCK = source.slice(
  source.indexOf("const MAX_SESSION_AUTH_TEXT"),
  source.indexOf('/* TG_SESSION_BEGIN */')
)

/* ================= фейковый DOM ================= */

class El {
  constructor(tag, attrs = {}) {
    this.tag = tag
    this.attrs = { ...attrs }
    this.children = []
    this.parent = null
    this.classes = new Set()
    this._text = ''
    this.title = ''
    this.id = attrs.id || ''
    this.dataset = { ...(attrs.dataset || {}) }
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith('data-')) this.dataset[key.slice(5)] = String(value)
    }
    if (attrs.class) this.className = attrs.class
    this.onclick = null
  }
  get classList() {
    const set = this.classes
    return {
      add: (...names) => names.forEach(name => set.add(name)),
      remove: (...names) => names.forEach(name => set.delete(name)),
      contains: name => set.has(name),
      toggle: (name, on) => {
        const next = on === undefined ? !set.has(name) : !!on
        if (next) set.add(name); else set.delete(name)
        return next
      }
    }
  }
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)) }
  get className() { return [...this.classes].join(' ') }
  get textContent() { return this._text + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this._text = String(value); this.children.length = 0 }
  appendChild(child) { child.parent = this; this.children.push(child); return child }
  insertBefore(child, ref) {
    child.parent = this
    const index = ref ? this.children.indexOf(ref) : -1
    if (index < 0) this.children.push(child); else this.children.splice(index, 0, child)
    return child
  }
  get firstChild() { return this.children[0] || null }
  remove() {
    if (!this.parent) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value)
    if (name.startsWith('data-')) this.dataset[name.slice(5)] = String(value)
  }
  removeAttribute(name) { delete this.attrs[name] }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null }
  matches(selector) {
    return String(selector).split(',').some(one => matchesSimple(this, one.trim()))
  }
  querySelectorAll(selector) {
    const all = []
    const visit = node => { for (const child of node.children) { all.push(child); visit(child) } }
    visit(this)
    return all.filter(node => node.matches(selector))
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}

function matchesSimple(el, selector) {
  if (!selector) return false
  let rest = selector
  const tag = /^([a-zA-Z][\w-]*)/.exec(rest)
  if (tag) {
    if (el.tag !== tag[1]) return false
    rest = rest.slice(tag[1].length)
  }
  const token = /([.#][\w-]+)|\[([^\]=]+)(?:="([^"]*)")?\]/g
  let match
  while ((match = token.exec(rest))) {
    if (match[1]) {
      if (match[1][0] === '.') {
        if (!el.classes.has(match[1].slice(1))) return false
      } else if (el.id !== match[1].slice(1)) return false
    } else {
      const name = match[2]
      const value = match[3]
      const actual = name.startsWith('data-')
        ? (el.dataset[name.slice(5)] !== undefined ? String(el.dataset[name.slice(5)]) : el.getAttribute(name))
        : el.getAttribute(name)
      if (actual === null || actual === undefined) return false
      if (value !== undefined && String(actual) !== value) return false
    }
  }
  return true
}

const el = (tag, attrs, ...children) => {
  const node = new El(tag, attrs)
  for (const child of children) node.appendChild(child)
  return node
}

function docWith(...nodes) {
  const doc = new El('document')
  for (const node of nodes) doc.appendChild(node)
  doc.createElement = tag => new El(tag)
  return doc
}

/* ================= (a) детект экрана входа ================= */

function authScreen(map) {
  const doc = { querySelector: selector => (Object.prototype.hasOwnProperty.call(map, selector) ? map[selector] : null) }
  const sandbox = { console, document: doc }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(TG_AUTH_SCREEN, ctx)
  return ctx.__chatHubTgAuthScreen()
}

test('(a1) экран входа: .auth-pages / #auth-pages', () => {
  assert.equal(authScreen({ '.auth-pages': {} }), true)
  assert.equal(authScreen({ '#auth-pages': {} }), true)
})

test('(a2) экран входа без списка чатов: canvas или телефон', () => {
  assert.equal(authScreen({ canvas: {} }), true, 'QR-канвас без списка — вход')
  assert.equal(authScreen({ 'input[type="tel"]': {} }), true, 'поле телефона без списка — вход')
})

test('(a3) живой пустой список чатов — НЕ разлогин', () => {
  assert.equal(authScreen({ '.chatlist-parts': {}, canvas: {} }), false, 'пустой список при живом аккаунте')
  assert.equal(authScreen({ 'a.row-clickable': {}, 'input[type="tel"]': {} }), false, 'строки есть — аккаунт жив')
  assert.equal(authScreen({ '.auth-pages': {}, '.chatlist-parts': {} }), false, 'живой список сильнее контейнера входа')
  assert.equal(authScreen({}), false, 'пустой документ — не доказательство входа')
})

test('(a4) реальный экстрактор TG обрывается на auth и отдаёт {favs: [], auth: true}', async () => {
  const doc = docWith()
  doc.querySelector = selector => (selector === '.auth-pages' ? new El('div') : null)
  const sandbox = { console, document: doc }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(TG_AUTH_SCREEN, ctx)
  vm.runInContext(TG_EXTRACTOR, ctx)
  const payload = JSON.parse(await ctx.__chatHubTgUnread([], false, null))
  assert.deepEqual(payload.favs, [], 'строк нет — и это не нули')
  assert.equal(payload.auth, true, 'экран входа помечен явно')
})

test('(a5) живой пустой список не обрывается на auth', async () => {
  // Список чатов отрисован → предикат false → экстрактор идёт дальше по
  // реальному телу и в этом синтетическом окружении падает на неготовом
  // webk-контексте. Важно ровно одно: auth-ответа он НЕ отдаёт.
  const doc = docWith()
  doc.querySelector = selector => (selector === '.chatlist-parts' ? new El('div') : null)
  const sandbox = { console, document: doc }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(TG_AUTH_SCREEN, ctx)
  vm.runInContext(TG_EXTRACTOR, ctx)
  let payload = null
  try { payload = await ctx.__chatHubTgUnread([], false, null) } catch (e) { payload = null }
  assert.equal(payload, null, 'живой аккаунт не получает auth-ответ')
})



/* ================= общий фейковый документ приложения ================= */

function appDocument({ tgCached = { t: 3, m: 1, partial: true } } = {}) {
  const tgTab = el('div', { class: 'tab', 'data-tab': 'svc:tg' })
  const tgBadge = el('span', { class: 'badge' })
  const tgMention = el('span', { class: 'badge badge-m' })
  tgTab.appendChild(tgBadge)
  tgTab.appendChild(tgMention)
  const maxTab = el('div', { class: 'tab', 'data-tab': 'svc:max' })
  const maxBadge = el('span', { class: 'badge' })
  const maxMention = el('span', { class: 'badge badge-m' })
  maxTab.appendChild(maxBadge)
  maxTab.appendChild(maxMention)
  const tgPane = el('section', { 'data-tab': 'svc:tg' })
  const maxPane = el('section', { 'data-tab': 'svc:max' })
  const combinedPane = el('section', { 'data-tab': 'combined' })
  const status = el('span', { id: 'tg-session-status' })
  const maxStatus = el('span', { id: 'max-session-status' })
  const tgRow = el('div', { class: 'chat-row', dataset: { pin: 'p1' } })
  const tgStale = el('span', { class: 'row-stale hidden' })
  tgRow.appendChild(tgStale)
  // Вторая строка TG — БЕЗ маркера: проверяем, что «!» создаётся на месте.
  const tgBare = el('div', { class: 'chat-row', dataset: { pin: 'p3' } })
  const tgBareTime = el('span', { class: 'row-time' })
  tgBare.appendChild(tgBareTime)
  const maxRow = el('div', { class: 'chat-row', dataset: { pin: 'p2' } })
  const maxStale = el('span', { class: 'row-stale hidden' })
  maxRow.appendChild(maxStale)
  const doc = docWith(tgTab, maxTab, tgPane, maxPane, combinedPane, status, maxStatus, tgRow, tgBare, maxRow)
  doc.cached = tgCached
  doc.nodes = { tgTab, tgBadge, tgMention, maxTab, maxBadge, maxMention, tgPane, maxPane, combinedPane, status, maxStatus, tgRow, tgStale, tgBare, tgBareTime, maxRow, maxStale }
  return doc
}

function appState(doc) {
  return {
    cfg: {
      services: [{ id: 'tg' }, { id: 'max' }],
      pinned: [
        { id: 'p1', serviceId: 'tg', title: 'Synthetic A' },
        { id: 'p3', serviceId: 'tg', title: 'Synthetic C' },
        { id: 'p2', serviceId: 'max', title: 'Synthetic B' }
      ]
    },
    svcTabTotals: { tg: { ...doc.cached } },
    unreadTotals: {}, unreadTotalsAt: {}, prevUnread: {}
  }
}

function appContext({ doc, state }) {
  const records = { toasts: [], notifications: [], badges: [], activations: [], sessions: [] }
  class FakeNotification {
    static permission = 'granted'
    constructor(title, options) {
      this.title = title
      this.options = options || {}
      records.notifications.push(this)
    }
  }
  const sandbox = {
    console, state, document: doc, Date, JSON, Math, Number, String, Object, Array,
    Notification: FakeNotification,
    toast: text => records.toasts.push(text),
    activateTab: id => records.activations.push(id),
    updateBadge2: (...args) => records.badges.push(args),
    noteServiceSession: (id, observation) => records.sessions.push([id, observation && observation.state]),
    renderServiceSessionDiagnostics: () => {}
  }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(TG_SESSION, ctx)
  vm.runInContext('globalThis.__tg = { applyTgSession, noteTgSession, tgSessionInfo, tgSessionAuth, tgSessionDiagnosticText, applyTgSessionUi, applyTgStaleRows, showTgSessionNotification }', ctx)
  vm.runInContext(MAX_BLOCK, ctx)
  return { ctx, api: ctx.__tg, records }
}

/* ================= (b) антидребезг ================= */

test('(b1) одно наблюдение auth — ещё «неизвестно», два подряд — «auth»', () => {
  const doc = appDocument()
  const { api, ctx } = appContext({ doc, state: appState(doc) })
  assert.equal(api.applyTgSession({ state: 'auth' }).state, 'unknown', 'страница могла не догрузиться')
  assert.equal(api.tgSessionAuth(), false)
  const second = api.applyTgSession({ state: 'auth' })
  assert.equal(second.state, 'auth')
  assert.equal(second.announce, true, 'переход объявляется один раз')
  assert.equal(api.tgSessionAuth(), true)
  assert.equal(ctx.state.tgSession.streak, 2)
})

test('(b2) успешный опрос сбрасывает отсчёт и состояние', () => {
  const doc = appDocument()
  const { api } = appContext({ doc, state: appState(doc) })
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  assert.equal(api.tgSessionAuth(), true)
  const back = api.applyTgSession({ state: 'ok' })
  assert.equal(back.state, 'ok')
  assert.equal(api.tgSessionAuth(), false)
  // После входа одиночное наблюдение экрана входа не мигает разлогином:
  // состояние держится «ok», пока признак не подтвердится вторым опросом.
  assert.equal(api.applyTgSession({ state: 'auth' }).state, 'ok')
  assert.equal(api.applyTgSession({ state: 'auth' }).state, 'auth')
})

test('(b3) B-26: поздний unknown не подтверждает разлогин по старому since', () => {
  const doc = appDocument()
  const state = appState(doc)
  const { api } = appContext({ doc, state })
  api.applyTgSession({ state: 'auth' })
  state.tgSession.since = Date.now() - 21000
  // Второй кадр не отдал признак (страница ещё грузится). Старый since не
  // должен превращать его в подтверждение: серия сбрасывается.
  const result = api.applyTgSession({ state: 'unknown' })
  assert.notEqual(result.state, 'auth')
  assert.equal(state.tgSession.streak, 0)
  assert.equal(state.tgSession.since, 0)
  assert.notEqual(api.applyTgSession({ state: 'auth' }).state, 'auth', 'новая серия начинается с первого auth')
})

/* ================= (c) уведомления ================= */

test('(c1) одно уведомление на переход, тост при возврате', () => {
  const doc = appDocument()
  const { api, records } = appContext({ doc, state: appState(doc) })
  api.applyTgSession({ state: 'auth' })
  assert.equal(records.notifications.length, 0, 'первое наблюдение молчит')
  api.applyTgSession({ state: 'auth' })
  assert.equal(records.notifications.length, 1, 'переход — одно уведомление')
  assert.match(records.notifications[0].title, /Telegram: сеанс завершён/)
  assert.match(records.notifications[0].options.body, /войдите/)
  assert.equal(records.notifications[0].options.silent, true, 'беззвучно: звук у выгрузки')
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  assert.equal(records.notifications.length, 1, 'повторные опросы не спамят')
  api.applyTgSession({ state: 'ok' })
  assert.ok(records.toasts.includes('Telegram снова на связи'), 'возврат связи виден тостом')
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  assert.equal(records.notifications.length, 2, 'новый переход — новое уведомление')
})

test('(c2) уведомление ведёт на вкладку Telegram', () => {
  const doc = appDocument()
  const { api, records } = appContext({ doc, state: appState(doc) })
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  records.notifications[0].onclick()
  assert.deepEqual(records.activations, ['svc:tg'])
})

/* ================= (e) маркер, полоса, диагностика ================= */

test('(e1) badge «!» на svc:tg, полос-панелей нет ни в панели, ни в «Сборной»', () => {
  const doc = appDocument()
  const { api } = appContext({ doc, state: appState(doc) })
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  const { tgBadge, tgMention, tgPane, combinedPane, maxPane, status, maxBadge } = doc.nodes
  assert.equal(tgBadge.textContent, '!')
  assert.equal(tgBadge.classList.contains('on'), true)
  assert.equal(tgBadge.classList.contains('auth-required'), true)
  assert.match(tgBadge.title, /требуется вход/)
  assert.equal(doc.nodes.tgTab.getAttribute('aria-label'), 'Telegram: сеанс завершён — требуется вход (QR)')
  assert.equal(tgMention.textContent, '', 'второй чип при разлогине не врёт цифрой')
  assert.match(status.textContent, /Telegram: сеанс завершён \(последняя успешная проверка /)
  assert.equal(maxBadge.textContent, '', 'MAX-вкладка не тронута')
  for (const pane of [tgPane, combinedPane, maxPane]) {
    assert.equal(pane.querySelector('[data-tg-session-bar]'), null, 'полосы-панели нет')
    assert.equal(pane.querySelector('.svc-session-bar'), null, 'класса полосы нет')
  }
})

test('(e2) «!» в КАЖДОЙ строке TG — и там, где маркера не было при отрисовке', () => {
  const doc = appDocument()
  const { api } = appContext({ doc, state: appState(doc) })
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  const { tgStale, tgBare, tgBareTime, maxStale } = doc.nodes
  assert.equal(tgStale.textContent, '!')
  assert.equal(tgStale.classList.contains('hidden'), false)
  assert.equal(tgStale.title, 'сеанс завершён — требуется вход (QR)')
  const created = tgBare.querySelector('.row-stale')
  assert.ok(created, 'маркер создан в строке без маркера')
  assert.equal(created.textContent, '!')
  assert.equal(created.classList.contains('hidden'), false)
  assert.equal(created.title, 'сеанс завершён — требуется вход (QR)')
  assert.equal(tgBare.classList.contains('stale'), true)
  const kids = tgBare.children
  assert.equal(kids.indexOf(created), kids.indexOf(tgBareTime) - 1, '«!» стоит перед временем')
  assert.equal(maxStale.classList.contains('hidden'), true, 'строка MAX разлогином TG не помечена')
})

test('(e3) возврат связи снимает маркер и возвращает последние счётчики', () => {
  const doc = appDocument()
  const { api, records } = appContext({ doc, state: appState(doc) })
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'ok' })
  const { tgBadge, tgPane, combinedPane, status } = doc.nodes
  assert.equal(tgBadge.classList.contains('auth-required'), false)
  assert.equal(doc.nodes.tgTab.getAttribute('aria-label'), null)
  assert.equal(tgPane.querySelector('[data-tg-session-bar]'), null, 'полоса убрана')
  assert.equal(combinedPane.querySelector('[data-tg-session-bar]'), null)
  assert.equal(status.textContent, 'Telegram: связь есть')
  const restored = records.badges.filter(args => args[0] === 'tg').pop()
  assert.deepEqual(restored, ['tg', 3, 1, true], 'вернулись последние известные счётчики, а не 0')
})

test('(e4) устаревшие строки — только у TG-избранного', () => {
  const doc = appDocument()
  const { api } = appContext({ doc, state: appState(doc) })
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  const { tgRow, tgStale, maxRow, maxStale } = doc.nodes
  assert.equal(tgRow.classList.contains('stale'), true)
  assert.equal(tgStale.classList.contains('hidden'), false)
  assert.equal(tgStale.textContent, '!', 'в строке виден «!»')
  assert.equal(tgStale.title, 'сеанс завершён — требуется вход (QR)')
  assert.equal(maxRow.classList.contains('stale'), false, 'строка MAX не помечена разлогином TG')
  assert.equal(maxStale.classList.contains('hidden'), true)
  api.applyTgSession({ state: 'ok' })
  assert.equal(tgRow.classList.contains('stale'), false)
  assert.equal(tgStale.classList.contains('hidden'), true)
  assert.equal(tgStale.textContent, '?', 'прежний вид: «?»')
  assert.equal(tgStale.title, 'данные с последнего успешного опроса', 'прежняя подсказка')
})

test('(e5) диагностика: unknown / ok / auth', () => {
  const doc = appDocument()
  const { api } = appContext({ doc, state: appState(doc) })
  assert.equal(api.tgSessionDiagnosticText(), 'Telegram: состояние проверяется')
  api.applyTgSession({ state: 'ok' })
  assert.equal(api.tgSessionDiagnosticText(), 'Telegram: связь есть')
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  assert.match(api.tgSessionDiagnosticText(), /^Telegram: сеанс завершён \(последняя успешная проверка \d\d:\d\d\)$/)
})

/* ================= (f) MAX не изменился ================= */

test('(f1) MAX: те же константы, антидребезг, маркер, уведомление — и ни одной полосы', () => {
  const doc = appDocument()
  const { ctx, records } = appContext({ doc, state: appState(doc) })
  ctx.applyMaxSession({ state: 'auth' })
  assert.equal(ctx.maxSessionAuth(), false, 'одно наблюдение — ещё не разлогин')
  ctx.applyMaxSession({ state: 'auth' })
  assert.equal(ctx.maxSessionAuth(), true)
  const { maxBadge, maxPane, combinedPane, maxStatus, tgBadge, maxStale } = doc.nodes
  assert.equal(maxBadge.textContent, '!')
  assert.equal(maxBadge.classList.contains('auth-required'), true)
  assert.match(maxBadge.title, /^MAX: сеанс завершён — требуется вход$/)
  assert.match(maxStatus.textContent, /^MAX: сеанс завершён \(последняя успешная проверка /)
  assert.equal(maxPane.querySelector('[data-max-session-bar]'), null, 'полосы-панели нет')
  assert.equal(combinedPane.querySelector('[data-max-session-bar]'), null)
  assert.equal(combinedPane.querySelector('.svc-session-bar'), null, 'класса полосы нет')
  assert.equal(maxStale.classList.contains('hidden'), false, 'строка MAX помечена «!»')
  assert.equal(maxStale.textContent, '!')
  assert.equal(records.notifications.filter(n => /^MAX:/.test(n.title)).length, 1)
  assert.equal(tgBadge.textContent, '', 'MAX не рисует маркер на вкладке Telegram')
  assert.equal(maxPane.querySelector('[data-tg-session-bar]'), null, 'TG-полоса не появляется в MAX')
})

test('(f2) MAX и TG живут раздельно: разлогин одного не трогает другой', () => {
  const doc = appDocument()
  const { ctx, api } = appContext({ doc, state: appState(doc) })
  api.applyTgSession({ state: 'auth' })
  api.applyTgSession({ state: 'auth' })
  assert.equal(ctx.maxSessionAuth(), false)
  assert.equal(doc.nodes.maxBadge.textContent, '')
  assert.equal(doc.nodes.maxPane.querySelector('[data-tg-session-bar]'), null)
  assert.equal(doc.nodes.tgPane.querySelector('[data-max-session-bar]'), null)
})

/* ================= (d) опрос: пропуск слияния при auth ================= */

const unrefTimer = (fn, delay) => {
  const timer = setTimeout(fn, delay)
  if (timer && typeof timer.unref === 'function') timer.unref()
  return timer
}

function pollHarness() {
  const pins = [
    { id: 'p1', serviceId: 'tg', title: 'Synthetic A' },
    { id: 'p2', serviceId: 'tg', title: 'Synthetic B' }
  ]
  const state = {
    cfg: { services: [{ id: 'tg' }], pinned: pins },
    svcViews: {}, pinViews: {}, pinAvatars: {},
    unreadTotals: { p1: { c: 5, m: 1 }, p2: { c: 2, m: 0 } },
    unreadTotalsAt: { p1: 111, p2: 111 },
    prevUnread: {}, rankAct: {}, lastMsgAt: {}, lastMsgDayOnly: {}, lastMsgPreview: {},
    msgAuth: {}, unreadBaseC: {}, unreadBaseM: {}, unreadDots: {}, selectedUnreadObservation: null,
    prioritySlowAttempt: {}, tgPeerOf: {}, maxRemoteTitle: {}, eventFastpath: {}
  }
  const calls = { service: 0, pin: 0, badges: [], merges: 0, rowBadges: 0, sessions: [] }
  // Сервисная вкладка TG — экран входа: строк нет, сессия помечена auth.
  let authScreen = true
  const serviceView = {
    isConnected: true,
    executeJavaScript: async () => {
      calls.service += 1
      if (authScreen) return JSON.stringify({ favs: [], auth: true, svcTotals: null, observedTotals: null, coverage: { complete: false } })
      return JSON.stringify({
        favs: pins.map(pin => ({ id: pin.id, found: true, count: 0, mentions: 0, time: '10:00', preview: 'synthetic' })),
        observedTotals: { total: pins.length, mentions: 0 }
      })
    }
  }
  // Пин-вьюха открытого чата отдаёт «полезные» строки — без защиты это
  // обнулило бы счётчики и время при пустом servisном ответе.
  const pinView = {
    isConnected: true,
    executeJavaScript: async () => {
      calls.pin += 1
      return JSON.stringify({ favs: pins.map(pin => ({ id: pin.id, found: true, count: 0, mentions: 0, time: '09:00', preview: 'stale' })) })
    }
  }
  state.svcViews.tg = serviceView
  state.pinViews.p1 = pinView

  const doc = appDocument()
  // Панель сервиса без класса visible: скрытая вкладка не считается видимой.
  doc.querySelector = function (selector) {
    if (selector === 'section[data-tab="svc:tg"]') return doc.nodes.tgPane
    if (selector === 'section[data-tab="combined"]') return null
    if (selector === '.tab[data-tab="svc:tg"]') return doc.nodes.tgTab
    if (selector === '#tg-session-status') return doc.nodes.status
    return El.prototype.querySelector.call(this, selector)
  }

  const noop = () => {}
  const sandbox = {
    state, console, document: doc, Date, JSON, Math, Number, String, Object, Array,
    setTimeout: unrefTimer, clearTimeout,
    UNREAD_EXTRACTORS: { tg: function syntheticExtract(favs, allowScroll, options) {} },
    favoritesOf: (id, ids) => state.cfg.pinned.filter(pin => pin.serviceId === id && (ids === undefined || ids.includes(pin.id))),
    svcViewFor: () => pinView,
    unreadGuestCall: (view, key, operation) => Promise.resolve().then(operation),
    unreadViewState: () => ({ epoch: 0, pending: new Map() }),
    mmTabCounts: async () => {},
    mmLastPosts: async () => {},
    setRowBadge: () => { calls.rowBadges += 1 },
    setRowAvatar: noop, setRowPreview: noop, updateBadge: noop,
    updateBadge2: (...args) => calls.badges.push(args),
    tabBadgeTotal: () => null,
    mergeLastMessageTime: noop, mergeMaxLastMessageTime: noop, mergeMaxChatTail: noop, mergeActivePinViewMetadata: noop,
    mergeUnread: () => { calls.merges += 1 },
    applyTgIdentityObservation: noop, applyMaxSession: () => ({ state: 'unknown' }),
    probeActivePinView: async () => null, probeMaxChatTail: async () => null,
    shouldMergeDomTime: () => false, shouldBumpLiveAct: () => false,
    unreadDeltaFor: () => ({ dC: 0, dM: 0, dU: false }),
    restorePreviewAuthor: value => value, parseChatTime: () => ({ at: 0, dayOnly: false }),
    noteServiceSession: (id, observation) => calls.sessions.push([id, observation && observation.state]), refreshUnreadPresentation: noop, tgPidSafe: () => true,
    grabAvatarFromPinView: async () => '', grabViewLastMsg: async () => null, grabViewLastMsgMax: async () => null,
    maxStallNoteScan: () => '', maxStallClassifyRows: () => 'neutral',
    saveConfig: async () => {},
    eventFastpathCountExtract: () => {}, eventFastpathNoteUnread: () => false,
    renderServiceSessionDiagnostics: noop, toast: noop, activateTab: noop,
    Notification: class { static permission = 'denied' },
    __chatHubGrabAvatar: function () {}, __chatHubScanRows: async collect => collect(),
    __chatHubBoundedAvatar: async () => null, formatMaxPreview: value => value,
    __chatHubMaxSession: function () { return null },
    __chatHubTgAuthScreen: function () { return false }
  }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(GUEST, ctx)
  vm.runInContext(SHELL, ctx)
  vm.runInContext(TG_SESSION, ctx)
  // Отметка достоверного счётчика — реальный renderer-core/scheduler.js.
  loadRendererCore(ctx, ['scheduler.js'])
  vm.runInContext(extractFunction('pollUnreadService'), ctx)
  const job = () => ({ slowIds: [], check() {}, supersede() {}, wait: operation => Promise.resolve().then(operation) })
  return {
    state, calls, doc,
    scan: () => ctx.pollUnreadService(state.cfg.services[0], job(), undefined, undefined),
    setAuth: value => { authScreen = value },
    session: () => ctx.tgSessionInfo()
  }
}

test('(d1) при auth слияние строк и счётчиков пропускается: бейджи не обнуляются', async () => {
  const h = pollHarness()
  await h.scan()
  assert.equal(h.session().state, 'unknown', 'одно наблюдение — ещё не разлогин')
  // Счётчики к этому моменту мог обновить только этот же цикл; возвращаем
  // достоверные значения и проверяем именно подтверждённый разлогин.
  h.state.unreadTotals = { p1: { c: 5, m: 1 }, p2: { c: 2, m: 0 } }
  h.state.unreadTotalsAt = { p1: 111, p2: 111 }
  const mergesBefore = h.calls.rowBadges
  await h.scan()
  assert.equal(h.session().state, 'auth', 'два подряд — разлогин подтверждён')
  assert.deepEqual(h.state.unreadTotals, { p1: { c: 5, m: 1 }, p2: { c: 2, m: 0 } }, 'нули не записались')
  assert.deepEqual(h.state.unreadTotalsAt, { p1: 111, p2: 111 }, 'время последнего достоверного опроса сохранено')
  assert.equal(h.calls.rowBadges, mergesBefore, 'слияние строк не выполнялось')
  assert.equal(h.calls.badges.filter(args => args[0] === 'tg').length, 0, 'бейдж вкладки не сброшен')
  assert.equal(h.calls.service, 2, 'лёгкий зонд входа остаётся: иначе вход нечем заметить')
})

test('(d2) при auth строки избранного помечаются устаревшими', async () => {
  const h = pollHarness()
  await h.scan()
  await h.scan()
  const row = h.doc.nodes.tgRow
  assert.equal(row.classList.contains('stale'), true, 'строка TG помечена «устарела»')
  assert.equal(h.doc.nodes.tgStale.classList.contains('hidden'), false)
})

test('(d3) после входа опрос возвращается к обычной работе и снимает устаревание', async () => {
  const h = pollHarness()
  await h.scan()
  await h.scan()
  assert.equal(h.session().state, 'auth')
  h.setAuth(false)
  await h.scan()
  assert.equal(h.session().state, 'ok', 'вход сбрасывает разлогин')
  assert.equal(h.doc.nodes.tgRow.classList.contains('stale'), false, 'маркер устаревания снят')
  assert.ok(h.calls.rowBadges > 0, 'слияние строк снова работает')
  assert.ok(h.state.unreadTotalsAt.p1 > 111, 'счётчики снова обновляются')
})

test('(d4) сервисная вьюха не auth — наблюдение «ok», даже если строк ноль', async () => {
  const h = pollHarness()
  h.setAuth(false)
  // Пустой, но живой список: favs: [], без auth.
  h.state.svcViews.tg.executeJavaScript = async () => JSON.stringify({ favs: [], observedTotals: null, coverage: { complete: false } })
  await h.scan()
  assert.equal(h.session().state, 'ok', 'пустой список при живом аккаунте — не разлогин')
  assert.equal(h.doc.nodes.tgRow.classList.contains('stale'), false)
})

/* ================= (g) опрос не подменяет журнал сеансов ================= */

test('(g1) общий журнал сеансов получает состояние TG, а не служебное «неизвестно»', async () => {
  const h = pollHarness()
  await h.scan()
  await h.scan()
  await h.scan()
  const tgWrites = h.calls.sessions.filter(item => item[0] === 'tg').map(item => item[1])
  assert.equal(tgWrites[0], 'unknown', 'первое наблюдение честно неизвестно')
  assert.ok(tgWrites.slice(1).every(state => state === 'auth'), 'дальше журнал держит подтверждённый разлогин')
  assert.equal(tgWrites.filter(state => state === 'unknown').length, 1,
    'служебная запись «неизвестно» не перебивает состояние сессии')
})
