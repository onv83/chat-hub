// tests/favorites-delete-key.test.js
// P1-01: удаление строки «Избранного» в настройках идёт по стабильному id
// записи, а не по индексу массива. Фоновая сортировка (sortFavoritesByActivity)
// заменяет state.cfg.pinned перестановкой и перерисовывает только основной
// список, поэтому кнопка старой строки не должна удалять соседнюю запись.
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

class Element {
  constructor(tag) {
    this.tag = String(tag).toLowerCase()
    this.children = []
    this.parent = null
    this.attributes = {}
    this._classes = new Set()
    this._text = ''
    this.value = ''
    this.style = {}
  }
  get className() { return Array.from(this._classes).join(' ') }
  set className(value) {
    this._classes.clear()
    for (const part of String(value || '').split(/\s+/)) if (part) this._classes.add(part)
  }
  get id() { return this.attributes.id || '' }
  set id(value) { this.attributes.id = String(value) }
  get textContent() { return this._text + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this.children = []; this._text = value == null ? '' : String(value) }
  get innerHTML() { return this.children.map(child => child.outerHTML).join('') }
  set innerHTML(html) {
    this.children = []
    this._text = ''
    parseInto(this, String(html == null ? '' : html))
  }
  get outerHTML() {
    if (this.tag === '#text') return this._text
    const attrs = Object.entries(this.attributes).map(([k, v]) => v === '' ? ' ' + k : ' ' + k + '="' + v + '"').join('')
    return '<' + this.tag + attrs + '>' + this.innerHTML + '</' + this.tag + '>'
  }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null }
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
  matches(selector) {
    const compound = parseCompound(selector)
    if (!compound) return false
    if (compound.tag && compound.tag !== this.tag) return false
    if (compound.id && this.attributes.id !== compound.id) return false
    for (const cls of compound.classes) if (!this._classes.has(cls)) return false
    return true
  }
  querySelectorAll(selector) {
    const found = []
    const visit = node => {
      for (const child of node.children) {
        if (child.tag !== '#text' && String(selector).split(',').some(part => child.matches(part.trim()))) found.push(child)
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
  const m = /^([a-zA-Z0-9-]*)((?:[.#][\w-]+)*)$/.exec(text)
  if (!m) return null
  const compound = { tag: m[1] ? m[1].toLowerCase() : '', id: '', classes: [] }
  let rest = m[2]
  while (rest.length) {
    if (rest[0] === '.') {
      const r = /^\.([\w-]+)/.exec(rest); compound.classes.push(r[1]); rest = rest.slice(r[0].length)
    } else {
      const r = /^#([\w-]+)/.exec(rest); compound.id = r[1]; rest = rest.slice(r[0].length)
    }
  }
  return compound
}

function parseInto(root, html) {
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
      const el = new Element(match[2])
      const attrs = match[3] || ''
      const attrRe = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
      let attr
      while ((attr = attrRe.exec(attrs))) {
        const value = attr[2] !== undefined ? attr[2] : attr[3] !== undefined ? attr[3] : attr[4] !== undefined ? attr[4] : ''
        el.setAttribute(attr[1], value)
        if (attr[1] === 'class') el.className = value
      }
      stack[stack.length - 1].appendChild(el)
      if (!VOID_TAGS.has(el.tag) && match[4] !== '/') stack.push(el)
      continue
    }
    if (match[5]) {
      const text = new Element('#text')
      text._text = match[5]
      stack[stack.length - 1].appendChild(text)
    }
  }
}

function createDocument() {
  const document = {}
  document.createElement = tag => new Element(tag)
  const root = document.createElement('html')
  document.documentElement = root
  document.body = document.createElement('body')
  root.appendChild(document.body)
  document.querySelector = selector => root.querySelector(selector)
  document.querySelectorAll = selector => root.querySelectorAll(selector)
  document.getElementById = id => {
    const all = []
    const visit = node => { for (const child of node.children) { all.push(child); visit(child) } }
    visit(root)
    return all.find(el => el.attributes.id === id) || null
  }
  return document
}

/* ---------- стенд renderer.js ---------- */

function fixturePins() {
  return [
    { id: 'pin-a', key: 'k-a', serviceId: 'mm', url: 'https://mm.fixture.invalid/team/channels/a', title: 'A' },
    { id: 'pin-b', key: 'k-b', serviceId: 'mm', url: 'https://mm.fixture.invalid/team/channels/b', title: 'B' }
  ]
}

function createEnv(pins = fixturePins()) {
  const document = createDocument()
  const host = document.createElement('div')
  host.id = 'pin-rows'
  document.body.appendChild(host)

  const saves = []
  const renders = []
  const state = {
    cfg: { services: [{ id: 'mm', name: 'Mattermost' }], pinned: pins, selectedPinId: '' },
    lastMsgAt: {},
    lastMsgDayOnly: {},
    rankAct: {},
    pinEditBaseline: {},
    pinCommitQueues: {},
    pinEditSeq: {},
    configSaveQueue: undefined
  }

  const ctx = vm.createContext({
    console, Date, Math, JSON, String, Number, Boolean, Object, Array, Set, Map,
    Promise, RegExp, Error, parseInt, parseFloat, isFinite,
    document,
    window: { hub: { saveConfig: async cfg => { saves.push(JSON.parse(JSON.stringify(cfg))) } } },
    state,
    renderChatList: () => { renders.push(Array.from(state.cfg.pinned, p => String(p.id))) },
    toast: () => {},
    confirm: () => true
  })

  loadRendererCore(ctx)

  for (const name of ['renderPinRows', 'sortFavoritesByActivity', 'cloneConfigForSave', 'configValuesEqual', 'configPatchAgainst', 'queueConfigSave', 'saveConfig', 'removePinsTransaction']) {
    vm.runInContext(extractFunction(name), ctx)
  }
  return { document, host, state, saves, renders, ctx }
}

function dataRows(host) {
  return host.querySelectorAll('.pin-row').filter(row => row.querySelector('.f-title'))
}

function rowTitles(host) {
  return dataRows(host).map(row => row.querySelector('.f-title').value)
}

function deleteButton(host, index) {
  const row = dataRows(host)[index]
  assert.ok(row, 'таблица настроек содержит строку ' + index)
  return row.querySelector('.del')
}

function liveIds(env) {
  return Array.from(env.state.cfg.pinned, p => String(p.id))
}

/* ---------- тесты ---------- */

test('a stale settings row deletes its own favourite after the background reorder, never a neighbour', async () => {
  const env = createEnv()
  env.ctx.renderPinRows(env.host)
  assert.deepEqual(rowTitles(env.host), ['A', 'B'], 'таблица построена до фоновой перестановки')

  // Фоновая активность: у B сообщение свежее. sortFavoritesByActivity заменяет
  // state.cfg.pinned и перерисовывает только основной список — таблица
  // настроек остаётся со старыми индексами (это и есть условие регрессии).
  env.state.lastMsgAt = { 'pin-b': 2000 }
  env.ctx.sortFavoritesByActivity()
  assert.deepEqual(liveIds(env), ['pin-b', 'pin-a'], 'фоновая сортировка подняла B выше A')
  assert.deepEqual(rowTitles(env.host), ['A', 'B'], 'таблица настроек показывает прежний порядок')
  const rendersBeforeDelete = env.renders.length

  // Кнопка ПЕРВОЙ строки таблицы принадлежит A (её индекс на момент отрисовки — 0).
  await deleteButton(env.host, 0).onclick()

  assert.deepEqual(liveIds(env), ['pin-b'], 'исчезла именно выбранная запись A, соседняя B осталась')
  assert.equal(env.saves.length, 1, 'удаление сохраняется ровно один раз')
  assert.deepEqual(env.saves[0].pinned.map(p => p.id), ['pin-b'], 'в сохранённом конфиге больше нет A')
  assert.deepEqual(rowTitles(env.host), ['B'], 'таблица настроек обновлена синхронно')
  assert.equal(env.renders.length, rendersBeforeDelete + 1, 'основной список перерисован один раз')
  assert.deepEqual(env.renders[env.renders.length - 1], ['pin-b'], 'основной список совпадает с таблицей')
})

test('a repeated click on the button of an already deleted favourite changes nothing', async () => {
  const env = createEnv()
  env.ctx.renderPinRows(env.host)
  env.state.lastMsgAt = { 'pin-b': 2000 }
  env.ctx.sortFavoritesByActivity()

  const staleButton = deleteButton(env.host, 0) // кнопка A из старой строки
  await staleButton.onclick()
  assert.deepEqual(liveIds(env), ['pin-b'], 'первый клик удалил A')

  const savesAfterDelete = env.saves.length
  const rendersAfterDelete = env.renders.length

  // Повтор по той же (уже отсоединённой) кнопке: записи A нет в актуальном
  // state.cfg.pinned — обработчик обязан молча ничего не делать.
  await staleButton.onclick()
  await staleButton.onclick()

  assert.deepEqual(liveIds(env), ['pin-b'], 'повторные клики не удалили B')
  assert.equal(env.saves.length, savesAfterDelete, 'лишних сохранений нет')
  assert.equal(env.renders.length, rendersAfterDelete, 'лишних перерисовок нет')
})

test('the handler resolves the key in the live array, not in the object captured at render time', async () => {
  const env = createEnv()
  env.ctx.renderPinRows(env.host)

  // Конфиг пересобран теми же id, но новыми объектами: удаление обязано идти
  // по ключу записи, а не по ссылке на объект времён отрисовки.
  env.state.cfg.pinned = env.state.cfg.pinned.map(p => Object.assign({}, p))
  await deleteButton(env.host, 0).onclick()

  assert.deepEqual(liveIds(env), ['pin-b'], 'удалена запись A, найденная по id в актуальном массиве')
  assert.equal(env.saves.length, 1, 'ровно одно сохранение')
})
