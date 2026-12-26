import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'main.js'))
// стаб child_process: main.js требует модуль при загрузке, spawn не нужен
const childProcessStub = {
  spawn: () => ({ stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {}, pid: 0, killed: false }),
  execFile: () => {}
}
function fixture(t, initial) {
  const scratch = path.join(process.env.LOCALAPPDATA || path.dirname(root), 'hermes/cache/scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const dir = fs.mkdtempSync(path.join(scratch, 'notification-policy-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  if (initial) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(initial))
  const sessions = new Map(), handlers = new Map(), events = new Map(), steps = []
  function fromPartition(id = '') {
    if (!sessions.has(id)) {
      const ses = {
        setPermissionRequestHandler(h) { this.request = h; this.requestInstalls = (this.requestInstalls || 0) + 1; steps.push(['request', id]) },
        setPermissionCheckHandler(h) { this.check = h; this.checkInstalls = (this.checkInstalls || 0) + 1; steps.push(['check', id]) },
        setProxy() { this.proxyInstalls = (this.proxyInstalls || 0) + 1; steps.push(['proxy', id]) }
      }
      sessions.set(id, ses)
      for (const fn of events.get('session-created') || []) fn(ses)
    }
    return sessions.get(id)
  }
  const defaultSession = fromPartition(''), unrelated = fromPartition('persist:unrelated')
  let ready
  class FakeWindow {
    static getAllWindows() { return [] }
    constructor() { steps.push(['window']); this.webContents = { setWindowOpenHandler() {} } }
    on() {} loadFile() {} setBounds() {} maximize() {}
    setOverlayIcon(icon, description) { steps.push(['overlay', icon, description]) }
  }
  const shellFrame = { url: pathToFileURL(path.join(root, 'index.html')).href }
  const shellSender = { getType: () => 'window', getURL: () => shellFrame.url, mainFrame: shellFrame }
  const electron = {
    app: { commandLine: { appendSwitch() {} }, getPath: () => dir,
      on(n, fn) { events.set(n, [...(events.get(n) || []), fn]) },
      requestSingleInstanceLock: () => true, setAppUserModelId() {}, whenReady: () => ({ then(fn) { ready = fn; return { catch() {} } } }) },
    ipcMain: { handle: (n, fn) => handlers.set(n, fn) }, nativeTheme: {},
    dialog: { showErrorBox() {} }, BrowserWindow: FakeWindow, Menu: { setApplicationMenu() {} },
    session: { defaultSession, fromPartition }
  }
  const imports = []
  const ctx = vm.createContext({
    require(n) { imports.push(n); return n === 'electron' ? electron : n === 'child_process' ? childProcessStub : require(n) },
    process: { env: {}, pid: process.pid, platform: process.platform }, __dirname: root,
    console, setTimeout, clearTimeout, setImmediate, URL
  })
  vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), ctx, { filename: path.join(root, 'main.js') })
  // P3-01: isShellSender проверяет членство в коллекции shell-окон: фикстура
  // регистрирует свой webContents так же, как это делает createWindow.
  vm.runInContext('shellContents', ctx).add(shellSender)
  ready()
  return { sessions, steps, defaultSession, unrelated, fromPartition, imports,
    emitApp: (name, ...args) => { for (const fn of events.get(name) || []) fn(...args) },
    get: () => handlers.get('config:get')({ sender: shellSender, senderFrame: shellFrame }), save: cfg => handlers.get('config:save')({ sender: shellSender, senderFrame: shellFrame }, structuredClone(cfg)) }
}
function assertDenied(ses, permission) {
  for (const wc of [null, undefined, { getURL() { throw Error('do not dereference guest') } }]) {
    let answer, calls = 0
    ses.request(wc, permission, value => { answer = value; calls++ }, { isMainFrame: false })
    assert.equal(answer, false)
    assert.equal(calls, 1)
    assert.equal(ses.check(wc, permission, 'https://example.test', { isMainFrame: false }), false)
  }
}
test('startup denies guest notifications on all four service partitions before first window', t => {
  const f = fixture(t)
  for (const id of ['mm', 'tg', 'max', 'ydx']) {
    assertDenied(f.sessions.get('persist:' + id), 'notifications')
    assert.ok(f.steps.findIndex(s => s[0] === 'check' && s[1] === 'persist:' + id) < f.steps.findIndex(s => s[0] === 'window'))
  }
})
test('P3-03: пока доставка не подключена, разрешение notifications остаётся запрещённым', t => {
  const f = fixture(t)
  const { DELIVERY_STATUS } = require('./notification-broker')
  assert.equal(DELIVERY_STATUS.connected, false, 'статус доставки честно отрицателен')
  for (const id of ['mm', 'tg', 'max', 'ydx']) assertDenied(f.sessions.get('persist:' + id), 'notifications')
})
test('startup clears the Windows taskbar overlay on the application window', t => {
  const f = fixture(t)
  const overlay = f.steps.findIndex(step => step[0] === 'overlay')
  const window = f.steps.findIndex(step => step[0] === 'window')
  assert.deepEqual(f.steps[overlay], ['overlay', null, ''])
  assert.ok(window >= 0 && overlay > window)
})
test('A-09: defaultSession защищена, а посторонние partition по-прежнему не получают политику', t => {
  const f = fixture(t)
  assertDenied(f.defaultSession, 'notifications')
  for (const ses of [f.unrelated, f.fromPartition('persist:later-unrelated')]) {
    assert.equal(ses.request, undefined)
    assert.equal(ses.check, undefined)
  }
})

test('A-09: нативные окна и webContents OAuth-popup получают deny-permission handlers', t => {
  const f = fixture(t)
  const nativeSession = f.fromPartition('persist:oauth-native')
  const nativeListeners = new Map()
  const nativeWc = {
    session: nativeSession,
    getURL: () => 'about:blank',
    on(name, fn) { nativeListeners.set(name, [...(nativeListeners.get(name) || []), fn]) },
    once() {},
    setWindowOpenHandler() {}
  }
  f.emitApp('browser-window-created', {}, { webContents: nativeWc, destroy() {} })
  assertDenied(nativeSession, 'media')

  const webContentsSession = f.fromPartition('persist:oauth-webcontents')
  const wc = {
    session: webContentsSession,
    getType: () => 'window',
    getURL: () => 'about:blank',
    on() {},
    once() {},
    setWindowOpenHandler() {}
  }
  f.emitApp('web-contents-created', {}, wc)
  assertDenied(webContentsSession, 'geolocation')
})
test('guest service sessions deny every browser permission by default', t => {
  const f = fixture(t), ses = f.sessions.get('persist:mm')
  for (const permission of ['media', 'display-capture', 'fullscreen', 'clipboard-read', 'clipboard-sanitized-write', 'geolocation', 'midiSysex', 'openExternal', 'unknown', 'deprecated-sync-clipboard-read']) {
    assertDenied(ses, permission)
  }
})
test('saved new/custom service partitions are protected before proxy setup', async t => {
  const f = fixture(t), cfg = f.get()
  await f.save({ ...cfg, services: [...cfg.services, { id: 'extra', url: 'https://example.test', partition: 'persist:custom' }] })
  assertDenied(f.sessions.get('persist:custom'), 'notifications')
  assert.ok(f.steps.findIndex(s => s[0] === 'check' && s[1] === 'persist:custom') < f.steps.findIndex(s => s[0] === 'proxy' && s[1] === 'persist:custom'))
})
test('saving unchanged service transport does not reinstall policies or proxies', async t => {
  const f = fixture(t)
  const ses = f.sessions.get('persist:mm')
  const installs = () => [ses.checkInstalls || 0, ses.requestInstalls || 0, ses.proxyInstalls || 0]
  const initial = installs()
  assert.equal(await f.save(f.get()), true)
  assert.deepEqual(installs(), initial, 'same services: no policy/proxy calls')

  const renamed = structuredClone(f.get())
  renamed.services[0].name = 'Mattermost renamed'
  assert.equal(await f.save(renamed), true)
  assert.deepEqual(installs(), initial, 'name-only change: no policy/proxy calls')

  const proxied = structuredClone(f.get())
  proxied.services[0].proxy = 'http://127.0.0.1:19999'
  assert.equal(await f.save(proxied), true)
  assert.deepEqual(installs(), [initial[0] + 1, initial[1] + 1, initial[2] + 1], 'changed proxy: one reinstall for mm only')
  assert.deepEqual([f.sessions.get('persist:tg').proxyInstalls || 0], [1], 'unchanged tg keeps its single startup proxy')
})
test('startup never imports the inert broker or ledger and never constructs native toasts', t => {
  const f = fixture(t)
  assert.ok(!f.imports.some(n => /notification-(broker|ledger)/.test(n)))
})
