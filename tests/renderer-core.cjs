'use strict'

// Общий загрузчик renderer-core для vm-стендов.
//
// Стенды больше не вырезают реализации из текста renderer.js: они читают те же
// файлы, которые подключает index.html, и исполняют их в своём контексте.
// Порядок фиксирован: сначала контракт лимита (на него опирается панель), затем
// вердикт, избранное и планировщик опроса. Имена функций/констант остаются
// глобальными, как в браузере, поэтому извлечённые из renderer.js обёртки
// работают без правок.

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const CORE_DIR = path.join(ROOT, 'renderer-core')
const CORE_FILES = Object.freeze(['message-limit.js', 'report-verdict.js', 'favorites.js', 'scheduler.js'])

function coreSource(name) {
  return fs.readFileSync(path.join(CORE_DIR, name), 'utf8')
}

function coreSourceAll(names = CORE_FILES) {
  return names.map(coreSource).join('\n')
}

function loadRendererCore(ctx, names = CORE_FILES) {
  for (const name of names) vm.runInContext(coreSource(name), ctx)
}

module.exports = { ROOT, CORE_DIR, CORE_FILES, coreSource, coreSourceAll, loadRendererCore }
