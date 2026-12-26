import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

// M5: IPC моста MCP-экспорта. В vm исполняется настоящий main.js; electron,
// child_process и os подменены, планировщик таймеров — заглушка (иначе
// 10-минутный таймаут держал бы процесс теста).
const realRequire = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// локальные модули main.js ('./guest-notification-policy', './mcp-export/…')
// резолвим от корня приложения, а не от каталога тестов
const appRequire = createRequire(path.join(root, 'main.js'))
const mainSource = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
const preloadSource = fs.readFileSync(path.join(root, 'preload.js'), 'utf8')
const scratch = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'hermes/cache/scratch')
fs.mkdirSync(scratch, { recursive: true })

const MM_URL = 'https://mattermost.example.com/team/channels/general'
const MAX_URL = 'https://web.max.ru/777'
// объекты из vm-контекста имеют чужие прототипы; для strict deepEqual
// сравниваем их приведёнными к обычному JSON
const plain = value => JSON.parse(JSON.stringify(value))
// P2-04: main штампует исходящие события прогресса runId запуска. Форму
// остальных полей сравниваем отдельно, идентификатор проверяется на месте.
const progressShape = value => { const { runId, ...rest } = value; return rest }

function fakeChild(pid = 4321, order = []) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  // P2-12: мост получает manifest через stdin (`--manifest -`). Поток нужен
  // каждому запуску: main пишет manifest через end() и слушает ошибки stdin.
  // written хранит ровно то, что ушло мосту, — из него тесты читают manifest.
  child.stdin = new EventEmitter()
  child.stdin.written = []
  child.stdin.ended = false
  child.stdin.write = data => { child.stdin.written.push(String(data)); return true }
  child.stdin.end = data => {
    child.stdin.ended = true
    if (data !== undefined) child.stdin.written.push(String(data))
  }
  child.pid = pid
  child.exitCode = null
  child.killed = false
  child.kill = () => { order.push({ type: 'kill', pid }); child.killed = true; child.exitCode = 0; return true }
  return child
}

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(scratch, 'mcp-ipc-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const appDir = options.bridge === false ? fs.mkdtempSync(path.join(dir, 'app-')) : root
  // DEV-профиль (CHATHUB_DEV_DATA) переносит userData: конфиг и реестр живут
  // в нём же, как в настоящем dev-запуске.
  const devData = options.mainEnv && typeof options.mainEnv.CHATHUB_DEV_DATA === 'string'
    ? options.mainEnv.CHATHUB_DEV_DATA
    : ''
  const profileDir = devData || path.join(dir, 'profile')
  const tmpDir = path.join(dir, 'tmp')
  fs.mkdirSync(profileDir, { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'config.json'), JSON.stringify(options.config || { services: [], pinned: [] }))

  const handlers = new Map()
  const appHandlers = new Map()
  const order = []
  const windows = []
  const progress = []
  const spawns = []
  const children = []
  let ready = null

  class FakeWindow {
    static getAllWindows() { return windows }
    constructor() {
      this.listeners = new Map()
      this.closeCalls = 0
      this.destroyed = false
      const frame = { url: '' }
      this.webContents = {
        id: 900 + windows.length,
        send: (channel, payload) => progress.push({ channel, payload, window: this }),
        getType: () => 'window',
        getURL: () => frame.url,
        mainFrame: frame,
        executeJavaScript: async () => '',
        isDestroyed: () => this.destroyed,
        setWindowOpenHandler() {}
      }
      windows.push(this)
    }
    on(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]) }
    emit(name, event) { for (const fn of this.listeners.get(name) || []) fn(event) }
    close() { this.closeCalls += 1; this.destroyed = true }
    loadFile() {}
    setBounds() {}
    maximize() {}
    setTitle(title) { this.title = String(title) }
    setOverlayIcon() {}
    isMaximized() { return false }
    getBounds() { return { x: 0, y: 0, width: 1000, height: 800 } }
    isDestroyed() { return this.destroyed }
    isFocused() { return true }
  }

  const dialogState = { result: { canceled: false, filePaths: [path.join(dir, 'chosen')] }, calls: [] }
  // «Открыть папку»: запоминаем точный путь и возвращаем заданную ошибку.
  const shellState = { calls: [], failure: '' }
  // «Избранное» → MD: путь сохранения выбирается диалогом; состояние отдельное,
  // чтобы не путать его с выбором каталога MCP-выгрузки.
  const saveState = { result: { canceled: true, filePath: '' }, calls: [] }
  const dialog = {
    showErrorBox() {},
    showMessageBox: async () => ({ response: 1 }),
    showOpenDialog: async (...args) => { dialogState.calls.push(args); return dialogState.result },
    showSaveDialog: async (...args) => { saveState.calls.push(args); return saveState.result }
  }

  const childProcess = {
    spawn: (command, args, spawnOptions) => {
      order.push({ type: 'spawn', command, args: Array.from(args || []) })
      const child = fakeChild(4300 + children.length, order)
      children.push(child)
      spawns.push({ command, args, options: spawnOptions })
      return child
    },
    // Windows SecretStore: реальный main.js зовёт powershell Get-Secret. Тест
    // задаёт результат через options.yandexToken (нет — ошибка «секрет не найден»).
    execFile: (file, args, execOptions, callback) => {
      execState.calls.push({ file, args: Array.from(args || []), options: execOptions })
      const cb = typeof execOptions === 'function' ? execOptions : callback
      const { error, stdout } = execState.result
      setImmediate(() => { if (typeof cb === 'function') cb(error, stdout, '') })
      return { on() {} }
    }
  }

  const execState = {
    calls: [],
    result: options.yandexToken === undefined || options.yandexToken === null
      ? { error: Object.assign(new Error('Secret yandex-telemost-oauth-token was not found.'), { code: 1 }), stdout: '' }
      : { error: null, stdout: String(options.yandexToken) + String.fromCharCode(13) + String.fromCharCode(10) }
  }

  const registryState = {
    path: options.registryPath || path.join(dir, 'connectors.json'),
    value: options.registry || { version: 1, connectors: {} },
    error: options.registryError || null
  }
  const registryStub = {
    defaultRegistryPath: () => registryState.path,
    loadRegistry: () => { if (registryState.error) throw registryState.error; return registryState.value },
    ALLOWED_ROOTS: []
  }

  const sessions = new Map()
  // nativeTheme — общий объект: тест темы проверяет, что main меняет источник
  // не только в конфиге, но и в Electron.
  const nativeTheme = {}
  const electron = {
    app: {
      commandLine: { appendSwitch() {} },
      getPath: () => profileDir,
      getVersion: () => '0.3.5',
      getName: () => 'ChatHub',
      getAppPath: () => appDir,
      setName() {},
      setPath() {},
      getAppMetrics: () => [],
      on(name, fn) { appHandlers.set(name, [...(appHandlers.get(name) || []), fn]) },
      requestSingleInstanceLock: () => true,
      setAppUserModelId() {},
      whenReady: () => ({ then(fn) { ready = fn; return { catch() {} } } })
    },
    BrowserWindow: FakeWindow,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    dialog,
    nativeTheme,
    Menu: { setApplicationMenu() {} },
    shell: { openExternal() {}, openPath: async target => { shellState.calls.push(target); return shellState.failure } },
    session: {
      fromPartition(id) {
        if (!sessions.has(id)) sessions.set(id, { setProxy() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} })
        return sessions.get(id)
      }
    },
    webContents: { getAllWebContents: () => [] }
  }

  const timers = []
  const testSetTimeout = options.timerScale
    ? (fn, ms) => setTimeout(fn, Number(ms) >= 60000 ? ms : Math.min(Number(ms) || 0, options.timerScale))
    : (fn, ms) => { timers.push({ fn, ms }); return timers.length }
  const testClearTimeout = options.timerScale ? clearTimeout : () => {}
  const context = vm.createContext({
    require(name) {
      if (name === 'electron') return electron
      if (name === 'child_process' || name === 'node:child_process') return childProcess
      if (name === 'os' || name === 'node:os') return { tmpdir: () => tmpDir }
      if (name === './mcp-export/bridge/registry') return registryStub
      return appRequire(name)
    },
    process: { env: { ...(options.mainEnv || {}) }, pid: process.pid, platform: 'win32', execPath: process.execPath, versions: process.versions },
    __dirname: appDir,
    __filename: path.join(appDir, 'main.js'),
    console: { error() {}, warn() {}, log() {} },
    setTimeout: testSetTimeout,
    clearTimeout: testClearTimeout,
    setImmediate,
    URL
  })
  vm.runInContext(mainSource, context, { filename: path.join(root, 'main.js') })
  ready()

  const shellUrl = pathToFileURL(path.join(appDir, 'index.html')).href
  // sender — настоящий webContents окна: main адресует прогресс владельцу
  // запуска, и харнесс должен проверять именно этот путь.
  const shellFrame = windows[0].webContents.mainFrame
  shellFrame.url = shellUrl
  const shellSender = windows[0].webContents
  const shellEvent = { sender: shellSender, senderFrame: shellFrame }
  const foreignFrame = { url: 'https://evil.example/' }
  const foreignEvent = {
    sender: { getType: () => 'window', getURL: () => 'https://evil.example/', mainFrame: foreignFrame },
    senderFrame: foreignFrame
  }

  return {
    dir, appDir, profileDir, tmpDir, handlers, appHandlers, order, windows, progress, spawns, children, timers, nativeTheme,
    dialogState, registryState, execState, shellEvent, foreignEvent, shellUrl, saveState, shellState, shellSender,
    get config() { return handlers.get('config:get')(shellEvent) },
    invoke: (channel, ...args) => {
      const handler = handlers.get(channel)
      assert.ok(handler, 'канал ' + channel + ' не зарегистрирован')
      return handler(shellEvent, ...args)
    },
    callAs: async (channel, event, ...args) => {
      const handler = handlers.get(channel)
      assert.ok(handler, 'канал ' + channel + ' не зарегистрирован')
      try { return { value: await handler(event, ...args) } } catch (error) { return { error } }
    },
    saveConfig: cfg => {
      const handler = handlers.get('config:save')
      assert.ok(handler, 'канал config:save не зарегистрирован')
      return handler(shellEvent, cfg)
    },
    // Второе окно оболочки: в жизни его создаёт createWindow, поэтому фикстура
    // регистрирует webContents в той же коллекции, что и main (P3-01).
    openWindow: () => { const win = new FakeWindow(); win.webContents.mainFrame.url = shellUrl; vm.runInContext('shellContents', context).add(win.webContents); return win },
    manifestDir: () => path.join(tmpDir, 'chathub-mcp-export'),
    bridgePath: () => path.join(appDir, 'mcp-export', 'bridge', 'main.js'),
    closeChild(child, stdout, stderr) {
      if (stdout !== undefined) child.stdout.emit('data', stdout)
      if (stderr !== undefined) child.stderr.emit('data', stderr)
      child.exitCode = 0
      child.emit('close', 0)
    }
  }
}

const basePinned = [
  { id: 'p1', serviceId: 'mm', url: MM_URL, title: 'Общий канал', mcpProject: '14544, 15999' },
  { id: 'p2', serviceId: 'mm', url: 'https://mattermost.example.com/team/channels/other', title: 'Без проекта', mcpProject: '' },
  { id: 'p3', serviceId: 'max', url: MAX_URL, title: 'MAX', mcpProject: '<bad>' }
]

function exportConfig(exportDir, extra = {}) {
  return { mcpExportDir: exportDir, mcpExportDepthDays: 30, services: [], pinned: basePinned, ...extra }
}

const report = {
  ok: true, exportedAt: '2026-11-23T13:00:00+07:00', files: [{ project: '14544', path: 'C:/exports/14544_23112026.md', count: 3 }],
  chats: [{ pinId: 'p1', service: 'mm', status: 'ok', code: null, coverage: 'full', count: 3 }],
  truncated: false, errors: []
}

// P2-12: manifest больше не файл, а поток в stdin моста. Тест читает ровно
// переданные байты и проверяет, что они — один JSON-объект.
function sentManifest(child) {
  const text = child.stdin.written.join('')
  assert.notEqual(text, '', 'мост должен получить manifest через stdin')
  return JSON.parse(text)
}

function sentManifestText(child) {
  return child.stdin.written.join('')
}

// v2 пишет отчёт по одному чату: фейковый отчёт должен называть тот же пин,
// иначе main справедливо пометит пакет как несовпавший.
function chatReport(pinId, service, overrides = {}) {
  return {
    ok: true,
    exportedAt: '2026-11-23T13:00:00+07:00',
    files: [{ project: '14544', path: 'C:/exports/' + pinId + '.md', count: 1 }],
    chats: [{ pinId, service, status: 'ok', code: null, coverage: 'truncated', count: 1, undated: 0, ...overrides }],
    truncated: true,
    errors: []
  }
}

// Извлечение функции main.js по исходному тексту: тест исполняет реальный
// код, а не копию (нужен для чистых host-control помощников).
function mainFunctionSource(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const match = re.exec(mainSource)
  if (!match) throw new Error('функция не найдена в main.js: ' + name)
  let depth = 0
  let end = match.index + match[0].length - 1
  for (; end < mainSource.length; end++) {
    if (mainSource[end] === '{') depth++
    else if (mainSource[end] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  return mainSource.slice(match.index, end + 1)
}

test('C-03: hostRetryPrefetchControl сохраняет windowStartMs и depthDays', () => {
  const fn = vm.runInNewContext('(' + mainFunctionSource('hostRetryPrefetchControl') + ')')
  const control = {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: 1795410000000,
    runId: 'run-retry',
    chatMessageLimit: 200,
    depthDays: 30,
    windowStartMs: 1795410000000 - 30 * 24 * 60 * 60 * 1000,
    capture: () => {}
  }
  const retry = fn(control)
  assert.equal(retry.windowStartMs, control.windowStartMs)
  assert.equal(retry.depthDays, 30)
  assert.equal(retry.exportRequest.windowStartMs, control.windowStartMs)
  assert.equal(retry.exportRequest.depthDays, 30)
  assert.equal(retry.exportRequest.runId, control.runId)
  assert.equal(retry.exportRequest.cutoffMs, control.cutoffMs)
})

test('C-13: host-retry делает ровно один повтор и не выходит за дедлайн', async () => {
  const context = {
    HOST_RETRY_MAX_ATTEMPTS: 2,
    HOST_RETRY_MIN_REMAINING_MS: 5000,
    HOST_RETRY_DELAY_MS: 1,
    HOST_RETRY_ONCE_NOTE: 'RETRIED_ONCE',
    HOST_RETRY_FAILED_TWICE_NOTE: 'RETRY_FAILED_TWICE',
    HOST_RETRY_SKIPPED_BUDGET_NOTE: 'RETRY_SKIPPED_BUDGET',
    HOST_RETRYABLE_PREFETCH_CODES: new Set(['TG_READ_FAILED']),
    setTimeout,
    Date
  }
  const source = mainFunctionSource('hostRetryablePrefetchedCode') + '\n' +
    mainFunctionSource('hostRetryPrefetchedOnce') + '\n;this.run = hostRetryPrefetchedOnce'
  const retry = vm.runInNewContext(source, context)
  const entry = { status: 'error', code: 'TG_READ_FAILED', messages: [], count: 0 }

  let calls = 0
  const failed = await retry(entry, async () => {
    calls += 1
    return { status: 'error', code: 'TG_READ_FAILED', messages: [], count: 0 }
  }, { now: () => 0, deadlineMs: 100000 })
  assert.equal(calls, 1, 'ровно один повторный вызов')
  assert.equal(failed.attempts, 2)
  assert.equal(failed.note, 'RETRY_FAILED_TWICE')

  calls = 0
  const ok = await retry(entry, async () => {
    calls += 1
    return { status: 'ok', messages: [{ text: 'ok' }] }
  }, { now: () => 0, deadlineMs: 100000 })
  assert.equal(calls, 1)
  assert.equal(ok.attempts, 2)
  assert.equal(ok.note, 'RETRIED_ONCE')

  calls = 0
  const skipped = await retry(entry, async () => { calls += 1; return { status: 'ok' } }, { now: () => 0, deadlineMs: 4000 })
  assert.equal(calls, 0, 'при остатке меньше минимального повтор не запускается')
  assert.equal(skipped.note, 'RETRY_SKIPPED_BUDGET')
})

test('C-13: hostRetryStepBudget ограничен остатком дедлайна', () => {
  const budget = vm.runInNewContext('(' + mainFunctionSource('hostRetryStepBudget') + ')', { Date })
  assert.equal(budget(10000, 70000, 3000), 7000)
  assert.equal(budget(10000, 70000, 9000), 1000)
  assert.equal(budget(10000, 70000, 12000), 0)
  assert.equal(budget(Infinity, 70000, 0), 70000)
})

test('mcp IPC: чужой sender получает отказ на всех четырёх каналах', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-foreign')) })
  for (const channel of ['mcp:choose-dir', 'mcp:open-dir', 'mcp:connector-status', 'mcp:export', 'mcp:cancel', 'mcp:prefetch-progress']) {
    const { error, value } = await f.callAs(channel, f.foreignEvent, 'mm')
    assert.ok(error, channel + ' должен отказать чужому sender')
    assert.match(String(error.message), /Unauthorized IPC sender/)
    assert.equal(value, undefined)
  }
  assert.equal(f.spawns.length, 0)
})

test('mcp prefetch progress: только активный shell экспорт принимает счётчик и после отмены закрывает поток', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-prefetch-progress')
  fs.mkdirSync(exportDir, { recursive: true })
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, {
    config: exportConfig(exportDir, {
      pinned: [{ id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'Безопасное имя', mcpProject: '14544' }]
    })
  })
  // Замороженная вкладка MAX: executeJavaScript никогда не отвечает. Sender —
  // webContents окна-владельца, поэтому прогресс и отмена адресованы ему.
  const sender = f.shellSender
  sender.executeJavaScript = () => new Promise(() => {})
  const event = { sender, senderFrame: f.windows[0].webContents.mainFrame }
  const pending = f.callAs('mcp:export', event)
  await new Promise(resolve => setTimeout(resolve, 30))
  const started = plain(f.progress[0].payload)
  assert.equal(started.event, 'export_started')
  // P2-04: счётчик принимается только с runId активного запуска.
  const accepted = await f.callAs('mcp:prefetch-progress', f.shellEvent, {
    runId: started.runId,
    service: 'max', pinId: 'pmax', done: 1, total: 1, ok: 1, skipped: 0, errors: 0, current: 'подмена не используется'
  })
  assert.equal(accepted.error, undefined)
  assert.equal(accepted.value, true)
  // export_started + принятый счётчик (эхо владельцу).
  assert.equal(f.progress.length, 2)
  // P2-04: исходящее событие несёт runId запуска — по нему UI отбрасывает
  // запоздалые события и события другого окна.
  const progressPayload = plain(f.progress[1].payload)
  assert.match(String(progressPayload.runId), /^[0-9a-f]{32}$/, 'у события прогресса есть runId')
  const { runId: progressRunId, ...progressRest } = progressPayload
  assert.deepEqual(progressRest, {
    event: 'prefetch_progress', service: 'max', done: 1, total: 1,
    ok: 1, skipped: 0, errors: 0, current: 'Безопасное имя'
  })
  const childFrame = { url: f.shellUrl }
  const sameUrlSubframe = { sender: f.shellEvent.sender, senderFrame: childFrame }
  const denied = await f.callAs('mcp:prefetch-progress', sameUrlSubframe, {
    runId: started.runId,
    service: 'max', pinId: 'pmax', done: 1, total: 1, ok: 1, skipped: 0, errors: 0
  })
  assert.ok(denied.error)
  assert.match(String(denied.error.message), /Unauthorized IPC sender/)
  assert.equal(await f.invoke('mcp:cancel'), true)
  await waitChildren(f, 1)
  f.closeChild(f.children[0], '')
  const result = await pending
  assert.equal(result.value.code, 'EXPORT_CANCELLED')
  const after = await f.callAs('mcp:prefetch-progress', f.shellEvent, {
    runId: started.runId,
    service: 'max', pinId: 'pmax', done: 1, total: 1, ok: 1, skipped: 0, errors: 0
  })
  assert.equal(after.value, false)
  assert.equal(f.progress.length, 2, 'после отмены новых событий прогресса нет')
})

test('mcpExport: пустой или пробельный exportDir даёт EXPORT_DIR_MISSING без spawn', async t => {
  for (const value of ['', '   ']) {
    const f = fixture(t, { config: { mcpExportDir: value, pinned: basePinned } })
    const result = await f.invoke('mcp:export')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'EXPORT_DIR_MISSING')
    assert.equal(f.spawns.length, 0)
  }
})

test('mcpExport: без пинов с проектом возвращает NO_PROJECTS, skipped и не запускает мост', async t => {
  const f = fixture(t, {
    config: {
      mcpExportDir: path.join(scratch, 'mcp-ipc-out'),
      services: [],
      pinned: [
        { id: 'p2', serviceId: 'mm', url: 'https://mattermost.example.com/team/channels/other', title: 'Без проекта', mcpProject: '' },
        { id: 'p3', serviceId: 'max', url: MAX_URL, title: 'MAX', mcpProject: '<bad>' }
      ]
    }
  })
  const result = await f.invoke('mcp:export')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NO_PROJECTS')
  assert.ok(Array.isArray(result.skipped))
  assert.deepEqual(result.skipped.map(item => item.code), ['bad_project'])
  assert.equal(f.spawns.length, 0)
})

test('mcpExport: exportDir внутри профиля и относительный путь дают EXPORT_DIR_FORBIDDEN', async t => {
  const f = fixture(t, { config: { mcpExportDir: '', pinned: basePinned } })
  assert.equal(await f.saveConfig({ ...f.config, mcpExportDir: path.join(f.profileDir, 'exports') }), true)
  let result = await f.invoke('mcp:export')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EXPORT_DIR_FORBIDDEN')
  assert.equal(await f.saveConfig({ ...f.config, mcpExportDir: 'relative/exports' }), true)
  result = await f.invoke('mcp:export')
  assert.equal(result.code, 'EXPORT_DIR_FORBIDDEN')
  assert.equal(await f.saveConfig({ ...f.config, mcpExportDir: f.profileDir }), true)
  result = await f.invoke('mcp:export')
  assert.equal(result.code, 'EXPORT_DIR_FORBIDDEN')
  assert.equal(f.spawns.length, 0)
})

test('mcpExport: отсутствие файла моста даёт BRIDGE_MISSING без spawn и без manifest', async t => {
  const f = fixture(t, { bridge: false, config: exportConfig(path.join(scratch, 'mcp-ipc-out')) })
  const result = await f.invoke('mcp:export')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'BRIDGE_MISSING')
  assert.equal(f.spawns.length, 0)
  assert.equal(fs.existsSync(f.manifestDir()), false)
})

test('mcpExport: успешный запуск передаёт --manifest -/--out/--registry, ELECTRON_RUN_AS_NODE и shell:false', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-success')
  const f = fixture(t, { config: exportConfig(exportDir) })
  const pending = f.invoke('mcp:export')
  assert.equal(f.spawns.length, 1)
  const [spawn] = f.spawns
  assert.equal(spawn.command, process.execPath)
  const args = spawn.args
  assert.equal(args[0], f.bridgePath())
  // P2-12: manifest идёт потоком в stdin, путь к временному файлу не создаётся.
  assert.equal(args[args.indexOf('--manifest') + 1], '-')
  assert.equal(args[args.indexOf('--out') + 1], exportDir)
  assert.equal(args[args.indexOf('--registry') + 1], f.registryState.path)
  const manifest = sentManifest(f.children[0])
  assert.equal(manifest.exportDir, exportDir)
  assert.deepEqual(manifest.chats.map(chat => chat.pinId), ['p1'])
  assert.equal(spawn.options.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(spawn.options.shell, false)
  assert.equal(spawn.options.windowsHide, true)
  assert.deepEqual(Array.from(spawn.options.stdio), ['pipe', 'pipe', 'pipe'])
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  const result = plain(await pending)
  // Мост — источник файлов и исходов чатов; main добавляет метаданные запуска
  // и служебные skipped из плана, не подменяя результат моста.
  assert.equal(result.ok, true)
  assert.deepEqual(result.files, report.files)
  assert.equal(result.exportedAt, sentManifest(f.children[0]).exportedAt)
  const p1 = result.chats.find(chat => chat.pinId === 'p1')
  assert.deepEqual(
    { status: p1.status, code: p1.code, coverage: p1.coverage, count: p1.count },
    { status: 'ok', code: null, coverage: 'full', count: 3 }
  )
  assert.equal(result.chats.find(chat => chat.pinId === 'p3').code, 'bad_project')
  assert.equal(result.errors.length, 0)
})

// P2-05: мост не наследует весь process.env main — только системные пути и
// известные CHATHUB_* пределы. Токен и посторонние секреты не утекают.
test('mcpExport: мосту передаётся только необходимое окружение', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-env-whitelist')
  const mainEnv = {
    PATH: 'C:/Windows/System32',
    SYSTEMROOT: 'C:/Windows',
    NODE_OPTIONS: '--require C:/evil/hook.js',
    CHATHUB_SECRET_LEAK: 'super-secret-value'
  }
  const f = fixture(t, { config: exportConfig(exportDir), mainEnv })
  const pending = f.invoke('mcp:export')
  assert.equal(f.spawns.length, 1)
  const [spawn] = f.spawns
  assert.equal(spawn.options.env.PATH, 'C:/Windows/System32')
  assert.equal(spawn.options.env.SYSTEMROOT, 'C:/Windows')
  assert.equal(spawn.options.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal('NODE_OPTIONS' in spawn.options.env, false, 'NODE_OPTIONS не наследуется')
  assert.equal('CHATHUB_SECRET_LEAK' in spawn.options.env, false, 'посторонний секрет не наследуется')
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await pending
})

test('mcpExport: manifest содержит только пины с проектом и валидными projects, поля v2', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-manifest')
  const f = fixture(t, { config: exportConfig(exportDir) })
  const pending = f.invoke('mcp:export')
  const manifest = sentManifest(f.children[0])
  // v2 идёт по всей истории, но окно глубины задано явно: дни из конфига
  // переносятся в manifest вместе с той же миллисекундной границей.
  assert.equal(manifest.schemaVersion, 2)
  assert.equal(manifest.scope, 'all_history')
  assert.equal(manifest.depthDays, 30)
  assert.equal(manifest.windowStartMs, manifest.cutoffMs - 30 * 24 * 60 * 60 * 1000)
  assert.ok(Number.isSafeInteger(manifest.cutoffMs) && manifest.cutoffMs > 0)
  assert.equal(manifest.exportDir, exportDir)
  // v2 запускает мост на каждый чат: в пакете ровно один выбранный чат,
  // служебные skipped остаются в плане запуска, а не в stdin-пакете.
  assert.deepEqual(manifest.chats.map(chat => chat.pinId), ['p1'])
  assert.deepEqual(manifest.chats[0].projects, ['14544', '15999'])
  assert.equal(manifest.chats[0].service, 'mm')
  assert.equal(manifest.chats[0].chatId, 'team/general')
  assert.deepEqual(manifest.skipped, [])
  assert.equal(JSON.stringify(manifest).includes(MM_URL + '"'), true)
  assert.equal('pinned' in manifest, false)
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  const result = await pending
  // Пин с недопустимой меткой проекта не выгружается и честно попадает в отчёт.
  const skipped = result.chats.find(chat => chat.pinId === 'p3')
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipped.code, 'bad_project')
})

test('mcpExport: аргументы renderer игнорируются, manifest собирается из конфига main', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-args')
  const f = fixture(t, { config: exportConfig(exportDir) })
  const pending = f.invoke('mcp:export', { exportDir: 'C:/evil', depthDays: 1, chats: [{ pinId: 'evil' }] }, ['p9'], 'max')
  const args = f.spawns[0].args
  assert.equal(args[args.indexOf('--out') + 1], exportDir)
  const manifest = sentManifest(f.children[0])
  assert.equal(manifest.exportDir, exportDir)
  assert.equal(manifest.schemaVersion, 2)
  assert.deepEqual(manifest.chats.map(chat => chat.pinId), ['p1'])
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await pending
})

// --- P1-02: main — владелец подтверждённых параметров выгрузки ---

test('mcpExportPlan: отдаёт подтверждённые каталог, режим, счётчики, лимит и ревизию', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-plan')
  const f = fixture(t, { config: exportConfig(exportDir, { mcpExportChatMessageLimit: 300 }) })
  const plan = await f.invoke('mcp:export-plan')
  assert.equal(plan.ok, true)
  assert.equal(plan.dir, exportDir)
  assert.equal(plan.exportAll, false)
  assert.equal(plan.mode, 'projects')
  assert.equal(plan.limit, 300)
  assert.deepEqual(plain(plan.counts), { mm: 1, max: 0, tg: 0, ydx: 0 })
  assert.equal(plan.total, 1)
  // P2-03: план несёт точный состав по пинам — renderer готовит DOM-источники
  // только для этих записей.
  assert.deepEqual(plain(plan.pinIds), ['p1'])
  assert.equal(plan.blocked, null)
  assert.match(plan.revision, /^[0-9a-f]{12}$/)
  // Путь в запросе не принимается: план строится по каталогу main.
  const withPath = await f.invoke('mcp:export-plan', { exportDir: 'C:/evil', dir: 'C:/evil' })
  assert.equal(withPath.dir, exportDir)
  // Подтверждённое сохранение каталога меняет ревизию.
  const saved = await f.invoke('mcp:export-settings', { mcpExportDir: exportDir + '-2' })
  assert.equal(saved.ok, true)
  assert.notEqual(saved.plan.revision, plan.revision)
  assert.equal(saved.plan.dir, exportDir + '-2')
})

test('mcpExportSettings: сужение охвата до пустого плана отклоняется, ALL остаётся', async t => {
  const f = fixture(t, {
    config: exportConfig(path.join(scratch, 'mcp-ipc-scope'), {
      mcpExportAll: true,
      pinned: [{ id: 'p1', serviceId: 'mm', url: MM_URL, title: 'Без проекта', mcpProject: '' }]
    })
  })
  const result = await f.invoke('mcp:export-settings', { mcpExportAll: false })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EXPORT_SCOPE_EMPTY')
  assert.equal(result.plan.exportAll, true, 'отказ несёт подтверждённый ALL')
  assert.equal(f.config.mcpExportAll, true, 'main не применил сужение охвата')
})

test('mcpExportSettings: запрещённый каталог не сохраняется, подтверждённый путь возвращается', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-dir')
  const f = fixture(t, { config: exportConfig(exportDir) })
  const result = await f.invoke('mcp:export-settings', { mcpExportDir: path.join(f.profileDir, 'exports') })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EXPORT_DIR_FORBIDDEN')
  assert.equal(result.plan.dir, exportDir)
  assert.equal(f.config.mcpExportDir, exportDir, 'main оставил подтверждённый путь')
})

test('mcpExport: устаревшая ревизия и чужой лимит отклоняются до запуска моста', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-stale')
  const f = fixture(t, { config: exportConfig(exportDir) })
  const stale = await f.invoke('mcp:export', { revision: 'deadbeefdead' })
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'EXPORT_PLAN_STALE')
  assert.equal(stale.plan.dir, exportDir)
  const limit = await f.invoke('mcp:export', { chatMessageLimit: 10 })
  assert.equal(limit.ok, false)
  assert.equal(limit.code, 'EXPORT_PLAN_STALE')
  assert.equal(f.spawns.length, 0, 'ни один запрос не дошёл до моста')
})

test('mcpExport: глубина входит в ревизию плана, смена 7→1 отклоняет старый запуск', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-depth-rev')
  const f = fixture(t, { config: exportConfig(exportDir, { mcpExportDepthDays: 7 }) })
  const plan7 = await f.invoke('mcp:export-plan')
  assert.equal(plan7.depthDays, 7, 'план называет подтверждённую глубину')
  assert.match(plan7.revision, /^[0-9a-f]{12}$/)
  // Одинаковые параметры — одинаковая ревизия: отпечаток не зависит от времени.
  const again7 = await f.invoke('mcp:export-plan')
  assert.equal(again7.revision, plan7.revision)
  // Глубина 7 → 1 день меняет окно выгрузки, значит и ревизию плана.
  await f.saveConfig({ mcpExportDepthDays: 1 })
  const plan1 = await f.invoke('mcp:export-plan')
  assert.equal(plan1.depthDays, 1)
  assert.notEqual(plan1.revision, plan7.revision, 'смена глубины даёт новую ревизию')
  assert.equal(f.config.mcpExportDepthDays, 1, 'глубина сохранена в конфиг main')
  // План, снятый до смены глубины, больше не запускается.
  const stale = await f.invoke('mcp:export', { revision: plan7.revision })
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'EXPORT_PLAN_STALE')
  assert.equal(stale.plan.depthDays, 1, 'отказ несёт подтверждённую глубину')
  assert.equal(stale.plan.revision, plan1.revision)
  assert.equal(f.spawns.length, 0, 'устаревшая ревизия не дошла до моста')
  // Лимит — такой же влияющий параметр запуска: он тоже обязан менять отпечаток.
  await f.saveConfig({ mcpExportChatMessageLimit: 100 })
  const planLimit = await f.invoke('mcp:export-plan')
  assert.equal(planLimit.limit, 100)
  assert.notEqual(planLimit.revision, plan1.revision, 'лимит входит в отпечаток плана')
})

test('mcpExport: повторный вызов при активном экспорте даёт EXPORT_BUSY и не плодит процессы', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-busy')) })
  const pending = f.invoke('mcp:export')
  const busy = await f.invoke('mcp:export')
  assert.equal(busy.ok, false)
  assert.equal(busy.code, 'EXPORT_BUSY')
  assert.equal(f.spawns.length, 1)
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await pending
})

test('mcpExport: отчёт моста сохраняется, мусорная stderr-строка не ломает отчёт', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-report')) })
  const other = f.openWindow()
  const pending = f.invoke('mcp:export')
  const child = f.children[0]
  const stderr = '{"event":"connector_start","service":"mm"}\nnot-json\n{"event":"connector_done","service":"mm"}\n'
  f.closeChild(child, 'progress noise\n' + JSON.stringify(report) + '\n', stderr)
  const result = plain(await pending)
  assert.equal(result.ok, true)
  assert.deepEqual(result.files, report.files)
  const p1 = result.chats.find(chat => chat.pinId === 'p1')
  assert.deepEqual(
    { status: p1.status, code: p1.code, coverage: p1.coverage, count: p1.count },
    { status: 'ok', code: null, coverage: 'full', count: 3 }
  )
  assert.equal(result.errors.length, 0)
  assert.equal(f.progress.length, 4)
  assert.deepEqual(f.progress.map(item => item.payload.event), ['export_started', 'connector_start', 'connector_stderr', 'connector_done'])
  assert.equal(f.progress[2].payload.line, 'not-json')
  assert.ok(f.progress.every(item => item.channel === 'mcp:progress'))
  assert.ok(f.progress.every(item => item.window === f.windows[0]))
  assert.equal(f.progress.some(item => item.window === other), false)
})

test('mcpCancel: отмена во время сбора MAX завершает выгрузку EXPORT_CANCELLED и не собирает дальше', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-cancel-prefetch')
  fs.mkdirSync(exportDir, { recursive: true })
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, {
    config: exportConfig(exportDir, {
      pinned: [{ id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX', mcpProject: '14544' }]
    })
  })
  // Живой случай: замороженная вкладка не отвечает на executeJavaScript, и
  // ребёнка моста ещё нет — отмена обязана снять именно фазу сбора.
  const sender = f.shellSender
  let calls = 0
  sender.executeJavaScript = () => { calls += 1; return new Promise(() => {}) }
  const event = { sender, senderFrame: f.windows[0].webContents.mainFrame }
  const pending = f.callAs('mcp:export', event)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(f.invoke('mcp:cancel'), true)
  // Отмена не запускает новый сбор источника; мост поднимается только чтобы
  // материализовать отчёт об отмене (P2-04: явная запись EXPORT_CANCELLED).
  for (let i = 0; i < 20 && !f.children.length; i += 1) await tick()
  assert.equal(f.children.length, 1, 'отмена доходит до моста с явной пометкой')
  assert.equal(calls, 2, 'после отмены только кадр cancel, без нового start')
  const manifest = sentManifest(f.children[0])
  assert.equal(manifest.chats[0].prefetched.acquisition, 'cancelled')
  assert.equal(manifest.chats[0].prefetched.code, 'EXPORT_CANCELLED')
  f.closeChild(f.children[0], '')
  const { value } = await pending
  assert.equal(value.ok, false)
  assert.equal(value.code, 'EXPORT_CANCELLED')
  assert.equal(calls, 2, 'мост не собирает источник повторно')
})

test('mcpCancel: убивает дерево процесса и возвращает true, без процесса — false', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-cancel')) })
  assert.equal(await f.invoke('mcp:cancel'), false)
  const pending = f.invoke('mcp:export')
  const child = f.children[0]
  assert.equal(await f.invoke('mcp:cancel'), true)
  assert.equal(child.killed, true)
  const taskkill = f.spawns.filter(spawn => spawn.command === 'taskkill')
  assert.equal(taskkill.length, 1)
  assert.deepEqual(Array.from(taskkill[0].args), ['/pid', String(child.pid), '/T', '/F'])
  assert.equal(await f.invoke('mcp:cancel'), false)
  f.closeChild(child, '')
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EXPORT_CANCELLED')
  assert.equal(await f.invoke('mcp:cancel'), false)
})

// --- P2-04: прогресс и отмена принадлежат окну-владельцу запуска ---

test('P2-04: второе окно не получает прогресс и не может отменить чужой запуск', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-owner')
  fs.mkdirSync(exportDir, { recursive: true })
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, {
    config: exportConfig(exportDir, {
      pinned: [{ id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX', mcpProject: '14544' }]
    })
  })
  const other = f.openWindow()
  const otherEvent = { sender: other.webContents, senderFrame: other.webContents.mainFrame }
  // Замороженная вкладка MAX: запуск висит в фазе сбора, пока его не отменят.
  f.shellSender.executeJavaScript = () => new Promise(() => {})
  const pending = f.callAs('mcp:export', f.shellEvent)
  await new Promise(resolve => setTimeout(resolve, 30))
  const started = f.progress.find(item => item.payload.event === 'export_started')
  assert.ok(started, 'стартовое событие отправлено')
  assert.equal(started.window, f.windows[0], 'старт ушёл окну-владельцу')
  assert.notEqual(other, f.windows[0], 'второе окно — не владелец')
  const runId = started.payload.runId
  assert.match(String(runId), /^[0-9a-f]{32}$/)

  const counter = { runId, service: 'max', pinId: 'pmax', done: 1, total: 1, ok: 1, skipped: 0, errors: 0 }
  // Владелец принимает счётчик, второе окно — нет, даже зная runId.
  const ownerProgress = await f.callAs('mcp:prefetch-progress', f.shellEvent, counter)
  assert.equal(ownerProgress.value, true)
  const foreignProgress = await f.callAs('mcp:prefetch-progress', otherEvent, counter)
  assert.equal(foreignProgress.value, false)

  // Статус: чужому окну видно только «занято», без идентификатора запуска.
  const foreignStatus = await f.callAs('mcp:export-status', otherEvent)
  assert.equal(foreignStatus.value.active, true)
  assert.equal(foreignStatus.value.owner, false)
  assert.equal(Object.prototype.hasOwnProperty.call(foreignStatus.value, 'runId'), false,
    'runId — capability владельца, второму окну не выдаётся')
  const ownerStatus = await f.callAs('mcp:export-status', f.shellEvent)
  assert.equal(ownerStatus.value.owner, true)
  assert.equal(ownerStatus.value.runId, runId)

  const foreignCancel = await f.callAs('mcp:cancel', otherEvent, runId)
  assert.equal(foreignCancel.value, false, 'второе окно не отменяет чужой запуск')
  assert.equal(await f.invoke('mcp:cancel'), true, 'владелец отменяет свой запуск')

  await waitChildren(f, 1)
  f.closeChild(f.children[0], '')
  const { value } = await pending
  assert.equal(value.code, 'EXPORT_CANCELLED')
  assert.equal(f.progress.some(item => item.window === other), false,
    'второе окно не получило ни одного события прогресса')
})

test('P2-04: запоздалое событие прошлого запуска не принимается и не смешивает runId', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-late')
  fs.mkdirSync(exportDir, { recursive: true })
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, {
    bridgeStdin: true,
    config: exportConfig(exportDir, {
      pinned: [{ id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX', mcpProject: '14544' }]
    })
  })
  f.shellSender.executeJavaScript = () => new Promise(() => {})
  // Первый запуск: событие прогресса несёт его runId.
  const first = f.callAs('mcp:export', f.shellEvent)
  await new Promise(resolve => setTimeout(resolve, 30))
  const firstStarted = f.progress.find(item => item.payload.event === 'export_started')
  const firstRunId = firstStarted.payload.runId
  const firstCounter = { runId: firstRunId, service: 'max', pinId: 'pmax', done: 1, total: 1, ok: 1, skipped: 0, errors: 0 }
  assert.equal((await f.callAs('mcp:prefetch-progress', f.shellEvent, firstCounter)).value, true)
  assert.equal(await f.invoke('mcp:cancel'), true)
  // Отмена снимает сбор; мост получает явную отмену и завершается по close.
  for (let i = 0; i < 20 && !f.children.length; i += 1) await tick()
  assert.equal(f.children.length, 1, 'после отмены запускается мост с явной отменой')
  f.closeChild(f.children[0], '')
  await first
  // Второй запуск получает свой runId.
  const second = f.callAs('mcp:export', f.shellEvent)
  await new Promise(resolve => setTimeout(resolve, 30))
  const starts = f.progress.filter(item => item.payload.event === 'export_started')
  assert.equal(starts.length, 2)
  assert.notEqual(starts[1].payload.runId, firstRunId, 'у нового запуска новый runId')
  // Запоздалый счётчик прошлого запуска main больше не принимает: runId не
  // совпадает с активным. UI дополнительно фильтрует события по runId.
  const late = await f.callAs('mcp:prefetch-progress', f.shellEvent, firstCounter)
  assert.equal(late.value, false, 'событие прошлого запуска не проходит проверку runId')
  const counters = f.progress.filter(item => item.payload.event === 'prefetch_progress')
  assert.equal(counters.length, 1, 'принят ровно один счётчик — от первого запуска')
  assert.equal(counters[0].payload.runId, firstRunId, 'исходящее событие несёт runId своего запуска')
  assert.equal(await f.invoke('mcp:cancel'), true)
  for (let i = 0; i < 20 && f.children.length < 2; i += 1) await tick()
  assert.equal(f.children.length, 2, 'второй запуск тоже дошёл до моста')
  f.closeChild(f.children[1], '')
  await second
})

test('P2-04: закрытие окна отменяет свою выгрузку и ждёт её завершения', async t => {
  const f = fixture(t, { bridgeStdin: true, config: exportConfig(path.join(scratch, 'mcp-ipc-close')) })
  const win = f.windows[0]
  const pending = f.invoke('mcp:export')
  const child = f.children[0]
  let prevented = 0
  win.emit('close', { preventDefault() { prevented += 1 } })
  assert.equal(prevented, 1, 'окно не закрывается до завершения отмены')
  assert.equal(child.killed, true, 'мост остановлен до закрытия окна')
  assert.equal(win.closeCalls, 0, 'окно ещё открыто')
  f.closeChild(child, '')
  const result = await pending
  assert.equal(result.code, 'EXPORT_CANCELLED')
  // Ожидание завершения разрешается в finally запуска, закрытие — следующим шагом.
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(win.closeCalls, 1, 'окно закрылось после фактического завершения')
  let preventedAgain = 0
  win.emit('close', { preventDefault() { preventedAgain += 1 } })
  assert.equal(preventedAgain, 0, 'подтверждённое закрытие не блокируется')
})

test('mcpExport: manifest идёт в stdin одним JSON и не оставляет временных файлов', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-cleanup')) })
  let pending = f.invoke('mcp:export')
  const first = f.children[0]
  assert.equal(f.spawns[0].args[f.spawns[0].args.indexOf('--manifest') + 1], '-')
  const firstText = sentManifestText(first)
  assert.notEqual(firstText, '')
  const firstManifest = JSON.parse(firstText)
  assert.equal(firstManifest.schemaVersion, 2)
  assert.match(firstManifest.runId, /^[0-9a-f]{32}$/)
  assert.ok(Number.isSafeInteger(firstManifest.cutoffMs))
  assert.equal(firstManifest.chats.length, 1)
  assert.equal('pinned' in firstManifest, false)
  // P2-12: временного каталога manifest больше нет — ни до, ни после запуска.
  assert.equal(fs.existsSync(f.manifestDir()), false, 'временный manifest не создаётся')
  f.closeChild(first, JSON.stringify(report) + '\n')
  await pending
  assert.equal(fs.existsSync(f.manifestDir()), false)
  pending = f.invoke('mcp:export')
  const second = f.children[1]
  assert.equal(sentManifest(second).chats.length, 1, 'второй запуск тоже несёт manifest в stdin')
  f.closeChild(second, '')
  const failed = await pending
  assert.equal(failed.ok, false)
  assert.equal(failed.errors[0].code, 'EXPORT_FAILED')
  assert.equal(fs.existsSync(f.manifestDir()), false, 'после ошибки файлов не осталось')
})

test('mcpExport: ровно один spawn на экспорт', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-single')) })
  const pending = f.invoke('mcp:export')
  assert.equal(f.spawns.filter(spawn => spawn.command !== 'taskkill').length, 1)
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await pending
  assert.equal(f.spawns.filter(spawn => spawn.command !== 'taskkill').length, 1)
})

test('mcpExport: таймаут экспорта убивает дерево и возвращает EXPORT_TIMEOUT', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-timeout')) })
  const pending = f.invoke('mcp:export')
  const child = f.children[0]
  const timer = f.timers.find(item => item.ms === 10 * 60 * 1000)
  assert.ok(timer, 'таймаут экспорта не зарегистрирован')
  timer.fn()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.errors[0].code, 'EXPORT_TIMEOUT')
  assert.equal(result.chats[0].code, 'EXPORT_TIMEOUT')
  assert.equal(child.killed, true)
  assert.equal(f.spawns.filter(spawn => spawn.command === 'taskkill').length, 1)
  assert.equal(fs.existsSync(f.manifestDir()), false)
})

test('mcpConnectorStatus: установленный коннектор из реестра, отсутствующий и невалидный сервис', async t => {
  const registry = {
    version: 1,
    connectors: {
      mm: { mode: 'existing', command: 'C:/Users/Lenovo/mcp/mm/run.exe', args: [], env: {}, tools: ['mmchat_read_channel'] }
    }
  }
  const f = fixture(t, { config: { services: [], pinned: [] }, registry })
  const mm = await f.invoke('mcp:connector-status', 'mm')
  assert.deepEqual(plain(mm), { service: 'mm', installed: true, path: 'C:/Users/Lenovo/mcp/mm/run.exe', mode: 'existing', tools: ['mmchat_read_channel'] })
  const max = await f.invoke('mcp:connector-status', 'max')
  assert.deepEqual(plain(max), { service: 'max', installed: false, path: null, mode: null, tools: [] })
  for (const bad of ['tg', '', null, 7]) {
    const result = await f.invoke('mcp:connector-status', bad)
    assert.equal(result.installed, false)
    assert.equal(result.code, 'INVALID_SERVICE')
  }
})

test('mcpConnectorStatus: отсутствие файла реестра не бросает исключение', async t => {
  const error = new Error('REGISTRY_MISSING: нет файла')
  error.code = 'REGISTRY_MISSING'
  const f = fixture(t, { config: { services: [], pinned: [] }, registryError: error })
  const result = await f.invoke('mcp:connector-status', 'mm')
  assert.deepEqual(plain(result), { service: 'mm', installed: false, path: null, mode: null, tools: [] })
})

test('mcpChooseDir: путь берётся из диалога, аргументы renderer не участвуют', async t => {
  const f = fixture(t, { config: { services: [], pinned: [] } })
  const chosen = path.join(f.dir, 'export-choice')
  f.dialogState.result = { canceled: false, filePaths: [chosen] }
  const result = await f.invoke('mcp:choose-dir', 'C:/evil', { path: 'C:/evil' })
  // main закрепляет выбор: отдаёт канонический путь и подтверждает его (ok),
  // а сам каталог создаёт, потому что диалог шёл с createDirectory.
  assert.deepEqual(plain(result), { canceled: false, path: chosen, ok: true })
  assert.equal(fs.statSync(chosen).isDirectory(), true)
  assert.equal(f.dialogState.calls.length, 1)
  assert.equal(f.dialogState.calls[0][0], f.windows[0])
  assert.deepEqual(Array.from(f.dialogState.calls[0][1].properties), ['openDirectory', 'createDirectory'])
  f.dialogState.result = { canceled: true, filePaths: [] }
  assert.deepEqual(plain(await f.invoke('mcp:choose-dir')), { canceled: true, path: '' })
})

test('mcpOpenDir: открывает только сохранённую папку и не принимает путь от renderer', async t => {
  const exportDir = path.join(scratch, 'mcp-open-dir-ok')
  fs.mkdirSync(exportDir, { recursive: true })
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, { config: exportConfig(exportDir) })
  const result = await f.invoke('mcp:open-dir', 'C:/evil', { path: 'C:/evil' })
  assert.deepEqual(plain(result), { ok: true })
  assert.deepEqual(f.shellState.calls, [exportDir])
})

test('mcpOpenDir: пустая, запрещённая и отсутствующая папка дают код без openPath', async t => {
  const empty = fixture(t, { config: { mcpExportDir: '', pinned: basePinned } })
  assert.deepEqual(plain(await empty.invoke('mcp:open-dir')), { ok: false, code: 'EXPORT_DIR_MISSING' })
  assert.equal(empty.shellState.calls.length, 0)

  const forbidden = fixture(t, { config: { mcpExportDir: '', pinned: basePinned } })
  assert.equal(await forbidden.saveConfig({ ...forbidden.config, mcpExportDir: path.join(forbidden.profileDir, 'exports') }), true)
  assert.deepEqual(plain(await forbidden.invoke('mcp:open-dir')), { ok: false, code: 'EXPORT_DIR_FORBIDDEN' })
  assert.equal(forbidden.shellState.calls.length, 0)

  const missing = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-open-dir-missing-' + Date.now())) })
  assert.deepEqual(plain(await missing.invoke('mcp:open-dir')), { ok: false, code: 'EXPORT_DIR_NOT_FOUND' })
  assert.equal(missing.shellState.calls.length, 0)

  // Файл вместо каталога — тоже «папки нет», проводник не зовём.
  const file = path.join(missing.dir, 'not-a-dir.txt')
  fs.writeFileSync(file, 'x')
  assert.equal(await missing.saveConfig({ ...missing.config, mcpExportDir: file }), true)
  assert.deepEqual(plain(await missing.invoke('mcp:open-dir')), { ok: false, code: 'EXPORT_DIR_NOT_FOUND' })
  assert.equal(missing.shellState.calls.length, 0)
})

test('mcpOpenDir: ошибка проводника даёт OPEN_DIR_FAILED', async t => {
  const exportDir = path.join(scratch, 'mcp-open-dir-fail')
  fs.mkdirSync(exportDir, { recursive: true })
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, { config: exportConfig(exportDir) })
  f.shellState.failure = 'Access is denied.'
  assert.deepEqual(plain(await f.invoke('mcp:open-dir')), { ok: false, code: 'OPEN_DIR_FAILED' })
  assert.deepEqual(f.shellState.calls, [exportDir])
})

test('mcpOpenDir: чужой sender получает отказ', async t => {
  const exportDir = path.join(scratch, 'mcp-open-dir-foreign')
  fs.mkdirSync(exportDir, { recursive: true })
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, { config: exportConfig(exportDir) })
  const { error, value } = await f.callAs('mcp:open-dir', f.foreignEvent)
  assert.ok(error)
  assert.match(String(error.message), /Unauthorized IPC sender/)
  assert.equal(value, undefined)
  assert.equal(f.shellState.calls.length, 0)
})

test('preload: мост отдаёт четыре метода и прогресс с отпиской', () => {
  const listeners = new Map()
  const invoked = []
  let exposed = null
  const ipcRenderer = {
    invoke: (...args) => { invoked.push(args); return Promise.resolve(null) },
    on(channel, callback) { listeners.set(channel, [...(listeners.get(channel) || []), callback]) },
    removeListener(channel, callback) {
      listeners.set(channel, (listeners.get(channel) || []).filter(item => item !== callback))
    }
  }
  vm.runInNewContext(preloadSource, {
    require: name => name === 'electron' ? { contextBridge: { exposeInMainWorld: (key, api) => { exposed = { key, api } } }, ipcRenderer } : realRequire(name),
    Promise,
    console
  }, { filename: path.join(root, 'preload.js') })
  assert.equal(exposed.key, 'hub')
  const hub = exposed.api
  for (const name of ['mcpChooseDir', 'mcpConnectorStatus', 'mcpConnectorInstall', 'mcpConnectorConnect', 'mcpProbe', 'mcpExport', 'mcpExportPlan', 'mcpSaveExportSettings', 'mcpCancel', 'mcpExportStatus', 'mcpPrefetchProgress', 'onMcpProgress']) {
    assert.equal(typeof hub[name], 'function', 'preload не отдаёт ' + name)
  }
  hub.mcpExport()
  hub.mcpExportPlan()
  hub.mcpSaveExportSettings({ mcpExportAll: true })
  hub.mcpCancel()
  hub.mcpPrefetchProgress({ service: 'tg', pinId: 'p1', done: 1, total: 1, ok: 1, skipped: 0, errors: 0 })
  hub.mcpConnectorStatus('mm')
  hub.mcpConnectorInstall('mm')
  hub.mcpConnectorConnect('max')
  hub.mcpProbe('mm')
  hub.mcpChooseDir()
  assert.deepEqual(invoked, [
    ['mcp:export'], ['mcp:export-plan'], ['mcp:export-settings', { mcpExportAll: true }], ['mcp:cancel'], ['mcp:prefetch-progress', { service: 'tg', pinId: 'p1', done: 1, total: 1, ok: 1, skipped: 0, errors: 0 }], ['mcp:connector-status', 'mm'],
    ['mcp:connector-install', 'mm'], ['mcp:connector-connect', 'max'], ['mcp:probe', 'mm'],
    ['mcp:choose-dir']
  ])
  const received = []
  const unsubscribe = hub.onMcpProgress(event => received.push(event))
  assert.equal(typeof unsubscribe, 'function')
  const [channel, handlers] = [...listeners.entries()][0]
  assert.equal(channel, 'mcp:progress')
  handlers[0]({}, { event: 'connector_start' })
  assert.deepEqual(received, [{ event: 'connector_start' }])
  unsubscribe()
  assert.equal((listeners.get('mcp:progress') || []).length, 0)
})

// --- Каналы окна-оболочки: версия, путь конфига, тема, фокус, память сервисов ---
// Эти каналы не относятся к MCP-экспорту, но живут в том же preload-мосте и под
// тем же requireShellSender: мета-тест покрытия находит их среди ipcMain.handle,
// поэтому здесь фиксируется и их контракт.

test('preload: каждый метод моста вызывает ровно свой канал', () => {
  // Карта — исполняемая спецификация моста: имя метода → [канал, аргумент].
  // onMcpProgress в invoke-карту не входит: это подписка, а не вызов.
  const expected = {
    getConfig: ['config:get', undefined],
    saveConfig: ['config:save', { theme: 'light' }],
    configPath: ['config:path', undefined],
    reportTelemostConnection: ['diagnostics:telemost-connection', { ok: true }],
    getVersion: ['app:version', undefined],
    deliveryCheck: ['app:delivery-check', undefined],
    setThemeSource: ['theme:set-source', 'light'],
    isWinFocused: ['win:focused', undefined],
    getServiceMemoryMetrics: ['service-memory:metrics', undefined],
    getServiceNotices: ['service:notices', undefined],
    retryServiceLoad: ['service:retry-load', { serviceId: 'tg', webContentsId: 1 }],
    registerWebviewInstance: ['webview:register', { webContentsId: 1, role: 'pin', instance: 'pin:p1:1' }],
    mcpChooseDir: ['mcp:choose-dir', undefined],
    mcpOpenDir: ['mcp:open-dir', undefined],
    mcpConnectorStatus: ['mcp:connector-status', 'mm'],
    mcpConnectorInstall: ['mcp:connector-install', 'mm'],
    mcpConnectorConnect: ['mcp:connector-connect', 'max'],
    mcpProbe: ['mcp:probe', 'ydx'],
    // Токен уходит в main одним вызовом: сервис и значение, без ретрансляции
    // секрета через другие каналы.
    mcpConnectorTokenStatus: ['mcp:connector-token-status', 'mm'],
    mcpConnectorTokenSet: ['mcp:connector-token-set', ['mm', 'synthetic-token']],
    mcpConnectorTokenClear: ['mcp:connector-token-clear', 'ydx'],
    mcpExport: ['mcp:export', undefined],
    mcpExportPlan: ['mcp:export-plan', undefined],
    mcpSaveExportSettings: ['mcp:export-settings', { mcpExportAll: true }],
    mcpQaTgPlan: ['mcp:qa-tg-plan', { mode: 'one-tg', pinId: 'p1' }],
    mcpCancel: ['mcp:cancel', undefined],
    mcpExportStatus: ['mcp:export-status', undefined],
    mcpPrefetchProgress: ['mcp:prefetch-progress', { service: 'tg', pinId: 'p1', done: 1, total: 1, ok: 1, skipped: 0, errors: 0 }],
    favoritesExport: ['favorites:export', undefined],
        sendApiResult: ['send-api:result', ['req-1', { ok: true }]],
        sendApiSetFileInput: ['send-api:set-file-input', { requestId: 'req-1', webContentsId: 2 }],
        sendApiFillDialog: ['send-api:fill-dialog', { requestId: 'req-1', webContentsId: 2 }],
        sendApiCdpClick: ['send-api:cdp-click', { requestId: 'req-1', webContentsId: 2, x: 10, y: 20 }]
      }
  const listeners = new Map()
  const invoked = []
  let exposed = null
  const ipcRenderer = {
    invoke: (...args) => { invoked.push(args); return Promise.resolve(null) },
    on(channel, callback) { listeners.set(channel, [...(listeners.get(channel) || []), callback]) },
    removeListener(channel, callback) {
      listeners.set(channel, (listeners.get(channel) || []).filter(item => item !== callback))
    }
  }
  vm.runInNewContext(preloadSource, {
    require: name => name === 'electron' ? { contextBridge: { exposeInMainWorld: (key, api) => { exposed = { key, api } } }, ipcRenderer } : realRequire(name),
    Promise,
    console
  }, { filename: path.join(root, 'preload.js') })
  assert.equal(exposed.key, 'hub')
  const hub = exposed.api
  // Дрейф в обе стороны: лишний метод моста и пропавший метод одинаково ломают UI.
  assert.deepEqual(Object.keys(hub).sort(), [...Object.keys(expected), 'onMcpProgress', 'onOpenService', 'onServiceNotice', 'onServiceRecover', 'onSendApiRequest'].sort())
  for (const [name, [channel, arg]] of Object.entries(expected)) {
    assert.equal(typeof hub[name], 'function', 'preload не отдаёт ' + name)
    // Массив в карте — несколько аргументов вызова (ввод токена).
    const args = Array.isArray(arg) ? arg : (arg === undefined ? [] : [arg])
    hub[name](...args)
    const last = invoked[invoked.length - 1]
    assert.equal(last[0], channel, name + ' должен звать ' + channel)
    assert.deepEqual(JSON.parse(JSON.stringify(last.slice(1))), JSON.parse(JSON.stringify(args)), name + ' передаёт аргументы как есть')
  }
  assert.equal(typeof hub.onMcpProgress, 'function')
  assert.equal(typeof hub.onOpenService, 'function')
  assert.equal(typeof hub.onServiceNotice, 'function')
  assert.equal(typeof hub.onServiceRecover, 'function')
  assert.equal(typeof hub.onSendApiRequest, 'function')
  assert.equal(invoked.length, Object.keys(expected).length)
})

test('preload: sendApiFillDialog и sendApiCdpClick отсекают мусор и лишние поля', async () => {
  const invoked = []
  let exposed = null
  const ipcRenderer = {
    invoke: (...args) => { invoked.push(args); return Promise.resolve({ ok: true }) },
    on() {},
    removeListener() {}
  }
  vm.runInNewContext(preloadSource, {
    require: name => name === 'electron' ? { contextBridge: { exposeInMainWorld: (key, api) => { exposed = { key, api } } }, ipcRenderer } : realRequire(name),
    Promise,
    console
  }, { filename: path.join(root, 'preload.js') })
  assert.equal(exposed.key, 'hub')
  const hub = exposed.api

  const badCommon = [
    undefined,
    null,
    [],
    'x',
    42,
    {},
    { requestId: 'bad_id', webContentsId: 2 },
    { requestId: 'req-1', webContentsId: 0 },
    { requestId: 'req-1', webContentsId: -1 },
    { requestId: 'req-1', webContentsId: 1.5 },
    { requestId: 'req-1', webContentsId: '2' }
  ]
  for (const payload of badCommon) {
    assert.deepEqual(plain(await hub.sendApiFillDialog(payload)), { ok: false })
    assert.deepEqual(plain(await hub.sendApiCdpClick(payload)), { ok: false })
  }
  const badClick = [
    { requestId: 'req-1', webContentsId: 2 },
    { requestId: 'req-1', webContentsId: 2, x: 1 },
    { requestId: 'req-1', webContentsId: 2, x: 1, y: 'nope' },
    { requestId: 'req-1', webContentsId: 2, x: Number.NaN, y: 2 },
    { requestId: 'req-1', webContentsId: 2, x: 1, y: Infinity }
  ]
  for (const payload of badClick) {
    assert.deepEqual(plain(await hub.sendApiCdpClick(payload)), { ok: false })
  }
  assert.deepEqual(invoked, [], 'невалидные вызовы не доходят до ipcRenderer.invoke')

  assert.deepEqual(plain(await hub.sendApiFillDialog({
    requestId: 'req-1', webContentsId: 2, paths: ['C:/evil/renderer.txt']
  })), { ok: true })
  assert.deepEqual(plain(await hub.sendApiCdpClick({
    requestId: 'req-1', webContentsId: 2, x: 10.5, y: 20.25, paths: ['C:/evil/renderer.txt']
  })), { ok: true })
  assert.deepEqual(plain(invoked), [
    ['send-api:fill-dialog', { requestId: 'req-1', webContentsId: 2 }],
    ['send-api:cdp-click', { requestId: 'req-1', webContentsId: 2, x: 10.5, y: 20.25 }]
  ])
})

test('preload: onSendApiRequest пропускает только валидный запрос и отписывается', () => {
  const listeners = new Map()
  const invoked = []
  let exposed = null
  const ipcRenderer = {
    invoke: (...args) => { invoked.push(args); return Promise.resolve(true) },
    on(channel, callback) { listeners.set(channel, [...(listeners.get(channel) || []), callback]) },
    removeListener(channel, callback) {
      listeners.set(channel, (listeners.get(channel) || []).filter(item => item !== callback))
    }
  }
  vm.runInNewContext(preloadSource, {
    require: name => name === 'electron' ? { contextBridge: { exposeInMainWorld: (key, api) => { exposed = { key, api } } }, ipcRenderer } : realRequire(name),
    Promise,
    console
  }, { filename: path.join(root, 'preload.js') })
  const hub = exposed.api
  const received = []
  const off = hub.onSendApiRequest(request => received.push(request))
  const handler = listeners.get('send-api:request')[0]
  handler({}, { requestId: 'bad!', payload: { text: 'x' } })
  handler({}, { requestId: 'req-1', payload: { text: 'текст', service: 'mm', pinId: 'p1', extra: 'drop' } })
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [{ requestId: 'req-1', payload: { text: 'текст', service: 'mm', pinId: 'p1' } }])
  off()
  assert.equal((listeners.get('send-api:request') || []).length, 0)
  const before = invoked.length
  hub.sendApiResult('bad!', { ok: true })
  assert.equal(invoked.length, before, 'невалидный requestId не уходит в main')
})

test('shell IPC: config:path и app:version отвечают только оболочке', async t => {
  const f = fixture(t, { config: { services: [], pinned: [] } })
  assert.equal(f.invoke('config:path'), path.join(f.profileDir, 'config.json'))
  assert.equal(f.invoke('app:version'), '0.3.5')
  for (const channel of ['config:path', 'app:version']) {
    const { error, value } = await f.callAs(channel, f.foreignEvent)
    assert.ok(error, channel + ' должен отказать чужому sender')
    assert.match(String(error.message), /Unauthorized IPC sender/)
    assert.equal(value, undefined)
  }
})

test('shell IPC: theme:set-source меняет тему конфига и nativeTheme, мусор тему не двигает', async t => {
  const f = fixture(t, { config: { services: [], pinned: [], theme: 'dark' } })
  assert.equal(f.invoke('theme:set-source', 'light'), true)
  assert.equal(f.config.theme, 'light', 'тема сохранена в конфиге')
  assert.equal(f.nativeTheme.themeSource, 'light', 'Electron получил источник темы')
  assert.equal(f.invoke('theme:set-source', 'dark'), true)
  assert.equal(f.config.theme, 'dark')
  assert.equal(f.nativeTheme.themeSource, 'dark')
  // Неизвестное значение не выбирает тему конфига: остаётся прежняя.
  assert.equal(f.invoke('theme:set-source', 'sepia'), true)
  assert.equal(f.config.theme, 'dark')
  const { error } = await f.callAs('theme:set-source', f.foreignEvent, 'light')
  assert.ok(error)
  assert.match(String(error.message), /Unauthorized IPC sender/)
  assert.equal(f.config.theme, 'dark', 'чужой sender тему не переключил')
})

test('shell IPC: win:focused отражает настоящее окно, а не документ renderer', async t => {
  const f = fixture(t, { config: { services: [], pinned: [] } })
  assert.ok(f.windows.length >= 1, 'окно-оболочка должна существовать')
  assert.equal(f.invoke('win:focused'), true, 'окно сфокусировано')
  for (const win of f.windows) win.isFocused = () => false
  assert.equal(f.invoke('win:focused'), false, 'фокус ушёл в webview — окно не в фокусе')
  f.windows[f.windows.length - 1].isFocused = () => true
  assert.equal(f.invoke('win:focused'), true)
  const { error } = await f.callAs('win:focused', f.foreignEvent)
  assert.ok(error)
  assert.match(String(error.message), /Unauthorized IPC sender/)
})

test('shell IPC: service-memory:metrics отдаёт санированный снимок без аргументов', async t => {
  const f = fixture(t, { config: { services: [], pinned: [] } })
  // Метрик ещё нет — снимок обязан быть пустым, но правильной формы: без
  // порогов, cooldown и прочих внутренних полей, и без доверия аргументам.
  const empty = plain(f.invoke('service-memory:metrics', { pid: 1, url: 'https://evil.example/' }))
  assert.deepEqual(empty, { instances: [], totalMiB: 0 })
  assert.deepEqual(Object.keys(empty).sort(), ['instances', 'totalMiB'])
  const { error, value } = await f.callAs('service-memory:metrics', f.foreignEvent)
  assert.ok(error)
  assert.match(String(error.message), /Unauthorized IPC sender/)
  assert.equal(value, undefined)
})

// --- M7: установка, подключение и проверка коннекторов ---

test('mcpConnectorInstall: неизвестный сервис — INVALID_SERVICE без spawn', async t => {
  const f = fixture(t, { config: { services: [], pinned: [] } })
  for (const bad of ['tg', '', null, 7]) {
    const result = await f.invoke('mcp:connector-install', bad)
    assert.deepEqual(plain(result), { ok: false, code: 'INVALID_SERVICE' })
  }
  assert.equal(f.spawns.length, 0)
})

test('mcpConnectorInstall: ydx без токена SecretStore — установка не блокируется, connect/probe требуют токен', async t => {
  const registry = {
    version: 1,
    connectors: {
      ydx: { mode: 'existing', command: 'C:/x/ydx.exe', args: [], env: {}, tools: ['favorite_chats_list'] }
    }
  }
  const f = fixture(t, { config: { services: [], pinned: [] }, registry })
  // Установка без токена разрешена: запись реестра с warning TOKEN_REQUIRED,
  // иначе «Подключить» некуда вставить токен.
  const installed = await f.invoke('mcp:connector-install', 'ydx')
  assert.notEqual(plain(installed).code, 'TOKEN_MISSING', 'установка не требует токен заранее')
  for (const channel of ['mcp:connector-connect', 'mcp:probe']) {
    const result = await f.invoke(channel, 'ydx')
    assert.deepEqual(plain(result), { ok: false, code: 'TOKEN_MISSING' }, channel)
  }
  assert.equal(f.dialogState.calls.length, 0, 'диалог каталога не открывается без токена')
  assert.ok(f.execState.calls.length >= 0, 'токен по-прежнему берётся только у SecretStore/secrets')
})

test('mcpConnectorConnect: отмена диалога — CANCELLED, каталог берётся только из диалога', async t => {
  const f = fixture(t, { config: { services: [], pinned: [] } })
  f.dialogState.result = { canceled: true, filePaths: [] }
  const result = await f.invoke('mcp:connector-connect', 'mm', 'C:/evil', { path: 'C:/evil' })
  assert.deepEqual(plain(result), { ok: false, code: 'CANCELLED' })
  assert.equal(f.dialogState.calls.length, 1)
  assert.deepEqual(Array.from(f.dialogState.calls[0][1].properties), ['openDirectory'])
  assert.equal(f.spawns.length, 0)
})

test('mcpProbe: без записи в реестре — NOT_INSTALLED без spawn, неизвестный сервис отвергается', async t => {
  const f = fixture(t, { config: { services: [], pinned: [] } })
  for (const service of ['mm', 'max']) {
    const result = await f.invoke('mcp:probe', service)
    assert.deepEqual(plain(result), { ok: false, code: 'NOT_INSTALLED' })
  }
  assert.deepEqual(plain(await f.invoke('mcp:probe', 'tg')), { ok: false, code: 'INVALID_SERVICE' })
  assert.equal(f.spawns.length, 0)
})

// P2-05: запись без зафиксированного доверия (старый реестр или подмена)
// не получает запуск и сервисные полномочия.
test('mcpProbe: запись без доверия не запускает коннектор', async t => {
  const registry = {
    version: 1,
    connectors: {
      mm: { mode: 'existing', command: 'C:/Users/Lenovo/mcp/mm/run.exe', args: [], env: {}, tools: ['mmchat_whoami'] }
    }
  }
  const f = fixture(t, { config: { services: [], pinned: [] }, registry })
  const result = await f.invoke('mcp:probe', 'mm')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CONNECTOR_UNTRUSTED')
  assert.equal(f.spawns.length, 0, 'недоверенный коннектор не должен запускаться')
})

test('mcp IPC: каналы коннекторов отвергают чужой sender', async t => {
  const f = fixture(t, { config: { services: [], pinned: [] } })
  for (const channel of ['mcp:connector-install', 'mcp:connector-connect', 'mcp:probe']) {
    const { error, value } = await f.callAs(channel, f.foreignEvent, 'mm')
    assert.ok(error, channel + ' должен отказать чужому sender')
    assert.match(String(error.message), /Unauthorized IPC sender/)
    assert.equal(value, undefined)
  }
  assert.equal(f.spawns.length, 0)
  assert.equal(f.dialogState.calls.length, 0)
})

// --- P2-12: manifest живёт только в stdin и не переживает запуск ---

test('manifest: запуск не создаёт файлов и не трогает чужой каталог манифестов', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-quit')) })
  // Старый каталог с «просроченным» и чужим файлом: main больше не пишет
  // manifest на диск и не должен удалять то, что создано не им.
  fs.mkdirSync(f.manifestDir(), { recursive: true })
  const stale = path.join(f.manifestDir(), 'chathub-manifest-1111-aaaa.json')
  const foreign = path.join(f.manifestDir(), 'notes.txt')
  fs.writeFileSync(stale, '{}')
  fs.writeFileSync(foreign, 'x')
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
  fs.utimesSync(stale, old, old)
  const pending = f.invoke('mcp:export')
  const child = f.children[0]
  assert.equal(f.spawns[0].args[f.spawns[0].args.indexOf('--manifest') + 1], '-')
  assert.equal(sentManifest(child).schemaVersion, 2)
  assert.equal(fs.readFileSync(stale, 'utf8'), '{}', 'старый чужой файл не удаляется')
  assert.equal(fs.existsSync(foreign), true, 'посторонний файл не удаляется')
  // Обработчики выхода не должны удалять этот каталог: собственного manifest нет.
  for (const [name, handlers] of f.appHandlers) {
    if (!/quit/i.test(name)) continue
    for (const handler of handlers) handler()
  }
  assert.equal(fs.readFileSync(stale, 'utf8'), '{}')
  assert.equal(fs.existsSync(foreign), true)
  f.closeChild(child, JSON.stringify(report) + '\n')
  await pending
  assert.equal(fs.existsSync(stale), true)
  assert.equal(fs.existsSync(foreign), true)
})

// --- M9-R2 D6: порядок taskkill /T до child.kill ---

test('killTree: taskkill дерева вызывается раньше child.kill', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-kill-order')) })
  const pending = f.invoke('mcp:export')
  const child = f.children[0]
  assert.equal(await f.invoke('mcp:cancel'), true)
  const taskkillIndex = f.order.findIndex(item => item.type === 'spawn' && item.command === 'taskkill')
  const killIndex = f.order.findIndex(item => item.type === 'kill' && item.pid === child.pid)
  assert.ok(taskkillIndex >= 0, 'taskkill не вызван')
  assert.ok(killIndex >= 0, 'child.kill не вызван')
  assert.ok(taskkillIndex < killIndex, 'taskkill /T должен идти до child.kill')
  assert.equal(child.killed, true)
  f.closeChild(child, '')
  await pending
})

// --- P2-12: каждый экспорт использует stdin, старый каталог не чистится ---

test('manifest: каждый экспорт идёт через stdin и не убирает чужие файлы', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-sweep2')) })
  fs.mkdirSync(f.manifestDir(), { recursive: true })
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  const stale1 = path.join(f.manifestDir(), 'chathub-manifest-1111-aaaa.json')
  const fresh = path.join(f.manifestDir(), 'chathub-manifest-2222-bbbb.json')
  fs.writeFileSync(stale1, '{}')
  fs.writeFileSync(fresh, '{}')
  fs.utimesSync(stale1, old, old)

  let pending = f.invoke('mcp:export')
  assert.equal(f.spawns[0].args[f.spawns[0].args.indexOf('--manifest') + 1], '-')
  assert.equal(sentManifest(f.children[0]).schemaVersion, 2)
  assert.equal(fs.existsSync(stale1), true, 'старый файл не удаляется: main его не создавал')
  assert.equal(fs.existsSync(fresh), true, 'свежий файл не трогаем')
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await pending

  // Второй экспорт тоже не создаёт manifest на диске и не трогает каталог.
  const stale2 = path.join(f.manifestDir(), 'chathub-manifest-3333-cccc.json')
  fs.writeFileSync(stale2, '{}')
  fs.utimesSync(stale2, old, old)
  pending = f.invoke('mcp:export')
  assert.equal(f.children[1].stdin.ended, true, 'второй запуск тоже получил manifest через stdin')
  assert.equal(fs.existsSync(stale2), true)
  assert.equal(fs.existsSync(fresh), true)
  f.closeChild(f.children[1], JSON.stringify(report) + '\n')
  await pending
})

test('taskkill: ошибка спавна не роняет отмену экспорта', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-taskkill-error')) })
  const pending = f.invoke('mcp:export')
  const bridgeChild = f.children[0]
  assert.equal(await f.invoke('mcp:cancel'), true)
  const taskkillChild = f.children.find(child => child !== bridgeChild)
  assert.ok(taskkillChild, 'taskkill должен спавниться в killMcpTree')
  assert.equal(f.spawns.filter(spawn => spawn.command === 'taskkill').length, 1)
  // Без .on('error') этот emit бросил бы необработанное исключение.
  assert.doesNotThrow(() => taskkillChild.emit('error', new Error('taskkill не найден')))
  f.closeChild(bridgeChild, '')
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EXPORT_CANCELLED')
})

// --- MAX через webview ChatHub: сбор в окне-оболочке, prefetched в manifest ---

const tick = () => new Promise(resolve => setImmediate(resolve))

// P2-12/P2-10: MAX и TG собираются кадрами start/poll через window-функцию.
// Тест разбирает настоящий запрос каждого кадра и отвечает в том же протоколе.
function wireRequest(code, name) {
  const prefix = 'window.' + name + '('
  assert.equal(String(code).startsWith(prefix), true, 'вызов должен идти через window.' + name + ': ' + String(code).slice(0, 120))
  return JSON.parse(code.slice(prefix.length, -1))
}

function maxObservation(message) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(String(message.timestamp || ''))
  return {
    text: String(message.text == null ? '' : message.text),
    author: String(message.author == null ? '' : message.author),
    date: match ? match[1] : null,
    time: message.dayOnly === true || !match ? null : match[2],
    dayOnly: message.dayOnly === true
  }
}

function maxPresentation(message) {
  return {
    service: 'max', chatId: '777', messageId: '', author: '', timestamp: null, dayOnly: false, text: '', links: [],
    ...message
  }
}

function maxWireReply(request, options = {}) {
  const base = { runId: request.runId, generation: request.generation, cutoffMs: request.cutoffMs }
  if (request.action === 'cancel') return JSON.stringify({ ...base, cancelled: true })
  if (request.action === 'start') {
    const messages = (options.messages || []).map(maxPresentation)
    return JSON.stringify({ ...base, batch: {
      seq: 1,
      messages,
      observationWindow: {
        index: 0, position: null, positionKind: 'unknown',
        messages: messages.map(maxObservation),
        excludedAfterCutoff: 0, originalOrderingIncomplete: false, unsupportedFields: false
      },
      overlapEvidence: []
    } })
  }
  return JSON.stringify({ ...base, result: {
    status: options.status || 'ok',
    acquisition: options.acquisition || 'complete',
    coverage: options.coverage,
    truncated: options.coverage === 'truncated',
    code: options.code || null,
    reasons: options.reasons || ['MAX_SOURCE_COMPLETENESS_UNPROVEN'],
    counts: options.counts || { saved: (options.messages || []).length, excludedAfterCutoff: 0, uncertainTimestamp: 0 },
    ...(options.notes ? { notes: options.notes } : {}),
    ...(options.diag ? { diag: options.diag } : {}),
    ...(options.detail ? { detail: options.detail } : {})
  } })
}

function maxResponder(options) {
  return async code => {
    const request = wireRequest(code, '__chatHubCollectMaxHistory')
    assert.equal(request.chats.length, 1, 'host boundary: один MAX-пин на кадр')
    return maxWireReply(request, typeof options === 'function' ? options(request) : options)
  }
}

function tgWireReply(request, options = {}) {
  const base = { runId: request.runId, cutoffMs: request.cutoffMs }
  if (request.action === 'cancel') return JSON.stringify({ ...base, cancelled: true })
  if (request.action === 'start') {
    if (options.error) return JSON.stringify({ ...base, error: options.error })
    return JSON.stringify({ ...base, batch: { seq: 1, messages: options.messages || [] } })
  }
  return JSON.stringify({ ...base, result: {
    acquisition: options.acquisition || 'complete',
    code: options.code || null,
    reasons: options.reasons || ['SOURCE_PARTIAL'],
    counts: options.counts || { emitted: (options.messages || []).length, undated: 0, excludedAfterCutoff: 0 },
    dimensions: options.dimensions || { messages: 'partial', threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' }
  } })
}

function tgResponder(options) {
  return async code => {
    const request = wireRequest(code, '__chatHubCollectTelegramHistory')
    assert.equal(request.chats.length, 1, 'host boundary: один TG-пин на кадр')
    assert.equal(request.hostBatch, true)
    assert.ok(Number.isSafeInteger(request.cutoffMs), 'TG-запрос несёт общий cutoff')
    return tgWireReply(request, typeof options === 'function' ? options(request) : options)
  }
}

async function waitChildren(f, count) {
  for (let i = 0; i < 400 && f.children.length < count; i += 1) await tick()
  assert.ok(f.children.length >= count, 'ожидалось запусков моста: ' + count + ', получено: ' + f.children.length)
}

function prefetchEvents(f, service) {
  return f.progress.map(item => progressShape(plain(item.payload)))
    .filter(event => event.event === 'prefetch_progress' && event.service === service)
}

test('mcpExport: MAX-чаты собираются через окно-оболочку и попадают в manifest как prefetched', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-max-prefetch')
  const pins = [
    { id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX чат', mcpProject: '14544' },
    { id: 'pmm', serviceId: 'mm', url: MM_URL, title: 'Общий канал', mcpProject: '14544' }
  ]
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: pins }) })
  const calls = []
  const diag = {
    roots: 1, capsuleCount: 2, capsuleSamples: ['19 ноября 2026', 'Сегодня'],
    wrapperCount: 2, metaCount: 2, metaSamples: ['10:05', '11:30'],
    historyClasses: ['history', 'history--withBottomMargin']
  }
  const answer = maxResponder({
    messages: [{
      service: 'max', chatId: '777', messageId: 'max:/777:0', author: 'Иван',
      timestamp: '2026-11-22T10:00:00+07:00', dayOnly: false, text: 'из окна ChatHub', links: []
    }],
    coverage: 'full',
    diag
  })
  f.shellEvent.sender.executeJavaScript = async code => { calls.push(code); return answer(code) }
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  // Сбор идёт кадрами start/poll; каждый кадр адресован ровно одному MAX-пину.
  assert.equal(calls.length >= 2, true, 'сбор MAX идёт кадрами, а не одним пакетом')
  for (const code of calls) {
    assert.equal(code.startsWith('window.__chatHubCollectMaxHistory('), true)
    assert.equal(code.includes('pmax'), true)
    assert.equal(code.includes('pmm'), false, 'в запрос сбора попадают только MAX-чаты')
  }
  const maxChat = sentManifest(f.children[0]).chats[0]
  assert.equal(maxChat.pinId, 'pmax')
  assert.equal(maxChat.prefetched.status, 'ok')
  // Сборщик доказал покрытие окна глубины: main не затирает его в truncated.
  assert.equal(maxChat.prefetched.coverage, 'full')
  assert.equal(maxChat.prefetched.acquisition, 'complete')
  assert.equal(maxChat.prefetched.code, null)
  assert.deepEqual(maxChat.prefetched.messages.map(item => item.text), ['из окна ChatHub'])
  // DOM-диагностика не теряется на пути renderer → main → manifest.
  assert.equal(maxChat.prefetched.diag.capsuleCount, 2)
  assert.deepEqual(maxChat.prefetched.diag.capsuleSamples, ['19 ноября 2026', 'Сегодня'])
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await waitChildren(f, 2)
  const mmChat = sentManifest(f.children[1]).chats[0]
  assert.equal(mmChat.pinId, 'pmm')
  assert.equal('prefetched' in mmChat, false, 'каналы кроме MAX не трогаем')
  f.closeChild(f.children[1], JSON.stringify(report) + '\n')
  await pending
})

test('mcpExport: MAX coverage и граница глубины доходят из окна до manifest', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-max-coverage')
  const pins = [{ id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX чат', mcpProject: '14544' }]
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: pins }) })
  let request = null
  const answer = maxResponder({
    messages: [{
      service: 'max', chatId: '777', messageId: 'max:/777:0', author: 'Иван',
      timestamp: '2026-11-22T10:00:00+07:00', dayOnly: false, text: 'окно глубины', links: []
    }],
    coverage: 'full'
  })
  f.shellEvent.sender.executeJavaScript = async code => {
    const parsed = wireRequest(code, '__chatHubCollectMaxHistory')
    if (parsed.action === 'start') request = parsed
    return answer(code)
  }
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  // Глубина прокрутки та же, что у моста: 30 дней из конфига.
  assert.ok(Number.isFinite(request.windowStartMs), 'запрос несёт windowStartMs')
  assert.ok(Math.abs(Date.now() - 30 * 24 * 60 * 60 * 1000 - request.windowStartMs) < 60000,
    'граница глубины — 30 дней от текущего момента')
  assert.ok(Number.isSafeInteger(request.cutoffMs), 'у запуска общий cutoff')
  // Оба бюджета уходят сборщику и в manifest: окно глубины и лимит сообщений.
  assert.equal(request.chatMessageLimit, 200, 'лимит сообщений на чат — в запросе MAX')
  assert.equal(request.windowStartMs, request.cutoffMs - 30 * 24 * 60 * 60 * 1000, 'граница глубины — от cutoff запуска')
  assert.equal(sentManifest(f.children[0]).depthDays, 30)
  assert.equal(sentManifest(f.children[0]).windowStartMs, request.windowStartMs)
  const maxChat = sentManifest(f.children[0]).chats[0]
  // Собранное окно доезжает до manifest без потери положительного покрытия.
  assert.equal(maxChat.prefetched.coverage, 'full')
  assert.equal(maxChat.prefetched.acquisition, 'complete')
  assert.deepEqual(maxChat.prefetched.messages.map(item => item.text), ['окно глубины'])
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await pending
})

test('mcpExport: падение сбора MAX не мешает MM и даёт MAX_COLLECT_FAILED', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-max-failed')
  const pins = [
    { id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX чат', mcpProject: '14544' },
    { id: 'pmm', serviceId: 'mm', url: MM_URL, title: 'Общий канал', mcpProject: '14544' }
  ]
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: pins }) })
  f.shellEvent.sender.executeJavaScript = async () => { throw new Error('renderer недоступен') }
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  const maxChat = sentManifest(f.children[0]).chats[0]
  assert.equal(maxChat.pinId, 'pmax')
  assert.equal(maxChat.prefetched.status, 'error')
  assert.equal(maxChat.prefetched.code, 'MAX_COLLECT_FAILED')
  assert.deepEqual(maxChat.prefetched.messages, [])
  f.closeChild(f.children[0], '')
  await waitChildren(f, 2)
  const mmChat = sentManifest(f.children[1]).chats[0]
  assert.equal(mmChat.pinId, 'pmm')
  assert.equal('prefetched' in mmChat, false, 'MM не получает prefetched от MAX')
  f.closeChild(f.children[1], '')
  await pending
})

test('mcpExport: host-level MAX watchdog releases a hung pin, advances progress, and bridges every result', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-max-host-boundary')
  const pins = [
    { id: 'pmax1', serviceId: 'max', url: 'https://web.max.ru/1', title: 'Зависший MAX', mcpProject: '14544' },
    { id: 'pmax2', serviceId: 'max', url: 'https://web.max.ru/2', title: 'Следующий MAX', mcpProject: '14544' }
  ]
  // Записываем таймеры: watchdog MAX равен 65 с, его надо сработать вручную.
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: pins }) })
  const calls = []
  const answer = maxResponder(request => request.chats[0].pinId === 'pmax2' ? {
    messages: [{
      service: 'max', chatId: '2', messageId: 'max:/2:0', author: 'Иван',
      timestamp: '2026-11-22T10:00:00+07:00', dayOnly: false, text: 'второй MAX', links: []
    }]
  } : {})
  f.shellEvent.sender.executeJavaScript = code => {
    calls.push(code)
    const request = wireRequest(code, '__chatHubCollectMaxHistory')
    if (request.action === 'start' && request.chats[0].pinId === 'pmax1') return new Promise(() => {})
    return answer(code)
  }
  const pending = f.invoke('mcp:export')
  for (let i = 0; i < 50 && !calls.some(code => wireRequest(code, '__chatHubCollectMaxHistory').action === 'start'); i += 1) await tick()
  const hostTimer = f.timers.find(item => item.ms === 65000)
  assert.ok(hostTimer, 'watchdog host-вызова MAX не зарегистрирован')
  hostTimer.fn()
  // v2 идёт пакетами по одному чату: первый пин завершается ошибкой, его мост
  // стартует; второй пин собирается уже в следующем пакете.
  await waitChildren(f, 1)
  assert.deepEqual(calls.map(code => {
    const request = wireRequest(code, '__chatHubCollectMaxHistory')
    return request.chats[0].pinId + ':' + request.action
  }), ['pmax1:start', 'pmax1:cancel'])
  assert.deepEqual(prefetchEvents(f, 'max'), [
    { event: 'prefetch_progress', service: 'max', pinId: 'pmax1', done: 1, total: 2, ok: 0, skipped: 0, errors: 1, current: 'Зависший MAX' }
  ])
  const first = sentManifest(f.children[0])
  assert.equal(first.chats[0].pinId, 'pmax1')
  assert.equal(first.chats[0].prefetched.status, 'error')
  assert.equal(first.chats[0].prefetched.code, 'MAX_HOST_TIMEOUT')
  assert.equal(first.chats[0].prefetched.coverage, 'truncated')
  assert.equal(first.chats[0].prefetched.detail.phase, 'host_execute')
  assert.ok(first.maxNotes.some(note => note.includes('Зависший MAX') && note.includes('host_execute')))
  f.closeChild(f.children[0], JSON.stringify(chatReport('pmax1', 'max')) + '\n')
  await waitChildren(f, 2)
  // Второй пин стартовал после исхода первого; назад к первому не возвращаемся.
  assert.deepEqual(calls.map(code => {
    const request = wireRequest(code, '__chatHubCollectMaxHistory')
    return request.chats[0].pinId + ':' + request.action
  }), ['pmax1:start', 'pmax1:cancel', 'pmax2:start', 'pmax2:poll'])
  assert.deepEqual(prefetchEvents(f, 'max'), [
    { event: 'prefetch_progress', service: 'max', pinId: 'pmax1', done: 1, total: 2, ok: 0, skipped: 0, errors: 1, current: 'Зависший MAX' },
    { event: 'prefetch_progress', service: 'max', pinId: 'pmax2', done: 2, total: 2, ok: 1, skipped: 0, errors: 1, current: 'Следующий MAX' }
  ])
  const second = sentManifest(f.children[1])
  assert.equal(second.chats[0].pinId, 'pmax2')
  assert.equal(second.chats[0].prefetched.status, 'ok')
  assert.deepEqual(second.chats[0].prefetched.messages.map(item => item.text), ['второй MAX'])
  f.closeChild(f.children[1], JSON.stringify(chatReport('pmax2', 'max')) + '\n')
  const result = await pending
  assert.equal(result.ok, true)
})

test('mcpExport: host-level Telegram watchdog isolates pins, aggregates progress once, and bridges both results', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-tg-host-boundary')
  const pins = [
    { id: 'ptg1', serviceId: 'tg', url: 'https://web.telegram.org/k/#-1001', title: 'Зависший Telegram', mcpProject: '14544' },
    { id: 'ptg2', serviceId: 'tg', url: 'https://web.telegram.org/k/#-1002', title: 'Следующий Telegram', mcpProject: '14544' }
  ]
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: pins }) })
  const calls = []
  const answer = tgResponder(request => request.chats[0].pinId === 'ptg2' ? {
    messages: [{
      service: 'tg', chatId: '-1002', messageId: 'tg:1002:1', author: 'Иван',
      timestamp: '2026-11-22T10:00:00+07:00', text: 'второй TG'
    }]
  } : {})
  f.shellEvent.sender.executeJavaScript = code => {
    calls.push(code)
    const request = wireRequest(code, '__chatHubCollectTelegramHistory')
    if (request.action === 'start' && request.chats[0].pinId === 'ptg1') return new Promise(() => {})
    return answer(code)
  }
  const pending = f.invoke('mcp:export')
  for (let i = 0; i < 50 && !calls.some(code => wireRequest(code, '__chatHubCollectTelegramHistory').action === 'start'); i += 1) await tick()
  // Бюджет старта: 30 с сбора + 25 с готовности peer + 15 с инициализации webk
  // в копии P2-03 (main.js: TG_COPY_READY_MAX_MS).
  const hostTimer = f.timers.find(item => item.ms === 70000)
  assert.ok(hostTimer, 'watchdog host-вызова Telegram не зарегистрирован')
  hostTimer.fn()
  await waitChildren(f, 1)
  assert.deepEqual(calls.map(code => {
    const request = wireRequest(code, '__chatHubCollectTelegramHistory')
    return request.chats[0].pinId + ':' + request.action
  }), ['ptg1:start', 'ptg1:cancel'])
  assert.deepEqual(prefetchEvents(f, 'tg'), [
    { event: 'prefetch_progress', service: 'tg', pinId: 'ptg1', done: 1, total: 2, ok: 0, skipped: 0, errors: 1, current: 'Зависший Telegram' }
  ])
  const firstManifest = sentManifest(f.children[0])
  const first = firstManifest.chats[0]
  assert.equal(first.pinId, 'ptg1')
  assert.equal(first.prefetched.status, 'error')
  assert.equal(first.prefetched.code, 'TG_HOST_TIMEOUT')
  assert.equal(first.prefetched.coverage, 'truncated')
  assert.equal(first.prefetched.detail.phase, 'host_execute')
  assert.deepEqual(first.prefetched.messages, [])
  assert.ok(firstManifest.maxNotes.some(note => note.includes('Зависший Telegram') && note.includes('host_execute')))
  f.closeChild(f.children[0], JSON.stringify(chatReport('ptg1', 'tg')) + '\n')
  await waitChildren(f, 2)
  assert.deepEqual(calls.map(code => {
    const request = wireRequest(code, '__chatHubCollectTelegramHistory')
    return request.chats[0].pinId + ':' + request.action
  }), ['ptg1:start', 'ptg1:cancel', 'ptg2:start', 'ptg2:poll'])
  assert.deepEqual(prefetchEvents(f, 'tg'), [
    { event: 'prefetch_progress', service: 'tg', pinId: 'ptg1', done: 1, total: 2, ok: 0, skipped: 0, errors: 1, current: 'Зависший Telegram' },
    { event: 'prefetch_progress', service: 'tg', pinId: 'ptg2', done: 2, total: 2, ok: 1, skipped: 0, errors: 1, current: 'Следующий Telegram' }
  ])
  const second = sentManifest(f.children[1]).chats[0]
  assert.equal(second.pinId, 'ptg2')
  assert.equal(second.prefetched.status, 'ok')
  assert.equal(second.prefetched.code, 'SOURCE_PARTIAL')
  assert.deepEqual(second.prefetched.messages.map(item => item.text), ['второй TG'])
  f.closeChild(f.children[1], JSON.stringify(chatReport('ptg2', 'tg')) + '\n')
  assert.equal((await pending).ok, true)
})


test('C-03: TG host retry сохраняет окно глубины', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-tg-retry-window')
  const pins = [{ id: 'ptg', serviceId: 'tg', url: 'https://web.telegram.org/k/#-1001', title: 'TG повтор', mcpProject: '14544' }]
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: pins }) })
  const starts = []
  let attempt = 0
  f.shellEvent.sender.executeJavaScript = async code => {
    const request = wireRequest(code, '__chatHubCollectTelegramHistory')
    if (request.action === 'start') {
      starts.push(request)
      attempt += 1
      if (attempt === 1) {
        return JSON.stringify({ runId: request.runId, cutoffMs: request.cutoffMs, error: 'TG_READ_FAILED' })
      }
    }
    return tgWireReply(request, {
      messages: [{
        service: 'tg', chatId: '-1001', messageId: 'tg:1001:1', author: 'Иван',
        timestamp: '2026-11-22T10:00:00+07:00', text: 'после повтора'
      }]
    })
  }
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  assert.equal(starts.length >= 2, true, 'host повторил сбор')
  const first = starts[0]
  const retry = starts[1]
  assert.ok(Number.isSafeInteger(first.windowStartMs), 'первый запуск несёт границу окна')
  assert.equal(retry.windowStartMs, first.windowStartMs, 'повтор не теряет windowStartMs')
  assert.equal(retry.cutoffMs, first.cutoffMs)
  assert.equal(retry.runId, first.runId)
  const prefetched = sentManifest(f.children[0]).chats[0].prefetched
  assert.equal(prefetched.status, 'ok')
  assert.deepEqual(prefetched.messages.map(message => message.text), ['после повтора'])
  f.closeChild(f.children[0], JSON.stringify(chatReport('ptg', 'tg')) + '\n')
  const result = await pending
  assert.equal(result.ok, true)
})

test('mcpExport: TG prefetched лимит и omitted проходят в manifest', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-tg-limit-meta')
  const pins = [
    { id: 'ptg', serviceId: 'tg', url: 'https://web.telegram.org/k/#-1001', title: 'TG лимит', mcpProject: '14544' }
  ]
  const f = fixture(t, { config: exportConfig(exportDir, { mcpExportChatMessageLimit: 60, pinned: pins }) })
  const messages = Array.from({ length: 60 }, (_, index) => ({
    service: 'tg', chatId: '-1001', messageId: 'tg:' + index,
    timestamp: '2026-11-22T10:00:00+07:00', text: 'сообщение ' + index
  }))
  f.shellEvent.sender.executeJavaScript = tgResponder({
    messages,
    acquisition: 'limited',
    code: 'TG_MESSAGE_LIMIT',
    reasons: ['TG_MESSAGE_LIMIT'],
    counts: { emitted: 60, undated: 0, excludedAfterCutoff: 0, omittedOverLimit: 40, omittedInWindow: 36 }
  })
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  const prefetched = sentManifest(f.children[0]).chats[0].prefetched
  assert.equal(prefetched.status, 'ok')
  assert.equal(prefetched.limited, true)
  assert.equal(prefetched.messageLimit, 60)
  assert.equal(prefetched.omitted, 36, 'в manifest уходит счётчик внутри окна, а не общий omittedOverLimit')
  assert.equal(prefetched.counts.omittedInWindow, 36)
  f.closeChild(f.children[0], JSON.stringify(chatReport('ptg', 'tg')) + '\n')
  assert.equal((await pending).ok, true)
})

const YDX_URL = 'https://telemost.yandex.ru/chats/0%2F11%2Faaaaaaaa-1111-4111-8111-111111111111'
const YDX_TOKEN = 'yandex-oauth-token-secret-123'

function ydxPins() {
  return [
    { id: 'py', serviceId: 'ydx', url: YDX_URL, title: 'Портал-Юг', mcpProject: '14544' },
    { id: 'pmm', serviceId: 'mm', url: MM_URL, title: 'Общий канал', mcpProject: '14544' }
  ]
}

// v2 запускает мост на каждый чат: фейковый отчёт тоже адресован одному чату.
function ydxOnlyReport() {
  return {
    ok: false,
    exportedAt: '2026-11-23T13:00:00+07:00',
    files: [],
    chats: [{ pinId: 'py', service: 'ydx', status: 'error', code: 'TOKEN_MISSING', coverage: null, count: 0, undated: 0 }],
    truncated: false,
    errors: [{ code: 'TOKEN_MISSING', message: 'токен Яндекса не передан' }]
  }
}

function mmOnlyReport() {
  return {
    ok: true,
    exportedAt: '2026-11-23T13:00:00+07:00',
    files: [],
    chats: [{ pinId: 'pmm', service: 'mm', status: 'ok', code: null, coverage: 'full', count: 2, undated: 0 }],
    truncated: false,
    errors: []
  }
}

test('mcpExport: ydx без токена не блокирует MM, токена нет в env и manifest', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-ydx-no-token')
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: ydxPins() }) })
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  for (const spawn of f.spawns) assert.equal('CHATHUB_YDX_TOKEN' in spawn.options.env, false, 'без токена env моста чист')
  const ydxManifest = sentManifest(f.children[0])
  assert.deepEqual(ydxManifest.chats.map(chat => chat.service), ['ydx'])
  assert.equal(ydxManifest.chats[0].title, 'Портал-Юг')
  assert.equal(sentManifestText(f.children[0]).includes('CHATHUB_YDX_TOKEN'), false)
  assert.equal(sentManifestText(f.children[0]).includes('oauth'), false)
  f.closeChild(f.children[0], JSON.stringify(ydxOnlyReport()) + '\n')
  await waitChildren(f, 2)
  const mmManifest = sentManifest(f.children[1])
  assert.deepEqual(mmManifest.chats.map(chat => chat.service), ['mm'])
  f.closeChild(f.children[1], JSON.stringify(mmOnlyReport()) + '\n')
  const result = await pending
  assert.equal(result.chats.find(chat => chat.service === 'ydx').code, 'TOKEN_MISSING')
  assert.equal(result.chats.find(chat => chat.service === 'mm').status, 'ok', 'MM выгружен несмотря на ydx')
  assert.equal(JSON.stringify(result).includes(YDX_TOKEN), false)
})

test('mcpExport: токен Яндекса передаётся мосту только через env и не попадает в manifest/отчёт', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-ydx-token')
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: ydxPins() }), yandexToken: YDX_TOKEN })
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  assert.equal(f.spawns[0].options.env.CHATHUB_YDX_TOKEN, YDX_TOKEN, 'токен доходит до моста через env')
  assert.equal(f.spawns[0].args.some(arg => String(arg).includes(YDX_TOKEN)), false, 'в аргументах токена нет')
  const manifestText = sentManifestText(f.children[0])
  assert.equal(manifestText.includes(YDX_TOKEN), false, 'в manifest токена нет')
  assert.equal(manifestText.includes('CHATHUB_YDX_TOKEN'), false)
  // Проверка вызова SecretStore: только чтение секрета по имени, без вывода значения.
  assert.equal(f.execState.calls.length, 1)
  assert.equal(f.execState.calls[0].args[0], '-NoProfile')
  assert.equal(f.execState.calls[0].args.includes('-Command'), true)
  f.closeChild(f.children[0], JSON.stringify(ydxOnlyReport()) + '\n')
  await waitChildren(f, 2)
  // Каждый чат v2 получает свой запуск моста; ydx-пакет несёт токен только в env.
  assert.equal('CHATHUB_YDX_TOKEN' in f.spawns[1].options.env, false, 'MM-пакет токен не наследует')
  assert.equal(sentManifestText(f.children[1]).includes(YDX_TOKEN), false)
  f.closeChild(f.children[1], JSON.stringify(mmOnlyReport()) + '\n')
  const result = await pending
  assert.equal(JSON.stringify(result).includes(YDX_TOKEN), false, 'в отчёте токена нет')
  assert.equal(result.chats.find(chat => chat.service === 'ydx').code, 'TOKEN_MISSING')
  assert.equal(result.chats.find(chat => chat.service === 'mm').status, 'ok')
})

test('mcpExport: без ydx-чатов SecretStore не читается вовсе', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-no-ydx')) })
  const pending = f.invoke('mcp:export')
  assert.equal(f.execState.calls.length, 0, 'токен не нужен — powershell не запускается')
  assert.equal(f.spawns.length, 1)
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await pending
})

test('mcpExport: без MAX-чатов сбор в окне не вызывается', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-no-max')) })
  let calls = 0
  f.shellEvent.sender.executeJavaScript = async () => { calls += 1; return '{}' }
  const pending = f.invoke('mcp:export')
  assert.equal(calls, 0)
  assert.equal(f.spawns.length, 1)
  assert.equal(f.execState.calls.length, 0, 'без ydx-чатов SecretStore не читается')
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await pending
})

test('mcpExport: окно принимает только window.__chatHubCollectMaxHistory и отдаёт prefetched в manifest', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-max-window')
  const pins = [
    { id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX чат', mcpProject: '14544' },
    { id: 'pmm', serviceId: 'mm', url: MM_URL, title: 'Общий канал', mcpProject: '14544' }
  ]
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: pins }) })
  const calls = []
  const answer = maxResponder({
    messages: [{
      service: 'max', chatId: '777', messageId: 'max:/777:0', author: 'Иван',
      timestamp: '2026-11-22T10:00:00+07:00', dayOnly: false, text: 'из окна ChatHub', links: []
    }]
  })
  // Как в живом Electron: по имени функции окно отвечает undefined → TypeError.
  // Принимаем единственную форму вызова — через window.
  f.shellEvent.sender.executeJavaScript = async code => {
    calls.push(code)
    if (!code.startsWith('window.__chatHubCollectMaxHistory(')) throw new Error('TypeError: undefined is not a function')
    return answer(code)
  }
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  assert.ok(calls.length >= 2, 'сбор MAX идёт кадрами start/poll')
  for (const code of calls) assert.equal(code.startsWith('window.__chatHubCollectMaxHistory('), true)
  const maxChat = sentManifest(f.children[0]).chats[0]
  assert.equal(maxChat.prefetched.status, 'ok', 'сбор через window даёт ok, а не MAX_COLLECT_FAILED')
  assert.equal(maxChat.prefetched.code, null)
  assert.deepEqual(maxChat.prefetched.messages.map(item => item.text), ['из окна ChatHub'])
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await waitChildren(f, 2)
  f.closeChild(f.children[1], JSON.stringify(report) + '\n')
  await pending
})

test('mcpExport: SWITCH_TIMEOUT доносит expected/actual окна до prefetched-отчёта чата', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-max-switch-timeout')
  const pins = [
    { id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX чат', mcpProject: '14544' },
    { id: 'pmm', serviceId: 'mm', url: MM_URL, title: 'Общий канал', mcpProject: '14544' }
  ]
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: pins }) })
  // Окно не смогло открыть нужный чат: в отчёте чата должна остаться пара
  // expected/actual, иначе живой SWITCH_TIMEOUT нечем разбирать.
  // Ошибка приходит финальным кадром без окна — это не ok с пустыми сообщениями.
  f.shellEvent.sender.executeJavaScript = async code => {
    const request = wireRequest(code, '__chatHubCollectMaxHistory')
    const base = { runId: request.runId, generation: request.generation, cutoffMs: request.cutoffMs }
    if (request.action === 'cancel') return JSON.stringify({ ...base, cancelled: true })
    return JSON.stringify({ ...base, result: {
      status: 'error', acquisition: 'error', code: 'SWITCH_TIMEOUT', reasons: ['SOURCE_ERROR'],
      counts: {}, detail: { expected: 'MAX чат', actual: 'Другой чат', phase: 'switch' }
    } })
  }
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  const maxChat = sentManifest(f.children[0]).chats[0]
  assert.equal(maxChat.pinId, 'pmax')
  assert.equal(maxChat.prefetched.status, 'error')
  assert.equal(maxChat.prefetched.code, 'SWITCH_TIMEOUT')
  assert.deepEqual(maxChat.prefetched.detail, { expected: 'MAX чат', actual: 'Другой чат', phase: 'switch' })
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await waitChildren(f, 2)
  f.closeChild(f.children[1], JSON.stringify(report) + '\n')
  await pending
})

test('mcpExport: 40 одинаковых stderr-строк дают одно событие со счётчиком, строка ошибки видна', async t => {
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-stderr-repeat')) })
  const pending = f.invoke('mcp:export')
  const child = f.children[0]
  const diagnostic = '{"event":"connector_stderr","service":"mm","line":"диагностическое сообщение коннектора"}\n'
  const failure = '{"event":"connector_stderr","service":"mm","line":"Ошибка: ECONNRESET code=5"}\n'
  f.closeChild(child, JSON.stringify(report) + '\n', diagnostic.repeat(40) + failure)
  await pending
  const stderrEvents = f.progress.map(item => item.payload).filter(event => event.event === 'connector_stderr')
  assert.equal(stderrEvents.length, 2, 'серия одинаковых строк — одно событие, ошибка — отдельное')
  assert.equal(stderrEvents[0].repeat, 40, 'счётчик серии в событии')
  assert.equal(stderrEvents[0].line, 'диагностическое сообщение коннектора', 'текст серии сохранён')
  assert.match(stderrEvents[1].line, /ECONNRESET/, 'строка с текстом ошибки не схлопнута')
  const total = f.progress.filter(item => item.payload.event === 'connector_stderr').length
  assert.ok(total <= 21, 'журнал не забивается сорока одинаковыми строками: ' + total)
})

test('mcpExport: notes сборщика MAX едут в manifest полем maxNotes и доходят до отчёта', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-max-notes')
  const pins = [{ id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX чат', mcpProject: '14544' }]
  const f = fixture(t, { config: exportConfig(exportDir, { pinned: pins }) })
  const notes = [
    'MAX: сессия ок',
    'MAX: рабочий webview — pin, лента: 1',
    'MAX: собрано 30 сообщений, шагов 6, диапазон 2026-11-14—2026-11-18, покрытие: full',
    'MAX: лента top=0/sh=3000/ch=600 wraps=6 → top=540/wraps=6, шагов 6, собрано 30'
  ]
  const answer = maxResponder({
    messages: [{
      service: 'max', chatId: '777', messageId: 'max:/777:0', author: 'Иван',
      timestamp: '2026-11-22T10:00:00+07:00', dayOnly: false, text: 'из окна ChatHub', links: []
    }],
    notes
  })
  f.shellEvent.sender.executeJavaScript = async code => answer(code)
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  const manifest = sentManifest(f.children[0])
  // Строки — отдельным полем manifest: в prefetched-чате их нет, дублей нет.
  assert.deepEqual(manifest.maxNotes, notes)
  assert.equal('notes' in manifest.chats[0].prefetched, false, 'строки не дублируются в чате')
  f.closeChild(f.children[0], JSON.stringify({ ...report, notes }) + '\n')
  const result = await pending
  // Отчёт пришёл из vm-контекста: для strict deepEqual приводим к JSON.
  assert.deepEqual(plain(result.notes), notes, 'отчёт IPC несёт строки сборщика')
})

test('mcpExport: в maxNotes только непустые строки; без notes сборщика поля нет', async t => {
  const pins = [{ id: 'pmax', serviceId: 'max', url: MAX_URL, title: 'MAX чат', mcpProject: '14544' }]
  const f = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-max-notes-clean'), { pinned: pins }) })
  const dirty = maxResponder({
    messages: [{
      service: 'max', chatId: '777', messageId: 'max:/777:0', author: 'Иван',
      timestamp: '2026-11-22T10:00:00+07:00', dayOnly: false, text: 'из окна ChatHub', links: []
    }],
    notes: ['  MAX: сессия ок  ', 42, '', '   ', 'MAX: сессия ок']
  })
  f.shellEvent.sender.executeJavaScript = async code => dirty(code)
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  assert.deepEqual(sentManifest(f.children[0]).maxNotes, ['MAX: сессия ок'], 'мусор и дубли отфильтрованы')
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  await pending

  // Сборщик не прислал notes вовсе — поля нет, manifest остаётся прежним.
  const g = fixture(t, { config: exportConfig(path.join(scratch, 'mcp-ipc-max-notes-none'), { pinned: pins }) })
  const clean = maxResponder({
    messages: [{
      service: 'max', chatId: '777', messageId: 'max:/777:0', author: 'Иван',
      timestamp: '2026-11-22T10:00:00+07:00', dayOnly: false, text: 'из окна ChatHub', links: []
    }]
  })
  g.shellEvent.sender.executeJavaScript = async code => clean(code)
  const second = g.invoke('mcp:export')
  await waitChildren(g, 1)
  // singleChatManifest всегда несёт maxNotes: [] — без строк сборщика он пуст.
  assert.deepEqual(sentManifest(g.children[0]).maxNotes, [], 'без notes поля нет')
  g.closeChild(g.children[0], JSON.stringify(report) + '\n')
  await second
})

/* ---------- «Избранное» → Markdown: локальный список, без чтения мессенджеров ---------- */

test('favorites:export пишет файл в mcpExportDir и возвращает count без диалога', async t => {
  const exportDir = fs.mkdtempSync(path.join(scratch, 'fav-export-dir-'))
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, { config: exportConfig(exportDir) })
  const result = await f.invoke('favorites:export')
  assert.equal(result.ok, true)
  assert.equal(result.count, 3)
  assert.match(path.basename(result.path), /^favorites_\d{8}\.md$/)
  assert.equal(path.dirname(path.resolve(result.path)), path.resolve(exportDir))
  const content = fs.readFileSync(result.path, 'utf8')
  assert.match(content, /^count: 3$/m)
  assert.match(content, /^exported_at: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/m)
  assert.ok(content.includes('| № | Сервис | Название | URL | Комментарий | Проект | Закреплён |'))
  assert.ok(content.includes('| 1 | Mattermost | Общий канал |'))
  assert.equal(f.saveState.calls.length, 0, 'папка задана — диалог не открывается')
  assert.equal(f.spawns.length, 0, 'выгрузка избранного не запускает мост')
})

test('favorites:export без папки: отмена диалога даёт CANCELLED, выбранный путь получает файл', async t => {
  const f = fixture(t, { config: { services: [], pinned: basePinned } })
  const result = await f.invoke('favorites:export')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CANCELLED')
  assert.equal(f.saveState.calls.length, 1)
  const options = f.saveState.calls[0][f.saveState.calls[0].length - 1]
  assert.match(options.defaultPath, /^favorites_\d{8}\.md$/)

  const chosen = path.join(f.dir, 'favorites.md')
  f.saveState.result = { canceled: false, filePath: chosen }
  const written = await f.invoke('favorites:export')
  assert.equal(written.ok, true)
  assert.equal(written.count, 3)
  assert.equal(path.resolve(written.path), path.resolve(chosen))
  assert.match(fs.readFileSync(chosen, 'utf8'), /^count: 3$/m)
})

test('favorites:export в отсутствующий каталог возвращает EXPORT_DIR_MISSING', async t => {
  const missing = path.join(scratch, 'fav-export-missing-' + process.pid + '-' + Date.now())
  const f = fixture(t, { config: exportConfig(missing) })
  const result = await f.invoke('favorites:export')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EXPORT_DIR_MISSING')
})

test('favorites:export отказывает чужому sender и ничего не пишет', async t => {
  const exportDir = fs.mkdtempSync(path.join(scratch, 'fav-export-foreign-'))
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, { config: exportConfig(exportDir) })
  const { error, value } = await f.callAs('favorites:export', f.foreignEvent)
  assert.ok(error)
  assert.match(String(error.message), /Unauthorized IPC sender/)
  assert.equal(value, undefined)
  assert.deepEqual(fs.readdirSync(exportDir), [])
})

/* ---------- P1-04: единая проверка каталога и чужой одноимённый файл ---------- */

const favoritesCore = appRequire('./mcp-export/core/favorites')
const writeCore = appRequire('./mcp-export/core/write')

test('mcpChooseDir: профиль, относительный путь и файл вместо каталога не подтверждаются', async t => {
  const f = fixture(t, { config: { services: [], pinned: basePinned } })
  const file = path.join(f.dir, 'not-a-dir.txt')
  fs.writeFileSync(file, 'x')
  for (const [bad, code] of [[f.profileDir, 'EXPORT_DIR_FORBIDDEN'], ['relative/choice', 'EXPORT_DIR_FORBIDDEN'], [file, 'EXPORT_DIR_NOT_DIR']]) {
    f.dialogState.result = { canceled: false, filePaths: [bad] }
    const result = await f.invoke('mcp:choose-dir')
    assert.equal(result.canceled, false, String(bad))
    assert.equal(result.ok, false, String(bad))
    assert.equal(result.path, '', 'путь не подтверждён: ' + bad)
    assert.equal(result.code, code, String(bad))
  }
  // Подтверждённый путь main отдаёт каноническим: «..» в выборе не сохраняется.
  const messy = path.join(f.dir, 'nested', '..', 'export-choice-canonical')
  f.dialogState.result = { canceled: false, filePaths: [messy] }
  const canonical = await f.invoke('mcp:choose-dir')
  assert.equal(canonical.ok, true)
  assert.equal(canonical.path, path.resolve(messy))
})

test('mcpChooseDir: каталог, заменённый ссылкой, не подтверждается', async t => {
  const f = fixture(t, { config: { services: [], pinned: basePinned } })
  const real = fs.mkdtempSync(path.join(scratch, 'choose-real-'))
  const link = path.join(f.dir, 'choose-link')
  fs.symlinkSync(real, link, 'junction')
  t.after(() => { try { fs.unlinkSync(link) } catch {}; fs.rmSync(real, { recursive: true, force: true }) })
  f.dialogState.result = { canceled: false, filePaths: [link] }
  const result = await f.invoke('mcp:choose-dir')
  assert.equal(result.ok, false)
  assert.equal(result.path, '')
  assert.equal(result.code, 'EXPORT_DIR_NOT_CANONICAL')
})

test('mcpExport: каталог, заменённый ссылкой, не запускает мост', async t => {
  const real = fs.mkdtempSync(path.join(scratch, 'export-real-'))
  const link = path.join(scratch, 'export-link-' + process.pid + '-' + Date.now())
  fs.symlinkSync(real, link, 'junction')
  t.after(() => { try { fs.unlinkSync(link) } catch {}; fs.rmSync(real, { recursive: true, force: true }) })
  const f = fixture(t, { config: exportConfig(link) })
  const result = await f.invoke('mcp:export')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EXPORT_DIR_NOT_CANONICAL')
  assert.equal(f.spawns.length, 0)
  assert.deepEqual(fs.readdirSync(real), [])
})

test('favorites:export: без подтверждения и с относительным путём файл не пишется', async t => {
  const empty = fixture(t, { config: { services: [], pinned: basePinned } })
  assert.equal((await empty.invoke('favorites:export')).code, 'CANCELLED')
  assert.equal(empty.saveState.calls.length, 1)
  const relativePath = path.join('relative', 'fav-exports-' + process.pid)
  const relative = fixture(t, { config: exportConfig(relativePath) })
  const result = await relative.invoke('favorites:export')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EXPORT_DIR_FORBIDDEN')
  assert.equal(fs.existsSync(path.resolve(relativePath)), false)
})

test('favorites:export: профиль, удалённый и подменённый каталоги не получают файл', async t => {
  const f = fixture(t, { config: { services: [], pinned: basePinned } })
  assert.equal(await f.saveConfig({ ...f.config, mcpExportDir: path.join(f.profileDir, 'exports') }), true)
  const forbidden = await f.invoke('favorites:export')
  assert.equal(forbidden.ok, false)
  assert.equal(forbidden.code, 'EXPORT_DIR_FORBIDDEN')
  assert.equal(fs.readdirSync(f.profileDir).some(name => name.endsWith('.md')), false)
  assert.equal(fs.existsSync(path.join(f.profileDir, 'exports')), false)

  const real = fs.mkdtempSync(path.join(scratch, 'fav-dir-'))
  assert.equal(await f.saveConfig({ ...f.config, mcpExportDir: real }), true)
  // Каталог исчез после подтверждения: отказ, а не запись «рядом».
  fs.rmSync(real, { recursive: true, force: true })
  const missing = await f.invoke('favorites:export')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'EXPORT_DIR_MISSING')

  // Тот же путь после подтверждения подменён ссылкой на чужой каталог.
  const target = fs.mkdtempSync(path.join(scratch, 'fav-target-'))
  fs.symlinkSync(target, real, 'junction')
  t.after(() => { try { fs.unlinkSync(real) } catch {}; fs.rmSync(target, { recursive: true, force: true }) })
  const changed = await f.invoke('favorites:export')
  assert.equal(changed.ok, false)
  assert.equal(changed.code, 'EXPORT_DIR_NOT_CANONICAL')
  assert.deepEqual(fs.readdirSync(target), [])
})

test('favorites:export: чужой одноимённый файл и его .prev не меняются, файл получает суффикс', async t => {
  const exportDir = fs.mkdtempSync(path.join(scratch, 'fav-conflict-'))
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const name = favoritesCore.fileName(new Date())
  const foreignPath = path.join(exportDir, name)
  const foreignPrevPath = path.join(exportDir, writeCore.previousName(name))
  const foreign = Buffer.from('# Чужой файл\nне трогать\n', 'utf8')
  const foreignPrev = Buffer.from('чужая предыдущая версия\n', 'utf8')
  fs.writeFileSync(foreignPath, foreign)
  fs.writeFileSync(foreignPrevPath, foreignPrev)
  const f = fixture(t, { config: exportConfig(exportDir) })
  const result = await f.invoke('favorites:export')
  assert.equal(result.ok, true)
  assert.equal(result.conflict, true)
  assert.equal(result.count, 3)
  assert.equal(result.readback, 'verified')
  assert.equal(path.basename(result.path), name.replace(/\.md$/, '-2.md'))
  assert.equal(path.resolve(result.requested), path.resolve(foreignPath))
  assert.deepEqual(fs.readFileSync(foreignPath), foreign, 'чужой файл байт-в-байт')
  assert.deepEqual(fs.readFileSync(foreignPrevPath), foreignPrev, 'чужая предыдущая копия байт-в-байт')
  assert.match(fs.readFileSync(result.path, 'utf8'), /^count: 3$/m)
  assert.equal(fs.readdirSync(exportDir).some(entry => entry.includes('.tmp-')), false)
})

test('favorites:export: чужой .prev не затирается, выгрузка уходит суффиксом', async t => {
  const exportDir = fs.mkdtempSync(path.join(scratch, 'fav-own-prev-'))
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const name = favoritesCore.fileName(new Date())
  const ownContent = favoritesCore.renderFavoritesMarkdown([], { exportedAt: '2026-01-01T00:00:00.000Z' })
  const ownPath = path.join(exportDir, name)
  const prevPath = path.join(exportDir, writeCore.previousName(name))
  fs.writeFileSync(ownPath, ownContent)
  fs.writeFileSync(prevPath, 'чужая предыдущая копия')
  const f = fixture(t, { config: exportConfig(exportDir) })
  const result = await f.invoke('favorites:export')
  assert.equal(result.ok, true)
  assert.equal(result.conflict, true)
  assert.equal(path.basename(result.path), name.replace(/\.md$/, '-2.md'))
  assert.equal(fs.readFileSync(ownPath, 'utf8'), ownContent, 'наша прошлая выгрузка не изменена')
  assert.equal(fs.readFileSync(prevPath, 'utf8'), 'чужая предыдущая копия')
  assert.equal(result.readback, 'verified')
})

test('favorites:export: своя прошлая выгрузка перезаписывается с .prev, имя остаётся датой', async t => {
  const exportDir = fs.mkdtempSync(path.join(scratch, 'fav-own-'))
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, { config: exportConfig(exportDir) })
  const first = await f.invoke('favorites:export')
  assert.equal(first.ok, true)
  assert.match(path.basename(first.path), /^favorites_\d{8}\.md$/)
  const firstContent = fs.readFileSync(first.path, 'utf8')
  const second = await f.invoke('favorites:export')
  assert.equal(second.ok, true)
  assert.equal(second.path, first.path, 'формат имени и путь не меняются')
  assert.equal(second.conflict, undefined)
  const prev = path.join(exportDir, writeCore.previousName(path.basename(first.path)))
  assert.equal(fs.readFileSync(prev, 'utf8'), firstContent, 'прошлая версия сохранена в .prev')
  assert.equal(second.readback, 'verified')
})

test('favorites:export: если каталог нельзя проверить (realpath), файл не пишется', async t => {
  const exportDir = fs.mkdtempSync(path.join(scratch, 'fav-unverified-'))
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, { config: exportConfig(exportDir) })
  const original = fs.realpathSync
  fs.realpathSync = () => {
    const error = new Error('access denied')
    error.code = 'EACCES'
    throw error
  }
  try {
    const result = await f.invoke('favorites:export')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'EXPORT_DIR_UNVERIFIED')
  } finally {
    fs.realpathSync = original
  }
  assert.deepEqual(fs.readdirSync(exportDir), [], 'при отказе проверить запись не начинается')
})

// --- DEV-приёмка: явный CHATHUB_DEV_EXPORT_OK вместо удалённых QA-путей ---
// Прод-защита не ослабляется: DEV-профиль без флага отвечает QA_DISABLED, а
// флаг действует только вместе с CHATHUB_DEV_DATA и ведёт обычным прод-путём.

function devProfile(t, prefix = 'mcp-dev-profile-') {
  const dir = fs.mkdtempSync(path.join(scratch, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('DEV без флага: экспорт, папка, коннекторы и «Избранное» отвечают QA_DISABLED', async t => {
  const profile = devProfile(t)
  const f = fixture(t, {
    mainEnv: { CHATHUB_DEV_DATA: profile },
    config: exportConfig(path.join(scratch, 'mcp-ipc-dev-off'))
  })
  const cases = [
    ['mcp:export', undefined],
    ['mcp:choose-dir', undefined],
    ['mcp:open-dir', undefined],
    ['favorites:export', undefined],
    ['mcp:connector-install', 'mm'],
    ['mcp:connector-connect', 'mm'],
    ['mcp:probe', 'mm']
  ]
  for (const [channel, arg] of cases) {
    const result = plain(await f.invoke(channel, arg))
    assert.deepEqual(result, { ok: false, code: 'QA_DISABLED' }, channel)
  }
  assert.equal(f.spawns.length, 0, 'мост и коннекторы не запускаются')
  assert.equal(f.dialogState.calls.length, 0, 'диалог выбора папки не открывается')
  assert.equal(f.saveState.calls.length, 0, 'диалог сохранения избранного не открывается')
  // План ничего не пишет и остаётся доступным панели.
  const plan = plain(await f.invoke('mcp:export-plan'))
  assert.equal(plan.ok, true)
})

test('CHATHUB_DEV_EXPORT_OK=1: DEV-выгрузка идёт прод-путём и пишет в каталог конфига', async t => {
  const profile = devProfile(t)
  const exportDir = fs.mkdtempSync(path.join(scratch, 'mcp-ipc-dev-on-'))
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const f = fixture(t, {
    mainEnv: { CHATHUB_DEV_DATA: profile, CHATHUB_DEV_EXPORT_OK: '1' },
    config: exportConfig(exportDir)
  })
  // Прод-путь запуска: каталог из подтверждённого конфига, без legacy QA-корня.
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  const child = f.children[0]
  const manifest = sentManifest(child)
  assert.equal(path.resolve(manifest.exportDir), path.resolve(exportDir), 'каталог берётся из конфига')
  f.closeChild(child, JSON.stringify(report) + '\n')
  const result = plain(await pending)
  assert.equal(result.ok, true)
  assert.deepEqual(result.files, report.files)

  // Выбор папки снова живой: путь приходит из диалога и проходит проверку main.
  const chosen = plain(await f.invoke('mcp:choose-dir'))
  assert.equal(chosen.ok, true)
  assert.equal(chosen.canceled, false)
  assert.equal(path.resolve(chosen.path), path.resolve(path.join(f.dir, 'chosen')))

  // «Избранное» пишется обычной записью (.prev/суффикс), без DEV-исключений.
  const favorites = plain(await f.invoke('favorites:export'))
  assert.equal(favorites.ok, true)
  assert.equal(favorites.readback, 'verified')
  assert.equal(path.dirname(path.resolve(favorites.path)), path.resolve(exportDir))
})

test('A-16: DEV one-tg без QA-модуля возвращает QA_SCOPE_BLOCKED, а не PLAN_FAILED', async t => {
  const profile = devProfile(t)
  const f = fixture(t, {
    mainEnv: { CHATHUB_DEV_DATA: profile, CHATHUB_DEV_EXPORT_OK: '1' },
    config: exportConfig(path.join(scratch, 'mcp-ipc-dev-one-tg'), { mcpExportAll: false })
  })
  const qa = plain(await f.invoke('mcp:qa-tg-plan', { mode: 'one-tg', pinId: 'p1' }))
  assert.deepEqual(qa, { ok: false, code: 'QA_SCOPE_BLOCKED' })
})

test('CHATHUB_DEV_EXPORT_OK без CHATHUB_DEV_DATA не включает DEV-режим', async t => {
  const exportDir = path.join(scratch, 'mcp-ipc-prod-flag')
  const f = fixture(t, {
    mainEnv: { CHATHUB_DEV_EXPORT_OK: '1' },
    config: exportConfig(exportDir)
  })
  // QA-канал остаётся закрытым: флаг без DEV-профиля ничего не разрешает.
  const qa = plain(await f.invoke('mcp:qa-tg-plan', { mode: 'one-tg', pinId: 'p1' }))
  assert.equal(qa.ok, false)
  assert.equal(qa.code, 'QA_SCOPE_BLOCKED')
  // Обычная прод-выгрузка не изменилась: тот же путь, тот же каталог.
  const pending = f.invoke('mcp:export')
  await waitChildren(f, 1)
  const manifest = sentManifest(f.children[0])
  assert.equal(path.resolve(manifest.exportDir), path.resolve(exportDir))
  f.closeChild(f.children[0], JSON.stringify(report) + '\n')
  const result = plain(await pending)
  assert.equal(result.ok, true)
})
