// P2-02: черновик формы не попадает в подтверждённый config.json без
// изменения/подтверждения; очередь сохраняет только изменившиеся разделы.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = readFileSync(path.join(ROOT, 'renderer.js'), 'utf8')

function extractFunction(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const m = re.exec(SRC)
  if (!m) throw new Error('функция не найдена в renderer.js: ' + name)
  let depth = 0
  let i = m.index + m[0].length - 1
  for (let j = i; j < SRC.length; j++) {
    if (SRC[j] === '{') depth++
    else if (SRC[j] === '}') { depth--; if (depth === 0) return SRC.slice(m.index, j + 1) }
  }
  throw new Error('не закрыта функция: ' + name)
}

// Минимальный DOM: тестам нужны только поля строк и кэшированные узлы.
function stubElement(tag = 'div') {
  const parts = new Map()
  return {
    tagName: tag, children: [], dataset: {}, value: '', textContent: '', html: '',
    set innerHTML(value) { this.html = value; this.children = [] },
    get innerHTML() { return this.html },
    appendChild(child) { this.children.push(child); return child },
    querySelector(selector) {
      if (!parts.has(selector)) parts.set(selector, stubElement('input'))
      return parts.get(selector)
    }
  }
}

const document = {
  createElement: tag => stubElement(tag),
  getElementById: () => null
}

function sandbox(names, extra = {}) {
  const ctx = { document, console, JSON, Object, Array, String, Number, Math, setTimeout, clearTimeout, ...extra }
  ctx.window = { hub: { saveConfig: async () => true } }
  vm.createContext(ctx)
  for (const name of names) vm.runInContext(extractFunction(name), ctx)
  return ctx
}

function fixture() {
  const services = [{ id: 'mm', name: 'Mattermost', url: 'https://mm.example/', partition: 'persist:mm' }]
  const pin = { id: 'p1', serviceId: 'mm', url: 'https://mm.example/chat/1', title: 'Подтверждённое имя', annotation: 'Подтверждённый комментарий' }
  const state = {
    cfg: { services, pinned: [pin], columnCss: {}, zoom: {}, selectedPinId: '' },
    pinEditBaseline: {}, pinEditSeq: {}, pinCommitQueues: {}
  }
  state.confirmedCfg = JSON.parse(JSON.stringify(state.cfg))
  const saves = []
  const toasts = []
  const ctx = sandbox([
    'cloneConfigForSave', 'configValuesEqual', 'configPatchAgainst', 'queueConfigSave', 'saveConfig',
    'renderSvcRows', 'renderPinRows', 'favoritesExportErrorText',
    'removePinsTransaction', 'removeServiceTransaction'
  ], {
    state,
    // P2-15 добавляет inline-статус строки; в этом узком стенде он не нужен.
    setPinRowWriteStatus: () => {},
    configWriteErrorText: error => String((error && error.message) || error || 'ошибка'),
    toast: message => toasts.push(message),
    renderChatList() {}, renderCssRows() {}, renderZoomRows() {}, sortFavoritesByActivity() {}
  })
  ctx.window.hub.saveConfig = async patch => { saves.push(JSON.parse(JSON.stringify(patch))); return true }
  return { ctx, state, pin, services, saves, toasts }
}

test('service row typing stays a draft: no state.cfg mutation and no save', async () => {
  const f = fixture()
  const host = stubElement()
  f.ctx.renderSvcRows(host)
  const row = host.children[0]
  const name = row.querySelector('.f-name')
  const url = row.querySelector('.f-url')
  assert.equal(name.value, 'Mattermost')

  name.value = 'Mattermost draft'
  name.oninput({ target: name })
  url.value = 'https://draft.example/'
  url.oninput({ target: url })
  assert.equal(f.services[0].name, 'Mattermost', 'ввод не меняет подтверждённый сервис')
  assert.equal(f.services[0].url, 'https://mm.example/', 'URL тоже остаётся подтверждённым')
  assert.equal(f.saves.length, 0, 'ввод сам по себе не сохраняет')

  // blur без изменения — не запись
  name.value = 'Mattermost'
  name.oninput({ target: name })
  await name.onblur({ target: name })
  assert.equal(f.saves.length, 0, 'неизменённый blur не пишет config.json')

  // подтверждение изменением — ровно один раздел services
  name.value = 'Mattermost confirmed'
  name.oninput({ target: name })
  await name.onblur({ target: name })
  assert.equal(f.saves.length, 1)
  assert.deepEqual(Object.keys(f.saves[0]), ['services'])
  assert.equal(f.saves[0].services[0].name, 'Mattermost confirmed')
  assert.equal(f.services[0].name, 'Mattermost confirmed')
})

test('favourite row typing is displayed from the draft but confirmed pin is unchanged', async () => {
  const f = fixture()
  const host = stubElement()
  f.ctx.renderPinRows(host)
  const row = host.children[1]
  const title = row.querySelector('.f-title')
  const comment = row.querySelector('.f-comment')
  assert.equal(title.value, 'Подтверждённое имя')

  title.value = 'Черновик имени'
  title.oninput({ target: title })
  comment.value = 'Черновик комментария'
  comment.oninput({ target: comment })
  assert.equal(f.pin.title, 'Подтверждённое имя', 'p.title не мутирует до blur')
  assert.equal(f.pin.annotation, 'Подтверждённый комментарий', 'комментарий не мутирует до blur')
  assert.equal(f.state.pinDrafts.p1.title, 'Черновик имени')
  assert.equal(f.saves.length, 0, 'ввод не запускает запись')

  await title.onblur({ target: title })
  assert.equal(f.saves.length, 1)
  assert.deepEqual(Object.keys(f.saves[0]), ['pinned'])
  assert.equal(f.saves[0].pinned[0].title, 'Черновик имени')
  assert.equal(f.pin.title, 'Черновик имени', 'подтверждённое значение применяется после успеха')
  assert.equal(f.pin.annotation, 'Подтверждённый комментарий', 'другое поле не затронуто')
})

test('rejected draft save keeps the previous confirmed pin and reverts the input', async () => {
  const f = fixture()
  const host = stubElement()
  f.ctx.renderPinRows(host)
  const row = host.children[1]
  const title = row.querySelector('.f-title')
  f.ctx.window.hub.saveConfig = async () => { throw new Error('disk full') }

  title.value = 'Несохранённое имя'
  title.oninput({ target: title })
  await title.onblur({ target: title })
  assert.equal(f.pin.title, 'Подтверждённое имя', 'ошибка записи не меняет подтверждённое имя')
  assert.equal(title.value, 'Подтверждённое имя', 'поле возвращено к подтверждённому')
  assert.equal(Object.keys(f.state.pinDrafts.p1 || {}).length, 0, 'черновик сброшен')
  assert.ok(f.toasts.some(text => text.includes('Не удалось сохранить')), 'ошибка показана')
})

test('saveConfig snapshots only changed top-level sections before the queue', async () => {
  const f = fixture()
  f.state.cfg.layout = 'sidebar'
  const pending = f.ctx.saveConfig(f.state.cfg)
  // Правка после постановки в очередь не должна попасть в уже снятый снимок.
  f.state.cfg.layout = 'tabs'
  f.state.cfg.services[0].name = 'Поздняя правка'
  assert.equal(await pending, true)
  assert.deepEqual(f.saves, [{ layout: 'sidebar' }], 'в очередь ушёл неизменяемый снимок')
  assert.equal(f.state.confirmedCfg.layout, 'sidebar', 'подтверждён только снимок')
  assert.equal(f.state.confirmedCfg.services[0].name, 'Mattermost', 'поздняя правка не подтверждена')
})

test('20s activity autosave skips an unchanged snapshot', () => {
  const state = { cfg: { activity: { lastMsgAt: { p1: 10 } } }, confirmedCfg: { activity: { lastMsgAt: { p1: 10 } } } }
  const saves = []
  const ctx = sandbox(['configValuesEqual', 'scheduleActSave'], {
    state,
    activitySnapshot: () => ({ lastMsgAt: { p1: 10 } }),
    saveConfig: cfg => { saves.push(cfg); return Promise.resolve(true) },
    setTimeout: fn => { fn(); return 0 }
  })
  vm.runInContext('let actSaveTimer = 0', ctx)
  ctx.scheduleActSave()
  assert.equal(saves.length, 0, 'равный подтверждённому снимок не пишется')

  state.confirmedCfg.activity = { lastMsgAt: { p1: 5 } }
  ctx.scheduleActSave()
  assert.equal(saves.length, 1, 'изменение активности пишется')
  assert.deepEqual(state.cfg.activity, { lastMsgAt: { p1: 10 } })
})
