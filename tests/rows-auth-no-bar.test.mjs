// Разлогин MAX и Telegram: только «!» — без полос-панелей в шапке.
//
// Пользовательский контракт:
//   (a) при auth ни в сервисной вкладке, ни в «Сборной» НЕТ ни одного
//       .svc-session-bar ([data-max-session-bar] / [data-tg-session-bar]);
//       след прежней сборки, если панель успела попасть в DOM, убирается;
//   (b) «!» появляется в КАЖДОЙ строке избранного сервиса — в том числе в
//       строке, отрисованной без маркера (маркер создаётся и встаёт перед
//       временем, иначе в конец строки). Подсказка: «сеанс завершён — требуется
//       вход» (у TG — «… (QR)»);
//   (c) возврат связи возвращает прежний вид: маркер скрыт, текст «?», прежняя
//       подсказка; повторные auth/ok не плодят маркеры;
//   (d) badge «!» на вкладке, одно уведомление на переход и прежние счётчики
//       при возврате — как раньше (пропуск слияния строк проверяют
//       tg-session-auth (d*) и unit.mjs MAX-сеанс);
//   (e) MAX и TG раздельны: разлогин одного не помечает строки другого.
//
// Синтетика: ни Electron, ни сети, ни реальных имён. Функции берутся из
// renderer.js по маркерам, DOM — фейковый.
//
// Запуск: node --test tests/rows-auth-no-bar.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../renderer.js', import.meta.url), 'utf8')

function block(begin, end) {
  const start = source.indexOf(begin)
  const finish = source.indexOf(end, start + begin.length)
  assert.ok(start >= 0 && finish > start, 'маркер не найден: ' + begin)
  return source.slice(start + begin.length, finish)
}

const MAX_BLOCK = source.slice(
  source.indexOf('const MAX_SESSION_AUTH_TEXT'),
  source.indexOf('/* TG_SESSION_BEGIN */')
)
const TG_BLOCK = block('/* TG_SESSION_BEGIN */', '/* TG_SESSION_END */')
// MAX_BLOCK начинается с константы, поэтому «auth-текст» живёт отдельно.
assert.match(MAX_BLOCK, /^const MAX_SESSION_AUTH_TEXT/)

/* ================= минимальный DOM ================= */

function matchesSimple(el, selector) {
  let rest = String(selector).trim()
  const tag = /^([a-zA-Z][\w-]*)/.exec(rest)
  if (tag) {
    if (el.tag !== tag[1]) return false
    rest = rest.slice(tag[1].length)
  }
  const token = /([.#][\w-]+)|\[([^\]=]+)(?:="([^"]*)")?\]/g
  let match
  while ((match = token.exec(rest))) {
    if (match[1]) {
      if (match[1][0] === '.') { if (!el.classes.has(match[1].slice(1))) return false }
      else if (el.id !== match[1].slice(1)) return false
    } else {
      const actual = el.getAttribute(match[2])
      if (actual === null || actual === undefined) return false
      if (match[3] !== undefined && String(actual) !== match[3]) return false
    }
  }
  return true
}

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
    for (const [key, value] of Object.entries(attrs)) if (key.startsWith('data-')) this.dataset[key.slice(5)] = String(value)
    if (attrs.class) this.className = attrs.class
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
  matches(selector) { return String(selector).split(',').some(one => matchesSimple(this, one)) }
  querySelectorAll(selector) {
    const all = []
    const visit = node => { for (const child of node.children) { all.push(child); visit(child) } }
    visit(this)
    return all.filter(node => node.matches(selector))
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}

const el = (tag, attrs, ...children) => {
  const node = new El(tag, attrs)
  for (const child of children) node.appendChild(child)
  return node
}

/* ================= документ приложения ================= */

// Строка избранного как в разметке makeChatRow: заголовок, время, маркер.
function chatRow(pinId, { marker = true } = {}) {
  const line = el('div', { class: 'row-line1' },
    el('div', { class: 'chat-row-title' }),
    el('span', { class: 'row-time' })
  )
  const row = el('div', { class: 'chat-row', dataset: { pin: pinId } }, line)
  if (marker) line.appendChild(el('span', { class: 'row-stale hidden', title: 'данные с последнего успешного опроса' }))
  return row
}

function appDocument() {
  const maxTab = el('div', { class: 'tab', 'data-tab': 'svc:max' }, el('span', { class: 'badge' }))
  const tgTab = el('div', { class: 'tab', 'data-tab': 'svc:tg' }, el('span', { class: 'badge' }))
  const maxPane = el('section', { 'data-tab': 'svc:max' })
  const tgPane = el('section', { 'data-tab': 'svc:tg' })
  const combined = el('section', { 'data-tab': 'combined' })
  const maxRow1 = chatRow('m1')
  const maxRow2 = chatRow('m2', { marker: false })   // отрисована без маркера
  const tgRow1 = chatRow('t1')
  const tgRow2 = chatRow('t2', { marker: false })
  const doc = el('document', {}, maxTab, tgTab, maxPane, tgPane, combined, maxRow1, maxRow2, tgRow1, tgRow2)
  doc.createElement = tag => new El(tag)
  doc.nodes = { maxTab, tgTab, maxPane, tgPane, combined, maxRow1, maxRow2, tgRow1, tgRow2 }
  doc.nodes.maxBadge = maxTab.children[0]
  doc.nodes.tgBadge = tgTab.children[0]
  return doc
}

function appState() {
  return {
    cfg: {
      services: [{ id: 'max' }, { id: 'tg' }],
      pinned: [
        { id: 'm1', serviceId: 'max', title: 'A' },
        { id: 'm2', serviceId: 'max', title: 'B' },
        { id: 't1', serviceId: 'tg', title: 'C' },
        { id: 't2', serviceId: 'tg', title: 'D' }
      ]
    },
    svcTabTotals: { max: { t: 4, m: 1 }, tg: { t: 7, m: 2 } },
    unreadTotals: { m1: { c: 4, m: 1 }, t1: { c: 7, m: 2 } }
  }
}

function appContext({ doc, state }) {
  const records = { notifications: [], toasts: [], badges: [], sessions: [] }
  class FakeNotification {
    static permission = 'granted'
    constructor(title, options = {}) { this.title = title; this.options = options; records.notifications.push(this) }
  }
  const sandbox = {
    console, state, document: doc, Date, JSON, Math, Number, String, Object, Array,
    Notification: FakeNotification,
    toast: text => records.toasts.push(text),
    activateTab() {},
    updateBadge2: (...args) => records.badges.push(args),
    noteServiceSession: (id, observation) => records.sessions.push([id, observation && observation.state]),
    renderServiceSessionDiagnostics: () => {}
  }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(TG_BLOCK, ctx)
  vm.runInContext('globalThis.__tg = { applyTgSession, tgSessionAuth, applyTgSessionUi, applyTgStaleRows }', ctx)
  vm.runInContext(MAX_BLOCK, ctx)
  vm.runInContext('globalThis.__max = { applyMaxSession, maxSessionAuth, applyMaxSessionUi, applyMaxStaleRows }', ctx)
  return { ctx, api: ctx.__tg, max: ctx.__max, records }
}

const authTwice = apply => { apply({ state: 'auth' }); return apply({ state: 'auth' }) }

/* ================= (a) полос-панелей нет ================= */

test('(a1) MAX auth: ни .svc-session-bar, ни [data-max-session-bar] в панели и «Сборной»', () => {
  const doc = appDocument()
  const { max } = appContext({ doc, state: appState() })
  authTwice(max.applyMaxSession)
  for (const pane of [doc.nodes.maxPane, doc.nodes.combined]) {
    assert.equal(pane.querySelector('.svc-session-bar'), null)
    assert.equal(pane.querySelector('[data-max-session-bar]'), null)
  }
})

test('(a2) TG auth: ни .svc-session-bar, ни [data-tg-session-bar] в панели и «Сборной»', () => {
  const doc = appDocument()
  const { api } = appContext({ doc, state: appState() })
  authTwice(api.applyTgSession)
  for (const pane of [doc.nodes.tgPane, doc.nodes.combined]) {
    assert.equal(pane.querySelector('.svc-session-bar'), null)
    assert.equal(pane.querySelector('[data-tg-session-bar]'), null)
  }
})

test('(a3) след прежней сборки (панель уже в DOM) убирается при обоих сервисах', () => {
  const doc = appDocument()
  const { api, max } = appContext({ doc, state: appState() })
  // Синтетика «старой» панели: обе вкладки уже содержат полосу.
  doc.nodes.maxPane.appendChild(el('div', { class: 'svc-session-bar', 'data-max-session-bar': '' }))
  doc.nodes.combined.appendChild(el('div', { class: 'svc-session-bar', 'data-max-session-bar': '' }))
  doc.nodes.tgPane.appendChild(el('div', { class: 'svc-session-bar', 'data-tg-session-bar': '' }))
  doc.nodes.combined.appendChild(el('div', { class: 'svc-session-bar', 'data-tg-session-bar': '' }))
  max.applyMaxSessionUi(doc)
  api.applyTgSessionUi(doc)
  assert.equal(doc.querySelectorAll('.svc-session-bar').length, 0, 'панелей не осталось')
})

/* ================= (b) «!» в каждой строке сервиса ================= */

test('(b1) MAX auth: «!» в каждой строке MAX — и там, где маркера не было', () => {
  const doc = appDocument()
  const { max } = appContext({ doc, state: appState() })
  authTwice(max.applyMaxSession)
  const { maxRow1, maxRow2, tgRow1, tgRow2 } = doc.nodes
  const m1 = maxRow1.querySelector('.row-stale')
  assert.equal(m1.textContent, '!')
  assert.equal(m1.classList.contains('hidden'), false, 'маркер виден')
  assert.equal(m1.title, 'сеанс завершён — требуется вход')
  const m2 = maxRow2.querySelector('.row-stale')
  assert.ok(m2, 'маркер создан в строке без маркера')
  assert.equal(m2.textContent, '!')
  assert.equal(m2.classList.contains('hidden'), false)
  assert.equal(m2.title, 'сеанс завершён — требуется вход')
  const bareLine = maxRow2.children[0]
  assert.equal(bareLine.children.indexOf(m2), bareLine.children.indexOf(bareLine.children.find(node => node.classes.has('row-time'))) - 1,
    '«!» встал перед временем строки')
  assert.equal(maxRow1.classList.contains('stale'), true)
  assert.equal(maxRow2.classList.contains('stale'), true)
  // Чужие строки не тронуты.
  for (const row of [tgRow1, tgRow2]) {
    assert.equal(row.classList.contains('stale'), false)
    if (row.querySelector('.row-stale')) assert.equal(row.querySelector('.row-stale').classList.contains('hidden'), true)
  }
})

test('(b2) TG auth: «!» в каждой строке TG с подсказкой (QR)', () => {
  const doc = appDocument()
  const { api } = appContext({ doc, state: appState() })
  authTwice(api.applyTgSession)
  const { tgRow1, tgRow2, maxRow1, maxRow2 } = doc.nodes
  for (const row of [tgRow1, tgRow2]) {
    const marker = row.querySelector('.row-stale')
    assert.ok(marker, 'маркер в каждой строке TG')
    assert.equal(marker.textContent, '!')
    assert.equal(marker.classList.contains('hidden'), false)
    assert.equal(marker.title, 'сеанс завершён — требуется вход (QR)')
    assert.equal(row.classList.contains('stale'), true)
  }
  for (const row of [maxRow1, maxRow2]) assert.equal(row.classList.contains('stale'), false, 'MAX не помечен')
})

/* ================= (c) возврат связи ================= */

test('(c1) MAX ok: маркеры скрыты, «?» и прежняя подсказка, повтор не плодит маркеры', () => {
  const doc = appDocument()
  const { max } = appContext({ doc, state: appState() })
  authTwice(max.applyMaxSession)
  const created = doc.nodes.maxRow2.querySelectorAll('.row-stale')
  assert.equal(created.length, 1)
  max.applyMaxSession({ state: 'ok' })
  for (const row of [doc.nodes.maxRow1, doc.nodes.maxRow2]) {
    const marker = row.querySelector('.row-stale')
    assert.equal(marker.classList.contains('hidden'), true, 'маркер скрыт')
    assert.equal(marker.textContent, '?', 'прежний вид')
    assert.equal(marker.title, 'данные с последнего успешного опроса')
    assert.equal(row.classList.contains('stale'), false)
    assert.equal(row.querySelectorAll('.row-stale').length, 1, 'маркер не размножился')
  }
})

test('(c2) TG ok: маркеры скрыты, «?», счётчики строк не обнулены', () => {
  const doc = appDocument()
  const state = appState()
  const { api } = appContext({ doc, state })
  authTwice(api.applyTgSession)
  api.applyTgSession({ state: 'ok' })
  for (const row of [doc.nodes.tgRow1, doc.nodes.tgRow2]) {
    const marker = row.querySelector('.row-stale')
    assert.equal(marker.classList.contains('hidden'), true)
    assert.equal(marker.textContent, '?')
    assert.equal(marker.title, 'данные с последнего успешного опроса')
    assert.equal(row.classList.contains('stale'), false)
  }
  assert.deepEqual(state.unreadTotals.t1, { c: 7, m: 2 }, 'последний известный счётчик цел')
})

/* ================= (d) badge и уведомление ================= */

test('(d1) MAX: badge «!» и одно уведомление на переход, тост при возврате', () => {
  const doc = appDocument()
  const { max, records } = appContext({ doc, state: appState() })
  max.applyMaxSession({ state: 'auth' })
  assert.equal(records.notifications.length, 0, 'одиночное наблюдение молчит')
  max.applyMaxSession({ state: 'auth' })
  assert.equal(records.notifications.length, 1)
  assert.match(records.notifications[0].title, /^MAX: сеанс завершён/)
  assert.equal(doc.nodes.maxBadge.textContent, '!')
  assert.equal(doc.nodes.maxBadge.classList.contains('auth-required'), true)
  max.applyMaxSession({ state: 'ok' })
  assert.ok(records.toasts.includes('MAX снова на связи'))
  assert.deepEqual(records.badges.filter(args => args[0] === 'max').pop(), ['max', 4, 1, false])
})

test('(d2) TG: badge «!» и одно уведомление на переход, счётчики возвращаются', () => {
  const doc = appDocument()
  const { api, records } = appContext({ doc, state: appState() })
  authTwice(api.applyTgSession)
  assert.equal(records.notifications.length, 1)
  assert.match(records.notifications[0].title, /^Telegram: сеанс завершён/)
  assert.equal(doc.nodes.tgBadge.textContent, '!')
  assert.equal(doc.nodes.tgBadge.classList.contains('auth-required'), true)
  api.applyTgSession({ state: 'ok' })
  assert.ok(records.toasts.includes('Telegram снова на связи'))
  assert.deepEqual(records.badges.filter(args => args[0] === 'tg').pop(), ['tg', 7, 2, false])
})

/* ================= (e) MAX и TG раздельны ================= */

test('(e1) одновременный разлогин: у каждого сервиса свой «!» и своя подсказка', () => {
  const doc = appDocument()
  const { api, max } = appContext({ doc, state: appState() })
  authTwice(max.applyMaxSession)
  authTwice(api.applyTgSession)
  assert.equal(doc.nodes.maxRow1.querySelector('.row-stale').title, 'сеанс завершён — требуется вход')
  assert.equal(doc.nodes.tgRow1.querySelector('.row-stale').title, 'сеанс завершён — требуется вход (QR)')
  assert.equal(doc.nodes.maxRow2.querySelectorAll('.row-stale').length, 1)
  assert.equal(doc.nodes.tgRow2.querySelectorAll('.row-stale').length, 1)
  // Восстановление TG не снимает «!» MAX.
  api.applyTgSession({ state: 'ok' })
  assert.equal(doc.nodes.maxRow1.querySelector('.row-stale').classList.contains('hidden'), false, 'MAX всё ещё «!»')
  assert.equal(doc.nodes.tgRow1.querySelector('.row-stale').classList.contains('hidden'), true, 'TG восстановлен')
})
