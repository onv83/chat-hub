'use strict'

// Общий загрузчик renderer-core для vm-стендов.
//
// Стенды больше не вырезают реализации из текста renderer.js: они читают те же
// файлы, которые подключает index.html, и исполняют их в своём контексте.
// Порядок фиксирован: сначала контракт лимита (на него опирается панель), затем
// вердикт, избранное, планировщик опроса и управление webview. Имена
// функций/констант остаются глобальными, как в браузере, поэтому извлечённые
// из renderer.js обёртки работают без правок.

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const CORE_DIR = path.join(ROOT, 'renderer-core')
const CORE_FILES = Object.freeze(['message-limit.js', 'report-verdict.js', 'favorites.js', 'scheduler.js', 'webview-lifecycle.js', 'connector-token.js'])
// P2-16: гостевые экстракторы и их статические помощники вынесены из
// renderer.js. Стенды, которые вырезают функции по имени из текста, читают
// реальный core-файл; index.html подключает его до renderer.js в том же
// порядке, что и здесь при склейке.
const GUEST_FILE = 'guest-scripts.js'

function coreSource(name) {
  return fs.readFileSync(path.join(CORE_DIR, name), 'utf8')
}

function coreSourceAll(names = CORE_FILES) {
  return names.map(coreSource).join('\n')
}

function guestSource() {
  return coreSource(GUEST_FILE)
}

// Определения из guest-scripts.js без обёртки IIFE: стенды вырезают функции
// по имени и исполняют их по одной. Текст каждой функции — реальный текст
// core-файла (brace matching, как в extractFunction), не копия в тесте.
function guestFunctionSources() {
  const src = guestSource()
  const re = /^(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{/gm
  const out = []
  let match
  while ((match = re.exec(src))) {
    let depth = 1
    let end = re.lastIndex
    while (end < src.length && depth > 0) {
      if (src[end] === '{') depth += 1
      else if (src[end] === '}') depth -= 1
      end += 1
    }
    if (depth !== 0) throw new Error('guest-scripts.js: незакрытая функция ' + match[0])
    out.push(src.slice(match.index, end))
    re.lastIndex = end
  }
  return out.join('\n\n')
}

// Текст renderer.js вместе с гостевыми определениями: extractFunction-стенды
// ищут функции в том же порядке, в каком их видят глобальные скрипты окна.
function rendererSourceWithGuests(rendererPath = path.join(ROOT, 'renderer.js')) {
  return fs.readFileSync(rendererPath, 'utf8') + '\n' + guestFunctionSources() + '\n'
}

function loadRendererCore(ctx, names = CORE_FILES) {
  for (const name of names) {
    const file = path.join(CORE_DIR, name)
    vm.runInContext(coreSource(name), ctx, { filename: file })
  }
}

// Состояние очереди предзагрузки остаётся в renderer.js: это общие лексические
// имена (preloadQueue / preloadBusy / PRELOAD_REASON_USER), которые читают и
// обёртки, и core. Стенды объявляют их из реального текста renderer.js, чтобы
// не дублировать значения и не разойтись с приложением.
function queueStateSource(rendererPath = path.join(ROOT, 'renderer.js')) {
  const src = fs.readFileSync(rendererPath, 'utf8')
  const lines = [/^const preloadQueue = \[\]\s*$/m, /^let preloadBusy = false\s*$/m, /^const PRELOAD_REASON_USER = .*$/m].map(re => {
    const match = re.exec(src)
    if (!match) throw new Error('renderer.js: не найдено состояние очереди предзагрузки')
    return match[0].trim()
  })
  return lines.join('\n')
}

module.exports = {
  ROOT, CORE_DIR, CORE_FILES, GUEST_FILE,
  coreSource, coreSourceAll, guestSource, guestFunctionSources, rendererSourceWithGuests, loadRendererCore,
  queueStateSource
}
