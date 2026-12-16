// tests/settings-ux-accessibility.test.js
// P2-15: доступность настроек и строки избранного.
//   (1) «Сохранить и перезапустить» живёт в постоянной области вне скрываемых
//       панелей, «Очистить избранное» — только на вкладке «Избранное» и с
//       подтверждением; отказ записи возвращает список;
//   (2) вкладки настроек строятся по явным ключам, связаны с панелями через
//       tab/tabpanel, переключаются стрелками, Home и End с переносом фокуса;
//   (3) основная область строки избранного — нативная кнопка рядом с ⋮,
//       фокус сохраняется при пересортировке списка;
//   (4) #toast объявляется как role=status/aria-live=polite, а причина отказа
//       записи остаётся рядом с полем до успешного сохранения.
// Стенд offline: настоящий renderer.js в vm с синтетическим DOM. Без Electron,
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
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')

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

/* ---------- минимальный синтетический DOM ---------- */

const VOID_TAGS = new Set(['input', 'br', 'img', 'meta', 'link', 'hr', 'source', 'area', 'base', 'col', 'embed', 'param', 'track', 'wbr'])

class ClassList {
  constructor(el) { this.el = el }
  add(...names) { for (const name of names) if (name) this.el._classes.add(name) }
  remove(...names) { for (const name of names) this.el._classes.delete(name) }
  contains(name) { return this.el._classes.has(name) }
  toggle(name, force) {
    const on = force === undefined ? !this.contains(name) : !!force
    if (on) this.add(name); else this.remove(name)
    return on
  }
}

class Element {
  constructor(tag, doc) {
    this.tag = String(tag).toLowerCase()
    this.doc = doc
    this.children = []
    this.parent = null
    this.attributes = {}
    this.dataset = {}
    this._classes = new Set()
    this.classList = new ClassList(this)
    this._text = ''
    this.listeners = new Map()
    this.hidden = false
    this.disabled = false
    this.checked = false
    this.value = ''
    this.type = ''
    this.title = ''
    this.style = {}
    this.scrollTop = 0
    this.scrollHeight = 0
    this.clientHeight = 0
    this.focusCount = 0
    this.__isRoot = false
  }
  get tagName() { return this.tag === '#text' ? '#text' : this.tag.toUpperCase() }
  get parentElement() { return this.parent }
  set parentElement(value) { this.parent = value }
  get nextSibling() {
    if (!this.parent) return null
    const index = this.parent.children.indexOf(this)
    return index < 0 ? null : this.parent.children[index + 1] || null
  }
  get isConnected() {
    let node = this
    while (node) { if (node.__isRoot) return true; node = node.parent }
    return false
  }
  containsNode(node) {
    let walk = node
    while (walk) { if (walk === this) return true; walk = walk.parent }
    return false
  }
  get className() { return Array.from(this._classes).join(' ') }
  set className(value) {
    this._classes.clear()
    for (const part of String(value || '').split(/\s+/)) if (part) this._classes.add(part)
  }
  get id() { return this.attributes.id || '' }
  set id(value) { this.attributes.id = String(value) }
  get textContent() {
    if (this.tag === '#text') return this._text
    return this._text + this.children.map(child => child.textContent).join('')
  }
  set textContent(value) {
    this.children = []
    this._text = value == null ? '' : String(value)
  }
  get innerHTML() { return this.children.map(child => child.outerHTML).join('') }
  set innerHTML(html) {
    // Как в браузере: элементы, ушедшие из документа, теряют фокус.
    if (this.doc && this.doc.activeElement && this.containsNode(this.doc.activeElement)) this.doc.activeElement = null
    this.children = []
    this._text = ''
    parseInto(this, String(html == null ? '' : html), this.doc)
  }
  get outerHTML() {
    if (this.tag === '#text') return this._text
    const attrs = Object.keys(this.attributes).map(name => {
      const value = this.attributes[name]
      return value === '' ? ' ' + name : ' ' + name + '="' + value + '"'
    }).join('')
    return '<' + this.tag + attrs + '>' + this.innerHTML + '</' + this.tag + '>'
  }
  setAttribute(name, value) {
    const text = String(value)
    this.attributes[name] = text
    if (name === 'class') this.className = text
    if (name === 'id') this.attributes.id = text
    if (name === 'type') this.type = text
    if (name.indexOf('data-') === 0) {
      this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = text
    }
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null
  }
  removeAttribute(name) { delete this.attributes[name] }
  appendChild(child) {
    if (!child) return child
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
  remove() { if (this.parent) this.parent.removeChild(this) }
  insertBefore(node, reference) {
    if (!reference) return this.appendChild(node)
    const index = this.children.indexOf(reference)
    if (index < 0) return this.appendChild(node)
    if (node.parent) node.parent.removeChild(node)
    node.parent = this
    this.children.splice(index, 0, node)
    return node
  }
  before(node) {
    if (!this.parent) return
    this.parent.insertBefore(node, this)
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }
  }
  focus() {
    this.focusCount++
    if (this.doc) this.doc.activeElement = this
  }
  click() {
    const event = { type: 'click', target: this, stopPropagation() {}, preventDefault() {} }
    for (const handler of [...(this.listeners.get('click') || [])]) handler(event)
    if (typeof this.onclick === 'function') return this.onclick(event)
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(handler)
  }
  removeEventListener(type, handler) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item !== handler))
  }
  emit(type, event) {
    const base = { type, target: this, stopPropagation() {}, preventDefault() {} }
    for (const handler of [...(this.listeners.get(type) || [])]) handler(Object.assign(base, event))
  }
  matches(selector) { return matchesSelector(this, selector) }
  closest(selector) {
    let node = this
    while (node && node.tag !== '#text') {
      if (matchesSelector(node, selector)) return node
      node = node.parent
    }
    return null
  }
  querySelectorAll(selector) {
    const found = []
    const visit = node => {
      for (const child of node.children) {
        if (child.tag !== '#text' && matchesSelector(child, selector)) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}

function parseCompound(text) {
  if (!text) return null
  const head = /^([a-zA-Z0-9-]*)((?:[.#][\w-]+|\[[^\]]+\])*)$/.exec(text)
  if (!head) return null
  const compound = { tag: head[1] ? head[1].toLowerCase() : '', id: '', classes: [], attrs: [] }
  let rest = head[2]
  while (rest.length) {
    if (rest[0] === '.') {
      const part = /^\.([\w-]+)/.exec(rest)
      compound.classes.push(part[1])
      rest = rest.slice(part[0].length)
    } else if (rest[0] === '#') {
      const part = /^#([\w-]+)/.exec(rest)
      compound.id = part[1]
      rest = rest.slice(part[0].length)
    } else {
      const part = /^\[([a-zA-Z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest)
      if (!part) return null
      const value = part[2] !== undefined ? part[2] : part[3] !== undefined ? part[3] : part[4] !== undefined ? part[4] : null
      compound.attrs.push([part[1], value])
      rest = rest.slice(part[0].length)
    }
  }
  return compound
}

function matchesCompound(el, compound) {
  if (!el || el.tag === '#text') return false
  if (compound.tag && compound.tag !== el.tag) return false
  if (compound.id && el.attributes.id !== compound.id) return false
  for (const name of compound.classes) if (!el._classes.has(name)) return false
  for (const [name, value] of compound.attrs) {
    if (name.indexOf('data-') === 0) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
      const actual = el.dataset[key]
      if (value === null ? actual === undefined : String(actual) !== value) return false
    } else if (value === null) {
      if (!Object.prototype.hasOwnProperty.call(el.attributes, name)) return false
    } else if (el.attributes[name] !== value) return false
  }
  return true
}

function matchesSelector(el, selector) {
  return String(selector).split(',').some(part => {
    const chain = part.trim().split(/\s+/).filter(Boolean).map(parseCompound)
    if (!chain.length || chain.some(item => !item)) return false
    let node = el
    for (let i = chain.length - 1; i >= 0; i--) {
      while (node && node.tag === '#text') node = node.parent
      if (!node || !matchesCompound(node, chain[i])) return false
      if (i > 0) node = node.parent
    }
    return true
  })
}

function parseInto(root, html, doc) {
  const stack = [root]
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/g
  let match
  while ((match = re.exec(html))) {
    if (match[0].startsWith('<!--')) continue
    if (match[1]) {
      const tag = match[1].toLowerCase()
      for (let i = stack.length - 1; i > 0; i--) if (stack[i].tag === tag) { stack.length = i; break }
      continue
    }
    if (match[2]) {
      const el = doc.createElement(match[2])
      const attrs = match[3] || ''
      const attrRe = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
      let attr
      while ((attr = attrRe.exec(attrs))) {
        const value = attr[2] !== undefined ? attr[2] : attr[3] !== undefined ? attr[3] : attr[4] !== undefined ? attr[4] : ''
        el.setAttribute(attr[1], value)
      }
      stack[stack.length - 1].appendChild(el)
      if (!VOID_TAGS.has(el.tag) && match[4] !== '/') stack.push(el)
      continue
    }
    if (match[5]) {
      const text = doc.createElement('#text')
      text._text = match[5]
      stack[stack.length - 1].appendChild(text)
    }
  }
}

function createDocument() {
  const doc = {}
  doc.createElement = tag => new Element(tag, doc)
  const root = doc.createElement('html')
  root.__isRoot = true
  doc.documentElement = root
  doc.body = doc.createElement('body')
  root.appendChild(doc.body)
  doc.activeElement = null
  doc.querySelector = selector => root.querySelector(selector)
  doc.querySelectorAll = selector => root.querySelectorAll(selector)
  doc.getElementById = id => root.querySelectorAll('#' + id)[0] || null
  doc.roots = [root]
  return doc
}

/* ---------- стенд настроек ---------- */

const SERVICES = [{ id: 'mm', name: 'Mattermost', url: 'https://mm.fixture.invalid/' }]

function createSettingsEnv(options = {}) {
  const doc = createDocument()
  const sec = doc.createElement('section')
  sec.dataset.tab = 'settings'
  doc.body.appendChild(sec)
  const saves = []
  const toasts = []
  const renders = { pinRows: 0, chatList: 0 }
  let saveOutcome = options.saveOutcome || 'ok'
  let confirmAnswer = options.confirmAnswer !== false
  let reloads = 0
  const confirmTexts = []
  let timerId = 0
  const timers = new Map()

  const state = {
    cfg: {
      services: SERVICES,
      pinned: options.pinned || [],
      selectedPinId: '',
      settingsTab: ''
    },
    svcIcons: {},
    lastMsgAt: {},
    lastMsgDayOnly: {},
    lastPreview: {},
    pinViews: {},
    unreadTotals: {},
    unreadDots: {},
    activePinId: ''
  }

  const noop = () => {}
  const ctx = vm.createContext({
    console, Date, Math, JSON, String, Number, Boolean, Object, Array, Set, Map,
    Promise, RegExp, Error, parseInt, parseFloat, isFinite, decodeURIComponent, encodeURIComponent,
    document: doc,
    window: {
      hub: {
        configPath: async () => 'C:/synthetic/config.json',
        getVersion: async () => '0.0.0-test',
        saveConfig: async () => {}
      },
      location: { reload() { reloads++ } }
    },
    navigator: { clipboard: { writeText: async () => {} } },
    state,
    saveConfig: cfg => {
      const snapshot = JSON.parse(JSON.stringify(cfg))
      if (saveOutcome === 'reject') return Promise.reject(Object.assign(new Error('config write refused'), { code: 'EPERM' }))
      saves.push(snapshot)
      return Promise.resolve()
    },
    toast: (...args) => { toasts.push(args) },
    confirm: text => { confirmTexts.push(String(text)); return confirmAnswer },
    setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id },
    clearTimeout: id => { timers.delete(id) },
    maxLiveViews: () => 8,
    applyLayout: noop, applyTheme: noop, applyBadgeVisibility: noop, applyTabIcons: noop,
    applyFavouriteDensity: noop, applyFavoriteMentionBadges: noop,
    maxSessionDiagnosticText: () => '', tgSessionDiagnosticText: () => '',
    renderServiceSessionDiagnostics: noop, renderMcpDiagnostics: noop, probeServiceSessionStates: noop,
    localSelfcheck: () => [],
    renderSvcRows: noop, renderCssRows: noop, renderZoomRows: noop, renderMcpSettings: noop,
    renderPinRows: () => { renders.pinRows++ },
    renderChatList: () => { renders.chatList++ },
    trimPinViews: noop, initMcpSettings: noop,
    badgeColor: () => '#000'
  })

  loadRendererCore(ctx)

  for (const name of [
    'configWriteErrorText', 'settingStatusNode', 'setStatusText', 'showSettingStatus',
    'clearSettingStatus', 'saveSettingFrom', 'initSettingsTabs', 'buildSettings',
    'notificationDeliveryStatus', 'flushSettingsDrafts', 'removePinsTransaction'
  ]) vm.runInContext(extractFunction(name), ctx)

  vm.runInContext('buildSettings', ctx)(sec)
  return {
    doc, sec, state, ctx, saves, toasts, renders, confirmTexts,
    setSaveOutcome: value => { saveOutcome = value },
    setConfirm: value => { confirmAnswer = value },
    timers,
    reloads: () => reloads,
    settings: () => sec.querySelector('.settings'),
    saveButton: () => sec.querySelector('#save-settings'),
    resetButton: () => sec.querySelector('#reset-pins'),
    tabs: () => sec.querySelectorAll('.settings-tab'),
    panes: () => sec.querySelectorAll('[data-settings-pane]')
  }
}

function hiddenBySelfOrAncestor(el) {
  let node = el
  while (node) {
    if (node.classList && node.classList.contains('hidden')) return true
    if (node.hidden === true) return true
    if (node.attributes && Object.prototype.hasOwnProperty.call(node.attributes, 'hidden')) return true
    node = node.parent
  }
  return false
}

function flush(count = 40) {
  return new Promise(resolve => {
    let left = count
    const step = () => { if (--left <= 0) resolve(); else Promise.resolve().then(step) }
    Promise.resolve().then(step)
  })
}

/* ---------- стенд списка избранного ---------- */

function createFavoritesEnv(pins) {
  const doc = createDocument()
  const content = doc.createElement('section')
  content.id = 'content'
  doc.body.appendChild(content)
  const list = doc.createElement('div')
  list.className = 'chat-list'
  list.id = 'chat-list'
  content.appendChild(list)

  const selected = []
  const state = {
    cfg: { services: SERVICES, pinned: pins, selectedPinId: '' },
    svcIcons: {}, lastMsgPreview: {}, lastMsgAt: {}, lastMsgDayOnly: {}, msgAuth: {},
    unreadTotals: {}, unreadDots: {}, pinViews: {}, activePinId: '', rankAct: {}, lastUsed: {}
  }
  const noop = () => {}
  const ctx = vm.createContext({
    console, Date, Math, JSON, String, Number, Boolean, Object, Array, Set, Map,
    Promise, RegExp, Error, parseInt, parseFloat, isFinite,
    document: doc,
    window: { hub: { saveConfig: async () => {} } },
    state,
    selectChat: id => { selected.push(String(id)) },
    toast: noop,
    confirm: () => true,
    badgeColor: () => '#000',
    setRowBadge: noop, setRowAvatar: noop, setRowPreview: noop, fmtRowTime: () => '',
    applyFavFilter: noop, destroyPinView: noop, syncChatSelection: noop, trimPinViews: noop,
    togglePin: noop, removePin: noop, closeAllRowMenus: noop,
    showAnnotationDialog: async () => null, editMcpProject: async () => {},
    cloneConfigForSave: cfg => JSON.parse(JSON.stringify(cfg)),
    escapeHtml: value => String(value == null ? '' : value)
  })
  loadRendererCore(ctx)
  for (const name of [
    'makeChatRow', 'favFocusSnapshot', 'restoreFavFocus', 'renderChatList', 'sortFavoritesByActivity'
  ]) vm.runInContext(extractFunction(name), ctx)

  return { doc, list, state, ctx, selected, render: () => ctx.renderChatList() }
}

/* ---------- 1. постоянная область сохранения ---------- */

test('«Сохранить и перезапустить» доступна на каждой вкладке и не лежит в скрываемой панели', () => {
  const env = createSettingsEnv({ pinned: [{ id: 'p1', serviceId: 'mm', title: 'A', url: 'https://mm.fixture.invalid/a' }] })
  const save = env.saveButton()
  assert.ok(save, 'кнопка сохранения построена')
  assert.equal(save.closest('[data-settings-pane]'), null, 'кнопка вне панелей настроек')

  const bar = save.parentElement
  assert.ok(bar.classList.contains('settings-actions'), 'кнопка в постоянной области')
  assert.equal(bar.parentElement, env.settings(), 'постоянная область — прямой потомок .settings')
  assert.equal(bar.children.some(child => child === save), true)
  assert.equal(hiddenBySelfOrAncestor(save), false, 'при открытии настроек кнопка видна')

  const tabs = env.tabs()
  assert.equal(tabs.length, 10, 'вкладки настроек построены')
  for (const tab of tabs) {
    tab.click()
    assert.equal(hiddenBySelfOrAncestor(save), false, 'кнопка видна на вкладке ' + tab.dataset.settingsTab)
    assert.equal(hiddenBySelfOrAncestor(bar), false, 'постоянная область не скрывается')
  }
})

test('«Очистить избранное» живёт на вкладке «Избранное» и требует подтверждения', async () => {
  const env = createSettingsEnv({ pinned: [
    { id: 'p1', serviceId: 'mm', title: 'A', url: 'https://mm.fixture.invalid/a' },
    { id: 'p2', serviceId: 'mm', title: 'B', url: 'https://mm.fixture.invalid/b' }
  ] })
  const reset = env.resetButton()
  assert.ok(reset, 'кнопка очистки построена')
  const pane = reset.closest('[data-settings-pane]')
  assert.ok(pane, 'кнопка внутри панели')
  assert.equal(pane.dataset.settingsPane, 'favorites', 'кнопка только на вкладке «Избранное»')

  // Другая вкладка активна — кнопка очистки действительно скрыта вместе с панелью.
  env.tabs().find(tab => tab.dataset.settingsTab === 'view').click()
  assert.equal(hiddenBySelfOrAncestor(reset), true, 'на чужой вкладке кнопка скрыта')
  env.tabs().find(tab => tab.dataset.settingsTab === 'favorites').click()
  assert.equal(hiddenBySelfOrAncestor(reset), false, 'на своей вкладке кнопка видна')

  // Отказ от подтверждения: ничего не происходит.
  env.setConfirm(false)
  await reset.onclick()
  assert.equal(env.saves.length, 0, 'без подтверждения конфиг не пишется')
  assert.equal(env.state.cfg.pinned.length, 2, 'список не тронут')
  assert.match(env.confirmTexts[0], /2/, 'подтверждение называет число чатов')

  // Подтверждение + удачная запись.
  const pinRendersBefore = env.renders.pinRows
  const listRendersBefore = env.renders.chatList
  env.setConfirm(true)
  await reset.onclick()
  assert.equal(env.saves.length, 1, 'очистка сохраняется ровно один раз')
  assert.deepEqual(env.saves[0].pinned, [], 'в конфиг ушёл пустой список')
  assert.equal(env.state.cfg.pinned.length, 0)
  assert.equal(env.renders.pinRows, pinRendersBefore + 1, 'таблица избранного перерисована')
  assert.equal(env.renders.chatList, listRendersBefore + 1, 'основной список перерисован')
})

test('отказ записи возвращает избранное и оставляет причину рядом с кнопкой очистки', async () => {
  const env = createSettingsEnv({ pinned: [{ id: 'p1', serviceId: 'mm', title: 'A', url: 'https://mm.fixture.invalid/a' }] })
  env.setConfirm(true)
  env.setSaveOutcome('reject')
  const reset = env.resetButton()
  env.tabs().find(tab => tab.dataset.settingsTab === 'favorites').click()
  await reset.onclick()

  assert.equal(env.state.cfg.pinned.length, 1, 'список восстановлен после отказа записи')
  assert.equal(env.saves.length, 0, 'неудачная запись не считается сохранением')
  const status = env.sec.querySelector('#reset-pins-status')
  assert.ok(status, 'точка статуса существует')
  assert.equal(status.getAttribute('role'), 'alert')
  assert.match(status.textContent, /Не удалось очистить/)
  assert.equal(hiddenBySelfOrAncestor(status), false, 'сообщение остаётся на экране')
  const sticky = env.toasts.find(call => /очистить избранное/i.test(String(call[0])))
  assert.ok(sticky, 'тост об ошибке показан')
  assert.equal(sticky[1] && sticky[1].sticky, true, 'тост ошибки не исчезает сам')
})

test('очистка избранного снимает предпросмотр, авторство и вьюхи, а не только строки', async () => {
  const pins = [
    { id: 'p1', serviceId: 'mm', title: 'A', url: 'https://mm.fixture.invalid/a' },
    { id: 'p2', serviceId: 'mm', title: 'B', url: 'https://mm.fixture.invalid/b' }
  ]
  const env = createSettingsEnv({ pinned: pins })
  const removed = []
  env.state.lastMsgAt = { p1: 1, p2: 2 }
  env.state.lastMsgPreview = { p1: 'секрет', p2: 'живое' }
  env.state.msgAuth = { p1: { text: 'секрет' }, p2: { text: 'живое' } }
  env.state.cfg.activity = {
    lastMsgAt: { p1: 1, p2: 2 },
    lastMsgPreview: { p1: 'секрет', p2: 'живое' },
    msgAuth: { p1: { text: 'секрет' }, p2: { text: 'живое' } }
  }
  env.state.pinViews = {
    p1: { remove() { removed.push('p1') } },
    p2: { remove() { removed.push('p2') } }
  }
  env.state.activePinId = 'p1'
  env.setConfirm(true)
  await env.resetButton().onclick()

  assert.equal(env.state.cfg.pinned.length, 0, 'список очищен')
  assert.equal(env.state.cfg.selectedPinId, '')
  assert.equal(env.state.activePinId, '')
  assert.deepEqual(Object.keys(env.state.lastMsgPreview), [], 'предпросмотр не остался')
  assert.deepEqual(Object.keys(env.state.msgAuth), [], 'авторство не осталось')
  assert.deepEqual(removed.sort(), ['p1', 'p2'], 'обе вьюхи уничтожены')
  assert.deepEqual(Object.keys(env.state.pinViews), [])
  assert.equal(env.state.cfg.activity.lastMsgPreview.p1, undefined, 'активность удалённой записи снята')
  assert.equal(env.state.cfg.activity.lastMsgPreview.p2, undefined, 'активность второй удалённой записи снята')
  assert.equal(env.saves.length, 1, 'сброс сохраняется ровно один раз')
})

/* ---------- 2. вкладки: явные ключи, tab/tabpanel, стрелки ---------- */

test('вкладки настроек строятся по явным ключам и связаны с панелями', () => {
  const env = createSettingsEnv()
  const tabs = env.tabs()
  assert.deepEqual(tabs.map(tab => tab.dataset.settingsTab),
    ['view', 'theme', 'services', 'chat-style', 'zoom', 'memory', 'favorites', 'mcp', 'diagnostics', 'about'])
  assert.deepEqual(tabs.map(tab => tab.textContent),
    ['Вид', 'Тема', 'Мессенджеры', 'Оформление чатов', 'Масштаб', 'Память', 'Избранное', 'Выгрузка чатов', 'Диагностика', 'О программе'])

  const tablist = tabs[0].parentElement
  assert.equal(tablist.getAttribute('role'), 'tablist')
  assert.equal(tablist.getAttribute('aria-label'), 'Разделы настроек')

  const panes = env.panes()
  assert.equal(panes.length, 10, 'каждая панель объявлена в разметке')
  for (const tab of tabs) {
    const key = tab.dataset.settingsTab
    assert.equal(tab.getAttribute('role'), 'tab', 'кнопка — вкладка: ' + key)
    assert.equal(tab.getAttribute('aria-controls'), 'settings-pane-' + key, 'aria-controls: ' + key)
    assert.equal(tab.getAttribute('id'), 'settings-tab-' + key)
    const pane = env.sec.querySelector('#settings-pane-' + key)
    assert.ok(pane, 'панель существует: ' + key)
    assert.equal(pane.dataset.settingsPane, key)
    assert.equal(pane.getAttribute('role'), 'tabpanel', 'панель — tabpanel: ' + key)
    assert.equal(pane.getAttribute('aria-labelledby'), 'settings-tab-' + key, 'aria-labelledby: ' + key)
    assert.equal(pane.getAttribute('tabindex'), '0', 'панель доступна с клавиатуры: ' + key)
  }

  // Одна вкладка в порядке обхода, остальные — по стрелкам.
  const focusable = tabs.filter(tab => tab.getAttribute('tabindex') === '0')
  assert.deepEqual(focusable.map(tab => tab.dataset.settingsTab), ['view'])
  assert.equal(tabs.filter(tab => tab.getAttribute('aria-selected') === 'true').length, 1)
  assert.equal(env.state.settingsTab, 'view')
})

test('стрелки, Home и End переключают вкладки с переносом фокуса', () => {
  const env = createSettingsEnv()
  const tabs = env.tabs()
  const tablist = tabs[0].parentElement
  const keyOf = () => env.state.settingsTab
  const focused = () => (env.doc.activeElement ? env.doc.activeElement.dataset.settingsTab : '')

  tablist.emit('keydown', { key: 'ArrowRight' })
  assert.equal(keyOf(), 'theme', 'ArrowRight двигает выбор вправо')
  assert.equal(focused(), 'theme', 'фокус переехал на новую вкладку')
  assert.equal(env.sec.querySelector('#settings-pane-theme').classList.contains('hidden'), false)
  assert.equal(env.sec.querySelector('#settings-pane-view').classList.contains('hidden'), true)

  tablist.emit('keydown', { key: 'ArrowLeft' })
  assert.equal(keyOf(), 'view', 'ArrowLeft возвращает назад')

  tablist.emit('keydown', { key: 'ArrowLeft' })
  assert.equal(keyOf(), 'about', 'ArrowLeft с первой вкладки уходит в конец')
  assert.equal(focused(), 'about')

  tablist.emit('keydown', { key: 'ArrowRight' })
  assert.equal(keyOf(), 'view', 'ArrowRight с последней вкладки уходит в начало')

  tablist.emit('keydown', { key: 'End' })
  assert.equal(keyOf(), 'about', 'End открывает последнюю вкладку')
  tablist.emit('keydown', { key: 'Home' })
  assert.equal(keyOf(), 'view', 'Home открывает первую вкладку')

  // Посторонняя клавиша не меняет ни выбор, ни фокус.
  tablist.emit('keydown', { key: 'a' })
  assert.equal(keyOf(), 'view')

  // Каждая вкладка остаётся связанной со своей панелью после переключений.
  for (const tab of tabs) {
    tab.click()
    assert.equal(env.sec.querySelector('[data-settings-pane="' + tab.dataset.settingsTab + '"]').classList.contains('hidden'), false)
    assert.equal(tab.getAttribute('aria-selected'), 'true')
    assert.equal(tab.getAttribute('tabindex'), '0')
  }
})

/* ---------- 3. строка избранного: нативная кнопка ---------- */

function favouritesPins() {
  return [
    { id: 'pin-a', key: 'k-a', serviceId: 'mm', url: 'https://mm.fixture.invalid/a', title: 'Alpha' },
    { id: 'pin-b', key: 'k-b', serviceId: 'mm', url: 'https://mm.fixture.invalid/b', title: 'Beta' }
  ]
}

test('основная область строки избранного — нативная кнопка рядом с кнопкой действий', () => {
  const env = createFavoritesEnv(favouritesPins())
  const row = env.ctx.makeChatRow(env.state.cfg.pinned[0])

  const main = row.querySelector('.chat-row-main')
  assert.ok(main, 'основная область существует')
  assert.equal(main.tagName, 'BUTTON', 'основная область — нативная кнопка')
  assert.equal(main.type, 'button', 'кнопка не отправляет форму')
  assert.equal(main.getAttribute('aria-label'), 'Открыть чат: Alpha', 'понятная подпись для скринридера')
  assert.equal(hiddenBySelfOrAncestor(main), false)
  assert.ok(main.querySelector('.chat-row-title'), 'заголовок внутри основной области')
  assert.equal(main.querySelectorAll('button').length, 0, 'вложенных кнопок нет')

  const more = row.querySelector('.row-more')
  assert.ok(more, 'кнопка действий существует')
  assert.equal(more.tagName, 'BUTTON')
  assert.notEqual(more.parentElement, main, 'кнопка действий — отдельная, не внутри основной')
  assert.equal(more.parentElement, row)

  // Нативная кнопка получает Enter/Space от браузера как click — это и есть
  // клавиатурное открытие строки.
  main.click()
  assert.deepEqual(env.selected, ['pin-a'], 'клик по основной области открывает чат')
  row.onclick({ target: main })
  assert.deepEqual(env.selected, ['pin-a'], 'второй вызов через строку не дублируется')

  more.click()
  assert.deepEqual(env.selected, ['pin-a'], 'кнопка действий не открывает чат')
})

test('фокус остаётся на строке избранного после пересортировки по активности', () => {
  const env = createFavoritesEnv(favouritesPins())
  env.state.lastMsgAt = { 'pin-a': 1000, 'pin-b': 2000 }
  env.ctx.sortFavoritesByActivity()
  env.render()

  const rows = env.list.querySelectorAll('.chat-row')
  assert.deepEqual(rows.map(row => row.dataset.pin), ['pin-b', 'pin-a'], 'свежий чат сверху')
  const firstMain = rows[1].querySelector('.chat-row-main') // Alpha
  firstMain.focus()
  assert.equal(env.doc.activeElement, firstMain)

  // Фоновая активность: у Alpha появляется свежее сообщение — список
  // пересортировывается и перерисовывается.
  env.state.lastMsgAt['pin-a'] = 5000
  env.ctx.sortFavoritesByActivity()
  env.render()

  const after = env.list.querySelectorAll('.chat-row')
  assert.deepEqual(after.map(row => row.dataset.pin), ['pin-a', 'pin-b'], 'Alpha поднялся наверх')
  assert.notEqual(after[0].querySelector('.chat-row-main'), firstMain, 'строка перерисована')
  assert.equal(env.doc.activeElement, after[0].querySelector('.chat-row-main'), 'фокус вернулся на ту же строку')

  // Фокус на кнопке действий тоже сохраняется.
  const more = after[1].querySelector('.row-more')
  more.focus()
  env.state.lastMsgAt['pin-b'] = 9000
  env.ctx.sortFavoritesByActivity()
  env.render()
  const again = env.list.querySelectorAll('.chat-row')
  assert.deepEqual(again.map(row => row.dataset.pin), ['pin-b', 'pin-a'])
  assert.equal(env.doc.activeElement, again[0].querySelector('.row-more'), 'фокус остался на кнопке действий этой строки')
})

/* ---------- 4. toast и ошибки записи рядом с полем ---------- */

test('#toast объявляется как status, а ошибка не исчезает через 2,6 с', () => {
  assert.match(HTML, /id="toast"[^>]*role="status"/, 'index.html: роль status')
  assert.match(HTML, /id="toast"[^>]*aria-live="polite"/, 'index.html: вежливое объявление')

  const doc = createDocument()
  const toastNode = doc.createElement('div')
  toastNode.id = 'toast'
  doc.body.appendChild(toastNode)
  const timers = new Map()
  let seq = 0
  const ctx = vm.createContext({
    console, Object, String, Number, Boolean, Promise, RegExp, Error,
    document: doc,
    setTimeout: (fn, delay) => { const id = ++seq; timers.set(id, { fn, delay }); return id },
    clearTimeout: id => { timers.delete(id) }
  })
  vm.runInContext('let toastTimer = null', ctx)
  vm.runInContext(extractFunction('toast'), ctx)

  ctx.toast('Комментарий сохранён')
  assert.equal(toastNode.getAttribute('role'), 'status')
  assert.equal(toastNode.getAttribute('aria-live'), 'polite')
  assert.equal(toastNode.getAttribute('aria-atomic'), 'true')
  assert.equal(toastNode.textContent, 'Комментарий сохранён')
  assert.equal(toastNode.classList.contains('show'), true)
  assert.equal(timers.size, 1, 'обычное сообщение уходит по таймеру')

  ctx.toast('Не удалось сохранить настройку', { sticky: true })
  assert.equal(timers.size, 0, 'ошибка не прячется по таймеру')
  assert.equal(toastNode.classList.contains('show'), true)
  assert.equal(toastNode.classList.contains('toast-error'), true, 'ошибка выделена')
  assert.equal(toastNode.textContent, 'Не удалось сохранить настройку')

  // Следующее обычное сообщение заменяет ошибку и снова живёт по таймеру.
  ctx.toast('Сохранено, перезапускаю…')
  assert.equal(toastNode.classList.contains('toast-error'), false)
  assert.equal(timers.size, 1)
})

test('ошибка записи настройки остаётся рядом с полем до успешного сохранения', async () => {
  const env = createSettingsEnv()
  const checkbox = env.sec.querySelector('#badge-visible')
  assert.ok(checkbox, 'поле «Показывать счётчики непрочитанных» существует')

  env.setSaveOutcome('reject')
  checkbox.checked = true
  checkbox.onchange()
  await flush()

  const status = checkbox.__settingStatus
  assert.ok(status, 'точка статуса создана у поля')
  assert.equal(status.getAttribute('role'), 'alert')
  assert.match(status.textContent, /Не сохранено/)
  assert.match(status.textContent, /нет доступа/, 'причина названа по-русски')
  assert.equal(status.hidden, false)
  assert.equal(status.classList.contains('hidden'), false, 'сообщение видно, а не только в тосте')
  assert.equal(env.toasts.some(call => call[1] && call[1].sticky === true), true, 'тост ошибки закреплён')

  // Поле внутри своей панели: сообщение остаётся на месте, пока запись не удалась.
  assert.equal(checkbox.closest('[data-settings-pane]').dataset.settingsPane, 'view')
  assert.ok(status.parentElement === checkbox.closest('label') || status.parentElement.containsNode(checkbox))

  // Успешная запись снимает сообщение.
  env.setSaveOutcome('ok')
  checkbox.checked = false
  checkbox.onchange()
  await flush()
  assert.equal(status.hidden, true)
  assert.equal(status.textContent, '')
  assert.equal(status.classList.contains('hidden'), true)
})

test('«Сохранить и перезапустить» не перезапускает приложение, если конфиг не записан', async () => {
  const env = createSettingsEnv()
  const save = env.saveButton()
  env.setSaveOutcome('reject')
  await save.onclick()

  assert.equal(env.reloads(), 0, 'перезапуск отменён')
  assert.equal(env.timers.size, 0, 'таймер перезапуска не поставлен')
  const status = env.sec.querySelector('#save-settings-status')
  assert.match(status.textContent, /Не удалось сохранить/)
  assert.equal(status.hidden, false)
  assert.equal(save.disabled, false, 'кнопка снова доступна после ошибки')

  env.setSaveOutcome('ok')
  await save.onclick()
  assert.equal(status.hidden, true, 'успешное сохранение очищает сообщение')
  assert.equal(env.timers.size, 1, 'перезапуск запланирован')
  assert.equal([...env.timers.values()][0].delay, 700)
})

test('P3-03: статус системных уведомлений виден и честно отрицателен', () => {
  const env = createSettingsEnv()
  const note = env.doc.getElementById('notification-delivery-status')
  assert.ok(note, 'статус доставки присутствует в настройках')
  assert.equal(note.dataset.notificationDelivery, 'not-connected')
  assert.match(note.textContent, /не подключен/i)
  assert.match(note.textContent, /счётчики/)
  assert.match(note.textContent, /завершении сеанса/, 'предупреждение о входе — отдельная функция')
  assert.doesNotMatch(note.textContent, /уведомления включены|включить уведомления/i)
})
