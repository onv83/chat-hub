// Общий стенд для контрактных тестов основного процесса ChatHub.
// В vm исполняется настоящий main.js: electron, child_process, os подменены,
// диалоги/сессии/окна — синтетические. Никакой сети и профиля пользователя.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const appRequire = createRequire(path.join(root, 'main.js'))
export const MAIN_SOURCE = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
export const ROOT = root
// Версия продукта берётся из package.json: стенд не должен фиксировать её
// числом, иначе контракт «main отдаёт версию поставки» устаревает на релизе.
export const APP_VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
const scratch = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'hermes/cache/scratch')
fs.mkdirSync(scratch, { recursive: true })

export function makeTempDir(t, prefix = 'app-main-') {
  const dir = fs.mkdtempSync(path.join(scratch, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeChild(pid = 5000) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = pid
  child.exitCode = null
  child.killed = false
  child.kill = () => { child.killed = true; child.exitCode = 0; return true }
  return child
}

/**
 * options:
 *  - config: объект, который будет записан в config.json профиля
 *  - configRaw: строка конфига как есть (для повреждённых файлов)
 *  - singleInstance: результат app.requestSingleInstanceLock (default true)
 *  - env: переменные окружения (по умолчанию пусто)
 *  - platform: process.platform внутри vm (default текущая)
 *  - portable: { resourcesPath, execPath }: включает portable-маркер
 *  - appDir: каталог приложения (default корень репозитория)
 *  - configDir: каталог профиля (default dir/profile); файл конфига там
 *  - writePortableMarker: создать portable.json в appDir
 *  - proxyProbe: async (endpoint) => boolean — детерминированная TCP-проба
 *    для тестов applyServiceProxies/fallback; без неё main использует net.
 */
export function loadMain(t, options = {}) {
  const dir = makeTempDir(t, options.prefix || 'app-main-')
  const appDir = options.appDir || root
  const configDir = options.configDir || path.join(dir, 'profile')
  fs.mkdirSync(configDir, { recursive: true })
  const configPath = path.join(configDir, 'config.json')
  if (options.configRaw !== undefined) fs.writeFileSync(configPath, options.configRaw)
  else if (options.config !== undefined) fs.writeFileSync(configPath, JSON.stringify(options.config))
  if (options.writePortableMarker) fs.writeFileSync(path.join(appDir, 'portable.json'), '{"product":"ChatHub"}\n')

  const paths = { userData: configDir, sessionData: configDir, appData: path.join(dir, 'appdata'), temp: path.join(dir, 'tmp') }
  const appEvents = new Map()
  const handlers = new Map()
  const windows = []
  const shellCalls = []
  const menuCalls = []
  const dialogs = []
  const notices = []
  const aumids = []
  const setNameCalls = []
  const quitCalls = []
  const lockCalls = []
  const timers = []
  const immediates = []
  const sessions = new Map()
  let appName = 'ChatHub'
  let readyCallbacks = []
  let readyCatch = null
  const spawns = []

  const emitApp = (name, ...args) => {
    for (const fn of appEvents.get(name) || []) fn(...args)
  }

  const shellUrl = pathToFileURL(path.join(appDir, 'index.html')).href

  function makeWebContents(type = 'window', url = 'about:blank') {
    const events = new Map()
    const wc = {
      id: 100 + windows.length + sessions.size,
      type,
      url,
      events,
      getType() { return type },
      getURL() { return wc.url },
      on(name, fn) { events.set(name, [...(events.get(name) || []), fn]) },
      once(name, fn) { wc.on(name, fn) },
      emit(name, ...args) { for (const fn of events.get(name) || []) fn(...args) },
      send(...args) { wc.sent = [...(wc.sent || []), args] },
      setWindowOpenHandler(fn) { wc.windowOpenHandler = fn },
      loadURL(next) { wc.url = String(next); return Promise.resolve() },
      isDestroyed() { return false },
      isAudioMuted() { return false },
      setAudioMuted() {},
      getOSProcessId() { return 0 },
      session: null,
      debugger: { isAttached: () => false, attach() {}, sendCommand() {} }
    }
    wc.mainFrame = { url }
    if (type === 'window') {
      wc.mainFrame = { url, sender: wc }
    }
    return wc
  }

  class FakeWindow {
    static getAllWindows() { return windows }
    constructor(windowOptions = {}) {
      this.options = windowOptions
      this.events = new Map()
      this.calls = { setBounds: [], maximize: 0, setOverlayIcon: [], loadFile: [], setTitle: [], focus: 0, restore: 0, destroy: 0 }
      this.maximized = false
      this.minimized = false
      this.destroyed = false
      this.focused = true
      this.bounds = { x: 40, y: 50, width: windowOptions.width || 1600, height: windowOptions.height || 1000 }
      this.webContents = makeWebContents('window')
      windows.push(this)
      if (options.autoContentsEvent !== false) emitApp('web-contents-created', {}, this.webContents)
    }
    on(name, fn) { this.events.set(name, [...(this.events.get(name) || []), fn]) }
    once(name, fn) { this.on(name, fn) }
    emit(name, ...args) { for (const fn of this.events.get(name) || []) fn(...args) }
    loadFile(name) { this.calls.loadFile.push(name); this.webContents.url = shellUrl; this.webContents.mainFrame.url = shellUrl; return options.loadFileResult }
    setBounds(b) { this.calls.setBounds.push(b); this.bounds = { ...this.bounds, ...b } }
    maximize() { this.maximized = true; this.calls.maximize += 1 }
    unmaximize() { this.maximized = false }
    isMaximized() { return this.maximized }
    getBounds() { return { ...this.bounds } }
    getNormalBounds() { return { ...this.bounds } }
    isMinimized() { return this.minimized }
    restore() { this.minimized = false; this.calls.restore += 1 }
    focus() { this.focused = true; this.calls.focus += 1 }
    isFocused() { return this.focused }
    setOverlayIcon(icon, description) { this.calls.setOverlayIcon.push([icon, description]) }
    setTitle(title) { this.calls.setTitle.push(title) }
    destroy() { this.destroyed = true; this.calls.destroy += 1 }
    isDestroyed() { return this.destroyed }
  }

  function fromPartition(id = '') {
    if (!sessions.has(id)) {
      const ses = {
        partition: id,
        proxyCalls: [],
        permissionChecks: [],
        permissionRequests: [],
        setProxy(config) { ses.proxyCalls.push(config) },
        setPermissionCheckHandler(handler) { ses.permissionChecks.push(handler) },
        setPermissionRequestHandler(handler) { ses.permissionRequests.push(handler) }
      }
      sessions.set(id, ses)
    }
    return sessions.get(id)
  }

  const app = {
    commandLine: { appendSwitch: (name, value) => notices.push(['switch', name, value]) },
    getPath: name => paths[name] || path.join(dir, name),
    setPath: (name, value) => { paths[name] = value },
    setName: name => { appName = name; setNameCalls.push(name) },
    getName: () => appName,
    getAppPath: () => appDir,
    getVersion: () => APP_VERSION,
    getAppMetrics: () => [],
    setAppUserModelId: id => aumids.push(id),
    requestSingleInstanceLock: () => { lockCalls.push(true); return options.singleInstance !== false },
    quit: () => quitCalls.push(true),
    on: (name, fn) => appEvents.set(name, [...(appEvents.get(name) || []), fn]),
    once: (name, fn) => appEvents.set(name, [...(appEvents.get(name) || []), fn]),
    whenReady: () => ({ then(fn) { readyCallbacks.push(fn); return { catch(handler) { readyCatch = handler; return { catch() {} } } } } })
  }

  const electron = {
    app,
    BrowserWindow: FakeWindow,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    nativeTheme: {},
    Menu: { setApplicationMenu: menu => menuCalls.push(menu) },
    dialog: {
      showErrorBox: (...args) => { dialogs.push(args) },
      showMessageBox: async (...args) => { dialogs.push(['message', ...args]); return { response: 1 } },
      showOpenDialog: async (...args) => { dialogs.push(['open', ...args]); return { canceled: true, filePaths: [] } },
      showSaveDialog: async (...args) => { dialogs.push(['save', ...args]); return { canceled: true, filePath: '' } }
    },
    shell: {
      openExternal: url => { shellCalls.push(['external', url]) },
      openPath: async target => { shellCalls.push(['path', target]); return '' }
    },
    session: { fromPartition },
    webContents: { getAllWebContents: () => options.webContentsList || [] }
  }

  const childProcess = {
    spawn: (command, args, spawnOptions) => {
      const child = fakeChild(5000 + spawns.length)
      spawns.push({ command, args: Array.from(args || []), options: spawnOptions, child })
      return child
    },
    execFile: () => ({ on() {} })
  }

  const testSetTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length }
  const testClearTimeout = id => {
    const index = Number(id) - 1
    if (timers[index]) timers[index].cancelled = true
  }
  const env = { ...(options.env || {}) }
  const processStub = {
    env,
    pid: options.pid || process.pid,
    platform: options.platform || process.platform,
    arch: process.arch,
    execPath: options.portable?.execPath || process.execPath,
    resourcesPath: options.portable?.resourcesPath ?? '',
    versions: { electron: '45.3.4', node: '22.0.0' },
    argv: [process.execPath, path.join(appDir, 'main.js')]
  }

  // Детерминированная TCP-проба для тестов: main получает тот же модуль
  // service-proxy, но с подменённым probeProxyEndpoint.
  const serviceProxyOverride = options.serviceProxy || (typeof options.proxyProbe === 'function'
    ? { ...appRequire('./service-proxy'), probeProxyEndpoint: options.proxyProbe }
    : null)

  const context = vm.createContext({
    require(name) {
      if (name === 'electron') return electron
      if (name === 'child_process' || name === 'node:child_process') return childProcess
      if (name === 'os' || name === 'node:os') return { tmpdir: () => path.join(dir, 'tmp') }
      if (name === './guest-notification-policy') return appRequire('./guest-notification-policy')
      if (name === './service-proxy') return serviceProxyOverride || appRequire(name)
      return appRequire(name)
    },
    process: processStub,
    __dirname: appDir,
    __filename: path.join(appDir, 'main.js'),
    console: { error: (...a) => notices.push(['error', ...a]), warn: (...a) => notices.push(['warn', ...a]), log() {} },
    setTimeout: testSetTimeout,
    clearTimeout: testClearTimeout,
    setImmediate: fn => { immediates.push(fn); return immediates.length },
    URL
  })
  // P3-01: main хранит окна оболочки в приватном WeakSet (`shellContents`),
  // который наполняется только в createWindow(). Стенду нужен тот же признак
  // членства, иначе каждый IPC-вызов получает «Unauthorized IPC sender».
  // Эпилог добавляет к исходнику одну строку и не меняет поведение main.js:
  // он лишь отдаёт ссылку на уже объявленный WeakSet наружу.
  const INSTRUMENTED = MAIN_SOURCE + '\n;globalThis.__mainInternals = { shellContents, getConfigSaveChain: () => configSaveChain, getMcpExport: () => ({ active: mcpExportActive, owner: mcpExportOwner }) };'
  vm.runInContext(INSTRUMENTED, context, { filename: path.join(root, 'main.js') })
  const mainInternals = context.__mainInternals

  const shellFrame = { url: shellUrl }
  const shellSender = makeWebContents('window', shellUrl)
  // Синтетический sender — это webContents окна оболочки: тот же признак
  // членства, что и после createWindow().
  mainInternals.shellContents.add(shellSender)
  const shellEvent = { sender: shellSender, senderFrame: shellSender.mainFrame }
  const otherFrame = { url: shellUrl }
  const subframeSender = { getType: () => 'window', getURL: () => shellUrl, mainFrame: shellFrame }
  const subframeEvent = { sender: subframeSender, senderFrame: otherFrame }
  const foreignUrl = 'https://evil.example/chat'
  const foreignFrame = { url: foreignUrl }
  const foreignSender = { getType: () => 'window', getURL: () => foreignUrl, mainFrame: foreignFrame }
  const foreignEvent = { sender: foreignSender, senderFrame: foreignFrame }
  const webviewUrl = shellUrl
  const webviewFrame = { url: webviewUrl }
  const webviewEvent = { sender: { getType: () => 'webview', getURL: () => webviewUrl, mainFrame: webviewFrame }, senderFrame: webviewFrame }

  const f = {
    dir,
    root,
    appDir,
    configDir,
    configPath,
    shellUrl,
    handlers,
    appEvents,
    windows,
    shellCalls,
    menuCalls,
    dialogs,
    notices,
    aumids,
    setNameCalls,
    quitCalls,
    lockCalls,
    timers,
    immediates,
    sessions,
    spawns,
    paths,
    electron,
    processStub,
    context,
    shellEvent,
    foreignEvent,
    subframeEvent,
    webviewEvent,
    makeWebContents,
    fromPartition,
    emitApp,
    get readyCount() { return readyCallbacks.length },
    runReady() {
      const callbacks = readyCallbacks
      readyCallbacks = []
      for (const fn of callbacks) {
        try { fn() } catch (error) {
          if (typeof readyCatch === 'function') readyCatch(error)
          else throw error
        }
      }
      return callbacks.length
    },
    runTimers() {
      const pending = timers.filter(timer => !timer.cancelled)
      for (const timer of pending) { timer.cancelled = true; timer.fn() }
      return pending.map(timer => timer.ms)
    },
    runImmediates() {
      const pending = immediates.splice(0)
      for (const fn of pending) fn()
      return pending.length
    },
    // P2-02: запись настроек идёт через асинхронную очередь (fsync + .bak).
    // Тесту, который проверяет результат debounce-таймера, нужно дождаться
    // хвоста очереди, иначе файл ещё не перезаписан.
    async flushConfig() {
      for (let i = 0; i < 4; i += 1) {
        const chain = mainInternals.getConfigSaveChain()
        if (chain && typeof chain.then === 'function') { try { await chain } catch {} }
        await new Promise(resolve => setImmediate(resolve))
      }
    },
    newWindow() { return new FakeWindow() },
    mcpExportState() { return mainInternals.getMcpExport() },
    config() { return handlers.get('config:get')(shellEvent) },
    get mainConfigPath() { return handlers.get('config:path')(shellEvent) },
    invoke(channel, ...args) {
      const handler = handlers.get(channel)
      if (!handler) throw new Error('канал ' + channel + ' не зарегистрирован')
      return handler(shellEvent, ...args)
    },
    async callAs(channel, event, ...args) {
      const handler = handlers.get(channel)
      if (!handler) throw new Error('канал ' + channel + ' не зарегистрирован')
      try { return { value: await handler(event, ...args) } } catch (error) { return { error } }
    },
    savedConfig() { return JSON.parse(fs.readFileSync(f.mainConfigPath, 'utf8')) }
  }
  return f
}

export function contentsStub(type = 'webview', url = 'about:blank') {
  const events = new Map()
  const wc = {
    type,
    url,
    events,
    id: 900,
    getType() { return type },
    getURL() { return wc.url },
    on(name, fn) { events.set(name, [...(events.get(name) || []), fn]) },
    once(name, fn) { wc.on(name, fn) },
    emit(name, ...args) { for (const fn of events.get(name) || []) fn(...args) },
    setWindowOpenHandler(fn) { wc.windowOpenHandler = fn },
    loadURL(next) { wc.url = String(next); return Promise.resolve() },
    isDestroyed() { return false },
    isAudioMuted() { return false },
    setAudioMuted() {},
    getOSProcessId() { return 0 },
    session: null,
    debugger: { isAttached: () => false, attach() {}, sendCommand() {} }
  }
  wc.mainFrame = { url }
  return wc
}

export function eventStub() {
  return { prevented: false, preventDefault() { this.prevented = true } }
}
