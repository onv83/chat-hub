// P3-01: укрепление оболочки и IPC.
//
// Пользовательский контракт:
//   (a) окно оболочки создаётся в песочнице (sandbox: true), contextIsolation
//       включён, Node в рендерере оболочки выключен;
//   (b) CSP оболочки запрещает base-uri и object-src; inline-стили остаются
//       разрешёнными — их использует рендерер;
//   (c) IPC принимает только окно, созданное createWindow, и только его главный
//       фрейм: чужое окно с той же страницей и дочерний фрейм получают отказ;
//   (d) неизвестный режим выгрузки — явная ошибка EXPORT_REQUEST_INVALID, а не
//       обычная ветка плана/запуска;
//   (e) размеры конфигурации ограничены: большие коллекции, поля, вложенность и
//       объём документа отклоняются, файл настроек не меняется;
//   (f) миграция старого конфига сохраняет неизвестные ключи, а IPC-патч — нет.
//
// Синтетика: ни Electron, ни сети, ни реальных имён. main.js исполняется в vm
// с минимальными стабами, конфиг — во временном каталоге.
//
// Запуск: node --test tests/shell-hardening.test.mjs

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
const shellUrl = pathToFileURL(path.join(root, 'index.html')).href
// стаб child_process: main.js требует модуль при загрузке, spawn не нужен
const childProcessStub = {
  spawn: () => ({ stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {}, pid: 0, killed: false }),
  execFile: () => {}
}

function fixture(t, initial) {
  const dir = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'chathub-shell-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const target = path.join(dir, 'config.json')
  if (initial !== undefined) fs.writeFileSync(target, initial)
  const handlers = new Map(), notices = [], windows = []
  let ready = null
  class FakeWindow {
    static getAllWindows() { return windows }
    constructor(options) {
      this.options = options || {}
      this.events = new Map()
      const frame = { url: '' }
      this.webContents = {
        getType: () => 'window',
        getURL: () => frame.url,
        mainFrame: frame,
        isDestroyed: () => false,
        setWindowOpenHandler(fn) { this.windowOpenHandler = fn }
      }
      windows.push(this)
    }
    on(name, fn) { this.events.set(name, fn) }
    loadFile(name) { this.webContents.mainFrame.url = pathToFileURL(path.join(root, name)).href }
    isMaximized() { return false }
    getBounds() { return { x: 0, y: 0, width: 1200, height: 800 } }
    setBounds() {}
    maximize() {}
    setOverlayIcon() {}
    close() {}
  }
  const electron = {
    app: {
      commandLine: { appendSwitch() {} },
      getPath: () => dir,
      getVersion: () => '0.5.6',
      getAppMetrics: () => [],
      on() {},
      requestSingleInstanceLock: () => true,
      setAppUserModelId() {},
      whenReady: () => ({ then(fn) { ready = fn; return { catch() {} } } })
    },
    BrowserWindow: FakeWindow,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    session: { fromPartition: () => ({ setProxy() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) },
    dialog: {
      showErrorBox: (...args) => notices.push(args),
      showMessageBox: async () => ({ response: 1 }),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true, filePath: '' })
    },
    nativeTheme: {},
    Menu: { setApplicationMenu() {} },
    shell: { openExternal() {}, openPath: async () => '' },
    webContents: { fromId: () => null, getAllWebContents: () => [] }
  }
  const ctx = vm.createContext({
    require(name) {
      if (name === 'electron') return electron
      if (name === 'child_process') return childProcessStub
      if (name === './guest-notification-policy') return require('../guest-notification-policy')
      if (name === './service-proxy') return require('../service-proxy')
      return require(name)
    },
    process: { env: {}, pid: process.pid, platform: process.platform, resourcesPath: '', execPath: '' },
    __dirname: root,
    console,
    URL,
    setTimeout,
    clearTimeout,
    setImmediate
  })
  vm.runInContext(source, ctx, { filename: path.join(root, 'main.js') })
  ready()
  assert.ok(windows.length >= 1, 'createWindow должен создать окно оболочки')
  const win = windows[0]
  const shellSender = win.webContents
  const shellFrame = shellSender.mainFrame
  assert.equal(shellFrame.url, shellUrl, 'окно оболочки загружает index.html')
  const event = () => ({ sender: shellSender, senderFrame: shellFrame })
  return {
    dir, target, notices, ctx, win, windows, shellSender, shellFrame,
    configObjectCount: () => vm.runInContext('CONFIG_LIMITS', ctx),
    get: () => handlers.get('config:get')(event()),
    save: cfg => handlers.get('config:save')(event(), cfg),
    invoke: (name, ...args) => handlers.get(name)(event(), ...args),
    invokeAs: (name, ev, ...args) => handlers.get(name)(ev, ...args),
    plan: request => vm.runInContext('mcpExportPlan', ctx)(request)
  }
}

/* ================= (b) CSP оболочки ================= */

test('CSP оболочки запрещает base-uri и object-src, inline-стили не тронуты', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
  const meta = /<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i.exec(html)
  assert.ok(meta, 'в index.html есть meta Content-Security-Policy')
  const csp = meta[1]
  assert.match(csp, /base-uri 'none'/, "base-uri 'none' запрещает подмену базового адреса")
  assert.match(csp, /object-src 'none'/, "object-src 'none' запрещает плагины <object>/<embed>")
  assert.match(csp, /default-src 'self'/)
  // Скрипты — только свои: 'unsafe-inline'/'unsafe-eval' в script-src недопустимы.
  const scriptSrc = /script-src([^;]*)/.exec(csp)
  assert.ok(scriptSrc, 'script-src задан явно')
  assert.doesNotMatch(scriptSrc[1], /unsafe-inline|unsafe-eval/, 'скрипты не выполняются из inline')
  // Inline-стили использует рендерер: их разрешение сохраняется осознанно.
  assert.match(csp, /style-src[^;]*'unsafe-inline'/, 'inline-стили остаются разрешёнными')
})

/* ================= (a) песочница оболочки ================= */

test('окно оболочки создаётся в песочнице, без Node в рендерере', t => {
  const f = fixture(t, JSON.stringify({ services: [], pinned: [] }))
  const prefs = f.win.options.webPreferences || {}
  assert.equal(prefs.sandbox, true, 'sandbox оболочки задан явно')
  assert.equal(prefs.contextIsolation, true)
  assert.equal(prefs.nodeIntegration, false)
  assert.equal(prefs.webviewTag, true, 'встроенные представления мессенджеров остаются')
  assert.equal(path.basename(String(prefs.preload || '')), 'preload.js')
})

/* ================= (c) чужое окно и чужой фрейм ================= */

test('чужое окно и дочерний фрейм не получают IPC оболочки', async t => {
  const f = fixture(t, JSON.stringify({ services: [], pinned: [] }))
  // Своё окно работает: иначе тест ниже ничего не доказывает.
  assert.ok(Array.isArray(f.get().services))

  const foreignFrame = { url: shellUrl }
  const foreignSender = { getType: () => 'window', getURL: () => shellUrl, mainFrame: foreignFrame }
  const foreignEvent = { sender: foreignSender, senderFrame: foreignFrame }
  assert.throws(() => f.invokeAs('config:get', foreignEvent), /Unauthorized IPC sender/,
    'окно вне коллекции shell-окон отклоняется даже с точным URL')
  await assert.rejects(f.invokeAs('config:save', foreignEvent, { theme: 'light' }), /Unauthorized IPC sender/)

  const childFrame = { url: shellUrl }
  const childEvent = { sender: f.shellSender, senderFrame: childFrame }
  assert.throws(() => f.invokeAs('config:get', childEvent), /Unauthorized IPC sender/,
    'дочерний фрейм оболочки — не отправитель')
  assert.throws(() => f.invokeAs('config:get', { sender: null, senderFrame: null }), /Unauthorized IPC sender/)
})

/* ================= (d) неизвестный режим выгрузки ================= */

test('неизвестный режим выгрузки — явная ошибка, а не обычная ветка', async t => {
  const f = fixture(t, JSON.stringify({ services: [], pinned: [] }))
  for (const mode of ['all', 'projects', 'PINS', '', null, 0]) {
    const plan = f.invoke('mcp:export-plan', { mode })
    assert.equal(plan.ok, false, 'план не должен подтверждаться: ' + JSON.stringify(mode))
    assert.equal(plan.code, 'EXPORT_REQUEST_INVALID', 'код ошибки режима: ' + JSON.stringify(mode))
  }
  // Ветвление плана тоже не имеет «обычного» пути для чужого режима.
  assert.equal(f.plan({ mode: 'all' }).code, 'EXPORT_REQUEST_INVALID')
  assert.equal(f.plan({ mode: 'projects' }).code, 'EXPORT_REQUEST_INVALID')
  // Запуск выгрузки отклоняется до любых проверок каталога и охвата.
  const run = await f.invoke('mcp:export', { mode: 'all' })
  assert.equal(run.ok, false)
  assert.equal(run.code, 'EXPORT_REQUEST_INVALID')
  // QA-план принимает только one-tg.
  assert.equal(f.invoke('mcp:qa-tg-plan', { mode: 'pins', pinIds: ['p1'] }).code, 'EXPORT_REQUEST_INVALID')
  assert.equal(f.invoke('mcp:qa-tg-plan', {}).code, 'EXPORT_REQUEST_INVALID')
  // Известный режим проходит разбор: отказ, если и будет, то по другой причине.
  assert.notEqual(f.invoke('mcp:export-plan', { mode: 'pins', pinIds: ['p1'] }).code, 'EXPORT_REQUEST_INVALID')
  assert.notEqual(f.invoke('mcp:export-plan', { mode: 'one-tg', pinId: 'p1' }).code, 'EXPORT_REQUEST_INVALID')
  // Список пинов ограничен по размеру и по длине идентификатора.
  assert.equal(f.invoke('mcp:export-plan', { mode: 'pins', pinIds: new Array(501).fill('p1') }).code, 'EXPORT_REQUEST_INVALID')
  assert.equal(f.invoke('mcp:export-plan', { mode: 'pins', pinIds: ['p'.repeat(201)] }).code, 'EXPORT_REQUEST_INVALID')
})

/* ================= (e) большие патчи отклоняются ================= */

test('большие коллекции, поля, глубина и объём патча отклоняются', async t => {
  const initial = JSON.stringify({ services: [], pinned: [] })
  const f = fixture(t, initial)
  const limits = f.configObjectCount()

  const tooManyPins = Array.from({ length: limits.pinned + 1 }, (_, i) => ({
    id: 'p' + i, serviceId: 'mm', url: 'https://example.test/' + i
  }))
  await assert.rejects(f.save({ pinned: tooManyPins }), /Некорректный формат настроек/, 'слишком много пинов')

  const tooManyServices = Array.from({ length: limits.services + 1 }, (_, i) => ({
    id: 's' + i, url: 'https://example.test/' + i
  }))
  await assert.rejects(f.save({ services: tooManyServices }), /Некорректный формат настроек/, 'слишком много сервисов')

  await assert.rejects(f.save({ pinned: [{ id: 'p1', serviceId: 'mm', url: 'https://e.test/' + 'x'.repeat(limits.url) }] }),
    /Некорректный формат настроек/, 'слишком длинный url')
  await assert.rejects(f.save({ columnCss: { mm: 'a'.repeat(limits.cssValue + 1) } }),
    /Некорректный формат настроек/, 'слишком длинное CSS-правило')

  const wideCss = {}
  for (let i = 0; i <= limits.cssMaps; i++) wideCss['k' + i] = 'body{}'
  await assert.rejects(f.save({ columnCss: wideCss }), /Некорректный формат настроек/, 'слишком много CSS-правил')

  const hugeMap = {}
  for (let i = 0; i <= limits.activityEntries; i++) hugeMap['p' + i] = i
  await assert.rejects(f.save({ activity: { lastMsgAt: hugeMap } }), /Некорректный формат настроек/, 'слишком большая карта активности')

  await assert.rejects(f.save({ activity: { lastMsgText: { p1: 'x'.repeat(limits.activityText + 1) } } }),
    /Некорректный формат настроек/, 'слишком длинный текст превью')

  let deep = { leaf: 1 }
  for (let i = 0; i <= limits.depth; i++) deep = { next: deep }
  await assert.rejects(f.save({ activity: { custom: { p1: deep } } }), /Некорректный формат настроек/, 'слишком глубокая вложенность')

  await assert.rejects(f.save({ layout: 'x'.repeat(limits.bytes + 1) }), /Некорректный формат настроек/, 'слишком большой документ')

  // Ни один отказ не должен был изменить файл настроек.
  assert.equal(fs.readFileSync(f.target, 'utf8'), initial)
  assert.ok(f.notices.length, 'отказ виден пользователю')
})

/* ================= (f) миграция против IPC-патча ================= */

test('миграция сохраняет неизвестные ключи, а IPC-патч их не принимает', async t => {
  const initial = JSON.stringify({ services: [], pinned: [], future: { nested: ['keep'] }, legacyFlag: true })
  const f = fixture(t, initial)
  // Загрузка сохраняет неизвестные ключи — это миграция старой конфигурации.
  assert.equal(JSON.stringify(f.get().future), JSON.stringify({ nested: ['keep'] }))

  assert.equal(await f.save({ theme: 'light', evil: { nested: { a: 1 } } }), true)
  const saved = JSON.parse(fs.readFileSync(f.target, 'utf8'))
  assert.equal(saved.theme, 'light', 'известный раздел сохранён')
  assert.deepEqual(saved.future, { nested: ['keep'] }, 'миграционный ключ не потерян')
  assert.equal(saved.legacyFlag, true, 'плоский миграционный ключ не потерян')
  assert.equal('evil' in saved, false, 'неизвестный ключ IPC-патча на диск не попал')

  // Патч без единого известного раздела — ошибка формата, а не молчаливый no-op.
  const before = fs.readFileSync(f.target, 'utf8')
  await assert.rejects(f.save({ evil: { a: 1 } }), /Некорректный формат настроек/)
  assert.equal(fs.readFileSync(f.target, 'utf8'), before)
})
