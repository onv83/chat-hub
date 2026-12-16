// Отдельная галочка «Показывать @упоминания отдельно в избранном».
//
// Пользовательский контракт:
//   (a) настройка включена + m=3 → красный счётчик показывает ЧИСЛО
//       непрочитанных, а рядом виден отдельный бейдж «@3»
//       ([data-mentions="3"]); m=0 → бейдж скрыт, число остаётся;
//   (b) настройка выключена (или ключа нет в старом конфиге) → прежнее
//       поведение: «@N» вместо числа, отдельного бейджа нет никогда;
//   (c) переключение галочки в «Настройки → Избранное» применяется сразу,
//       без перезапуска: строки перерисовываются, конфиг сохраняется
//       оптимистично (saveConfig);
//   (d) разметка/стиль не ломают бейдж непрочитанных: красный счётчик
//       по-прежнему показывает число (и «•» для точки), .row-mentions идёт
//       отдельным элементом со своим стилем;
//   (e) источник упоминаний различается по сервису: MM (mention_count из
//       API/экстрактора) и TG (красные бейджи диалогов) дают @N; у MAX и
//       Телемоста один общий счётчик — им отдельный бейдж НЕ рисуем и
//       упоминания не выдумываем, только число;
//   (f) main.js: ключ favoritesMentionBadge есть в DEFAULT_CONFIG (false) и
//       проходит валидацию только как boolean;
//   (g) hint галочки прямо говорит: работает только для Mattermost и Telegram,
//       у MAX и Телемоста отдельных меток нет — только число непрочитанных.
//
// Синтетика: ни Electron, ни сети, ни реальных имён. Функции берутся из
// renderer.js/main.js по исходнику, DOM — минимальный фейковый.
//
// Запуск: node --test tests/favorites-mention-badge.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const RENDERER_SRC = readFileSync(new URL('../renderer.js', import.meta.url), 'utf8')
const MAIN_SRC = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
const CSS_SRC = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')

function extractFunction(source, name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const m = re.exec(source)
  if (!m) throw new Error('функция не найдена: ' + name)
  let i = m.index + m[0].length - 1
  let depth = 0
  let j = i
  for (; j < source.length; j++) {
    if (source[j] === '{') depth++
    else if (source[j] === '}') { depth--; if (depth === 0) break }
  }
  return source.slice(m.index, j + 1)
}

function extractArrowConst(source, name) {
  const start = source.indexOf('const ' + name + ' = ')
  if (start < 0) throw new Error('константа не найдена: ' + name)
  const end = source.indexOf('\n', start)
  return source.slice(start, end)
}

function extractConstObject(source, name) {
  const start = source.indexOf('const ' + name + ' = {')
  if (start < 0) throw new Error('константа не найдена: ' + name)
  let depth = 0
  let j = source.indexOf('{', start)
  for (; j < source.length; j++) {
    if (source[j] === '{') depth++
    else if (source[j] === '}') { depth--; if (depth === 0) break }
  }
  return source.slice(start, j + 1)
}

function sandbox(source, names, extra = {}) {
  const ctx = { Date, Math, JSON, String, Number, parseInt, parseFloat, RegExp, console, ...extra }
  if (!ctx.window) ctx.window = {}
  vm.createContext(ctx)
  for (const name of names) vm.runInContext(extractFunction(source, name), ctx)
  return ctx
}

/* ================= фейковая строка избранного ================= */

function makeBadge() {
  return {
    textContent: '', title: '', dataset: {},
    classList: {
      hidden: false, mention: false,
      toggle(name, on) {
        if (name === 'hidden') this.hidden = !!on
        if (name === 'mention') this.mention = !!on
      }
    }
  }
}

function makeRow(pinId, withMentions = true) {
  const badge = makeBadge()
  const mentions = withMentions ? makeBadge() : null
  return {
    pinId, badge, mentions,
    dataset: { pin: pinId },
    querySelector(sel) {
      if (sel === '.row-badge') return badge
      if (sel === '.row-mentions') return mentions
      return null
    }
  }
}

// Конфиг строки: сервис важен — отдельный @-бейдж разрешён только MM/TG.
function stateFor(flag, serviceId = 'mm', pinId = 'p1') {
  return {
    cfg: {
      pinned: [{ id: pinId, serviceId, title: 'Synthetic', url: 'https://fixture.invalid/' + pinId }],
      favoritesMentionBadge: flag
    },
    unreadTotals: {}, unreadDots: {}
  }
}

function badgeContext(state, document) {
  return sandbox(RENDERER_SRC, ['setRowBadge', 'applyFavoriteMentionBadges'], { state, document })
}

/* ================= (a) включено: число И @N одновременно ================= */

test('FAV-MENTIONS (a): MM, настройка включена — число непрочитанных и @3 рядом', () => {
  const state = stateFor(true, 'mm')
  const row = makeRow('p1')
  const ctx = badgeContext(state, { querySelector: () => null })

  ctx.setRowBadge(row, { count: 5, mentions: 3, unread: true })
  assert.equal(row.badge.textContent, '5', 'красный счётчик — число непрочитанных')
  assert.equal(row.badge.classList.hidden, false)
  assert.equal(row.badge.classList.mention, false, 'красный бейдж не заменяется на @N')
  assert.equal(row.mentions.textContent, '@3', 'отдельный бейдж упоминаний')
  assert.equal(row.mentions.classList.hidden, false, 'бейдж виден')
  assert.equal(row.mentions.dataset.mentions, '3', 'data-mentions хранит число')
})

test('FAV-MENTIONS (a): TG, настройка включена — та же пара число + @N', () => {
  const state = stateFor(true, 'tg')
  const row = makeRow('p1')
  const ctx = badgeContext(state, { querySelector: () => null })

  ctx.setRowBadge(row, { count: 4, mentions: 2, unread: true })
  assert.equal(row.badge.textContent, '4')
  assert.equal(row.mentions.textContent, '@2')
  assert.equal(row.mentions.classList.hidden, false)
})

test('FAV-MENTIONS (a): m=0 скрывает бейдж упоминаний, число остаётся', () => {
  const state = stateFor(true)
  const row = makeRow('p1')
  const ctx = badgeContext(state, { querySelector: () => null })

  ctx.setRowBadge(row, { count: 5, mentions: 0, unread: true })
  assert.equal(row.badge.textContent, '5')
  assert.equal(row.mentions.classList.hidden, true, 'при m=0 бейдж скрыт')
  assert.equal(row.mentions.textContent, '')
  assert.equal(row.mentions.dataset.mentions, '')

  ctx.setRowBadge(row, { count: 2, mentions: 0, unread: false })
  assert.equal(row.badge.textContent, '2')
  assert.equal(row.mentions.classList.hidden, true)
})

test('FAV-MENTIONS (a): упоминания без числа показывают «•» и @N', () => {
  const state = stateFor(true)
  const row = makeRow('p1')
  const ctx = badgeContext(state, { querySelector: () => null })

  ctx.setRowBadge(row, { count: 0, mentions: 2, unread: true })
  assert.equal(row.badge.textContent, '•', 'точка непрочитанного не теряется')
  assert.equal(row.mentions.textContent, '@2')
  assert.equal(row.mentions.classList.hidden, false)
})

/* ================= (b) выключено: прежнее поведение ================= */

test('FAV-MENTIONS (b): выключенная настройка не показывает отдельный бейдж', () => {
  const state = stateFor(false)
  const row = makeRow('p1')
  const ctx = badgeContext(state, { querySelector: () => null })

  ctx.setRowBadge(row, { count: 5, mentions: 3, unread: true })
  assert.equal(row.badge.textContent, '@3', 'прежнее поведение: @N вместо числа')
  assert.equal(row.badge.classList.mention, true)
  assert.equal(row.mentions.classList.hidden, true, 'отдельного бейджа нет')
  assert.equal(row.mentions.textContent, '')
})

test('FAV-MENTIONS (b): старый конфиг без ключа ведёт себя как выключенный', () => {
  const state = { cfg: { pinned: [{ id: 'p1', serviceId: 'mm' }] }, unreadTotals: {}, unreadDots: {} }
  const row = makeRow('p1')
  const ctx = badgeContext(state, { querySelector: () => null })

  ctx.setRowBadge(row, { count: 1, mentions: 4, unread: true })
  assert.equal(row.badge.textContent, '@4')
  assert.equal(row.mentions.classList.hidden, true)
})

/* ================= (e) MAX: только число, без @; YDX: @N ================= */

test('FAV-MENTIONS (e): ydx — отдельный @-бейдж рисуется (hasUnreadMentions)', () => {
  const state = stateFor(true, 'ydx')
  const row = makeRow('p1')
  const ctx = badgeContext(state, { querySelector: () => null })

  ctx.setRowBadge(row, { count: 4, mentions: 2, unread: true })
  assert.equal(row.badge.textContent, '4', 'красный счётчик — число непрочитанных')
  assert.equal(row.mentions.textContent, '@2')
  assert.equal(row.mentions.classList.hidden, false)
})

for (const serviceId of ['max']) {
  test(`FAV-MENTIONS (e): ${serviceId} — отдельный @-бейдж не рисуется`, () => {
    const state = stateFor(true, serviceId)
    const row = makeRow('p1')
    const ctx = badgeContext(state, { querySelector: () => null })

    // Даже если экстрактор прислал mentions, у сервиса один общий счётчик:
    // показываем только число и не выдумываем отдельные упоминания.
    ctx.setRowBadge(row, { count: 7, mentions: 3, unread: true })
    assert.equal(row.badge.textContent, '7', 'только число непрочитанных')
    assert.equal(row.badge.classList.mention, false)
    assert.equal(row.mentions.classList.hidden, true, '@-бейджа нет')
    assert.equal(row.mentions.textContent, '')
    assert.equal(row.mentions.dataset.mentions, '')
  })
}

test('FAV-MENTIONS (e): строка без пина в конфиге не получает @-бейдж', () => {
  const state = stateFor(true, 'mm')
  state.cfg.pinned = []
  const row = makeRow('p1')
  const ctx = badgeContext(state, { querySelector: () => null })

  ctx.setRowBadge(row, { count: 3, mentions: 2, unread: true })
  assert.equal(row.badge.textContent, '3')
  assert.equal(row.mentions.classList.hidden, true)
})

/* ================= (c) переключение без перезапуска ================= */

const WIRING_BEGIN = '// «Показывать @упоминания отдельно в избранном»'
const WIRING_END = 'const maxStatus = sec.querySelector'

function wiredFixture() {
  const start = RENDERER_SRC.indexOf(WIRING_BEGIN)
  const end = RENDERER_SRC.indexOf(WIRING_END, start)
  assert.ok(start > 0 && end > start, 'маркеры обработчика галочки не найдены')
  const wiring = RENDERER_SRC.slice(start, end)

  const rows = { p1: makeRow('p1'), p2: makeRow('p2') }
  const state = {
    cfg: {
      pinned: [
        { id: 'p1', serviceId: 'mm', title: 'Synthetic MM', url: 'https://fixture.invalid/p1' },
        { id: 'p2', serviceId: 'max', title: 'Synthetic MAX', url: 'https://fixture.invalid/p2' }
      ],
      favoritesMentionBadge: false
    },
    unreadTotals: { p1: { c: 6, m: 3 }, p2: { c: 4, m: 0 } },
    unreadDots: { p1: true, p2: true }
  }
  const document = {
    querySelector: sel => {
      const m = /^\.chat-row\[data-pin="([^"]+)"\]$/.exec(sel)
      return m ? rows[m[1]] || null : null
    }
  }
  const checkbox = { checked: false, onchange: null }
  const sec = { querySelector: sel => (sel === '#favorites-mention-badge' ? checkbox : null) }
  const saved = []
  const ctx = badgeContext(state, document)
  ctx.sec = sec
  ctx.saveConfig = cfg => { saved.push(JSON.parse(JSON.stringify(cfg))); return Promise.resolve() }
  // Обработчик пишет через общий помощник настроек: он держит причину отказа
  // рядом с полем. В стенд кладём настоящие функции renderer, а не заглушку.
  for (const name of ['configWriteErrorText', 'settingStatusNode', 'setStatusText', 'showSettingStatus', 'clearSettingStatus', 'saveSettingFrom']) {
    vm.runInContext(extractFunction(RENDERER_SRC, name), ctx)
  }
  vm.runInContext(wiring, ctx)
  return { ctx, state, rows, checkbox, sec, saved }
}

test('FAV-MENTIONS (c): галочка перерисовывает строки сразу и сохраняет конфиг', () => {
  const f = wiredFixture()
  assert.equal(typeof f.checkbox.onchange, 'function', 'обработчик галочки навешен')

  // Исходное состояние — настройка выключена: в красном бейдже MM @3.
  f.ctx.setRowBadge(f.rows.p1, { count: 6, mentions: 3, unread: true })
  assert.equal(f.rows.p1.badge.textContent, '@3')
  assert.equal(f.rows.p1.mentions.classList.hidden, true)

  // Включаем галочку — без перезапуска и без ручного вызова renderChatList.
  f.checkbox.checked = true
  f.checkbox.onchange()
  assert.equal(f.state.cfg.favoritesMentionBadge, true, 'значение записано в state.cfg')
  assert.equal(f.saved.length, 1, 'оптимистичное сохранение вызвано')
  assert.equal(f.saved[0].favoritesMentionBadge, true, 'в конфиг уходит true')
  assert.equal(f.rows.p1.badge.textContent, '6', 'красный счётчик показывает число')
  assert.equal(f.rows.p1.mentions.textContent, '@3', 'отдельный бейдж появился сразу')
  assert.equal(f.rows.p1.mentions.classList.hidden, false)
  assert.equal(f.rows.p2.badge.textContent, '4', 'MAX: только число')
  assert.equal(f.rows.p2.mentions.classList.hidden, true, 'MAX: @-бейджа нет')

  // Выключаем — прежний вид возвращается также сразу.
  f.checkbox.checked = false
  f.checkbox.onchange()
  assert.equal(f.state.cfg.favoritesMentionBadge, false)
  assert.equal(f.saved.length, 2)
  assert.equal(f.saved[1].favoritesMentionBadge, false)
  assert.equal(f.rows.p1.badge.textContent, '@3')
  assert.equal(f.rows.p1.mentions.classList.hidden, true)
  assert.equal(f.rows.p2.badge.textContent, '4')
})

test('FAV-MENTIONS (c): включение без сохранённых замеров не падает', () => {
  const f = wiredFixture()
  f.state.unreadTotals = {}
  f.state.unreadDots = {}
  f.checkbox.checked = true
  f.checkbox.onchange()
  assert.equal(f.rows.p1.badge.classList.hidden, true, 'нет данных — бейдж скрыт')
  assert.equal(f.rows.p1.mentions.classList.hidden, true)
})

/* ================= (d) разметка и стиль ================= */

test('FAV-MENTIONS (d): .row-mentions — отдельный span рядом с .row-badge', () => {
  const rowBadge = '<span class="row-badge hidden"></span>'
  const mentionBadge = '<span class="row-mentions hidden" data-mentions=""></span>'
  const badgeAt = RENDERER_SRC.indexOf(rowBadge)
  const mentionAt = RENDERER_SRC.indexOf(mentionBadge)
  assert.ok(badgeAt > 0, 'бейдж непрочитанных в разметке строки есть')
  assert.ok(mentionAt > badgeAt, '.row-mentions идёт следом за красным бейджем')
  assert.ok(mentionAt - badgeAt < 120, 'бейджи стоят рядом, без чужой разметки между ними')
})

test('FAV-MENTIONS (d): стиль бейджа компактный, скрытие — через .hidden', () => {
  const block = /\.row-mentions\s*\{([^}]*)\}/.exec(CSS_SRC)
  assert.ok(block, 'правило .row-mentions есть в styles.css')
  assert.match(block[1], /background:\s*#7c5cff/i, 'фиолетовый/синий фон бейджа')
  assert.match(block[1], /font-size:\s*10px/, 'компактный шрифт')
  assert.match(CSS_SRC, /\.row-mentions\.hidden\s*\{\s*display:\s*none/, 'скрыт по умолчанию')
  // Красный бейдж непрочитанных не сломан: правило на месте.
  assert.match(CSS_SRC, /\.row-badge\s*\{[^}]*background:\s*#da373c/, 'стиль красного счётчика сохранён')
  assert.match(CSS_SRC, /\.row-badge\.mention\s*\{/, 'прежний @-стиль красного бейджа сохранён')
})

test('FAV-MENTIONS (d): строка без .row-mentions не ломает setRowBadge (старый DOM)', () => {
  const state = stateFor(true)
  const row = makeRow('p1', false)
  const ctx = badgeContext(state, { querySelector: () => null })
  ctx.setRowBadge(row, { count: 4, mentions: 2, unread: true })
  assert.equal(row.badge.textContent, '4', 'число непрочитанных показано')
  assert.equal(row.badge.classList.hidden, false)
})

/* ================= конфиг: DEFAULT_CONFIG + валидация ================= */

test('FAV-MENTIONS (f): ключ favoritesMentionBadge в DEFAULT_CONFIG выключен', () => {
  const ctx = { console }
  vm.createContext(ctx)
  vm.runInContext(extractConstObject(MAIN_SRC, 'DEFAULT_CONFIG') +
    '\n;globalThis.__defaults = DEFAULT_CONFIG;', ctx)
  assert.equal(ctx.__defaults.favoritesMentionBadge, false)
})

test('FAV-MENTIONS (f): валидация принимает только boolean', () => {
  const ctx = { console }
  vm.createContext(ctx)
  vm.runInContext(extractArrowConst(MAIN_SRC, 'configObject'), ctx)
  // P3-01: validateConfig ограничивает размеры документа — пределы и обход
  // вынесены в отдельные функции и тоже подгружаются из main.js.
  vm.runInContext(extractConstObject(MAIN_SRC, 'CONFIG_LIMITS'), ctx)
  vm.runInContext(extractFunction(MAIN_SRC, 'configDocumentFits'), ctx)
  vm.runInContext(extractFunction(MAIN_SRC, 'configTextLength'), ctx)
  vm.runInContext(extractFunction(MAIN_SRC, 'validateConfig'), ctx)
  assert.equal(ctx.validateConfig({ favoritesMentionBadge: true }).favoritesMentionBadge, true)
  assert.equal(ctx.validateConfig({ favoritesMentionBadge: false }).favoritesMentionBadge, false)
  for (const bad of ['true', 1, 0, null, {}, []]) {
    assert.throws(() => ctx.validateConfig({ favoritesMentionBadge: bad }),
      /Некорректный формат настроек/, 'отклонено значение: ' + JSON.stringify(bad))
  }
})

/* ================= настройки: галочка в «Виде» ================= */

test('FAV-MENTIONS: чекбокс и подсказка живут в «Виде → Индикаторы непрочитанного»', () => {
  const view = RENDERER_SRC.indexOf('<h3>Вид</h3>')
  const fav = RENDERER_SRC.indexOf('<h3>Избранное</h3>')
  assert.ok(view > 0 && fav > view)
  const pane = RENDERER_SRC.slice(view, fav)
  assert.match(pane, /data-setting-group="unread-badges"/)
  assert.match(pane, /id="favorites-mention-badge"/)
  assert.match(pane, /Показывать @упоминания отдельно в избранном/)
  // Hint обязан называть сервисы: у MAX отдельных меток нет.
  const hint = 'Рядом с красным счётчиком появится отдельный бейдж @N. ' +
    'Работает для Mattermost, Telegram и Телемоста — у MAX отдельных ' +
    'меток упоминаний нет, там показывается только число непрочитанных.'
  assert.ok(pane.includes(hint), 'hint дословно называет Mattermost/Telegram/Телемост и MAX')
  assert.equal((RENDERER_SRC.match(/id="favorites-mention-badge"/g) || []).length, 1, 'id не дублируется')
  const favPane = RENDERER_SRC.slice(fav, RENDERER_SRC.indexOf('<h3>Диагностика</h3>'))
  assert.ok(!favPane.includes('id="favorites-mention-badge"'), 'в «Избранном» галочки нет')
})
