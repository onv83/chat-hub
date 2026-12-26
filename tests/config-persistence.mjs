import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
// стаб child_process: mcp-экспорт в этих кейсах не запускается, но main.js
// требует модуль при загрузке — spawn не должен ничего порождать
const childProcessStub = {
  spawn: () => ({ stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {}, pid: 0, killed: false }),
  execFile: () => {}
}
const scratch = path.join(process.env.LOCALAPPDATA || path.dirname(root), 'hermes/cache/scratch')
fs.mkdirSync(scratch, { recursive: true })
function fixture(t, initial, backup, faults = {}) {
  const dir = fs.mkdtempSync(path.join(scratch, 'config-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const target = path.join(dir, 'config.json')
  if (initial !== undefined) fs.writeFileSync(target, initial)
  if (backup !== undefined) fs.writeFileSync(target + '.bak', backup)
  const handlers = new Map(), notices = [], ready = [], windows = [], timers = []
  // Асинхронный fs.promises с теми же точками отказа, что и раньше у sync-API.
  const asyncFs = new Proxy(fs.promises, { get: (o, k) => faults['async.' + String(k)] || o[k] })
  class FakeWindow {
    static getAllWindows() { return windows }
    constructor() { this.events = {}; this.webContents = { setWindowOpenHandler() {} }; windows.push(this) }
    on(name, fn) { this.events[name] = fn }
    isMaximized() { return false }
    getBounds() { return { x: 1, y: 2, width: 1100, height: 900 } }
    loadFile() {}
    setBounds() {}
    setOverlayIcon() {}
  }
  const shellFrame = { url: pathToFileURL(path.join(root, 'index.html')).href }
  const shellSender = { getType: () => 'window', getURL: () => shellFrame.url, mainFrame: shellFrame }
  const electron = {
    app: { commandLine: { appendSwitch() {} }, getPath: () => dir, on() {}, requestSingleInstanceLock: () => true, setAppUserModelId() {}, whenReady: () => ({ then: fn => { ready.push(fn); return { catch() {} } } }) },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, nativeTheme: {},
    dialog: { showErrorBox: (...args) => notices.push(args) },
    BrowserWindow: FakeWindow,
    session: { fromPartition: () => ({ setProxy() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) }
  }
  const ctx = vm.createContext({ require: n => n === 'electron' ? electron : n === 'fs' ? new Proxy(fs, { get: (o, k) => k === 'promises' ? asyncFs : (faults[k] || o[k]) }) : n === 'path' ? path : n === 'url' ? { pathToFileURL } : n === 'os' ? require('os') : n === 'crypto' ? require('crypto') : n === 'child_process' ? childProcessStub : n === './guest-notification-policy' ? require('../guest-notification-policy') : n === './service-proxy' ? require('../service-proxy') : (() => { throw Error(n) })(), process: { env: {}, pid: process.pid, platform: process.platform }, console: { error: (...a) => notices.push(a), warn: (...a) => notices.push(a) }, __dirname: root, setTimeout, clearTimeout })
  vm.runInContext(source, ctx, { filename: path.join(root, 'main.js') })
  // P3-01: isShellSender требует членства в коллекции shell-окон. Фикстура
  // регистрирует свой webContents так же, как это делает createWindow.
  vm.runInContext('shellContents', ctx).add(shellSender)
  return { target, dir, notices, faults, ctx, windows, timers, shellSender, shellFrame, get: () => handlers.get('config:get')({ sender: shellSender, senderFrame: shellFrame }), save: cfg => handlers.get('config:save')({ sender: shellSender, senderFrame: shellFrame }, cfg), invoke: (name, event, ...args) => handlers.get(name)(event, ...args) }
}
const good = JSON.stringify({ services: [], pinned: [], future: { nested: ['keep'] } })

test('priority polling defaults are disabled with a global count of 50 for old configs', async t => {
  const f = fixture(t, good)
  assert.equal(f.get().priorityPollingEnabled, false)
  assert.equal(f.get().priorityPollingCount, 50)
})

test('priority polling rejects invalid values without changing saved config', async t => {
  const f = fixture(t, good)
  for (const bad of [null, 1, 'true']) await assert.rejects(f.save({ ...f.get(), priorityPollingEnabled: bad }))
  for (const bad of [0, 501, 1.5, '50', null, true]) await assert.rejects(f.save({ ...f.get(), priorityPollingCount: bad }))
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
})

test('priority polling settings persist and can be disabled again', async t => {
  const f = fixture(t, good)
  assert.equal(await f.save({ ...f.get(), priorityPollingEnabled: true, priorityPollingCount: 100 }), true)
  assert.equal(f.get().priorityPollingEnabled, true)
  assert.equal(f.get().priorityPollingCount, 100)
  assert.equal(await f.save({ ...f.get(), priorityPollingEnabled: false }), true)
  assert.equal(f.get().priorityPollingEnabled, false)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).priorityPollingCount, 100)
})

test('mcpExportDir: пустая строка принимается и сохраняется', async t => {
  const f = fixture(t, good)
  assert.equal(await f.save({ ...f.get(), mcpExportDir: '' }), true)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).mcpExportDir, '')
  assert.equal(f.get().mcpExportDir, '')
})

test('mcpExportDir: путь C:/exports принимается и сохраняется', async t => {
  const f = fixture(t, good)
  assert.equal(await f.save({ ...f.get(), mcpExportDir: 'C:/exports' }), true)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).mcpExportDir, 'C:/exports')
  assert.equal(f.get().mcpExportDir, 'C:/exports')
})

for (const [label, bad] of [['42', 42], ['[]', []], ['{}', {}], ['null', null]]) {
  test('mcpExportDir: не-строка ' + label + ' отклоняется без изменения файла', async t => {
    const f = fixture(t, good)
    await assert.rejects(f.save({ ...f.get(), mcpExportDir: bad }))
    assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  })
}

test('mcpExportDir: строка из 501 символа отклоняется без изменения файла', async t => {
  const f = fixture(t, good)
  await assert.rejects(f.save({ ...f.get(), mcpExportDir: 'x'.repeat(501) }))
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
})

test('mcpExportDir: управляющий символ \\u0000 отклоняется без изменения файла', async t => {
  const f = fixture(t, good)
  await assert.rejects(f.save({ ...f.get(), mcpExportDir: 'C:/exports' + String.fromCharCode(0) + '/bad' }))
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
})

for (const valid of [1, 30]) {
  test('mcpExportDepthDays: граница ' + valid + ' принимается и сохраняется', async t => {
    const f = fixture(t, good)
    assert.equal(await f.save({ ...f.get(), mcpExportDepthDays: valid }), true)
    assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).mcpExportDepthDays, valid)
    assert.equal(f.get().mcpExportDepthDays, valid)
  })
}

for (const [label, bad] of [['0', 0], ['31', 31], ['1.5', 1.5], ["'7'", '7'], ['null', null], ['true', true]]) {
  test('mcpExportDepthDays: значение ' + label + ' отклоняется без изменения файла', async t => {
    const f = fixture(t, good)
    await assert.rejects(f.save({ ...f.get(), mcpExportDepthDays: bad }))
    assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  })
}

test('MCP config bounds: границы принимаются, выход за диапазон и чужой тип отклоняются', async t => {
  for (const [key, valid] of [['mcpExportChatMessageLimit', [10, 1000]], ['mcpTgPeerReadyMs', [1000, 120000]]]) {
    for (const value of valid) {
      const f = fixture(t, good)
      assert.equal(await f.save({ ...f.get(), [key]: value }), true, key + '=' + value)
      assert.equal(f.get()[key], value)
    }
  }
  const invalid = {
    mcpExportChatMessageLimit: [9, 1001, 10.5, '200', null, true],
    mcpTgPeerReadyMs: [999, 120001, 1000.5, '25000', null, true]
  }
  for (const [key, values] of Object.entries(invalid)) {
    for (const bad of values) {
      const f = fixture(t, good)
      const before = fs.readFileSync(f.target, 'utf8')
      await assert.rejects(f.save({ ...f.get(), [key]: bad }), /Некорректный формат настроек/)
      assert.equal(fs.readFileSync(f.target, 'utf8'), before)
    }
  }
})

test('MCP config bounds: старые значения мигрируют без объявления конфига повреждённым', async t => {
  const legacy = JSON.stringify({
    services: [],
    pinned: [],
    mcpExportChatMessageLimit: 5000,
    mcpTgPeerReadyMs: '25000'
  })
  const f = fixture(t, legacy)
  assert.equal(f.get().mcpExportChatMessageLimit, 1000, 'число за верхней границей прижато')
  assert.equal(f.get().mcpTgPeerReadyMs, 25000, 'нечисло удалено, действует default')
  assert.equal(await f.save({ ...f.get(), mcpExportChatMessageLimit: 10 }), true, 'мигрированный конфиг сохраняется')
})

test('mcpExportAll: true и false принимаются и сохраняются', async t => {
  for (const value of [true, false]) {
    const f = fixture(t, good)
    assert.equal(await f.save({ ...f.get(), mcpExportAll: value }), true)
    assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).mcpExportAll, value)
    assert.equal(f.get().mcpExportAll, value)
  }
})

test('mcpExportAll: отсутствие ключа даёт false после loadConfig', async t => {
  const f = fixture(t, good)
  assert.equal(f.get().mcpExportAll, false)
})

for (const bad of ['true', 1, null]) {
  test('mcpExportAll: значение ' + JSON.stringify(bad) + ' отклоняется без изменения файла', async t => {
    const f = fixture(t, good)
    await assert.rejects(f.save({ ...f.get(), mcpExportAll: bad }))
    assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  })
}

test('mcpExportDepthDays: отсутствие ключа даёт дефолт 7 после loadConfig', async t => {
  const f = fixture(t, good)
  assert.equal(f.get().mcpExportDepthDays, 7)
})

test('mcpExportDir: отсутствие ключа даёт пустую строку после loadConfig', async t => {
  const f = fixture(t, good)
  assert.equal(f.get().mcpExportDir, '')
})

for (const invalid of ['{secret-token', 'null', '[]', '{"services":{}}', '{"pinned":[null]}']) {
  test('invalid config stays byte-identical and blocks autosave: ' + invalid.slice(0, 12), async t => {
    const f = fixture(t, invalid)
    assert.ok(Array.isArray(f.get().services))
    await assert.rejects(f.save({ ...f.get(), theme: 'light' }))
    assert.equal(fs.readFileSync(f.target, 'utf8'), invalid)
    assert.ok(f.notices.length)
    assert.ok(!JSON.stringify(f.notices).includes('secret-token'))
  })
}
test('valid backup is recovered without destroying malformed original or backup', async t => {
  const f = fixture(t, '{broken', good)
  assert.equal(JSON.stringify(f.get().future), JSON.stringify({ nested: ['keep'] }))
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), good)
  const archives = fs.readdirSync(f.dir).filter(n => n.includes('.invalid-'))
  assert.equal(archives.length, 1)
  assert.equal(fs.readFileSync(path.join(f.dir, archives[0]), 'utf8'), '{broken')
  assert.equal(await f.save({ ...f.get(), theme: 'light' }), true)
})

test('invalid IPC input cannot poison memory or disk', async t => {
  const f = fixture(t, good)
  for (const bad of [null, [], { services: null }, { pinned: [null] }, { zoom: [] }, { windowState: { width: 'wide' } }]) {
    await assert.rejects(f.save(bad))
    assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  }
})
test('favourite annotation is accepted only as a local string', async t => {
  const initial = JSON.stringify({ services: [], pinned: [{ id: 'p', serviceId: 'mm', url: 'https://example.test/channel', annotation: 'Инженер' }] })
  const f = fixture(t, initial)
  assert.equal(f.get().pinned[0].annotation, 'Инженер')
  const invalid = structuredClone(f.get())
  invalid.pinned[0].annotation = { text: 'Инженер' }
  await assert.rejects(f.save(invalid))
  const overlong = structuredClone(f.get())
  overlong.pinned[0].annotation = 'x'.repeat(81)
  await assert.rejects(f.save(overlong))
  assert.equal(fs.readFileSync(f.target, 'utf8'), initial)
})

test('favourite mcpProject is an optional string preserved by save/get', async t => {
  const initial = JSON.stringify({ services: [], pinned: [{ id: 'p', serviceId: 'mm', url: 'https://example.test/channel', mcpProject: 'НЭСК Портал-ЮГ' }] })
  const f = fixture(t, initial)
  assert.equal(f.get().pinned[0].mcpProject, 'НЭСК Портал-ЮГ')
  const next = structuredClone(f.get())
  next.pinned[0].mcpProject = 'ФМБА'
  assert.equal(await f.save(next), true)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).pinned[0].mcpProject, 'ФМБА')
  assert.equal(f.get().pinned[0].mcpProject, 'ФМБА')
  // empty string is accepted at the config level; removing the key is renderer work
  const cleared = structuredClone(f.get())
  cleared.pinned[0].mcpProject = ''
  assert.equal(await f.save(cleared), true)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).pinned[0].mcpProject, '')
})

test('mcpProject rejects non-strings and overlong values without touching the file', async t => {
  const initial = JSON.stringify({ services: [], pinned: [{ id: 'p', serviceId: 'mm', url: 'https://example.test/channel', mcpProject: 'НЭСК' }] })
  const f = fixture(t, initial)
  for (const bad of [{ name: 'НЭСК' }, { nested: { id: 'p' } }, 42, 0, ['НЭСК'], true, 'x'.repeat(81)]) {
    const next = structuredClone(f.get())
    next.pinned[0].mcpProject = bad
    await assert.rejects(f.save(next), 'expected rejection for ' + JSON.stringify(bad))
    assert.equal(fs.readFileSync(f.target, 'utf8'), initial)
    assert.equal(f.get().pinned[0].mcpProject, 'НЭСК')
  }
  // the boundary value itself (80 chars) is valid
  const atLimit = structuredClone(f.get())
  atLimit.pinned[0].mcpProject = 'y'.repeat(80)
  assert.equal(await f.save(atLimit), true)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).pinned[0].mcpProject, 'y'.repeat(80))
})

test('old config without mcpProject does not gain the key on load or save', async t => {
  const initial = JSON.stringify({ services: [], pinned: [{ id: 'p', serviceId: 'mm', url: 'https://example.test/channel', title: 'Канал' }] })
  const f = fixture(t, initial)
  assert.ok(!('mcpProject' in f.get().pinned[0]))
  assert.equal(await f.save({ ...f.get(), theme: 'light' }), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.ok(!('mcpProject' in saved.pinned[0]))
  assert.ok(!JSON.stringify(saved).includes('mcpProject'))
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), initial)
})

test('favourite titleCustom is an optional boolean preserved by save/get', async t => {
  const initial = JSON.stringify({ services: [], pinned: [{ id: 'p', serviceId: 'ydx', url: 'https://telemost.yandex.ru/chats/x', title: 'Astra Linux', titleCustom: true }] })
  const f = fixture(t, initial)
  assert.equal(f.get().pinned[0].titleCustom, true)
  assert.equal(f.get().pinned[0].title, 'Astra Linux')
  const next = structuredClone(f.get())
  next.pinned[0].titleCustom = false
  assert.equal(await f.save(next), true)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).pinned[0].titleCustom, false)
  assert.equal(f.get().pinned[0].titleCustom, false)
  const back = structuredClone(f.get())
  back.pinned[0].title = 'Своё имя'
  back.pinned[0].titleCustom = true
  assert.equal(await f.save(back), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8')).pinned[0]
  assert.equal(saved.title, 'Своё имя')
  assert.equal(saved.titleCustom, true)
  assert.equal(f.get().pinned[0].titleCustom, true)
})

test('legacy null in optional pinned fields loads, normalizes away and never returns', async t => {
  const initial = JSON.stringify({
    services: [],
    pinned: [{
      id: 'p',
      serviceId: 'ydx',
      url: 'https://telemost.yandex.ru/chats/x',
      title: 'Astra Linux',
      annotation: null,
      mcpProject: null,
      titleCustom: null
    }]
  })
  const f = fixture(t, initial)
  const optional = ['annotation', 'mcpProject', 'titleCustom']
  const loaded = f.get().pinned[0]
  assert.equal(loaded.title, 'Astra Linux', 'имя пина сохранено')
  for (const key of optional) assert.ok(!(key in loaded), key + ' удалён при загрузке, а не отвергнут')

  assert.equal(await f.save(structuredClone(f.get())), true, 'save не падает и не пишет null обратно')
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  for (const key of optional) assert.ok(!(key in saved.pinned[0]), key + ' не вернулся в файл после save')
  assert.equal(JSON.stringify(saved.pinned[0]).includes('null'), false, 'в пине нет null-значений')
  for (const key of optional) assert.ok(!(key in f.get().pinned[0]), key + ' не вернулся в память после save')
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), initial, 'бэкап хранит точные предыдущие байты')
})

test('optional pinned fields still reject objects, numbers, arrays and overlong strings', async t => {
  const initial = JSON.stringify({ services: [], pinned: [{ id: 'p', serviceId: 'ydx', url: 'https://telemost.yandex.ru/chats/x', title: 'Astra Linux' }] })
  const f = fixture(t, initial)
  const cases = [
    ['annotation', 'Строка', [{ text: 'x' }, 42, ['x'], true, 'x'.repeat(81)]],
    ['mcpProject', 'НЭСК', [{ name: 'НЭСК' }, 42, ['НЭСК'], true, 'x'.repeat(81)]],
    ['titleCustom', true, ['true', 1, 0, {}, []]]
  ]
  for (const [field, valid, bads] of cases) {
    const baseline = fs.readFileSync(f.target, 'utf8')
    for (const bad of bads) {
      const next = structuredClone(f.get())
      next.pinned[0][field] = bad
      await assert.rejects(f.save(next), 'expected rejection for ' + field + '=' + JSON.stringify(bad))
      assert.equal(fs.readFileSync(f.target, 'utf8'), baseline)
      assert.equal(f.get().pinned[0][field], undefined)
    }
    const ok = structuredClone(f.get())
    ok.pinned[0][field] = valid
    assert.equal(await f.save(ok), true, 'валидное значение ' + field + ' принимается')
    assert.equal(f.get().pinned[0][field], valid)
  }
})

test('titleCustom rejects non-booleans without touching the file', async t => {
  const initial = JSON.stringify({ services: [], pinned: [{ id: 'p', serviceId: 'ydx', url: 'https://telemost.yandex.ru/chats/x', title: 'Astra Linux', titleCustom: true }] })
  const f = fixture(t, initial)
  for (const bad of ['true', 'yes', 1, 0, '', {}, [], ['true']]) {
    const next = structuredClone(f.get())
    next.pinned[0].titleCustom = bad
    await assert.rejects(f.save(next), 'expected rejection for ' + JSON.stringify(bad))
    assert.equal(fs.readFileSync(f.target, 'utf8'), initial)
    assert.equal(f.get().pinned[0].titleCustom, true)
  }
})

test('old config without titleCustom does not gain the key on load or save', async t => {
  const initial = JSON.stringify({ services: [], pinned: [{ id: 'p', serviceId: 'ydx', url: 'https://telemost.yandex.ru/chats/x', title: 'Astra Linux' }] })
  const f = fixture(t, initial)
  assert.ok(!('titleCustom' in f.get().pinned[0]))
  assert.equal(await f.save({ ...f.get(), theme: 'light' }), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.ok(!('titleCustom' in saved.pinned[0]))
  assert.ok(!JSON.stringify(saved).includes('titleCustom'))
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), initial)
})

test('pinned: смена title без titleCustom не добавляет провенанс, пустая строка остаётся строкой', async t => {
  // Пин из сборки, где titleCustom ещё не существовал: имя могло быть
  // переименовано авто-переименованием, но провенанс «имя задал человек» не
  // появляется — иначе следующая авто-правка перестала бы работать.
  const initial = JSON.stringify({ services: [], pinned: [{ id: 'p', serviceId: 'mm', url: 'https://example.test/channel', title: 'Общий канал' }] })
  const f = fixture(t, initial)
  assert.ok(!('titleCustom' in f.get().pinned[0]))

  const renamed = structuredClone(f.get())
  renamed.pinned[0].title = 'Проект 14544'
  assert.equal(await f.save(renamed), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.equal(saved.pinned[0].title, 'Проект 14544')
  assert.ok(!('titleCustom' in saved.pinned[0]), 'titleCustom не должен появиться из-за смены имени')
  assert.equal(JSON.stringify(saved).includes('titleCustom'), false, 'ключа нет и в сыром JSON')
  assert.equal(f.get().pinned[0].title, 'Проект 14544', 'новое имя читается обратно')
  assert.ok(!('titleCustom' in f.get().pinned[0]))
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), initial, 'бэкап хранит исходные байты')

  // Пустая строка — валидное название (пользователь очистил поле), не null:
  // null в title превратил бы весь конфиг в повреждённый при следующей загрузке.
  const cleared = structuredClone(f.get())
  cleared.pinned[0].title = ''
  assert.equal(await f.save(cleared), true)
  const clearedSaved = JSON.parse(fs.readFileSync(f.target, 'utf8')).pinned[0]
  assert.equal(clearedSaved.title, '')
  assert.equal('title' in clearedSaved, true, 'ключ title остаётся, а не исчезает')
  assert.notEqual(clearedSaved.title, null)
  assert.equal('titleCustom' in clearedSaved, false)
  assert.equal(f.get().pinned[0].title, '', 'пустая строка читается как пустая строка')
  assert.equal(f.get().pinned[0].title, '')
})

test('favourite row density settings accept only the documented values', async t => {
  const initial = JSON.stringify({ services: [], pinned: [], favAvatarSize: 'medium', favPreviewVisible: false, favPreviewLines: 1, favCommentVisible: false, favCommentStyle: 'title', favCommentPlacement: 'inline' })
  const f = fixture(t, initial)
  assert.equal(f.get().favAvatarSize, 'medium')
  assert.equal(f.get().favPreviewVisible, false)
  assert.equal(f.get().favPreviewLines, 1)
  assert.equal(f.get().favCommentVisible, false)
  assert.equal(f.get().favCommentStyle, 'title')
  assert.equal(f.get().favCommentPlacement, 'inline')
  for (const patch of [
    { favAvatarSize: 'huge' },
    { favAvatarSize: 44 },
    { favPreviewVisible: 'false' },
    { favPreviewLines: 3 },
    { favPreviewLines: '1' },
    { favCommentVisible: 'false' },
    { favCommentStyle: 'loud' },
    { favCommentPlacement: 'center' }
  ]) {
    await assert.rejects(f.save({ ...f.get(), ...patch }))
  }
})

test('Telemost reconnect diagnostics retain only known state and scope', async t => {
  const f = fixture(t, good)
  const event = { sender: f.shellSender, senderFrame: f.shellFrame }
  assert.equal(f.invoke('diagnostics:telemost-connection', event, { state: 'retry-visible', scope: 'pin' }), true)
  const log = fs.readFileSync(path.join(f.dir, 'telemost-connection.log'), 'utf8')
  assert.match(log, /retry-visible pin/)
  assert.equal(f.invoke('diagnostics:telemost-connection', event, { state: 'arbitrary-text', scope: 'https:\/\/private.example\/chat' }), false)
  assert.equal(fs.readFileSync(path.join(f.dir, 'telemost-connection.log'), 'utf8'), log)
})

test('IPC rejects a webview sender before reading or saving configuration', async t => {
  const f = fixture(t, good)
  const guest = { sender: { getType: () => 'webview', getURL: () => 'https://example.test/' } }
  assert.throws(() => f.invoke('config:get', guest), /Unauthorized IPC sender/)
  await assert.rejects(f.invoke('config:save', guest, f.get()), /Unauthorized IPC sender/)
})
test('IPC rejects a non-main frame inside the shell WebContents', async t => {
  const f = fixture(t, good)
  const childFrame = { url: f.shellFrame.url }
  const event = { sender: f.shellSender, senderFrame: childFrame }
  assert.throws(() => f.invoke('config:get', event), /Unauthorized IPC sender/)
  await assert.rejects(f.invoke('config:save', event, f.get()), /Unauthorized IPC sender/)
})

test('window autosave failure retains the previous in-memory window state', async t => {
  const f = fixture(t, good)
  const before = JSON.stringify(f.get())
  vm.runInContext('createWindow()', f.ctx)
  f.faults['async.open'] = async () => { throw Error('private') }
  f.windows[0].events.resize()
  // Очередь сохранения асинхронная: ждём уведомление с запасом, а не фиксированные
  // 450 мс, иначе тест ловит ложное падение под нагрузкой параллельного прогона.
  const noticeDeadline = Date.now() + 2000
  while (!f.notices.length && Date.now() < noticeDeadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(JSON.stringify(f.get()), before)
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  assert.ok(f.notices.length)
})

test('failed replacement retains committed bytes and in-memory state', async t => {
  const f = fixture(t, good)
  const before = JSON.stringify(f.get())
  f.faults['async.rename'] = async () => { throw new Error('secret-path EACCES') }
  await assert.rejects(f.save({ ...f.get(), theme: 'light' }))
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  assert.equal(JSON.stringify(f.get()), before)
  assert.ok(f.notices.length)
  assert.ok(!JSON.stringify(f.notices).includes('secret-path'))
})

const CONFIG_WRITE_FAULTS = [
  ['writeFile', 'async.writeFile', (args, count, failAt) => {
    if (count === failAt) return fs.promises.writeFile(args[0], '{partial').then(() => { throw new Error('private contents') })
    return fs.promises.writeFile(...args)
  }],
  ['fsync', 'fsync', (args, count, failAt) => {
    if (count === failAt) { args[1](new Error('private contents')); return undefined }
    return fs.fsync(...args)
  }],
  ['rename', 'async.rename', (args, count, failAt) => {
    if (count === failAt) throw new Error('private contents')
    return fs.promises.rename(...args)
  }]
]
for (const [label, faultName, call] of CONFIG_WRITE_FAULTS) {
  for (const phase of ['backup', 'primary']) {
    test(label + ' failure during ' + phase + ' preserves committed data', async t => {
      const f = fixture(t, good, good)
      const before = JSON.stringify(f.get())
      let count = 0
      f.faults[faultName] = (...args) => {
        count += 1
        return call(args, count, phase === 'backup' ? 1 : 2)
      }
      await assert.rejects(f.save({ ...f.get(), theme: 'light' }), /не записаны/)
      assert.equal(fs.readFileSync(f.target, 'utf8'), good)
      assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), good)
      assert.equal(JSON.stringify(f.get()), before)
      assert.deepEqual(fs.readdirSync(f.dir).sort(), ['config.json', 'config.json.bak'])
      assert.ok(!JSON.stringify(f.notices).includes('private contents'))
    })
  }
}
for (const operation of ['copyFileSync', 'renameSync', 'fsyncSync']) {
  test('recovery failure in ' + operation + ' never destroys either original', async t => {
    const f = fixture(t, '{broken', good, { [operation]: () => { throw Error('private') } })
    assert.equal(JSON.stringify(f.get().future), '{"nested":["keep"]}')
    await assert.rejects(f.save(f.get()))
    assert.equal(fs.readFileSync(f.target, 'utf8'), '{broken')
    assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), good)
  })
}
test('invalid backup is not replaced by default-config autosave', async t => {
  const f = fixture(t, 'null', '[]')
  await assert.rejects(f.save(f.get()))
  assert.equal(fs.readFileSync(f.target, 'utf8'), 'null')
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), '[]')
})
test('missing primary recovers good backup; new profile can save', async t => {
  const recovered = fixture(t, undefined, good)
  assert.equal(fs.readFileSync(recovered.target, 'utf8'), good)
  const fresh = fixture(t)
  assert.equal(await fresh.save(fresh.get()), true)
  assert.ok(Array.isArray(JSON.parse(fs.readFileSync(fresh.target, 'utf8')).services))
})
test('unknown nested fields survive migration and save; backup holds exact previous bytes', async t => {
  const initial = JSON.stringify({ services: [{ id: 'mm', url: 'https://example.test', partition: 'persist:mm', custom: { a: 1 } }], pinned: [{ id: 'p1', serviceId: 'mm', url: 'https://example.test/chat', extra: [2] }], future: { nested: ['keep'] }, columnCss: { custom: 'body{}' }, windowState: { width: 1000, height: 800 } })
  const f = fixture(t, initial)
  assert.equal(await f.save({ theme: 'light', windowState: null }), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.deepEqual(saved.future, { nested: ['keep'] })
  assert.deepEqual(saved.services[0].custom, { a: 1 })
  assert.deepEqual(saved.pinned[0].extra, [2])
  assert.equal(saved.columnCss.custom, 'body{}')
  assert.equal(saved.windowState.width, 1000)
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), initial)
})
test('interrupted-write leftovers are not promoted or deleted on load', async t => {
  const f = fixture(t, good)
  const stale = f.target + '.tmp-crashed'
  fs.writeFileSync(stale, '{half')
  assert.equal(JSON.stringify(vm.runInContext('loadConfig()', f.ctx).future), '{"nested":["keep"]}')
  assert.equal(fs.readFileSync(stale, 'utf8'), '{half')
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
})
test('primary corrupted after startup cannot poison a known-good backup', async t => {
  const f = fixture(t, good, good)
  fs.writeFileSync(f.target, '{external')
  await assert.rejects(f.save(f.get()))
  assert.equal(fs.readFileSync(f.target, 'utf8'), '{external')
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), good)
})
test('unreadable primary is not treated as a new profile', async t => {
  const f = fixture(t, good, good, { 'async.readFile': (target, ...args) => {
    if (String(target).endsWith('config.json')) { const error = Error('private'); error.code = 'EACCES'; throw error }
    return fs.promises.readFile(target, ...args)
  } })
  await assert.rejects(f.save(f.get()))
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
})

// --- M9-R2 D1: renameSync поверх файла, открытого другим процессом, даёт EPERM ---
test('rename EPERM: две неудачи и успех — сохранение проходит, .bak на месте, temp убран', async t => {
  const f = fixture(t, good, good)
  let primaryRenames = 0
  f.faults['async.rename'] = async (from, to) => {
    if (String(to).endsWith('config.json')) {
      primaryRenames += 1
      if (primaryRenames <= 2) {
        const error = new Error('EPERM: файл занят другим процессом')
        error.code = 'EPERM'
        throw error
      }
    }
    return fs.promises.rename(from, to)
  }
  assert.equal(await f.save({ ...f.get(), theme: 'light' }), true)
  assert.equal(primaryRenames, 3, 'нужны три попытки rename для config.json')
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).theme, 'light')
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), good)
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['config.json', 'config.json.bak'])
})

test('rename EPERM всегда: сохранение падает, файл байт-в-байт прежний, temp убран', async t => {
  const f = fixture(t, good, good)
  let attempts = 0
  f.faults['async.rename'] = async (from, to) => {
    if (String(to).endsWith('config.json')) {
      attempts += 1
      const error = new Error('EPERM: файл занят другим процессом')
      error.code = 'EPERM'
      throw error
    }
    return fs.promises.rename(from, to)
  }
  await assert.rejects(f.save({ ...f.get(), theme: 'light' }), /не записаны/)
  assert.equal(attempts, 4, 'первая попытка и три повтора 25/75/150 мс')
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), good)
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['config.json', 'config.json.bak'])
})

test('rename EACCES/EBUSY повторяются, прочие ошибки — сразу', async t => {
  for (const item of [
    { code: 'EACCES', attempts: 4, ok: false },
    { code: 'EBUSY', attempts: 4, ok: false },
    { code: 'ENOSPC', attempts: 1, ok: false }
  ]) {
    const f = fixture(t, good, good)
    let attempts = 0
    f.faults['async.rename'] = async (from, to) => {
      if (String(to).endsWith('config.json')) {
        attempts += 1
        const error = new Error(item.code)
        error.code = item.code
        throw error
      }
      return fs.promises.rename(from, to)
    }
    await assert.rejects(f.save({ ...f.get(), theme: 'light' }), /не записаны/, item.code)
    assert.equal(attempts, item.attempts, item.code)
    assert.equal(fs.readFileSync(f.target, 'utf8'), good)
    assert.deepEqual(fs.readdirSync(f.dir).sort(), ['config.json', 'config.json.bak'])
  }
})

// --- P2-02: единая очередь main, отказ Promise, сохранность предыдущей версии ---
test('concurrent config saves are serialized by the main-process queue', async t => {
  const f = fixture(t, good)
  let active = 0, maxActive = 0
  f.faults['async.rename'] = async (from, to) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    try {
      await new Promise(resolve => setTimeout(resolve, 15))
      return await fs.promises.rename(from, to)
    } finally {
      active -= 1
    }
  }
  const first = f.save({ ...f.get(), theme: 'light' })
  const second = f.save({ ...f.get(), theme: 'dark' })
  const results = await Promise.all([first, second])
  assert.deepEqual(results, [true, true])
  assert.equal(maxActive, 1, 'ни одна запись не пересекается с другой')
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).theme, 'dark')
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['config.json', 'config.json.bak'])
})

test('write failure rejects the IPC promise asynchronously and keeps the previous version', async t => {
  const f = fixture(t, good, good)
  const before = JSON.stringify(f.get())
  f.faults['async.open'] = async () => { throw new Error('ENOSPC private') }
  let pending
  assert.doesNotThrow(() => { pending = f.save({ ...f.get(), theme: 'light' }) }, 'обработчик не бросает синхронно')
  assert.equal(typeof pending.then, 'function', 'config:save возвращает Promise')
  await assert.rejects(pending, /не записаны/)
  assert.equal(fs.readFileSync(f.target, 'utf8'), good, 'предыдущая версия байт-в-байт')
  assert.equal(JSON.stringify(f.get()), before, 'подтверждённое состояние в памяти не изменилось')
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['config.json', 'config.json.bak'])
})

/* ---------- P2-01: предпросмотр не живёт дольше записи избранного ---------- */

const activityConfig = JSON.stringify({
  services: [],
  pinned: [{ id: 'p', serviceId: 'mm', url: 'https://example.test/p' }],
  activity: {
    lastMsgAt: { p: 1, dead: 2 },
    lastMsgPreview: { p: 'живой текст', dead: 'мёртвый текст' },
    msgAuth: { p: { text: 'живой текст' }, dead: { text: 'мёртвый текст' } },
    svcTabTotals: { mm: { t: 1, m: 0 } }
  }
})

test('P2-01: по умолчанию activity хранит только время/счётчики и чистится от удалённых записей', async t => {
  const f = fixture(t, activityConfig)
  const loaded = f.get()
  assert.equal(loaded.activityTextCache, false, 'текстовый кэш по умолчанию выключен')
  assert.deepEqual(JSON.parse(JSON.stringify(loaded.activity.lastMsgAt)), { p: 1 }, 'активность удалённой записи не попала в память')
  assert.equal('lastMsgPreview' in loaded.activity, false, 'текст не хранится по умолчанию')
  assert.equal('msgAuth' in loaded.activity, false, 'авторство не хранится по умолчанию')

  assert.equal(await f.save({ ...loaded, pinned: [] }), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.deepEqual(saved.activity.lastMsgAt, {}, 'при удалении записи её активность стёрта')
  assert.deepEqual(saved.activity.svcTabTotals, { mm: { t: 1, m: 0 } }, 'счётчики сервиса сохранены')
  assert.equal('lastMsgPreview' in saved.activity, false)
  assert.equal('msgAuth' in saved.activity, false)
})

test('P2-01: activityTextCache сохраняет текст только живых записей', async t => {
  const initial = JSON.stringify({
    services: [],
    pinned: [{ id: 'p', serviceId: 'mm', url: 'https://example.test/p' }],
    activityTextCache: true,
    activity: {
      lastMsgAt: { p: 1, dead: 2 },
      lastMsgPreview: { p: 'живой текст', dead: 'мёртвый текст' },
      msgAuth: { p: { text: 'живой текст' }, dead: { text: 'мёртвый текст' } }
    }
  })
  const f = fixture(t, initial)
  const loaded = f.get()
  assert.deepEqual(JSON.parse(JSON.stringify(loaded.activity.lastMsgPreview)), { p: 'живой текст' }, 'текст живой записи сохранён')
  assert.deepEqual(JSON.parse(JSON.stringify(loaded.activity.msgAuth)), { p: { text: 'живой текст' } }, 'мёртвая запись вычищена')
  assert.equal(await f.save({ ...loaded, pinned: [] }), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.deepEqual(saved.activity.lastMsgPreview, {}, 'после удаления записи текст стёрт')
  assert.deepEqual(saved.activity.msgAuth, {})
})

test('P2-01: activityTextCache принимает только boolean', async t => {
  const f = fixture(t, good)
  assert.equal(f.get().activityTextCache, false)
  for (const bad of ['true', 1, null, {}]) {
    await assert.rejects(f.save({ ...f.get(), activityTextCache: bad }))
    assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  }
  assert.equal(await f.save({ ...f.get(), activityTextCache: true }), true)
  assert.equal(f.get().activityTextCache, true)
})
