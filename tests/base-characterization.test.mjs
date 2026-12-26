// tests/base-characterization.test.mjs — базовые характеризационные тесты ChatHub 0.5.6.
//
// Группа A: поведение, которое обязано сохраниться при любой правке. Тесты
// ЗЕЛЁНЫЕ на снимке 0.5.6 (11a0d1d) и не требуют исправлений кода — они
// фиксируют контракт:
//   A1 сортировка избранного: закреплённый (priority) чат выше свежих
//      незакреплённых; новое время последнего сообщения (lastMsgAt) поднимает
//      незакреплённый чат на верх; «будущее» время не считается активностью;
//   A2 бейджи и частичные счётчики: точный итог против наблюдаемой нижней
//      границы «N+»; правило «@N вместо числа» у строки избранного;
//   A3 выгрузка по сервисам: один файл на проект, лимит сообщений считается
//      на КАЖДЫЙ чат, повторная запись сохраняет предыдущую версию как .prev;
//   A4 LRU пин-вьюх: вытесняется самая давно открытая, активная остаётся,
//      сборщики сервисных вкладок не участвуют в вытеснении;
//   A5 Mattermost «новые сообщения vs упоминания» (D/G подавляют @, O/P
//      сохраняют; «Сборная» без ложного @; бейдж вкладки MM не завышает
//      упоминания) — в tests/polling.mjs: там уже есть харнесс, исполняющий
//      настоящий гостевой скрипт mmLastPosts с подменённым fetch.
//
// Синтетика: ни Electron, ни сети, ни реальных имён и ID. Функции берутся из
// исходника renderer.js/mcp-export и исполняются в vm — тестируется настоящий
// код, а не его копия в тесте.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = fs.readFileSync(path.join(ROOT, 'renderer.js'), 'utf8')
const SCRATCH = path.join(process.env.LOCALAPPDATA || ROOT, 'hermes/cache/scratch')
fs.mkdirSync(SCRATCH, { recursive: true })
const core = name => require(path.join(ROOT, 'mcp-export', 'core', name + '.js'))

// Срез исходника: от объявления функции до следующей функции верхнего уровня.
function extract(name) {
  const start = SRC.search(new RegExp('(?:async )?function ' + name + '\\('))
  assert.ok(start >= 0, 'функция не найдена в renderer.js: ' + name)
  const end = SRC.slice(start + 1).search(/\n(?:async )?function /)
  return SRC.slice(start, end < 0 ? undefined : start + 1 + end)
}

function sandbox(names, extra = {}) {
  const ctx = vm.createContext({ Date, Math, JSON, String, Number, parseInt, parseFloat, RegExp, console, ...extra })
  if (!ctx.window) ctx.window = {}
  for (const name of names) vm.runInContext(extract(name), ctx)
  return ctx
}

/* ------------------------------------------------------------------ A1 */
test('A1: priority выше свежести, новый lastMsgAt поднимает незакреплённый чат', () => {
  const NOW = 1766000000000
  class FixedDate extends Date { static now() { return NOW } }
  const state = {
    cfg: { pinned: [
      { id: 'prio', priority: true },
      { id: 'old' },
      { id: 'fresh' },
      { id: 'quiet' }
    ] },
    lastMsgAt: { prio: NOW - 900000, old: NOW - 600000, fresh: NOW - 300000 },
    lastMsgDayOnly: {},
    rankAct: {}
  }
  const ctx = sandbox(['sortFavoritesByActivity'], { state, Date: FixedDate, renderChatList() {} })

  ctx.sortFavoritesByActivity()
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['prio', 'fresh', 'old', 'quiet'],
    'закреплённый выше свежих, свежие — по времени, без времени — в хвосте')

  // Новое сообщение в «тихом» чате: он обгоняет остальные незакреплённые.
  state.lastMsgAt.quiet = NOW - 1000
  ctx.sortFavoritesByActivity()
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['prio', 'quiet', 'fresh', 'old'])

  // Время «из будущего» (часы мессенджера ушли вперёд) активностью не считается.
  state.lastMsgAt.old = NOW + 5 * 60000
  ctx.sortFavoritesByActivity()
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['prio', 'quiet', 'fresh', 'old'],
    'будущая метка не поднимает чат: она не доказательство свежего сообщения')
  assert.equal(state.cfg.pinned[0].id, 'prio', 'priority остаётся выше при любом времени')
})

/* ------------------------------------------------------------------ A2 */
function badgeEl() {
  const classes = new Set()
  return {
    textContent: '', title: '', dataset: {},
    classList: {
      add: n => classes.add(n),
      remove: n => classes.delete(n),
      toggle: (n, on) => { if (on) classes.add(n); else classes.delete(n); return classes.has(n) },
      contains: n => classes.has(n)
    }
  }
}

test('A2: точный итог, наблюдаемая нижняя граница «N+» и правило «@N вместо числа»', () => {
  const total = sandbox(['tabBadgeTotal'], {})

  // Точный итог сервиса (MM API / полный снимок TG-поиска) — без «+».
  assert.deepEqual(JSON.parse(JSON.stringify(total.tabBadgeTotal({ svcTotals: { total: 12, mentions: 3 } }))),
    { t: 12, m: 3, partial: false })
  // Виртуализированный список: известна только наблюдённая часть — нижняя граница.
  assert.deepEqual(JSON.parse(JSON.stringify(total.tabBadgeTotal({ observedTotals: { total: 26, mentions: 1 } }))),
    { t: 26, m: 1, partial: true })
  // Пустое наблюдение не выдаётся за «0 непрочитанных».
  assert.equal(total.tabBadgeTotal({ observedTotals: { total: 0, mentions: 0 } }), null)

  // Отрисовка двух чипов вкладки.
  const main = badgeEl(), mentions = badgeEl()
  const parent = { querySelector: sel => (sel === '.badge.badge-m' ? mentions : null) }
  main.parentElement = parent
  const doc = { querySelector: sel => (sel.includes('svc:tg') ? main : null) }
  const ui = sandbox(['updateBadge2'], { document: doc })
  ui.updateBadge2('tg', 26, 3, true)
  assert.equal(main.textContent, '26+')
  assert.equal(main.title, 'Не менее 26 непрочитанных')
  assert.equal(mentions.textContent, '@3+')
  assert.equal(mentions.title, 'Не менее 3 упоминаний')
  ui.updateBadge2('tg', 0, 0)
  assert.equal(main.textContent, '', 'ноль непрочитанных — пустой чип')
  assert.equal(main.classList.contains('on'), false)
  assert.equal(mentions.textContent, '')

  // Строка избранного: выключенная галочка → «@N» на месте числа;
  // включённая → число непрочитанных и отдельный @-бейдж рядом.
  const row = pin => {
    const b = badgeEl(), m = badgeEl()
    return {
      b, m, dataset: { pin },
      querySelector: sel => (sel === '.row-badge' ? b : sel === '.row-mentions' ? m : null)
    }
  }
  const legacy = row('p')
  const state = { cfg: { pinned: [{ id: 'p', serviceId: 'mm' }], favoritesMentionBadge: false } }
  const badges = sandbox(['setRowBadge'], { state })
  badges.setRowBadge(legacy, { count: 7, mentions: 3, unread: true })
  assert.equal(legacy.b.textContent, '@3', 'старое поведение: упоминания заменяют число')
  assert.equal(legacy.m.textContent, '')
  assert.equal(legacy.b.classList.contains('mention'), true)

  const split = row('p')
  state.cfg.favoritesMentionBadge = true
  badges.setRowBadge(split, { count: 7, mentions: 3, unread: true })
  assert.equal(split.b.textContent, '7', 'число непрочитанных не подменяется упоминаниями')
  assert.equal(split.m.textContent, '@3')
  assert.equal(split.m.dataset.mentions, '3')

  const dot = row('p')
  badges.setRowBadge(dot, { count: 0, mentions: 0, unread: true })
  assert.equal(dot.b.textContent, '•', 'непрочитанное без числа — точка, не пусто')
  assert.equal(dot.m.textContent, '')
})

/* ------------------------------------------------------------------ A3 */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'chathub-base-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('A3: файл на проект, лимит сообщений на каждый чат, повтор сохраняет .prev', t => {
  const { applyChatMessageLimit } = core('chat-limit')
  const { renderProjectFile } = core('markdown')
  const { writeFileAtomic } = core('write')

  // Два чата разных сервисов в одном проекте. Лимит — на чат, не на прогон.
  const at = (minute, seconds) => '2026-12-16T10:' + String(minute).padStart(2, '0') + ':' + String(seconds).padStart(2, '0') + '+07:00'
  const mmMessages = Array.from({ length: 60 }, (_, i) => ({ timestamp: at(0, i), author: 'a', text: 'mm-' + i, messageId: 'm' + i }))
  const tgMessages = Array.from({ length: 5 }, (_, i) => ({ timestamp: at(1, i), author: 'b', text: 'tg-' + i, messageId: 't' + i }))
  const mmWindow = applyChatMessageLimit(mmMessages, 10)
  const tgWindow = applyChatMessageLimit(tgMessages, 10)
  assert.equal(mmWindow.limited, true)
  assert.equal(mmWindow.omitted, 50)
  assert.deepEqual(mmWindow.messages.map(m => m.text).slice(0, 1), ['mm-50'], 'остаются последние 10')
  assert.equal(tgWindow.limited, false, 'короткий чат лимитом не считается')
  assert.equal(tgWindow.messages.length, 5)

  const text = renderProjectFile({
    project: '14544', exportedAt: '2026-12-16 10:00 +07:00', depthDays: 7,
    chatSections: [
      { service: 'mm', title: 'Общий', url: 'https://mm.example.test/team/channels/general', from: 1000, to: 1059, messages: mmWindow.messages },
      { service: 'tg', title: 'Канал', url: 'https://web.telegram.org/k/#-1001234567890', from: 2000, to: 2004, messages: tgWindow.messages }
    ],
    chatResults: [], sourceKind: 'project', scope: 'window'
  })
  assert.match(text, /^## Mattermost · Общий$/m)
  assert.match(text, /^## Telegram · Канал$/m)
  assert.match(text, /^  - service: mm$/m)
  assert.match(text, /^  - service: tg$/m)
  const rows = text.split('\n').filter(line => /^\| \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} \|/.test(line))
  assert.equal(rows.length, 15, '10 строк MM + 5 строк TG в одном файле проекта')
  assert.equal(rows.filter(line => line.includes('mm-')).length, 10)
  assert.equal(rows.filter(line => line.includes('tg-')).length, 5)

  // Повтор того же файла: новая версия на месте, предыдущая — в .prev.md,
  // поколения не копятся, временных файлов не остаётся.
  const dir = tempDir(t)
  writeFileAtomic(dir, '14544_16122026.md', 'версия 1')
  writeFileAtomic(dir, '14544_16122026.md', 'версия 2')
  assert.equal(fs.readFileSync(path.join(dir, '14544_16122026.md'), 'utf8'), 'версия 2')
  assert.equal(fs.readFileSync(path.join(dir, '14544_16122026.prev.md'), 'utf8'), 'версия 1')
  writeFileAtomic(dir, '14544_16122026.md', 'версия 3')
  assert.equal(fs.readFileSync(path.join(dir, '14544_16122026.prev.md'), 'utf8'), 'версия 2')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['14544_16122026.md', '14544_16122026.prev.md'])
  assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp-')), false)
})

/* ------------------------------------------------------------------ A4 */
class Node {
  constructor() { this.isConnected = true; this.dataset = {}; this.listeners = new Map(); this.attributes = {} }
  addEventListener(type, cb) { this.listeners.set(type, cb) }
  removeEventListener(type) { this.listeners.delete(type) }
  setAttribute(key, value) { this.attributes[key] = value }
  remove() { this.isConnected = false }
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false }
}

test('A4: LRU вытесняет самую давнюю вьюху, активная и сборщики сервисов остаются', () => {
  const timers = new Map(), intervals = new Map()
  let seq = 0
  const state = { cfg: { maxLiveViews: 3, pinned: [] }, pinViews: {}, lastUsed: {}, activePinId: 'p2', svcViews: { mm: new Node(), tg: new Node() } }
  const ctx = sandbox(['maxLiveViews', 'trimPinViews', 'destroyPinView'], {
    state,
    setTimeout: fn => { timers.set(++seq, fn); return seq },
    clearTimeout: id => timers.delete(id),
    setInterval: fn => { intervals.set(++seq, fn); return seq },
    clearInterval: id => intervals.delete(id)
  })
  vm.runInContext('const preloadQueue = []; let preloadBusy = false', ctx)
  const add = (id, used) => {
    const view = new Node()
    view.__hubTimer = ctx.setInterval(() => {})
    state.pinViews[id] = view
    state.lastUsed[id] = used
    state.cfg.pinned.push({ id, priority: true })
    return view
  }
  const p1 = add('p1', 10), p2 = add('p2', 5), p3 = add('p3', 30), p4 = add('p4', 20)
  assert.equal(Object.keys(state.pinViews).length, 4)

  ctx.trimPinViews('p2')
  // p2 — активный, он остаётся даже как самый «старый»; вытесняется самая
  // давно открытая из остальных (p1), а не «лишняя по порядку списка».
  assert.deepEqual(Object.keys(state.pinViews).sort(), ['p2', 'p3', 'p4'])
  assert.equal(state.pinViews.p1, undefined)
  assert.equal(p1.isConnected, false)
  assert.equal(p1.__hubTimer !== undefined && intervals.has(p1.__hubTimer), false, 'таймер вытесненной вьюхи снят')
  assert.equal(state.lastUsed.p1, undefined, 'метка LRU вытесненной вьюхи удалена')
  assert.deepEqual(Object.keys(state.svcViews).sort(), ['mm', 'tg'], 'сборщики сервисов не вытесняются')
  assert.ok(state.cfg.pinned.length === 4, 'вытеснение не удаляет пин из избранного')

  ctx.trimPinViews('p2')
  assert.deepEqual(Object.keys(state.pinViews).sort(), ['p2', 'p3', 'p4'], 'лимит уже соблюдён — лишних удалений нет')
  assert.ok(p2.isConnected && p3.isConnected && p4.isConnected)

  // Ещё одна новая вьюха: теперь самая давняя — p4 (20 против 30 у p3).
  const p5 = add('p5', 40)
  ctx.trimPinViews('p2')
  assert.deepEqual(Object.keys(state.pinViews).sort(), ['p2', 'p3', 'p5'])
  assert.equal(p4.isConnected, false)
  assert.ok(p5.isConnected)
})
