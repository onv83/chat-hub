import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { loadMain, MAIN_SOURCE, APP_VERSION, contentsStub } from './app-main-harness.mjs'

const plain = value => JSON.parse(JSON.stringify(value))

// 0.6.1: к контракту добавлены каналы плана/настроек выгрузки (P1-02),
// регистрации роли webview (P2-10) и проверки поставки (P3-04).
const EXPECTED_CHANNELS = [
  'app:delivery-check',
  'app:version',
  'config:get',
  'config:path',
  'config:save',
  'diagnostics:telemost-connection',
  'favorites:export',
  'mcp:cancel',
  'mcp:choose-dir',
  'mcp:connector-connect',
  'mcp:connector-install',
  'mcp:connector-status',
  'mcp:connector-token-clear',
  'mcp:connector-token-set',
  'mcp:connector-token-status',
  'mcp:export',
  'mcp:export-plan',
  'mcp:export-settings',
  'mcp:export-status',
  'mcp:open-dir',
  'mcp:prefetch-progress',
  'mcp:probe',
  'mcp:qa-tg-plan',
  'send-api:cdp-click',
  'send-api:fill-dialog',
  'send-api:result',
  'send-api:set-file-input',
  'service-memory:metrics',
  'service:notices',
  'service:retry-load',
  'theme:set-source',
  'webview:register',
  'win:focused'
]

const baseConfig = { services: [], pinned: [] }

function setSendApiRuntime(f, runtime) {
  f.context.__sendApiRuntimeForTest = runtime
  vm.runInContext('sendApiRuntime = globalThis.__sendApiRuntimeForTest', f.context)
  delete f.context.__sendApiRuntimeForTest
}

function setGuestService(f, guest, serviceId) {
  f.context.__guestServiceForTest = guest
  vm.runInContext('guestServiceIds.set(globalThis.__guestServiceForTest, ' + JSON.stringify(serviceId) + ')', f.context)
  delete f.context.__guestServiceForTest
}

test('IPC: реестр каналов совпадает с контрактом и не содержит дублей', t => {
  const names = [...MAIN_SOURCE.matchAll(/ipcMain\.handle\('([^']+)'/g)].map(match => match[1])
  assert.equal(names.length, EXPECTED_CHANNELS.length)
  assert.deepEqual([...new Set(names)].sort(), EXPECTED_CHANNELS)
  const f = loadMain(t, { config: baseConfig })
  assert.deepEqual([...f.handlers.keys()].sort(), EXPECTED_CHANNELS)
})

test('IPC: каждый канал отвергает чужое окно до любых побочных эффектов', async t => {
  const f = loadMain(t, { config: baseConfig })
  const before = fs.readFileSync(f.configPath, 'utf8')
  for (const channel of EXPECTED_CHANNELS) {
    const { error, value } = await f.callAs(channel, f.foreignEvent, 'mm')
    assert.ok(error, channel + ' обязан отказать чужому sender')
    assert.match(String(error.message), /Unauthorized IPC sender/, channel)
    assert.equal(value, undefined, channel + ' не должен возвращать значение чужому sender')
  }
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), before, 'конфиг не изменён')
  assert.deepEqual(f.shellCalls, [], 'openExternal/openPath не вызывались')
  assert.deepEqual(f.spawns, [], 'дочерние процессы не запускались')
  assert.deepEqual(f.dialogs, [], 'диалоги не открывались')
})

test('IPC: каждый канал отвергает подчинённый фрейм оболочки и webview', async t => {
  const f = loadMain(t, { config: baseConfig })
  for (const channel of EXPECTED_CHANNELS) {
    for (const [label, event] of [['subframe', f.subframeEvent], ['webview', f.webviewEvent]]) {
      const { error } = await f.callAs(channel, event, 'mm')
      assert.ok(error, channel + ' обязан отказать sender ' + label)
      assert.match(String(error.message), /Unauthorized IPC sender/, channel + '/' + label)
    }
  }
  assert.deepEqual(f.spawns, [])
})

test('IPC: отвечают все каналы с их безопасными значениями по умолчанию', async t => {
  const f = loadMain(t, { config: baseConfig })
  assert.equal(f.invoke('app:version'), APP_VERSION)
  assert.equal(f.invoke('config:path'), f.configPath)
  assert.equal(typeof f.invoke('config:get'), 'object')

  assert.equal(f.invoke('diagnostics:telemost-connection', { state: 'retry-visible', scope: 'pin' }), true)
  assert.match(fs.readFileSync(path.join(f.configDir, 'telemost-connection.log'), 'utf8'), /retry-visible pin/)

  assert.deepEqual(plain(await f.invoke('favorites:export')), { ok: false, code: 'CANCELLED' })
  assert.equal(await f.invoke('mcp:cancel'), false)
  assert.deepEqual(plain(await f.invoke('mcp:choose-dir')), { canceled: true, path: '' })
  assert.deepEqual(plain(await f.invoke('mcp:connector-connect', 'bogus')), { ok: false, code: 'INVALID_SERVICE' })
  assert.deepEqual(plain(await f.invoke('mcp:connector-install', 'bogus')), { ok: false, code: 'INVALID_SERVICE' })
  assert.deepEqual(plain(await f.invoke('mcp:connector-status', 'bogus')), {
    service: null, installed: false, path: null, mode: null, tools: [], code: 'INVALID_SERVICE'
  })
  assert.deepEqual(plain(await f.invoke('mcp:export')), { ok: false, code: 'EXPORT_DIR_MISSING' })
  assert.deepEqual(plain(await f.invoke('mcp:open-dir')), { ok: false, code: 'EXPORT_DIR_MISSING' })
  assert.equal(await f.invoke('mcp:prefetch-progress', {}), false)
  assert.equal(await f.invoke('send-api:result', 'unknown', {}), false)
  assert.deepEqual(plain(await f.invoke('send-api:fill-dialog')), { ok: false, error: 'BAD_REQUEST' })
  assert.deepEqual(plain(await f.invoke('send-api:cdp-click')), { ok: false, error: 'BAD_REQUEST' })
  assert.deepEqual(plain(await f.invoke('mcp:probe', 'bogus')), { ok: false, code: 'INVALID_SERVICE' })
  assert.deepEqual(plain(await f.invoke('mcp:qa-tg-plan', { mode: 'one-tg' })), { ok: false, code: 'QA_SCOPE_BLOCKED' })
  // P2-10: снимок памяти привязан к экземпляру гостя (роль/инстанс), а не к
  // «сервису целиком».
  assert.deepEqual(plain(await f.invoke('service-memory:metrics')), { instances: [], totalMiB: 0 })
  assert.deepEqual(plain(f.invoke('service:notices')), [])
  assert.deepEqual(plain(await f.invoke('service:retry-load', {})), { ok: false, error: 'unknown-service' })
  assert.equal(f.invoke('theme:set-source', 'light'), true)
  assert.equal(f.config().theme, 'light')
  assert.equal(typeof f.invoke('win:focused'), 'boolean')
})

test('IPC send-api:fill-dialog: пути только из pending-запроса, ошибки и результат PowerShell', async t => {
  const f = loadMain(t, { config: baseConfig })
  const requests = []
  setSendApiRuntime(f, {
    getRequestPaths(requestId, senderId) {
      requests.push([requestId, senderId])
      if (requestId !== 'req-fill-1') return null
      return ['C:/work/first file.txt', 'C:/work/second.txt']
    }
  })
  assert.deepEqual(plain(await f.invoke('send-api:fill-dialog', null)), { ok: false, error: 'BAD_REQUEST' })
  assert.deepEqual(requests, [], 'некорректный payload не обращается к pending-запросам')
  assert.deepEqual(plain(await f.invoke('send-api:fill-dialog', { requestId: 'unknown', webContentsId: 7 })),
    { ok: false, error: 'NOT_FOUND' })
  assert.deepEqual(requests[0], ['unknown', f.shellEvent.sender.id])

  const spawnCount = f.spawns.length
  const pending = f.invoke('send-api:fill-dialog', {
    requestId: 'req-fill-1',
    webContentsId: 7,
    paths: ['C:/evil/renderer.txt']
  })
  assert.equal(f.spawns.length, spawnCount + 1)
  const spawn = f.spawns[f.spawns.length - 1]
  assert.equal(spawn.command, 'powershell.exe')
  assert.deepEqual(spawn.args.slice(0, 4), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'])
  assert.match(spawn.args[4], /win-open-dialog-fill\.ps1$/)
  assert.equal(spawn.args[5], '-Names')
  assert.equal(spawn.args[6], '"C:\\work\\first file.txt" "C:\\work\\second.txt"')
  assert.equal(spawn.args.join(' ').includes('evil'), false, 'пути renderer не попадают в PowerShell')
  spawn.child.stdout.emit('data', 'SET_OK ')
  spawn.child.stdout.emit('data', 'INVOKED')
  spawn.child.emit('close', 0)
  assert.deepEqual(plain(await pending), { ok: true })
})

test('IPC send-api:cdp-click: только max-гость pending-запроса получает trusted click', async t => {
  const guest = contentsStub('webview', 'https://web.max.ru/99255299')
  guest.id = 4242
  const debugCalls = []
  guest.debugger = {
    attach(version) { debugCalls.push(['attach', version]) },
    async sendCommand(method, payload) { debugCalls.push([method, payload]); return {} },
    detach() { debugCalls.push(['detach']) }
  }
  const f = loadMain(t, { config: baseConfig, webContentsList: [guest] })
  const requests = []
  setSendApiRuntime(f, {
    getRequestPaths(requestId, senderId) {
      requests.push([requestId, senderId])
      return requestId === 'req-cdp-1' ? ['C:/work/first.txt'] : null
    }
  })
  setGuestService(f, guest, 'tg')

  const badPayloads = [
    null,
    [],
    {},
    { requestId: 'req-cdp-1', webContentsId: 0, x: 1, y: 2 },
    { requestId: 'req-cdp-1', webContentsId: 4242, x: 'x', y: 2 },
    { requestId: 'req-cdp-1', webContentsId: 4242, x: 1, y: Infinity }
  ]
  for (const payload of badPayloads) {
    assert.deepEqual(plain(await f.invoke('send-api:cdp-click', payload)), { ok: false, error: 'BAD_REQUEST' })
  }
  assert.deepEqual(requests, [], 'валидация payload идёт до чтения pending-запроса')

  assert.deepEqual(plain(await f.invoke('send-api:cdp-click', {
    requestId: 'unknown', webContentsId: 4242, x: 1, y: 2
  })), { ok: false, error: 'NOT_FOUND' })
  assert.deepEqual(requests[0], ['unknown', f.shellEvent.sender.id])
  assert.deepEqual(plain(await f.invoke('send-api:cdp-click', {
    requestId: 'req-cdp-1', webContentsId: 9999, x: 1, y: 2
  })), { ok: false, error: 'NOT_FOUND' })
  assert.deepEqual(plain(await f.invoke('send-api:cdp-click', {
    requestId: 'req-cdp-1', webContentsId: 4242, x: 1, y: 2
  })), { ok: false, error: 'NOT_ALLOWED' })
  assert.deepEqual(debugCalls, [], 'отказы не трогают debugger гостя')

  setGuestService(f, guest, 'max')
  assert.deepEqual(plain(await f.invoke('send-api:cdp-click', {
    requestId: 'req-cdp-1', webContentsId: 4242, x: 12.5, y: 22,
    paths: ['C:/evil/renderer.txt']
  })), { ok: true })
  assert.deepEqual(JSON.parse(JSON.stringify(debugCalls)), [
    ['attach', '1.3'],
    ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 12.5, y: 22 }],
    ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 12.5, y: 22, button: 'left', clickCount: 1 }],
    ['Input.dispatchMouseEvent', { type: 'mouseReleased', x: 12.5, y: 22, button: 'left', clickCount: 1 }],
    ['detach']
  ])
  assert.deepEqual(requests[1], ['req-cdp-1', f.shellEvent.sender.id])
})

test('window.focused: true только при реально сфокусированном окне приложения', t => {
  const f = loadMain(t, { config: baseConfig })
  assert.equal(f.invoke('win:focused'), false, 'без окон — false')
  f.runReady()
  assert.equal(f.invoke('win:focused'), true)
  f.windows[0].focused = false
  assert.equal(f.invoke('win:focused'), false, 'нефокусированное окно — false')
})

test('IPC payload: config:save отвергает не-объект и не трогает файл', async t => {
  const f = loadMain(t, { config: baseConfig })
  const before = fs.readFileSync(f.configPath, 'utf8')
  // P2-02: сохранение асинхронное — отказ приходит отклонённым Promise.
  for (const bad of [null, undefined, [], 'x', 42, true]) {
    await assert.rejects(f.invoke('config:save', bad), /Некорректный формат настроек/)
  }
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), before)
  assert.ok(f.dialogs.some(args => args[0] === 'ChatHub — настройки'), 'проблема показана пользователю без деталей')
})

test('IPC payload: лимиты строк пина — 80 символов для annotation и mcpProject', async t => {
  const f = loadMain(t, { config: baseConfig })
  const limit80 = 'x'.repeat(80)
  const limit81 = 'x'.repeat(81)
  const pin = { id: 'p1', serviceId: 'mm', url: 'https://mattermost.example.com/x' }
  assert.equal(await f.invoke('config:save', { ...plain(f.config()), pinned: [{ ...pin, annotation: limit80 }, { ...pin, id: 'p2', mcpProject: limit80 }] }), true)
  for (const field of ['annotation', 'mcpProject']) {
    await assert.rejects(
      f.invoke('config:save', { ...plain(f.config()), pinned: [{ ...pin, [field]: limit81 }] }),
      /Некорректный формат настроек/,
      field + ': 81 символ обязан быть отвергнут'
    )
    await assert.rejects(f.invoke('config:save', { ...plain(f.config()), pinned: [{ ...pin, [field]: 42 }] }))
  }
  assert.equal(f.savedConfig().pinned.length, 2)
})

test('IPC payload: пределы priorityPollingCount и mcpExportDir', async t => {
  const f = loadMain(t, { config: baseConfig })
  assert.equal(await f.invoke('config:save', { ...plain(f.config()), priorityPollingCount: 1 }), true)
  assert.equal(await f.invoke('config:save', { ...plain(f.config()), priorityPollingCount: 500 }), true)
  for (const bad of [0, 501, -1, 1.5, '50', null, true]) {
    await assert.rejects(f.invoke('config:save', { ...plain(f.config()), priorityPollingCount: bad }), /Некорректный формат настроек/)
  }
  assert.equal(await f.invoke('config:save', { ...plain(f.config()), mcpExportDir: 'C:/' + 'a'.repeat(497) }), true)
  await assert.rejects(f.invoke('config:save', { ...plain(f.config()), mcpExportDir: 'C:/' + 'a'.repeat(498) }), /Некорректный формат настроек/)
  await assert.rejects(f.invoke('config:save', { ...plain(f.config()), mcpExportDir: 'C:/bad\npath' }), /Некорректный формат настроек/)
})

test('IPC payload: prefetch-progress вне активного экспорта отвергает любую форму и размер', async t => {
  const f = loadMain(t, { config: baseConfig })
  const pinId = 'p'.repeat(200)
  const payloads = [
    null,
    [],
    'prefetch',
    {},
    { service: 'tg', pinId, runId: 'r', done: 1, total: 1, ok: 1, skipped: 0, errors: 0 },
    { service: 'tg', pinId: pinId + 'p', runId: 'r', done: 1, total: 1, ok: 1, skipped: 0, errors: 0 },
    { service: 'tg', pinId: 'p1', done: Number.MAX_SAFE_INTEGER, total: Number.MAX_SAFE_INTEGER },
    { service: 'mm', pinId: 'p1', done: 1, total: 1, ok: 1, skipped: 0, errors: 0 },
    { service: 'tg', pinId: { toString: () => 'p1' }, done: 1, total: 1, ok: 1, skipped: 0, errors: 0 }
  ]
  for (const payload of payloads) assert.equal(await f.invoke('mcp:prefetch-progress', payload), false)
})

test('IPC payload: mcp:cancel принимает только совпадающий runId и не угадывает', async t => {
  const f = loadMain(t, { config: baseConfig })
  for (const runId of ['', 'run-1', 42, null, { runId: 'x' }, ['run-1']]) {
    assert.equal(await f.invoke('mcp:cancel', runId), false)
  }
  assert.equal(await f.invoke('mcp:cancel'), false)
})

test('IPC payload: диагностика Телемоста принимает только известные state/scope', t => {
  const f = loadMain(t, { config: baseConfig })
  const log = path.join(f.configDir, 'telemost-connection.log')
  for (const payload of [null, 'pin', {}, { state: 'retry-visible' }, { scope: 'pin' }, { state: 'retry-visible', scope: 'other' }, { state: 'pin', scope: 'pin' }, { state: 'retry-visible\n', scope: 'pin' }]) {
    assert.equal(f.invoke('diagnostics:telemost-connection', payload), false)
  }
  assert.equal(fs.existsSync(log), false, 'мусорные события не создают файл')
  assert.equal(f.invoke('diagnostics:telemost-connection', { state: 'retry-cleared', scope: 'service' }), true)
  assert.match(fs.readFileSync(log, 'utf8'), /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] retry-cleared service\n$/)
})

test('диагностика: ошибка записи в журнал возвращает false, а не исключение', t => {
  const f = loadMain(t, { config: baseConfig })
  fs.mkdirSync(path.join(f.configDir, 'telemost-connection.log'))
  assert.equal(f.invoke('diagnostics:telemost-connection', { state: 'retry-visible', scope: 'pin' }), false)
})

test('A-18: appendLocalLog ротирует журнал и ограничивает число поколений', t => {
  const f = loadMain(t, { config: baseConfig })
  const appendLocalLog = vm.runInContext('appendLocalLog', f.context)
  const file = path.join(f.configDir, 'rotation-test.log')
  const line = 'x'.repeat(80) + '\n'
  assert.equal(appendLocalLog(file, line, { maxBytes: 150, backups: 1 }), true)
  assert.equal(appendLocalLog(file, line, { maxBytes: 150, backups: 1 }), true)
  assert.equal(fs.readFileSync(file, 'utf8'), line)
  assert.equal(fs.readFileSync(file + '.1', 'utf8'), line, 'предыдущее поколение сохранено')
  assert.equal(appendLocalLog(file, line, { maxBytes: 150, backups: 1 }), true)
  assert.equal(fs.readFileSync(file, 'utf8'), line)
  assert.equal(fs.readFileSync(file + '.1', 'utf8'), line, 'старое поколение перезаписано, а не копится')
  assert.equal(fs.existsSync(file + '.2'), false)
})

test('A-14: IPC установки токена отдаёт только user, без полного identity', t => {
  const start = MAIN_SOURCE.indexOf("ipcMain.handle('mcp:connector-token-set'")
  const end = MAIN_SOURCE.indexOf("ipcMain.handle('mcp:connector-token-clear'", start)
  assert.ok(start >= 0 && end > start)
  const block = MAIN_SOURCE.slice(start, end)
  assert.doesNotMatch(block, /identity\s*:/)
  assert.match(block, /user:/)
})

test('A-16: one-tg не требует отсутствующий qa-tg-scope и безопасно закрыт', async t => {
  assert.doesNotMatch(MAIN_SOURCE, /require\(['"]\.\/qa-tg-scope\.cjs['"]\)/)
  const f = loadMain(t, { config: baseConfig })
  assert.deepEqual(plain(await f.invoke('mcp:qa-tg-plan', { mode: 'one-tg', pinId: 'p1' })), { ok: false, code: 'QA_SCOPE_BLOCKED' })
})
