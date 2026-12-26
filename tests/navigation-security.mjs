import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
// стаб child_process: main.js требует модуль при загрузке, spawn не нужен
const childProcessStub = {
  spawn: () => ({ stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {}, pid: 0, killed: false }),
  execFile: () => {}
}

function fixture(t, savedConfig) {
  const dir = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'chathub-navigation-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  if (savedConfig) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(savedConfig))
  const handlers = new Map(), windows = []
  let ready
  const on = (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn])
  const emit = (name, ...args) => { for (const fn of handlers.get(name) || []) fn(...args) }
  class Contents {
    constructor(type, url = 'about:blank') { this.type = type; this.url = url; this.events = new Map() }
    getType() { return this.type }
    getURL() { return this.url }
    on(name, fn) { this.events.set(name, [...(this.events.get(name) || []), fn]) }
    once(name, fn) { this.on(name, fn) }
    emit(name, ...args) { for (const fn of this.events.get(name) || []) fn(...args) }
    setWindowOpenHandler(fn) { this.windowOpenHandler = fn }
  }
  class FakeWindow {
    static getAllWindows() { return windows }
    constructor() {
      this.events = new Map()
      this.webContents = new Contents('window')
      windows.push(this)
      emit('web-contents-created', {}, this.webContents)
    }
    on(name, fn) { this.events.set(name, fn) }
    isMaximized() { return false }
    getBounds() { return { x: 1, y: 2, width: 1200, height: 900 } }
    loadFile(name) { this.webContents.url = pathToFileURL(path.join(root, name)).href }
    setBounds() {}
    maximize() {}
    setOverlayIcon() {}
  }
  const sessions = new Map()
  const electron = {
    app: {
      commandLine: { appendSwitch() {} },
      getPath() { return dir },
      on,
      requestSingleInstanceLock: () => true,
      setAppUserModelId() {},
      whenReady: () => ({ then(fn) { ready = fn; return { catch() {} } } })
    },
    BrowserWindow: FakeWindow,
    ipcMain: { handle() {} },
    session: { fromPartition(id) {
      if (!sessions.has(id)) sessions.set(id, { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setProxy() {} })
      return sessions.get(id)
    } },
    shell: { openExternal() {} },
    webContents: { fromId() { return null }, getAllWebContents() { return [] } },
    Menu: { setApplicationMenu() {} },
    nativeTheme: {},
    dialog: { showErrorBox() {}, showMessageBox: async () => ({ response: 1 }) }
  }
  const context = vm.createContext({
    require(name) { return name === 'electron' ? electron : name === 'child_process' ? childProcessStub : name === './guest-notification-policy' ? require('../guest-notification-policy') : name === './service-proxy' ? require('../service-proxy') : require(name) },
    process: { env: {}, pid: process.pid, platform: process.platform, resourcesPath: '', execPath: '' },
    __dirname: root,
    console,
    URL,
    setTimeout,
    clearTimeout,
    setImmediate
  })
  vm.runInContext(source, context, { filename: path.join(root, 'main.js') })
  ready()
  return { Contents, emit, shell: windows[0].webContents, sessions }
}

function event() {
  return { prevented: false, preventDefault() { this.prevented = true } }
}

test('only the local shell may embed configured guests and it cannot navigate away from index.html', t => {
  const f = fixture(t)
  const foreignNavigation = event()
  f.shell.emit('will-navigate', foreignNavigation, 'https://evil.example/', false, true)
  assert.equal(foreignNavigation.prevented, true)

  const localNavigation = event()
  f.shell.emit('will-navigate', localNavigation, f.shell.getURL(), false, true)
  assert.equal(localNavigation.prevented, false)

  const allowedGuest = event(), allowedPrefs = { preload: 'C:/evil.js', nodeIntegration: true, partition: 'persist:other' }
  f.shell.emit('will-attach-webview', allowedGuest, allowedPrefs, { src: 'https://mattermost.example.com/', partition: 'persist:mm' })
  assert.equal(allowedGuest.prevented, false)
  assert.equal(allowedPrefs.preload, undefined)
  assert.equal(allowedPrefs.nodeIntegration, false)
  assert.equal(allowedPrefs.partition, 'persist:mm')

  const foreignWindow = new f.Contents('window', 'https://evil.example/')
  f.emit('web-contents-created', {}, foreignWindow)
  const blockedGuest = event(), blockedPrefs = {}
  foreignWindow.emit('will-attach-webview', blockedGuest, blockedPrefs, { src: 'https://mattermost.example.com/', partition: 'persist:mm' })
  assert.equal(blockedGuest.prevented, true)
})

test('ambiguous service partitions and foreign attachment origins are rejected', t => {
  const duplicate = fixture(t, { services: [
    { id: 'a', name: 'A', url: 'https://a.example/', partition: 'persist:dup' },
    { id: 'b', name: 'B', url: 'https://b.example/', partition: 'persist:dup' }
  ] })
  const ambiguous = event()
  duplicate.shell.emit('will-attach-webview', ambiguous, {}, { src: 'https://a.example/', partition: 'persist:dup' })
  assert.equal(ambiguous.prevented, true, 'duplicate partition must not bind a guest')

  const unique = fixture(t, { services: [
    { id: 'a', name: 'A', url: 'https://a.example/', partition: 'persist:a' }
  ] })
  const foreign = event()
  unique.shell.emit('will-attach-webview', foreign, {}, { src: 'https://b.example/', partition: 'persist:a' })
  assert.equal(foreign.prevented, true, 'attachment source must belong to the same service')
  const own = event()
  unique.shell.emit('will-attach-webview', own, {}, { src: 'https://a.example/channels/x', partition: 'persist:a' })
  assert.equal(own.prevented, false)
})

test('a link to another service opens its own tab instead of the current guest', t => {
  const f = fixture(t)
  const sent = []
  const guest = new f.Contents('webview', 'https://mattermost.example.com/')
  guest.session = f.sessions.get('persist:mm')
  guest.hostWebContents = { send(channel, payload) { sent.push({ channel, payload }) } }
  f.emit('web-contents-created', {}, guest)
  f.shell.emit('did-attach-webview', {}, guest)

  const foreign = event()
  guest.emit('will-navigate', foreign, 'https://web.telegram.org/k/', false, true)
  assert.equal(foreign.prevented, true, 'another service must not replace the guest document')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].channel, 'service:open')
  assert.equal(sent[0].payload.id, 'tg')

  const own = event()
  guest.emit('will-navigate', own, 'https://mattermost.example.com/channels/room', false, true)
  assert.equal(own.prevented, false, 'same-service navigation stays in its guest')
})
