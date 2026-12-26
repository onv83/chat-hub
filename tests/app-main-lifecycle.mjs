import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadMain, ROOT, APP_VERSION } from './app-main-harness.mjs'

const plain = value => JSON.parse(JSON.stringify(value))
const flushAsync = async (rounds = 12) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

const devConfig = {
  services: [
    { id: 'mm', name: 'Mattermost', url: 'https://mattermost.example.com', partition: 'persist:mm' },
    { id: 'tg', name: 'Telegram', url: 'https://web.telegram.org/k/', partition: 'persist:tg', proxy: 'http://127.0.0.1:18888' }
  ],
  pinned: []
}

test('single instance: блокировка запрашивается один раз, whenReady создаёт ровно одно окно и снимает меню', async t => {
  const f = loadMain(t, { proxyProbe: async () => true })
  assert.equal(f.lockCalls.length, 1)
  assert.equal(f.readyCount, 1)
  assert.ok(f.appEvents.get('second-instance')?.length, 'обработчик second-instance должен быть зарегистрирован')
  assert.ok(f.appEvents.get('window-all-closed')?.length, 'обработчик window-all-closed должен быть зарегистрирован')
  assert.equal(f.appEvents.get('activate'), undefined, 'activate регистрируется только после whenReady')

  assert.equal(f.runReady(), 1)
  await flushAsync()
  assert.equal(f.windows.length, 1)
  assert.deepEqual(f.menuCalls, [null])
  assert.equal(f.appEvents.get('activate')?.length, 1)
  // Каждая настроенная сессия получила и прокси-политику, и запрет разрешений.
  for (const partition of ['persist:mm', 'persist:tg', 'persist:max', 'persist:ydx']) {
    const ses = f.sessions.get(partition)
    assert.ok(ses, 'сессия ' + partition + ' должна быть создана при старте')
    assert.equal(ses.permissionChecks.length, 1, partition + ': check-handler')
    assert.equal(ses.permissionRequests.length, 1, partition + ': request-handler')
  }
  assert.deepEqual(plain(f.sessions.get('persist:tg').proxyCalls), [{ proxyRules: 'http://127.0.0.1:18888' }])
  assert.deepEqual(plain(f.sessions.get('persist:mm').proxyCalls), [{ mode: 'system' }])
})

test('single instance: отказ блокировки завершает приложение и не поднимает окно', t => {
  const f = loadMain(t, { singleInstance: false })
  assert.equal(f.lockCalls.length, 1)
  assert.equal(f.quitCalls.length, 1, 'при отказе блокировки обязателен app.quit()')
  assert.equal(f.readyCount, 0, 'whenReady не должен выполняться во втором экземпляре')
  assert.equal(f.windows.length, 0)
  assert.equal(f.menuCalls.length, 0)
  assert.equal(f.appEvents.get('second-instance'), undefined)
})

test('DEV-профиль: отдельный userData, AUMID, реестр и qa-runtime.json; блокировка не запрашивается', t => {
  const devDir = path.join(fs.mkdtempSync(path.join(process.env.LOCALAPPDATA || process.cwd(), 'hermes/cache/scratch', 'app-main-dev-')), 'profile')
  t.after(() => fs.rmSync(path.dirname(devDir), { recursive: true, force: true }))
  fs.mkdirSync(devDir, { recursive: true })
  fs.writeFileSync(path.join(devDir, 'config.json'), JSON.stringify(devConfig))
  const f = loadMain(t, { env: { CHATHUB_DEV_DATA: devDir }, configDir: devDir, proxyProbe: async () => true })
  assert.equal(f.lockCalls.length, 0, 'DEV-копия не должна бороться за single-instance lock')
  assert.deepEqual(f.setNameCalls, ['ChatHub DEV QA'])
  assert.deepEqual(f.aumids, ['ChatHub.Dev'])
  assert.equal(f.paths.userData, devDir)
  assert.equal(f.paths.sessionData, devDir)
  assert.equal(f.processStub.env.CHATHUB_MCP_REGISTRY, path.join(devDir, 'qa-mcp-registry.json'))
  assert.equal(f.configPath, path.join(devDir, 'config.json'))

  assert.equal(f.runReady(), 1)
  const runtime = JSON.parse(fs.readFileSync(path.join(devDir, 'qa-runtime.json'), 'utf8'))
  assert.equal(runtime.appName, 'ChatHub DEV QA')
  assert.equal(runtime.userData, devDir)
  assert.equal(runtime.sessionData, devDir)
  assert.equal(runtime.appPath, ROOT)
  assert.equal(runtime.version, APP_VERSION, 'версия берётся из package.json поставки')
  assert.equal(runtime.electron, '45.3.4')
  assert.equal(runtime.registry, path.join(devDir, 'qa-mcp-registry.json'))
  assert.equal(typeof runtime.pid, 'number')
})

test('DEV-профиль: свежий Telegram partition живёт в памяти, но на диск возвращается исходный', async t => {
  const devRoot = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA || process.cwd(), 'hermes/cache/scratch', 'app-main-dev-tg-'))
  t.after(() => fs.rmSync(devRoot, { recursive: true, force: true }))
  const devDir = path.join(devRoot, 'profile')
  fs.mkdirSync(devDir, { recursive: true })
  fs.writeFileSync(path.join(devDir, 'config.json'), JSON.stringify(devConfig))
  const f = loadMain(t, { env: { CHATHUB_DEV_DATA: devDir }, configDir: devDir, proxyProbe: async () => true })
  const tg = f.config().services.find(service => service.id === 'tg')
  assert.equal(tg.partition, 'persist:chathub-dev-tg-reauth')
  assert.equal(await f.invoke('config:save', { ...plain(f.config()), theme: 'light' }), true)
  const saved = f.savedConfig()
  assert.equal(saved.services.find(service => service.id === 'tg').partition, 'persist:tg')
  assert.equal(saved.theme, 'light')
})

test('activate: без окон создаёт новое, при живом окне не плодит второе', t => {
  const f = loadMain(t)
  f.runReady()
  assert.equal(f.windows.length, 1)
  f.emitApp('activate')
  assert.equal(f.windows.length, 1, 'activate при существующем окне не создаёт второе')
  f.windows.length = 0
  f.emitApp('activate')
  assert.equal(f.windows.length, 1, 'activate без окон обязан создать окно')
})

test('second-instance: разворачивает свёрнутое окно и фокусирует его; без окон не падает', t => {
  const f = loadMain(t)
  f.runReady()
  const win = f.windows[0]
  win.minimized = true
  win.focused = false
  f.emitApp('second-instance', {}, [], ROOT, {})
  assert.equal(win.calls.restore, 1)
  assert.equal(win.calls.focus, 1)
  assert.equal(win.minimized, false)
  assert.equal(win.focused, true)

  f.windows.length = 0
  assert.doesNotThrow(() => f.emitApp('second-instance', {}, [], ROOT, {}))
})

test('window-all-closed: Windows/Linux завершают приложение, macOS — нет', t => {
  const win32 = loadMain(t, { platform: 'win32' })
  win32.emitApp('window-all-closed')
  assert.equal(win32.quitCalls.length, 1)

  const linux = loadMain(t, { platform: 'linux' })
  linux.emitApp('window-all-closed')
  assert.equal(linux.quitCalls.length, 1)

  const darwin = loadMain(t, { platform: 'darwin' })
  darwin.emitApp('window-all-closed')
  assert.equal(darwin.quitCalls.length, 0, 'на macOS окно закрывается без выхода из приложения')
})

test('createWindow: точные опции окна, preload, изоляция и запрет Node в renderer', t => {
  const f = loadMain(t, { config: { services: [], pinned: [] } })
  f.runReady()
  const win = f.windows[0]
  const o = win.options
  assert.equal(o.width, 1600)
  assert.equal(o.height, 1000)
  assert.equal(o.minWidth, 900)
  assert.equal(o.minHeight, 600)
  assert.equal(o.backgroundColor, '#1e1f22')
  assert.equal(o.title, 'ChatHub — все чаты в одном окне')
  assert.equal(o.icon, path.join(ROOT, 'build', 'icon.ico'))
  assert.equal(o.webPreferences.preload, path.join(ROOT, 'preload.js'))
  assert.equal(o.webPreferences.contextIsolation, true)
  assert.equal(o.webPreferences.nodeIntegration, false)
  assert.equal(o.webPreferences.webviewTag, true)
  assert.deepEqual(win.calls.loadFile, ['index.html'])
})

test('createWindow: сохранённые границы восстанавливаются, maximized разворачивает окно', t => {
  const f = loadMain(t, {
    config: { services: [], pinned: [], windowState: { x: 10, y: 20, width: 1111, height: 777, maximized: true } }
  })
  f.runReady()
  const win = f.windows[0]
  assert.equal(win.options.width, 1111)
  assert.equal(win.options.height, 777)
  assert.deepEqual(plain(win.calls.setBounds), [{ x: 10, y: 20, width: 1111, height: 777 }])
  assert.equal(win.calls.maximize, 1)
})

test('createWindow: частичное состояние (только размер) не двигает окно по координатам', t => {
  const f = loadMain(t, {
    config: { services: [], pinned: [], windowState: { width: 1200, height: 800 } }
  })
  f.runReady()
  const win = f.windows[0]
  assert.equal(win.options.width, 1200)
  assert.equal(win.options.height, 800)
  assert.deepEqual(win.calls.setBounds, [], 'без x/y setBounds не вызывается')
  assert.equal(win.calls.maximize, 0)
})

test('createWindow: на Windows сбрасывается чужой overlay из прошлого запуска, на Linux — нет', t => {
  const win32 = loadMain(t, { platform: 'win32' })
  win32.runReady()
  assert.deepEqual(win32.windows[0].calls.setOverlayIcon, [[null, '']])

  const linux = loadMain(t, { platform: 'linux' })
  linux.runReady()
  assert.deepEqual(linux.windows[0].calls.setOverlayIcon, [])
})

test('windowState: resize/move/maximize/unmaximize/close сохраняются debounce-ом 400 мс', async t => {
  const f = loadMain(t, { config: { services: [], pinned: [] } })
  f.runReady()
  const win = f.windows[0]
  win.bounds = { x: 100, y: 200, width: 1300, height: 900 }
  win.maximized = true

  const before = fs.readFileSync(f.configPath, 'utf8')
  win.emit('resize')
  assert.equal(f.timers.length, 1)
  assert.equal(f.timers[0].ms, 400)
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), before, 'до истечения debounce файл не меняется')

  assert.deepEqual(f.runTimers(), [400])
  await f.flushConfig()
  const saved = f.savedConfig()
  assert.deepEqual(saved.windowState, { x: 100, y: 200, width: 1300, height: 900, maximized: true })
  assert.deepEqual(plain(f.config().windowState), saved.windowState)
})

test('windowState: несколько событий подряд дают одну запись, предыдущий таймер отменён', async t => {
  const f = loadMain(t, { config: { services: [], pinned: [] } })
  f.runReady()
  const win = f.windows[0]
  for (const event of ['resize', 'move', 'maximize', 'unmaximize', 'close']) win.emit(event)
  assert.equal(f.timers.length, 5)
  assert.equal(f.timers.filter(timer => !timer.cancelled).length, 1, 'активным остаётся только последний таймер')
  const remaining = f.runTimers()
  assert.deepEqual(remaining, [400])
  await f.flushConfig()
  assert.ok(f.savedConfig().windowState, 'после debounce состояние записано')
})

test('shell-окно: config:get принимает sender этого окна, window.open уходит в системный браузер', t => {
  const f = loadMain(t, { config: { services: [], pinned: [] } })
  f.runReady()
  const win = f.windows[0]
  assert.equal(f.handlers.get('config:path')({ sender: win.webContents, senderFrame: win.webContents.mainFrame }), f.configPath)

  const handler = win.webContents.windowOpenHandler
  assert.equal(typeof handler, 'function')
  assert.deepEqual(plain(handler({ url: 'https://example.com/page' })), { action: 'deny' })
  assert.deepEqual(f.shellCalls, [['external', 'https://example.com/page']])
  assert.deepEqual(plain(handler({ url: 'file:///C:/secret.txt' })), { action: 'deny' })
  assert.deepEqual(f.shellCalls, [['external', 'https://example.com/page']], 'не-http ссылка не уходит в openExternal')
})

test('в основном процессе нет tray и системного badge: только снятие overlay у окна', () => {
  const source = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  // комментарии не являются кодом: решение про overlay описано в них словами
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.equal(/\bnew\s+Tray\b/.test(code), false, 'Tray не создаётся')
  assert.equal(/\bsetBadgeCount\b/.test(code), false, 'setBadgeCount не используется')
  assert.equal(/\bsetOverlayIcon\b/.test(code), true, 'overlay-иконка окна снимается при старте')
  assert.equal(/\bapp\.dock\b/.test(code), false, 'dock-API не используется')
})

test('config: services без partition отклоняются', async t => {
  const f = loadMain(t)
  const cfg = plain(f.config())
  cfg.services = [{ id: 'bad', name: 'Bad', url: 'https://bad.example/' }]
  await assert.rejects(f.invoke('config:save', cfg), /Некорректный формат/)
  cfg.services = [{ id: 'bad', name: 'Bad', url: 'https://bad.example/', partition: '' }]
  await assert.rejects(f.invoke('config:save', cfg), /Некорректный формат/)
})

test('старт: сбой политики одного сервиса не мешает окну и остальным сессиям', t => {
  const f = loadMain(t)
  const original = f.electron.session.fromPartition
  f.electron.session.fromPartition = id => {
    if (id === 'persist:mm') throw new Error('policy boom')
    return original(id)
  }
  f.runReady()
  assert.equal(f.windows.length, 1, 'окно создано несмотря на сбой одного сервиса')
  const tg = f.sessions.get('persist:tg')
  assert.ok(tg, 'остальные сессии обработаны')
  assert.equal(tg.permissionChecks.length, 1)
  assert.equal(tg.permissionRequests.length, 1)
})

test('старт: исключение в whenReady перехватывается, а не роняет процесс', t => {
  const f = loadMain(t)
  f.electron.Menu.setApplicationMenu = () => { throw new Error('menu boom') }
  assert.doesNotThrow(() => f.runReady())
  assert.equal(f.windows.length, 0, 'цепочка остановлена, но ошибка перехвачена')
  assert.ok(f.dialogs.some(args => args[0] === 'ChatHub'), 'показана ошибка запуска')
})

test('DEV: ошибка записи qa-runtime.json не прерывает запуск', t => {
  const devRoot = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA || process.cwd(), 'hermes/cache/scratch', 'app-main-qa-runtime-'))
  t.after(() => fs.rmSync(devRoot, { recursive: true, force: true }))
  const devDir = path.join(devRoot, 'profile')
  fs.mkdirSync(devDir, { recursive: true })
  fs.writeFileSync(path.join(devDir, 'config.json'), JSON.stringify(devConfig))
  // Каталог вместо файла: writeFileSync('qa-runtime.json') даст EISDIR.
  fs.mkdirSync(path.join(devDir, 'qa-runtime.json'))
  const f = loadMain(t, { env: { CHATHUB_DEV_DATA: devDir }, configDir: devDir, proxyProbe: async () => true })
  f.runReady()
  assert.equal(f.windows.length, 1, 'DEV-запись не должна ронять запуск')
})

test('fire-and-forget: reject openExternal/CDP/loadFile не даёт unhandledRejection', async t => {
  const loadFileFailure = Promise.reject(new Error('loadFile boom'))
  const f = loadMain(t, { loadFileResult: loadFileFailure })
  const seen = []
  const onUnhandled = reason => seen.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.removeListener('unhandledRejection', onUnhandled))
  f.runReady()
  const shell = f.windows[0].webContents

  f.electron.shell.openExternal = () => Promise.reject(new Error('openExternal boom'))
  assert.equal(shell.windowOpenHandler({ url: 'https://external.example/path' }).action, 'deny')

  const guest = f.makeWebContents('webview', 'https://web.max.ru/')
  guest.debugger.sendCommand = () => Promise.reject(new Error('cdp boom'))
  f.emitApp('web-contents-created', {}, guest)
  guest.emit('dom-ready')

  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(seen, [])
})

test('A-04: render-process-gone shell отменяет экспорт, сбрасывает owner/active и пишет безопасный лог', async t => {
  const exportDir = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA || process.cwd(), 'hermes/cache/scratch', 'app-main-a04-'))
  t.after(() => fs.rmSync(exportDir, { recursive: true, force: true }))
  const config = {
    services: [{ id: 'max', name: 'MAX', url: 'https://web.max.ru/', partition: 'persist:max' }],
    pinned: [{ id: 'pmax', serviceId: 'max', title: 'MAX чат', url: 'https://web.max.ru/777' }],
    mcpExportDir: exportDir,
    mcpExportAll: true
  }
  const f = loadMain(t, { config })
  f.runReady()
  const sender = f.windows[0].webContents
  sender.executeJavaScript = () => new Promise(() => {})
  const event = { sender, senderFrame: sender.mainFrame }
  const pending = f.callAs('mcp:export', event)
  await flushAsync()
  const before = f.mcpExportState()
  assert.ok(before.active, 'экспорт активен')
  assert.equal(before.owner, sender)

  sender.emit('render-process-gone', {}, {
    reason: 'crashed',
    exitCode: 1,
    url: 'https://web.max.ru/?code=SECRET_QUERY'
  })
  await flushAsync()
  const after = f.mcpExportState()
  assert.equal(after.active, null, 'активный запуск снят')
  assert.equal(after.owner, null, 'владелец сброшен')
  const result = await pending
  assert.equal(result.value && result.value.code, 'EXPORT_CANCELLED')
  const status = await f.callAs('mcp:export-status', f.shellEvent)
  assert.equal(status.value.active, false, 'новый запуск не заблокирован')

  const log = fs.readFileSync(path.join(f.configDir, 'window-open.log'), 'utf8')
  assert.match(log, /shell-render-process-gone reason=crashed exitCode=1/)
  assert.equal(log.includes('SECRET_QUERY'), false, 'query не попадает в журнал')
})
