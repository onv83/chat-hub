// Атрибуция vm-исходников для node --experimental-test-coverage.
//
// Тесты ChatHub исполняют настоящие main.js/renderer.js/renderer-core/* через
// vm.runInContext и вырезанные из них фрагменты. Без filename V8 складывает
// такие скрипты в безымянный coverage-слой, и эти файлы исчезают из отчёта.
//
// Модуль активируется coverage-раннером (scripts/test-coverage.mjs):
//   CHATHUB_COVERAGE_ATTRIBUTION=1 node --test --experimental-test-coverage \
//     --expose-internals --enable-source-maps \
//     --import ./tests/vm-source-attribution.mjs <тесты из package.json>
//
// Для полного файла передаётся его filename. Для вырезанного фрагмента
// создаётся source map: строки фрагмента указывают на исходные строки файла.
// Это не сдвигает coverage префиксом и не помечает невыполнявшиеся строки.
// Фрагмент, которого нет в исходниках (синтетика/инструментация стенда), не
// атрибутируется. В обычном npm test модуль ничего не подменяет.

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const ENABLED = process.env.CHATHUB_COVERAGE_ATTRIBUTION === '1'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_DIRS = [
  { dir: '', extensions: new Set(['.js']) },
  { dir: 'renderer-core', extensions: new Set(['.js']) },
  { dir: 'scripts', extensions: new Set(['.js', '.mjs']) }
]

function collectSources() {
  const files = []
  for (const { dir, extensions } of SOURCE_DIRS) {
    const absolute = path.join(ROOT, dir)
    if (!fs.existsSync(absolute)) continue
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      if (!entry.isFile() || !extensions.has(path.extname(entry.name))) continue
      const file = path.join(absolute, entry.name)
      const source = fs.readFileSync(file, 'utf8')
      const lineStarts = [0]
      for (let i = 0; i < source.length; i++) {
        if (source.charCodeAt(i) === 10) lineStarts.push(i + 1)
      }
      files.push({ file, source, lineStarts })
    }
  }
  // Порядок поиска совпадает с порядком стендов: renderer.js раньше
  // renderer-core (обёртки/гостевые функции ищутся в исходнике первыми).
  const priority = name => {
    if (name === 'renderer.js') return 0
    if (name === 'main.js') return 1
    if (name === 'preload.js') return 2
    if (name.startsWith('renderer-core/')) return 3
    if (name.startsWith('scripts/')) return 4
    return 5
  }
  return files.sort((a, b) => {
    const ar = path.relative(ROOT, a.file).replaceAll(path.sep, '/')
    const br = path.relative(ROOT, b.file).replaceAll(path.sep, '/')
    return priority(ar) - priority(br) || ar.localeCompare(br)
  })
}

const sources = collectSources()
const exact = new Map()
for (const item of sources) exact.set(item.source, item)
const cache = new Map()

function lineAt(item, offset) {
  let low = 0
  let high = item.lineStarts.length
  while (low + 1 < high) {
    const middle = (low + high) >> 1
    if (item.lineStarts[middle] <= offset) low = middle
    else high = middle
  }
  return low
}

function findAttribution(code) {
  if (typeof code !== 'string' || code.length < 16) return null
  if (cache.has(code)) return cache.get(code)
  let found = exact.has(code) ? { item: exact.get(code), index: 0, full: true } : null
  if (!found) {
    for (const item of sources) {
      // Стенды иногда склеивают фрагменты через '\n', хотя исходник CRLF.
      // Ищем и нормализованный вариант: для source map важны строки/колонки,
      // а не байтовая длина, поэтому исполняемый текст можно не менять.
      const variants = [code]
      if (code.includes('\n')) {
        const lf = code.replace(/\r\n/g, '\n')
        variants.push(item.source.includes('\r\n') ? lf.replace(/\n/g, '\r\n') : lf)
      }
      for (const variant of variants) {
        let from = 0
        while (from <= item.source.length - variant.length) {
          const index = item.source.indexOf(variant, from)
          if (index < 0) break
          // Вырезанные harness-функции начинаются с начала строки. Это отсекает
          // случайные совпадения коротких выражений внутри чужого кода.
          if (index === 0 || item.source.charCodeAt(index - 1) === 10) {
            found = { item, index, full: false }
            break
          }
          from = index + 1
        }
        if (found) break
      }
      if (found) break
    }
  }
  const result = found
    ? {
        file: found.item.file,
        line: found.full ? 0 : lineAt(found.item, found.index),
        index: found.index,
        full: found.full,
        item: found.item
      }
    : null
  cache.set(code, result)
  return result
}

// Source map V3: строка фрагмента -> строка оригинала. Смещение фрагмента
// всегда начало строки, поэтому одного сегмента на строку достаточно для
// line coverage. Границы токенов acorn добавляют точные колонки: это нужно
// для слияния function/branch ranges с полным файлом.
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function vlq(value) {
  let rest = value < 0 ? ((-value) << 1) + 1 : value << 1
  let out = ''
  do {
    let digit = rest & 31
    rest >>>= 5
    if (rest) digit |= 32
    out += BASE64[digit]
  } while (rest)
  return out
}

let maybeCacheSourceMap = null
let acorn = null
if (ENABLED) {
  try {
    maybeCacheSourceMap = require('internal/source_map/source_map_cache').maybeCacheSourceMap
  } catch {
    maybeCacheSourceMap = null
  }
  try {
    acorn = require('internal/deps/acorn/acorn/dist/acorn')
  } catch {
    acorn = null
  }
}

function tokenOffsets(code, sourceType) {
  if (!acorn) return []
  const offsets = new Set()
  try {
    const tokenizer = acorn.tokenizer(code, {
      ecmaVersion: 'latest',
      sourceType,
      allowHashBang: true
    })
    for (;;) {
      const token = tokenizer.getToken()
      if (token.type.label === 'eof') break
      offsets.add(token.start)
      offsets.add(token.end)
    }
  } catch {
    return []
  }
  return [...offsets]
}

function generatedPosition(lineStarts, offset) {
  let low = 0
  let high = lineStarts.length
  while (low + 1 < high) {
    const middle = (low + high) >> 1
    if (lineStarts[middle] <= offset) low = middle
    else high = middle
  }
  return { line: low, column: offset - lineStarts[low] }
}

function sourceMappings(code, startLine, sourceType) {
  const lineStarts = [0]
  for (let index = 0; index < code.length; index++) {
    if (code.charCodeAt(index) === 10) lineStarts.push(index + 1)
  }
  // Точки: generated line/column -> original line/column. Начала строк
  // покрывают line coverage, границы функций: слияние function/branch ranges.
  const points = new Map()
  const add = (line, column, originalLine, originalColumn) => {
    points.set(line + ':' + column, { line, column, originalLine, originalColumn })
  }
  for (let line = 0; line < lineStarts.length; line++) {
    add(line, 0, startLine + line, 0)
  }
  for (const offset of tokenOffsets(code, sourceType)) {
    const generated = generatedPosition(lineStarts, offset)
    add(generated.line, generated.column, startLine + generated.line, generated.column)
  }
  const byLine = new Map()
  for (const point of points.values()) {
    if (!byLine.has(point.line)) byLine.set(point.line, [])
    byLine.get(point.line).push(point)
  }
  const lines = []
  let previousSource = 0
  let previousOriginalLine = 0
  let previousOriginalColumn = 0
  const lastLine = Math.max(...byLine.keys())
  for (let line = 0; line <= lastLine; line++) {
    const row = (byLine.get(line) || []).sort((a, b) => a.column - b.column)
    let previousColumn = 0
    const segments = []
    for (const point of row) {
      segments.push(
        vlq(point.column - previousColumn) +
        vlq(0 - previousSource) +
        vlq(point.originalLine - previousOriginalLine) +
        vlq(point.originalColumn - previousOriginalColumn)
      )
      previousColumn = point.column
      previousSource = 0
      previousOriginalLine = point.originalLine
      previousOriginalColumn = point.originalColumn
    }
    lines.push(segments.join(','))
  }
  return lines.join(';')
}

const sourceMapKeepAlive = []
let generatedSequence = 0

function generatedScript(item, code, startLine) {
  const id = process.pid + '-' + generatedSequence++
  const filename = path.join(ROOT, '.coverage-vm', 'snippet-' + id + '.js')
  const sourceType = path.extname(item.file) === '.mjs' ? 'module' : 'script'
  const map = {
    version: 3,
    sources: [pathToFileURL(item.file).href],
    names: [],
    mappings: sourceMappings(code, startLine, sourceType)
  }
  const sourceMapURL = 'data:application/json;base64,' + Buffer.from(JSON.stringify(map), 'utf8').toString('base64')
  const keepAlive = {}
  sourceMapKeepAlive.push(keepAlive)
  maybeCacheSourceMap(pathToFileURL(filename).href, code, keepAlive, false, undefined, sourceMapURL)
  return filename
}

function attributed(code, options) {
  if (options && typeof options === 'object' && options.filename) return { code, options }
  if (typeof options === 'string' && options) return { code, options }
  const hit = findAttribution(code)
  if (!hit) return { code, options }
  if (hit.full) {
    return { code, options: { ...(options || {}), filename: hit.file } }
  }
  if (!maybeCacheSourceMap) return { code, options }
  if (!hit.generated) hit.generated = generatedScript(hit.item, code, hit.line)
  return {
    code,
    options: {
      ...(options || {}),
      filename: hit.generated
    }
  }
}

// Node сливает функции только между разными coverage-файлами, а source-map
// фрагменты одного процесса оказываются в одном файле. Без дополнительной
// дедупликации одна и та же функция (полный файл + вырезанный фрагмент) даёт
// две записи, занижая function/branch coverage. Сводим их по имени и первому
// range, как это делает mergeCoverageScripts в самом Node.
function mergeFunctionRanges(target, source) {
  const byRange = new Map()
  for (const range of [...target.ranges, ...source.ranges]) {
    const key = range.startOffset + ':' + range.endOffset
    if (byRange.has(key)) byRange.get(key).count += range.count
    else byRange.set(key, { ...range })
  }
  const positive = []
  const zero = []
  for (const range of byRange.values()) {
    if (range.count > 0) positive.push(range)
    else zero.push(range)
  }
  // Как mergeCoverageRanges в Node: из вложенных нулевых диапазонов остаётся
  // меньший, иначе одна и та же непокрытая ветка считается несколько раз.
  for (const range of zero) {
    const containsOther = zero.some(other => other !== range &&
      other.startOffset >= range.startOffset && other.endOffset <= range.endOffset &&
      (other.startOffset > range.startOffset || other.endOffset < range.endOffset))
    if (!containsOther) positive.push(range)
  }
  target.ranges = positive
  target.isBlockCoverage = target.isBlockCoverage || source.isBlockCoverage
}

function dedupeCoverageScripts(scripts) {
  for (const script of scripts) {
    if (!Array.isArray(script.functions)) continue
    const unique = new Map()
    for (const fn of script.functions) {
      const first = fn.ranges && fn.ranges[0]
      const key = fn.functionName + '|' + (first ? first.startOffset : '-') + '|' + (first ? first.endOffset : '-')
      if (!unique.has(key)) {
        unique.set(key, { ...fn, ranges: (fn.ranges || []).map(range => ({ ...range })) })
        continue
      }
      mergeFunctionRanges(unique.get(key), fn)
    }
    script.functions = [...unique.values()]
  }
  return scripts
}

if (ENABLED && maybeCacheSourceMap) {
  try {
    const { TestCoverage } = require('internal/test_runner/coverage')
    if (TestCoverage && !TestCoverage.prototype.__chatHubCoverageDedupe) {
      const originalGetCoverage = TestCoverage.prototype.getCoverageFromDirectory
      TestCoverage.prototype.getCoverageFromDirectory = function () {
        return dedupeCoverageScripts(originalGetCoverage.call(this))
      }
      TestCoverage.prototype.__chatHubCoverageDedupe = true
    }
  } catch {
    // Старый Node без внутреннего API: coverage останется без дедупликации.
  }
}

if (ENABLED && maybeCacheSourceMap) {
  const original = {
    runInContext: vm.runInContext,
    runInNewContext: vm.runInNewContext,
    runInThisContext: vm.runInThisContext,
    Script: vm.Script
  }

  vm.runInContext = function (code, context, options) {
    const next = attributed(code, options)
    return original.runInContext.call(this, next.code, context, next.options)
  }
  vm.runInNewContext = function (code, context, options) {
    const next = attributed(code, options)
    return original.runInNewContext.call(this, next.code, context, next.options)
  }
  vm.runInThisContext = function (code, options) {
    const next = attributed(code, options)
    return original.runInThisContext.call(this, next.code, next.options)
  }

  // Экземпляры Script, которые стенды создают для сериализованных гостевых
  // функций, получают ту же атрибуцию. Наследование сохраняет API и instanceof.
  class AttributedScript extends original.Script {
    constructor(code, options) {
      const next = attributed(code, options)
      super(next.code, next.options)
    }
  }
  vm.Script = AttributedScript
}

export { findAttribution }
