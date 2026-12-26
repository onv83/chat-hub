// Общие помощники характеризационных тестов ChatHub 0.5.6.
// Только чтение реального кода renderer.js/main.js/renderer-core и исполнение
// его в vm: ни сети, ни Electron, ни данных пользователя, ни мессенджеров.
//
// С 0.6.x часть функций переехала в renderer-core/*.js (P2-16). Харнесс
// грузит те же файлы, что и index.html, и ищет функцию сначала в renderer.js,
// затем в core-файлах — копий кода в тестах нет. На ветке 0.5.6 (без
// renderer-core) всё работает как раньше: core-файлов просто нет.
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const productVersion = String(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || '')
// 0.5.x — базовая ветка без renderer-core; 0.6.x — обновление с core-модулями.
export const hasRendererCore = fs.existsSync(path.join(root, 'renderer-core'))

// Порядок как в index.html: core-файлы подключаются до renderer.js.
const CORE_ORDER = [
  'message-limit.js',
  'report-verdict.js',
  'favorites.js',
  'scheduler.js',
  'webview-lifecycle.js',
  'guest-scripts.js'
]

export function coreSource(name) {
  return fs.readFileSync(path.join(root, 'renderer-core', name), 'utf8')
}

export function coreFiles() {
  return CORE_ORDER.filter(name => fs.existsSync(path.join(root, 'renderer-core', name)))
}

// Грузит настоящие core-файлы в контекст стенда (в порядке index.html).
// На 0.5.6-ветке файлов нет — вызов ничего не делает, функции берутся из
// renderer.js, как и раньше.
export function loadCore(ctx, names = CORE_ORDER) {
  for (const name of names) {
    const file = path.join(root, 'renderer-core', name)
    if (fs.existsSync(file)) vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file })
  }
  return ctx
}

export const rendererSource = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8')
export const mainSource = fs.readFileSync(path.join(root, 'main.js'), 'utf8')

// Источники для поиска функций: renderer.js — первый (именно его обёртки
// вызываются приложением), затем core-файлы в порядке подключения.
function searchSources() {
  const list = [['renderer.js', rendererSource]]
  for (const name of coreFiles()) list.push(['renderer-core/' + name, coreSource(name)])
  return list
}

function bracesBalanced(text) {
  let depth = 0
  for (const char of text) {
    if (char === '{') depth += 1
    else if (char === '}') depth -= 1
  }
  return depth === 0 && text.includes('{')
}

// Верхнеуровневая функция: от объявления до закрывающей скобки в нулевой
// колонке (вложенные блоки в файлах всегда с отступом). Каждый кандидат
// компилируется: неполный или склеенный с соседним кодом срез не пройдёт.
function extractFromSource(source, name) {
  const start = source.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'))
  if (start < 0) return ''
  const firstEnd = source.indexOf('\n', start)
  const firstLine = source.slice(start, firstEnd < 0 ? source.length : firstEnd)
  if (bracesBalanced(firstLine)) return firstLine
  let index = firstEnd < 0 ? source.length : firstEnd + 1
  while (index < source.length) {
    const lineEnd = source.indexOf('\n', index)
    const line = source.slice(index, lineEnd < 0 ? source.length : lineEnd)
    if (/^\};?\s*$/.test(line)) {
      const candidate = source.slice(start, lineEnd < 0 ? source.length : lineEnd)
      try {
        new vm.Script(candidate)
        return candidate
      } catch (e) {
        // Скобка принадлежала вложенному литералу — продолжаем поиск.
      }
    }
    if (lineEnd < 0) break
    index = lineEnd + 1
  }
  return ''
}

export function extract(name) {
  for (const [file, source] of searchSources()) {
    const text = extractFromSource(source, name)
    if (text) return text
  }
  throw new Error('функция не найдена ни в renderer.js, ни в renderer-core: ' + name)
}

// Есть ли функция в загруженных источниках (для веток 0.5.6/0.6.x).
export function hasFunction(name) {
  return searchSources().some(([, source]) => extractFromSource(source, name) !== '')
}

// Верхнеуровневая константа: выражение читается до балансной скобки
// (одно- и многострочные литералы) и исполняется в чистом контексте.
export function evalConst(name) {
  for (const [, source] of searchSources()) {
    const marker = 'const ' + name + ' = '
    const start = source.indexOf(marker)
    if (start < 0) continue
    const exprStart = start + marker.length
    let depth = 0
    let index = exprStart
    for (; index < source.length; index++) {
      const char = source[index]
      if (char === '(' || char === '{' || char === '[') depth += 1
      else if (char === ')' || char === '}' || char === ']') {
        depth -= 1
        if (depth === 0) { index += 1; break }
      } else if (char === '\n' && depth === 0) break
    }
    const expression = source.slice(exprStart, index).trim()
    return vm.runInNewContext('(' + expression + ')')
  }
  throw new Error('константа не найдена ни в renderer.js, ни в renderer-core: ' + name)
}

// Настоящий DEFAULT_CONFIG из main.js (чистый литерал без ссылок) —
// фикстура для проверок CSS/лимитов берётся из кода, а не переписывается.
export function loadDefaultConfig() {
  const marker = 'const DEFAULT_CONFIG = {'
  const start = mainSource.indexOf(marker)
  if (start < 0) throw new Error('main.js: DEFAULT_CONFIG не найден')
  const end = mainSource.indexOf('\n}', start)
  if (end < 0) throw new Error('main.js: конец DEFAULT_CONFIG не найден')
  const literal = mainSource.slice(start + marker.length - 1, end + 2)
  return vm.runInNewContext('(' + literal + ')')
}

// Состояние очереди предзагрузки — общие лексические имена renderer.js,
// которые читают и обёртки, и core (webview-lifecycle.js).
export function loadPreloadState(ctx) {
  for (const [re, optional] of [
    [/^const preloadQueue = \[\]\s*$/m, false],
    [/^let preloadBusy = false\s*$/m, false],
    [/^const PRELOAD_REASON_USER = .*$/m, true]
  ]) {
    const match = re.exec(rendererSource)
    if (match) vm.runInContext(match[0].trim(), ctx)
    else if (!optional) throw new Error('renderer.js: не найдено состояние очереди предзагрузки')
  }
  return ctx
}

// Песочница main.js: конфиг читается/пишется в временный каталог, Electron и
// дочерние процессы — заглушки. Возвращает настоящие loadConfig/saveConfig.
export function configContext(dir) {
  const handlers = new Map()
  const ready = []
  const notices = []
  const windows = []
  class FakeWindow {
    static getAllWindows() { return windows }
    constructor() { this.webContents = { setWindowOpenHandler() {} }; windows.push(this) }
    on() {}
    isMaximized() { return false }
    getBounds() { return { x: 1, y: 2, width: 1100, height: 900 } }
    loadFile() {}
    setBounds() {}
    setOverlayIcon() {}
  }
  const electron = {
    app: {
      commandLine: { appendSwitch() {} },
      getPath: () => dir,
      getVersion: () => productVersion,
      on() {},
      requestSingleInstanceLock: () => true,
      setAppUserModelId() {},
      setName() {},
      setPath() {},
      whenReady: () => ({ then: fn => { ready.push(fn); return { catch() {} } } })
    },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    nativeTheme: {},
    dialog: { showErrorBox: (...args) => notices.push(args) },
    BrowserWindow: FakeWindow,
    session: { fromPartition: () => ({ setProxy() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) },
    shell: {},
    webContents: {},
    Menu: { setApplicationMenu() {} }
  }
  const childProcessStub = {
    spawn: () => ({ stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {}, pid: 0, killed: false }),
    execFile: () => {}
  }
  const stubRequire = name => {
    if (name === 'electron') return electron
    if (name === 'fs') return fs
    if (name === 'path') return path
    if (name === 'url') return { pathToFileURL }
    if (name === 'os') return require('node:os')
    if (name === 'crypto') return require('node:crypto')
    if (name === 'child_process') return childProcessStub
    if (name === './guest-notification-policy') return require('../guest-notification-policy')
    if (name === './service-proxy') return require('../service-proxy')
    throw new Error('main.js: неожиданный require: ' + name)
  }
  const ctx = vm.createContext({
    require: stubRequire,
    process: { env: {}, pid: process.pid, platform: process.platform, execPath: process.execPath, resourcesPath: '' },
    console,
    __dirname: root,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {}
  })
  vm.runInContext(mainSource, ctx, { filename: path.join(root, 'main.js') })
  return { ctx, handlers, notices, ready, load: () => ctx.loadConfig(), save: cfg => ctx.saveConfig(cfg) }
}

// Простой счётчик вызовов: удобно фиксировать «одно пересортирование за цикл».
export function recorder() {
  const calls = []
  const fn = (...args) => { calls.push(args); return undefined }
  fn.calls = calls
  return fn
}
