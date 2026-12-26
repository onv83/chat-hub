'use strict'
// Контроли памяти сервисов в главном процессе: строгие булевы настройки
// serviceBackgroundThrottling / serviceIdleUnload / serviceMemoryGuard
// (+ legacy serviceMemorySaver) и санированный metrics-мост
// service-memory:metrics. Метрики Electron MemoryInfo выражены в KiB
// (privateBytes предпочтительнее workingSetSize, ноль валиден), а ассоциация
// guest↔сервис возникает только на did-attach-webview по точному совпадению
// guest.session === session.fromPartition(service.partition) — без очередей,
// таймаутов и порядка вложений. Харнесс повторяет tests/config-persistence.mjs:
// в vm исполняется НАСТОЯЩИЙ исходник main.js (не копия), а preload.js
// проверяется отдельным vm-харнессом с подменённым contextBridge/ipcRenderer.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
const preloadSource = fs.readFileSync(path.join(root, 'preload.js'), 'utf8')
// стаб child_process: mcp-экспорт в этих кейсах не запускается, но main.js
// требует модуль при загрузке — spawn не должен ничего порождать
const childProcessStub = {
  spawn: () => ({ stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {}, pid: 0, killed: false }),
  execFile: () => {}
}
const scratch = path.join(process.env.LOCALAPPDATA || path.dirname(root), 'hermes/cache/scratch')
fs.mkdirSync(scratch, { recursive: true })
const KIB = 1024

function fixture(t, initial, backup, faults = {}, opts = {}) {
  const dir = fs.mkdtempSync(path.join(scratch, 'sms-config-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const target = path.join(dir, 'config.json')
  if (initial !== undefined) fs.writeFileSync(target, initial)
  if (backup !== undefined) fs.writeFileSync(target + '.bak', backup)
  const handlers = new Map(), notices = [], ready = [], windows = [], timers = []
  const appEvents = new Map()
  const contentsList = []
  let contentsSeq = 0
  const metricsState = { value: opts.metrics === undefined ? [] : opts.metrics, reads: 0 }
  const shellUrl = pathToFileURL(path.join(root, 'index.html')).href
  // сессии мемоизированы по partition: session.fromPartition должен возвращать
  // один и тот же объект для одной строки partition (как и настоящий Electron)
  const sessionsByPartition = new Map()
  const partitionSession = partition => {
    const key = String(partition)
    if (!sessionsByPartition.has(key)) {
      sessionsByPartition.set(key, { partition: key, setProxy() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} })
    }
    return sessionsByPartition.get(key)
  }
  function emitApp(name, ...args) { for (const fn of appEvents.get(name) || []) fn(...args) }
  class FakeContents {
    constructor(type, url = 'about:blank') {
      this.contentsType = type
      this.contentsUrl = url
      this.wcId = ++contentsSeq
      this.events = new Map()
      contentsList.push(this)
      emitApp('web-contents-created', {}, this)
    }
    getType() { return this.contentsType }
    getURL() { return this.contentsUrl }
    isDestroyed() { return false }
    on(name, fn) { this.events.set(name, [...(this.events.get(name) || []), fn]) }
    once(name, fn) { this.on(name, fn) }
    emit(name, ...args) { for (const fn of this.events.get(name) || []) fn(...args) }
    setWindowOpenHandler() {}
  }
  class FakeWindow {
    static getAllWindows() { return windows }
    constructor() {
      this.events = {}
      this.webContents = new FakeContents('window', shellUrl)
      windows.push(this)
    }
    on(name, fn) { this.events[name] = fn }
    isMaximized() { return false }
    getBounds() { return { x: 1, y: 2, width: 1100, height: 900 } }
    loadFile() {}
    setBounds() {}
    setOverlayIcon() {}
  }
  const shellFrame = { url: shellUrl }
  const shellSender = { getType: () => 'window', getURL: () => shellUrl, mainFrame: shellFrame }
  const electron = {
    app: {
      commandLine: { appendSwitch() {} }, getPath: () => dir,
      on: (name, fn) => appEvents.set(name, [...(appEvents.get(name) || []), fn]),
      requestSingleInstanceLock: () => true, setAppUserModelId() {},
      whenReady: () => ({ then: fn => { ready.push(fn); return { catch() {} } } }),
      getAppMetrics: () => { metricsState.reads++; return typeof metricsState.value === 'function' ? metricsState.value() : metricsState.value }
    },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    nativeTheme: {},
    dialog: { showErrorBox: (...args) => notices.push(args) },
    BrowserWindow: FakeWindow,
    session: { fromPartition: partitionSession },
    webContents: { getAllWebContents: () => contentsList.slice(), fromId: id => contentsList.find(c => c.wcId === id) || null }
  }
  const ctx = vm.createContext({
    require: n => n === 'electron' ? electron : n === 'fs' ? new Proxy(fs, { get: (o, k) => faults[k] || o[k] }) : n === 'path' ? path : n === 'url' ? { pathToFileURL } : n === 'os' ? require('os') : n === 'crypto' ? require('crypto') : n === 'child_process' ? childProcessStub : n === './guest-notification-policy' ? require('../guest-notification-policy') : n === './service-proxy' ? require('../service-proxy') : (() => { throw Error(n) })(),
    process: { env: {}, pid: process.pid, platform: process.platform },
    console: { error: (...a) => notices.push(a), warn: (...a) => notices.push(a) },
    URL,
    __dirname: root,
    setTimeout: fn => timers.push(fn),
    clearTimeout() {}
  })
  vm.runInContext(source, ctx, { filename: path.join(root, 'main.js') })
  // P3-01: isShellSender проверяет членство в коллекции shell-окон: фикстура
  // регистрирует свой webContents так же, как это делает createWindow.
  vm.runInContext('shellContents', ctx).add(shellSender)
  const event = () => ({ sender: shellSender, senderFrame: shellFrame })
  return {
    target, dir, notices, faults, ctx, windows, timers, shellSender, shellFrame,
    Contents: FakeContents, contentsList, sessionOf: partitionSession,
    setMetrics: value => { metricsState.value = value; metricsState.reads = 0 },
    metricsReads: () => metricsState.reads,
    channels: () => [...handlers.keys()],
    get: () => handlers.get('config:get')(event()),
    save: cfg => handlers.get('config:save')(event(), cfg),
    reload: () => vm.runInContext('loadConfig()', ctx),
    invoke: (name, ev, ...args) => handlers.get(name)(ev, ...args),
    // Регистрация роли/экземпляра привязанного гостя — тем же shell-событием.
    register: (guestOrId, role, instance) => handlers.get('webview:register')(event(), {
      webContentsId: typeof guestOrId === 'number' ? guestOrId : guestOrId && guestOrId.wcId,
      role,
      instance
    }),
    openShell: () => { vm.runInContext('createWindow()', ctx); return windows[windows.length - 1].webContents },
    metrics: () => handlers.get('service-memory:metrics')(event())
  }
}

function makeGuest(f, { pid = 0, url = 'about:blank', destroyed = false, throwPid = false, ses } = {}) {
  const guest = new f.Contents('webview', url)
  guest.id = 777001                          // webContents id — не должен попадать в ответ
  guest.title = 'SENTINEL-GUEST-TITLE'
  if (ses === null) { /* свойства session нет вовсе — guest без идентичности */}
  else guest.session = ses === undefined ? 'SENTINEL-GUEST-SESSION' : ses
  if (throwPid) guest.getOSProcessId = () => { throw new Error('SENTINEL-PID-THROW') }
  else guest.getOSProcessId = () => pid
  if (destroyed) guest.isDestroyed = () => true
  return guest
}

function attachWebview(f, host, params, guest, registration) {
  const ev = { prevented: false, preventDefault() { this.prevented = true } }
  const prefs = {}
  host.emit('will-attach-webview', ev, prefs, params)
  if (!ev.prevented && guest !== undefined) {
    host.emit('did-attach-webview', {}, guest)
    // Рендерер сразу сообщает роль и экземпляр уже привязанного гостя.
    if (registration !== false) {
      const role = registration && registration.role ? registration.role : 'service'
      const instance = registration && registration.instance ? registration.instance : 'instance:' + guest.wcId
      f.register(guest, role, instance)
    }
  }
  return { ev, prefs }
}

function instancesOf(res) {
  return Array.isArray(res && res.instances) ? res.instances : []
}

function instanceOf(res, id, role) {
  return instancesOf(res).find(entry => entry.id === id && (!role || entry.role === role)) || null
}

function memoryOf(res, id, role) {
  const entry = instanceOf(res, id, role)
  return entry ? entry.memoryMiB : undefined
}

// Компактный вид без токена экземпляра: токен проверяется отдельно там, где
// важна привязка к конкретной вьюхе.
function compactInstances(res) {
  return Array.from(instancesOf(res), entry => ({ id: entry.id, role: entry.role, memoryMiB: entry.memoryMiB }))
}

const good = JSON.stringify({ services: [], pinned: [], future: { nested: ['keep'] } })
const metricsServices = JSON.stringify({
  services: [
    { id: 'mm', name: 'SENTINEL-NAME-MM', url: 'https://mm.fixture.invalid/', partition: 'persist:mm' },
    { id: 'tg', name: 'SENTINEL-NAME-TG', url: 'https://tg.fixture.invalid/', partition: 'persist:tg' }
  ],
  pinned: []
})
// два настроенных сервиса на одном partition: точное совпадение сессии
// перестаёт быть единственным — привязка обязана не возникать
const duplicatePartitionServices = JSON.stringify({
  services: [
    { id: 'mm', name: 'SENTINEL-NAME-MM', url: 'https://mm.fixture.invalid/', partition: 'persist:mm' },
    { id: 'mm2', name: 'SENTINEL-NAME-MM2', url: 'https://mm2.fixture.invalid/', partition: 'persist:mm' }
  ],
  pinned: []
})
const MM = { src: 'https://mm.fixture.invalid/', partition: 'persist:mm' }
const TG = { src: 'https://tg.fixture.invalid/', partition: 'persist:tg' }
// Electron MemoryInfo в KiB: record(pid, mib) — процесс, занявший mib MiB
function record(pid, mib, extra = {}) {
  return { pid, type: 'SENTINEL-TYPE-' + pid, name: 'SENTINEL-PROC-' + pid, creationTime: 1, cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: mib * KIB }, ...extra }
}

test('serviceMemorySaver absent in an old config resolves to false', async t => {
  const f = fixture(t, good)
  assert.equal(f.get().serviceMemorySaver, false)
})

test('literal true and false survive validation, save and reload', async t => {
  const f = fixture(t, good)
  assert.equal(await f.save({ ...f.get(), serviceMemorySaver: true }), true)
  assert.equal(f.get().serviceMemorySaver, true)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).serviceMemorySaver, true)
  assert.equal(f.reload().serviceMemorySaver, true)
  assert.equal(await f.save({ ...f.get(), serviceMemorySaver: false }), true)
  assert.equal(f.get().serviceMemorySaver, false)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).serviceMemorySaver, false)
  assert.equal(f.reload().serviceMemorySaver, false)
})

test('non-boolean serviceMemorySaver values never enable the setting', async t => {
  const f = fixture(t, good)
  for (const bad of ['true', 1, null, [], {}]) {
    await assert.rejects(f.save({ ...f.get(), serviceMemorySaver: bad }), /Некорректный формат настроек/)
    assert.equal(fs.readFileSync(f.target, 'utf8'), good)
    assert.equal(f.get().serviceMemorySaver, false)
  }
})

test('non-boolean serviceMemorySaver on disk follows the malformed-config fallback', async t => {
  const broken = JSON.stringify({ services: [], pinned: [], serviceMemorySaver: 'true' })
  const f = fixture(t, broken)
  assert.equal(f.get().serviceMemorySaver, false)
  await assert.rejects(f.save({ ...f.get(), theme: 'light' }))
  assert.equal(fs.readFileSync(f.target, 'utf8'), broken)
  assert.ok(f.notices.length)
})

test('unrelated config fields keep their exact existing behavior', async t => {
  const f = fixture(t, good)
  // объект из vm-контекста: сравнение через JSON, как в tests/config-persistence.mjs
  assert.equal(JSON.stringify(f.get().future), JSON.stringify({ nested: ['keep'] }))
  await assert.rejects(f.save({ ...f.get(), favPreviewVisible: 'false' }), /Некорректный формат настроек/)
  assert.equal(await f.save({ ...f.get(), theme: 'light', serviceMemorySaver: true }), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.deepEqual(saved.future, { nested: ['keep'] })
  assert.equal(saved.theme, 'light')
  assert.equal(saved.serviceMemorySaver, true)
  assert.equal(fs.readFileSync(f.target + '.bak', 'utf8'), good)
})

test('unknown legacy tgBackgroundIndex config data survives load save and reload unchanged', async t => {
  const legacy = JSON.stringify({ services: [], pinned: [], tgBackgroundIndex: true })
  const f = fixture(t, legacy)
  assert.equal(f.get().tgBackgroundIndex, true)
  assert.equal(await f.save({ ...f.get(), theme: 'light' }), true)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).tgBackgroundIndex, true)
  assert.equal(f.reload().tgBackgroundIndex, true)
})

test('IPC sender checks stay in force for the new field', async t => {
  const f = fixture(t, good)
  const guest = { sender: { getType: () => 'webview', getURL: () => 'https://example.test/' } }
  assert.throws(() => f.invoke('config:get', guest), /Unauthorized IPC sender/)
  await assert.rejects(f.invoke('config:save', guest, { ...f.get(), serviceMemorySaver: true }), /Unauthorized IPC sender/)
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
})

/* ---------- новые строгие булевы настройки жизненного цикла ---------- */

test('old configs missing the three new lifecycle keys resolve all of them to false', async t => {
  const f = fixture(t, good)
  assert.equal(f.get().serviceBackgroundThrottling, false)
  assert.equal(f.get().serviceIdleUnload, false)
  assert.equal(f.get().serviceMemoryGuard, false)
})

test('literal booleans of the new keys survive validation, save and reload', async t => {
  const f = fixture(t, good)
  assert.equal(await f.save({ ...f.get(), serviceBackgroundThrottling: true, serviceIdleUnload: true, serviceMemoryGuard: true }), true)
  const cfg = f.get()
  assert.equal(cfg.serviceBackgroundThrottling, true)
  assert.equal(cfg.serviceIdleUnload, true)
  assert.equal(cfg.serviceMemoryGuard, true)
  const onDisk = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.equal(onDisk.serviceBackgroundThrottling, true)
  assert.equal(onDisk.serviceIdleUnload, true)
  assert.equal(onDisk.serviceMemoryGuard, true)
  const reloaded = f.reload()
  assert.equal(reloaded.serviceBackgroundThrottling, true)
  assert.equal(reloaded.serviceIdleUnload, true)
  assert.equal(reloaded.serviceMemoryGuard, true)
  assert.equal(await f.save({ ...f.get(), serviceIdleUnload: false }), true)
  assert.equal(JSON.parse(fs.readFileSync(f.target, 'utf8')).serviceIdleUnload, false)
  assert.equal(f.reload().serviceIdleUnload, false)
})

test('non-boolean values of the new keys never reach disk', async t => {
  const f = fixture(t, good)
  for (const key of ['serviceBackgroundThrottling', 'serviceIdleUnload', 'serviceMemoryGuard']) {
    for (const bad of ['true', 'off', 1, 0, null, [], {}, [false], { enabled: true }]) {
      await assert.rejects(f.save({ ...f.get(), [key]: bad }), /Некорректный формат настроек/)
    }
  }
  assert.equal(fs.readFileSync(f.target, 'utf8'), good)
  const cfg = f.get()
  assert.equal(cfg.serviceBackgroundThrottling, false)
  assert.equal(cfg.serviceIdleUnload, false)
  assert.equal(cfg.serviceMemoryGuard, false)
})

test('non-boolean new key on disk follows the malformed-config fallback', async t => {
  const broken = JSON.stringify({ services: [], pinned: [], serviceMemoryGuard: 'off' })
  const f = fixture(t, broken)
  assert.equal(f.get().serviceBackgroundThrottling, false)
  assert.equal(f.get().serviceIdleUnload, false)
  assert.equal(f.get().serviceMemoryGuard, false)
  await assert.rejects(f.save({ ...f.get(), theme: 'light' }))
  assert.equal(fs.readFileSync(f.target, 'utf8'), broken)
  assert.ok(f.notices.length)
})

test('legacy serviceMemorySaver true stays valid, persisted and unlinked from the new controls', async t => {
  const legacy = JSON.stringify({ services: [], pinned: [], serviceMemorySaver: true })
  const f = fixture(t, legacy)
  const cfg = f.get()
  assert.equal(cfg.serviceMemorySaver, true)
  assert.equal(cfg.serviceBackgroundThrottling, false)
  assert.equal(cfg.serviceIdleUnload, false)
  assert.equal(cfg.serviceMemoryGuard, false)
  // включение новой настройки не удаляет, не мигрирует и не «переносит» legacy-флаг
  assert.equal(await f.save({ ...cfg, serviceMemoryGuard: true }), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.equal(saved.serviceMemorySaver, true)
  assert.equal(saved.serviceMemoryGuard, true)
  const reloaded = f.reload()
  assert.equal(reloaded.serviceMemorySaver, true)
  assert.equal(reloaded.serviceMemoryGuard, true)
  // и legacy-флаг сам по себе не включает новые политики
  assert.equal(reloaded.serviceBackgroundThrottling, false)
  assert.equal(reloaded.serviceIdleUnload, false)
})

/* ---------- поверхность IPC главного процесса ---------- */

test('main removes trusted-input IPC and keeps config theme focus diagnostics and memory metrics', async t => {
  const f = fixture(t, good)
  assert.deepEqual(f.channels().sort(), [
    'app:delivery-check', 'app:version', 'config:get', 'config:path', 'config:save',
    'diagnostics:telemost-connection', 'favorites:export', 'mcp:cancel', 'mcp:choose-dir',
    'mcp:connector-connect', 'mcp:connector-install', 'mcp:connector-status',
    'mcp:connector-token-clear', 'mcp:connector-token-set', 'mcp:connector-token-status',
    'mcp:export', 'mcp:export-plan', 'mcp:export-settings', 'mcp:export-status',
    'mcp:open-dir', 'mcp:prefetch-progress', 'mcp:probe', 'mcp:qa-tg-plan',
    'send-api:cdp-click', 'send-api:fill-dialog', 'send-api:result', 'send-api:set-file-input', 'service-memory:metrics', 'service:notices', 'service:retry-load', 'theme:set-source', 'webview:register', 'win:focused'
  ])
})

test('removed input IPC channels reject shell and guest renderer attempts', async t => {
  const f = fixture(t, good)
  const shellEvent = { sender: f.shellSender, senderFrame: f.shellFrame }
  const guestEvent = { sender: { getType: () => 'webview', getURL: () => 'https://mm.fixture.invalid/' } }
  for (const channel of ['input:click', 'input:text', 'input:key', 'input:wheel']) {
    await assert.rejects(async () => f.invoke(channel, shellEvent, { wcId: 1 }), undefined, channel + ' shell')
    await assert.rejects(async () => f.invoke(channel, guestEvent, { wcId: 1 }), undefined, channel + ' guest')
  }
})

/* ---------- metrics IPC: только главный фрейм оболочки ---------- */

test('service-memory:metrics rejects guest, shell subframe and foreign window senders', async t => {
  const f = fixture(t, good)
  const guestEvent = { sender: { getType: () => 'webview', getURL: () => 'https://mm.fixture.invalid/' } }
  const subframeEvent = { sender: f.shellSender, senderFrame: { url: f.shellFrame.url } }
  const foreignFrame = { url: 'https://evil.example/' }
  const foreignEvent = { sender: { getType: () => 'window', getURL: () => 'https://evil.example/', mainFrame: foreignFrame }, senderFrame: foreignFrame }
  assert.throws(() => f.invoke('service-memory:metrics', guestEvent), /Unauthorized IPC sender/)
  assert.throws(() => f.invoke('service-memory:metrics', subframeEvent), /Unauthorized IPC sender/)
  assert.throws(() => f.invoke('service-memory:metrics', foreignEvent), /Unauthorized IPC sender/)
  // отказ происходит до чтения метрик
  assert.equal(f.metricsReads(), 0)
})

test('webview:register accepts only a shell-owned bound guest with a valid role and instance', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  f.setMetrics([record(100, 300)])
  const guest = makeGuest(f, { pid: 100, ses: f.sessionOf('persist:mm') })
  attachWebview(f, host, MM, guest, false) // привязан, но роль ещё не зарегистрирована
  const payload = { webContentsId: guest.wcId, role: 'pin', instance: 'pin:p1:9' }
  const guestEvent = { sender: { getType: () => 'webview', getURL: () => 'https://mm.fixture.invalid/' } }
  assert.throws(() => f.invoke('webview:register', guestEvent, payload), /Unauthorized IPC sender/)
  const unregistered = f.metrics()
  assert.deepEqual(compactInstances(unregistered), [{ id: 'mm', role: 'unknown', memoryMiB: 300 }])
  assert.equal(instanceOf(unregistered, 'mm', 'unknown').instance, '', 'no role or instance is invented before registration')
  assert.equal(f.register(guest, 'collector', 'collector:1'), false, 'unknown role rejected')
  assert.equal(f.register(guest, 'pin', 'bad instance with spaces'), false, 'invalid instance rejected')
  assert.equal(f.register(guest, 'pin', 'pin:p1:9'), true)
  const res = f.metrics()
  assert.deepEqual(compactInstances(res), [{ id: 'mm', role: 'pin', memoryMiB: 300 }])
  assert.equal(instanceOf(res, 'mm', 'pin').instance, 'pin:p1:9')

  // Непривязанный гость (сессия не совпадает) и уничтоженный гость не
  // получают роль, даже если регистрация пришла из оболочки.
  const unbound = makeGuest(f, { pid: 101, ses: { alien: 'SENTINEL-ALIEN-SESSION' } })
  host.emit('did-attach-webview', {}, unbound)
  assert.equal(f.register(unbound, 'service', 'service:mm:unbound'), false)
  const destroyed = makeGuest(f, { pid: 102, destroyed: true, ses: f.sessionOf('persist:mm') })
  host.emit('did-attach-webview', {}, destroyed)
  assert.equal(f.register(destroyed, 'service', 'service:mm:destroyed'), false)
  // Окно-оболочка само не является webview.
  assert.equal(f.register(f.windows[0].webContents, 'service', 'service:window:1'), false)
})

/* ---------- политика will-attach-webview ---------- */

test('a validated attach keeps the shell-host policy and its security hardening', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  const { ev, prefs } = attachWebview(f, host, MM, makeGuest(f, { pid: 4242, ses: f.sessionOf('persist:mm') }))
  assert.equal(ev.prevented, false)
  // политика will-attach-webview не ослаблена
  assert.equal(prefs.preload, undefined)
  assert.equal(prefs.nodeIntegration, false)
  assert.equal(prefs.partition, 'persist:mm')
  // чужой partition — will-attach отклонён, guest не существует
  const denied = attachWebview(f, host, { src: 'https://mm.fixture.invalid/', partition: 'persist:unknown' })
  assert.equal(denied.ev.prevented, true)
  // чужой хост (не оболочка) — will-attach отклонён
  const foreignHost = new f.Contents('window', 'https://evil.example/')
  const deniedHost = attachWebview(f, foreignHost, MM, makeGuest(f, { pid: 103 }))
  assert.equal(deniedHost.ev.prevented, true)
})

/* ---------- жизненный цикл привязки guest↔сервис ---------- */

test('a guest is attributed only through exact main-owned session identity, never the declared partition', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  f.setMetrics([record(100, 300), record(101, 700)])
  // will-attach провалидирован для TG, но реальная сессия guest — MM:
  // ассоциация определяется только совпадением guest.session, а не params
  attachWebview(f, host, TG, makeGuest(f, { pid: 100, ses: f.sessionOf('persist:mm') }))
  const res = f.metrics()
  assert.deepEqual(compactInstances(res), [{ id: 'mm', role: 'service', memoryMiB: 300 }])
  assert.equal(res.totalMiB, 1000)
})

test('an abandoned validated attach never poisons the next real guest', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  f.setMetrics([record(100, 300), record(101, 700)])
  // валидированный will-attach для MM, за которым did-attach так и не пришёл
  const abandoned = attachWebview(f, host, MM)
  assert.equal(abandoned.ev.prevented, false)
  // следующий реальный guest — TG: брошенное вложение MM не должно связывать его с MM
  attachWebview(f, host, TG, makeGuest(f, { pid: 101, ses: f.sessionOf('persist:tg') }))
  let res = f.metrics()
  assert.deepEqual(compactInstances(res), [{ id: 'tg', role: 'service', memoryMiB: 700 }])
  // и реальный guest MM после этого всё равно корректен
  attachWebview(f, host, MM, makeGuest(f, { pid: 100, ses: f.sessionOf('persist:mm') }))
  res = f.metrics()
  assert.equal(memoryOf(res, 'mm'), 300)
  assert.equal(memoryOf(res, 'tg'), 700)
  assert.equal(res.totalMiB, 1000)
})

test('repeated abandoned attachments do not shift later associations', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  f.setMetrics([record(100, 300), record(101, 700)])
  attachWebview(f, host, MM) // брошенные вложения
  attachWebview(f, host, MM)
  attachWebview(f, host, MM)
  attachWebview(f, host, TG)
  // очередь из брошенных вложений не отравляет реального guest TG
  attachWebview(f, host, TG, makeGuest(f, { pid: 101, ses: f.sessionOf('persist:tg') }))
  const res = f.metrics()
  assert.deepEqual(compactInstances(res), [{ id: 'tg', role: 'service', memoryMiB: 700 }])
  assert.equal(res.totalMiB, 1000)
})

test('a guest without a session identity is safely omitted and never restarts metric collection', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  f.setMetrics([record(100, 300), record(101, 50)])
  // свойства session нет вовсе
  attachWebview(f, host, MM, makeGuest(f, { pid: 100, ses: null }))
  // сессия-объект, не совпадающая ни с одним настроенным сервисом
  attachWebview(f, host, TG, makeGuest(f, { pid: 101, ses: { alien: 'SENTINEL-ALIEN-SESSION' } }))
  const res = f.metrics()
  assert.equal(instancesOf(res).length, 0)
  // totalMiB агрегирует всё дерево метрик независимо от привязки
  assert.equal(res.totalMiB, 350)
  // одно чтение getAppMetrics на снимок: никакого «перезапуска» сборщика по догадке
  assert.equal(f.metricsReads(), 1)
})

test('an ambiguous session shared by two configured services leaves the guest unattributed', async t => {
  const f = fixture(t, duplicatePartitionServices)
  const host = f.openShell()
  f.setMetrics([record(100, 300)])
  // два настроенных сервиса делят один partition — совпадение не единственно
  attachWebview(f, host, { src: 'https://mm.fixture.invalid/', partition: 'persist:mm' }, makeGuest(f, { pid: 100, ses: f.sessionOf('persist:mm') }))
  const res = f.metrics()
  assert.equal(instancesOf(res).length, 0)
  assert.equal(res.totalMiB, 300)
})

test('guest URLs titles and renderer-supplied claims never influence the association', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  f.setMetrics([record(100, 300), record(101, 700)])
  // URL гостя указывает на MM, реальная сессия — TG: побеждает сессия, не URL
  attachWebview(f, host, MM, makeGuest(f, { pid: 101, url: 'https://mm.fixture.invalid/chat/mm', ses: f.sessionOf('persist:tg') }))
  let res = f.metrics()
  assert.deepEqual(compactInstances(res), [{ id: 'tg', role: 'service', memoryMiB: 700 }])
  // рендерер не может протолкнуть свою ассоциацию аргументами канала
  const shellEvent = { sender: f.shellSender, senderFrame: f.shellFrame }
  res = f.invoke('service-memory:metrics', shellEvent, { serviceId: 'mm', pid: 100, partition: 'persist:mm' })
  assert.deepEqual(compactInstances(res), [{ id: 'tg', role: 'service', memoryMiB: 700 }])
  assert.equal(res.totalMiB, 1000)
})

test('denied unattached unknown or broken guests never appear in the snapshot', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  f.setMetrics([record(100, 300), record(101, 700), record(102, 900), record(103, 950), record(104, 800)])
  // неизвестный guest: сессия не совпадает ни с одним настроенным сервисом
  host.emit('did-attach-webview', {}, makeGuest(f, { pid: 101 }))
  // чужой partition — will-attach отклонён, guest не существует
  const denied = attachWebview(f, host, { src: 'https://mm.fixture.invalid/', partition: 'persist:unknown' })
  assert.equal(denied.ev.prevented, true)
  // чужой хост (не оболочка) — will-attach отклонён
  const foreignHost = new f.Contents('window', 'https://evil.example/')
  const deniedHost = attachWebview(f, foreignHost, MM, makeGuest(f, { pid: 103 }))
  assert.equal(deniedHost.ev.prevented, true)
  // привязанные, но бесполезные guests: pid сломан / отсутствует в метриках / уничтожен
  attachWebview(f, host, MM, makeGuest(f, { pid: -1, ses: f.sessionOf('persist:mm') }))
  attachWebview(f, host, MM, makeGuest(f, { throwPid: true, ses: f.sessionOf('persist:mm') }))
  attachWebview(f, host, MM, makeGuest(f, { pid: 102, destroyed: true, ses: f.sessionOf('persist:mm') }))
  attachWebview(f, host, MM, makeGuest(f, { pid: 404, ses: f.sessionOf('persist:mm') }))
  // валидированный will-attach, после которого did-attach так и не пришёл:
  // неприкреплённое вложение не порождает привязки (did-attach за ним не следует)
  const pending = attachWebview(f, host, MM)
  assert.equal(pending.ev.prevented, false)
  const res = f.metrics()
  assert.equal(instancesOf(res).length, 0)
  // totalMiB агрегирует всё дерево метрик независимо от привязки
  assert.equal(res.totalMiB, 3650)
})

test('each mapped guest reports its own role and instance instead of a role-blind service maximum', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  f.setMetrics([record(100, 300), record(101, 700), record(102, 50), record(7, 32)])
  attachWebview(f, host, MM, makeGuest(f, { pid: 100, ses: f.sessionOf('persist:mm') }), { role: 'service', instance: 'service:mm:collector' })
  attachWebview(f, host, MM, makeGuest(f, { pid: 101, ses: f.sessionOf('persist:mm') }), { role: 'pin', instance: 'pin:p1:1' })
  attachWebview(f, host, TG, makeGuest(f, { pid: 102, ses: f.sessionOf('persist:tg') }), { role: 'service', instance: 'service:tg:collector' })
  const res = f.metrics()
  assert.deepEqual(compactInstances(res), [
    { id: 'mm', role: 'pin', memoryMiB: 700 },
    { id: 'mm', role: 'service', memoryMiB: 300 },
    { id: 'tg', role: 'service', memoryMiB: 50 }
  ])
  assert.equal(instanceOf(res, 'mm', 'pin').instance, 'pin:p1:1')
  assert.equal(instanceOf(res, 'mm', 'service').instance, 'service:mm:collector')
  assert.equal(res.totalMiB, 1082)
})

test('a mapped guest disappears once its service leaves the config', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  attachWebview(f, host, MM, makeGuest(f, { pid: 100, ses: f.sessionOf('persist:mm') }))
  f.setMetrics([record(100, 64), record(2, 32)])
  assert.equal(instancesOf(f.metrics()).length, 1)
  const cfg = JSON.parse(JSON.stringify(f.get()))
  cfg.services = cfg.services.filter(s => s.id !== 'mm')
  assert.equal(await f.save(cfg), true)
  const res = f.metrics()
  assert.equal(instancesOf(res).length, 0)
  assert.equal(res.totalMiB, 96)
})

/* ---------- форма ответа и санитизация ---------- */

test('metrics response carries exactly the sanitized shape and no identity', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  f.setMetrics([record(4242, 512), record(7, 50)])
  attachWebview(f, host, MM, makeGuest(f, { pid: 4242, url: 'https://sentinel-url.example/private?token=1', ses: f.sessionOf('persist:mm') }), { role: 'service', instance: 'service:mm:1' })
  const res = f.metrics()
  assert.deepEqual(Object.keys(res).sort(), ['instances', 'totalMiB'])
  for (const entry of res.instances) {
    assert.deepEqual(Object.keys(entry).sort(), ['id', 'instance', 'memoryMiB', 'role'])
    assert.equal(Number.isInteger(entry.memoryMiB), true)
    assert.equal(entry.role, 'service')
    assert.equal(entry.instance, 'service:mm:1')
  }
  assert.equal(Number.isInteger(res.totalMiB), true)
  const json = JSON.stringify(res)
  assert.equal(json.includes('SENTINEL'), false, 'никаких сенсорных строк фикстуры')
  assert.equal(json.includes('4242'), false, 'PID не попадает в ответ')
  assert.equal(json.toLowerCase().includes('pid'), false, 'поля pid быть не может')
  assert.equal(json.includes('sentinel-url.example'), false, 'URL гостя не попадает в ответ')
})

/* ---------- единицы KiB, выбор метрики, пороги и дубликаты ---------- */

test('KiB metric values report exact MiB with no factor-1024 underreporting', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  attachWebview(f, host, MM, makeGuest(f, { pid: 4242, ses: f.sessionOf('persist:mm') }))
  // Electron MemoryInfo сообщает KiB: 262144 KiB — это 256 MiB, а не 0
  f.setMetrics([{ pid: 4242, type: 'Tab', memory: { workingSetSize: 256 * KIB } }, record(7, 1)])
  const res = f.metrics()
  assert.equal(memoryOf(res, 'mm'), 256)
  assert.equal(res.totalMiB, 257)
  // 1023 KiB — меньше одного MiB
  f.setMetrics([{ pid: 4242, type: 'Tab', memory: { workingSetSize: 1023 } }])
  assert.equal(memoryOf(f.metrics(), 'mm'), 0)
  assert.equal(f.metrics().totalMiB, 0)
})

test('privateBytes is preferred over workingSetSize and an exact zero is valid', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  attachWebview(f, host, MM, makeGuest(f, { pid: 100, ses: f.sessionOf('persist:mm') }))
  attachWebview(f, host, TG, makeGuest(f, { pid: 101, ses: f.sessionOf('persist:tg') }))
  f.setMetrics([
    record(100, 500, { memory: { privateBytes: 200 * KIB, workingSetSize: 500 * KIB } }),
    record(101, 500, { memory: { privateBytes: 0, workingSetSize: 500 * KIB } })
  ])
  const res = f.metrics()
  // privateBytes предпочтительнее workingSetSize
  assert.equal(memoryOf(res, 'mm'), 200)
  // ноль в privateBytes валиден: fallback на workingSetSize не выполняется
  assert.equal(memoryOf(res, 'tg'), 0)
  // total суммирует те же выбранные значения, без второго выбора метрики
  assert.equal(res.totalMiB, 200)
})

test('missing invalid or negative privateBytes falls back to workingSetSize and fabricates nothing', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  attachWebview(f, host, MM, makeGuest(f, { pid: 100, ses: f.sessionOf('persist:mm') }))
  f.setMetrics([
    record(100, 500, { memory: { privateBytes: -12 * KIB, workingSetSize: 100 * KIB } }),
    record(101, 500, { memory: { privateBytes: Number.NaN, workingSetSize: 200 * KIB } }),
    record(102, 500, { memory: { privateBytes: 'SENTINEL-PRIVATE', workingSetSize: 300 * KIB } }),
    record(103, 500, { memory: { privateBytes: Number.POSITIVE_INFINITY, workingSetSize: 400 * KIB } }),
    record(104, 500, { memory: { privateBytes: 50 * KIB, workingSetSize: -1 } }),
    record(105, 500, { memory: { privateBytes: -1, workingSetSize: -1 } }),
    record(106, 500, { memory: { privateBytes: Number.NaN, workingSetSize: Number.NaN } })
  ])
  const res = f.metrics()
  assert.equal(memoryOf(res, 'mm'), 100)
  // total суммирует те же выбранные per-process KiB: 100+200+300+400+50;
  // записи без единой валидной метрики (105, 106) ничего не изобретают
  assert.equal(res.totalMiB, 1050)
})

test('KiB amounts floor to integer MiB and prove the 1536/3072 thresholds exactly', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  attachWebview(f, host, MM, makeGuest(f, { pid: 4242, ses: f.sessionOf('persist:mm') }))
  // на 1 KiB ниже порога рендерера 1536 MiB
  f.setMetrics([{ pid: 4242, type: 'Tab', memory: { workingSetSize: 1536 * KIB - 1 } }])
  let res = f.metrics()
  assert.equal(memoryOf(res, 'mm'), 1535)
  assert.equal(res.totalMiB, 1535)
  // ровно порог рендерера 1536 MiB; второй процесс на 1536 MiB даёт ровно 3072 MiB
  f.setMetrics([
    { pid: 4242, type: 'Tab', memory: { workingSetSize: 1536 * KIB } },
    { pid: 8, type: 'GPU', memory: { workingSetSize: 1536 * KIB } }
  ])
  res = f.metrics()
  assert.equal(memoryOf(res, 'mm'), 1536)
  assert.equal(res.totalMiB, 3072)
  // на 1 KiB ниже общего порога 3072 MiB
  f.setMetrics([{ pid: 9, type: 'Browser', memory: { workingSetSize: 3072 * KIB - 1 } }])
  res = f.metrics()
  assert.equal(res.totalMiB, 3071)
  assert.equal(instancesOf(res).length, 0)
  // два процесса по 1536 MiB без 1 KiB остаются ниже 3072 MiB
  f.setMetrics([
    { pid: 4242, type: 'Tab', memory: { workingSetSize: 1536 * KIB - 1 } },
    { pid: 10, type: 'Utility', memory: { workingSetSize: 1536 * KIB - 1 } }
  ])
  res = f.metrics()
  assert.equal(memoryOf(res, 'mm'), 1535)
  assert.equal(res.totalMiB, 3071)
})

test('duplicate PID records are counted once and never double the total', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  attachWebview(f, host, MM, makeGuest(f, { pid: 500, ses: f.sessionOf('persist:mm') }))
  f.setMetrics([record(500, 100), record(500, 900), record(600, 50)])
  let res = f.metrics()
  assert.equal(memoryOf(res, 'mm'), 100)
  assert.equal(res.totalMiB, 150)
  // первая выбранная запись закрепляет PID: privateBytes дубля не переигрывает выбор
  f.setMetrics([
    record(500, 100),
    record(500, 900, { memory: { privateBytes: 900 * KIB, workingSetSize: 950 * KIB } }),
    record(600, 50)
  ])
  res = f.metrics()
  assert.equal(memoryOf(res, 'mm'), 100)
  assert.equal(res.totalMiB, 150)
})

test('invalid negative or missing PID and memory records fabricate nothing', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  attachWebview(f, host, MM, makeGuest(f, { pid: 700, ses: f.sessionOf('persist:mm') }))
  f.setMetrics([
    null, 'SENTINEL-RECORD', 42, {},
    { pid: -1, memory: { workingSetSize: 10 * KIB } },
    { pid: 0, memory: { workingSetSize: 10 * KIB } },
    { pid: 700.5, memory: { workingSetSize: 10 * KIB } },
    { memory: { workingSetSize: 10 * KIB } },
    { pid: 701 },
    { pid: 702, memory: { workingSetSize: -10 * KIB } },
    { pid: 703, memory: { workingSetSize: Number.NaN } },
    { pid: 704, memory: { workingSetSize: 'SENTINEL-BYTES' } },
    { pid: 705, memory: null },
    { pid: 706, memory: 'SENTINEL-MEM' },
    { pid: 707, memory: { privateBytes: 'SENTINEL-PRIVATE', workingSetSize: 'SENTINEL-WSS' } },
    { pid: 700, memory: null },
    { pid: 700, type: 'Tab', memory: { workingSetSize: 64 * KIB } }
  ])
  const res = f.metrics()
  assert.deepEqual(compactInstances(res), [{ id: 'mm', role: 'service', memoryMiB: 64 }])
  assert.equal(res.totalMiB, 64)
})

test('metrics stays a safe empty snapshot when getAppMetrics fails or returns junk', async t => {
  const f = fixture(t, metricsServices)
  const host = f.openShell()
  attachWebview(f, host, MM, makeGuest(f, { pid: 100, ses: f.sessionOf('persist:mm') }))
  for (const junk of [() => { throw new Error('SENTINEL-METRICS-FAIL') }, undefined, 'SENTINEL-NOT-ARRAY', {}]) {
    f.setMetrics(junk)
    const res = f.metrics()
    assert.deepEqual(JSON.parse(JSON.stringify(res)), { instances: [], totalMiB: 0 })
  }
})

/* ---------- preload-мост ---------- */

test('preload removes trusted input and retains every non-input method including service memory metrics', async () => {
  const calls = []
  let exposedName = null, exposedApi = null
  const ctx = vm.createContext({
    require: n => n === 'electron' ? {
      contextBridge: { exposeInMainWorld: (name, api) => { exposedName = name; exposedApi = api } },
      ipcRenderer: { invoke: async (...args) => { calls.push(args); return 'SENTINEL-REPLY' } }
    } : (() => { throw Error(n) })(),
    console: { error() {} }
  })
  vm.runInContext(preloadSource, ctx, { filename: path.join(root, 'preload.js') })
  assert.equal(exposedName, 'hub')
  assert.deepEqual(Object.keys(exposedApi).sort(), [
    'configPath', 'deliveryCheck', 'favoritesExport', 'getConfig', 'getServiceMemoryMetrics', 'getServiceNotices', 'getVersion', 'isWinFocused',
    'mcpCancel', 'mcpChooseDir', 'mcpConnectorConnect', 'mcpConnectorInstall',
    'mcpConnectorStatus', 'mcpConnectorTokenClear', 'mcpConnectorTokenSet', 'mcpConnectorTokenStatus',
    'mcpExport', 'mcpExportPlan', 'mcpExportStatus',
    'mcpOpenDir', 'mcpPrefetchProgress', 'mcpProbe', 'mcpQaTgPlan', 'mcpSaveExportSettings',
    'onMcpProgress', 'onOpenService', 'onSendApiRequest', 'onServiceNotice', 'onServiceRecover', 'registerWebviewInstance',
    'reportTelemostConnection', 'retryServiceLoad', 'saveConfig', 'sendApiCdpClick', 'sendApiFillDialog', 'sendApiResult', 'sendApiSetFileInput', 'setThemeSource'
  ])
  assert.equal(typeof exposedApi.getServiceMemoryMetrics, 'function')
  assert.equal(exposedApi.getServiceMemoryMetrics.length, 0)
  assert.equal(typeof exposedApi.registerWebviewInstance, 'function')
  // лишние аргументы рендерера не доходят до канала
  assert.equal(await exposedApi.getServiceMemoryMetrics('sentinel-arg', 42), 'SENTINEL-REPLY')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['service-memory:metrics'])
  for (const method of ['trustedClick', 'trustedText', 'trustedKey', 'trustedWheel']) {
    assert.equal(Object.prototype.hasOwnProperty.call(exposedApi, method), false, method)
  }
})
