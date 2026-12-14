'use strict'

// Проверка целостности выгрузки на уровне чата: множество стабильных ID,
// прочитанных из источника (после нормализации и cutoff, до и после лимита),
// сравнивается с ID, реально записанными в таблицу MD.
//
// Наружу (в отчёт) уходят только счётчики и коды. Сами ID остаются в MD в
// колонке Message ID и никогда не попадают в отчёт или UI.

const { messageEventTimeMs } = require('./message-order')

// Порядок кодов: сначала конкретная потеря/лишнее/дубль, затем порядок времени
// и потеря самого нового сообщения, в конце — расхождение числа строк.
// COUNT_MISMATCH сам по себе не маскирует более точный код.
const INTEGRITY_CODES = Object.freeze([
  'MISSING_IDS',
  'EXTRA_IDS',
  'DUPLICATE_IDS',
  'ORDER_NOT_MONOTONIC',
  'NEWEST_MISSING',
  'COUNT_MISMATCH'
])

// Нормализация ID: строка, без пустых значений. Дедуп делается отдельно там,
// где нужно множество (источник), но не там, где нужно считать строки файла.
function normalizeMessageId(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).trim() : ''
  if (typeof value !== 'string') return ''
  return value.trim()
}

// Уникальные непустые ID в порядке первого появления.
function normalizeMessageIds(messages) {
  const ids = []
  const seen = new Set()
  for (const message of Array.isArray(messages) ? messages : []) {
    const id = normalizeMessageId(message && message.messageId)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

// Разбор строки таблицы: разделитель — неэкранированный «|». Обратный слэш
// перед «|» возвращает сам символ, поэтому ID сравнивается в исходном виде.
function splitRow(line) {
  const cells = []
  let cell = ''
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (char === '\\' && line[index + 1] === '|') {
      cell += '|'
      index += 1
      continue
    }
    if (char === '|') {
      cells.push(cell)
      cell = ''
      continue
    }
    cell += char
  }
  cells.push(cell)
  return cells
}

// Разделитель заголовка таблицы: только |, -, : и пробелы.
const SEPARATOR_RE = /^\|[\s:|-]*\|?\s*$/

// Секции MD — строки, начинающиеся с «## ». В каждой секции собираются все
// непустые Message ID из строк таблицы, включая повторы: по ним считается
// DUPLICATE_IDS. Служебные секции без таблицы дают пустой список.
function parseMarkdownSections(text) {
  const sections = []
  let current = null
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    if (line.startsWith('## ')) {
      current = { ids: [], rows: 0 }
      sections.push(current)
      continue
    }
    if (!current || !line.startsWith('|')) continue
    if (line.startsWith('| Время')) continue
    if (SEPARATOR_RE.test(line)) continue
    const cells = splitRow(line)
    if (cells.length < 4) continue
    current.rows += 1
    const id = normalizeMessageId(cells[cells.length - 2])
    if (id !== '') current.ids.push(id)
  }
  return sections
}

// Ожидание: sourceMessages — окно после cutoff, дедупа и лимита (самые новые N)
// в хронологическом порядке. writtenIds — ID строк в фактическом порядке файла
// (повторы сохранены). readCount — сколько сообщений было прочитано до дедупа и
// применения лимита: только счётчик для отчёта, в сравнении не участвует.
//
// Проверки порядка:
//   ORDER_NOT_MONOTONIC — время строк файла не неубывающее; хвост undated
//     (сообщения без надёжной даты) допустим только в конце;
//   NEWEST_MISSING — самое новое датированное сообщение окна не совпало с
//     последним датированным ID файла.
// Время берётся из источника по ID, а не из ячейки MD: минуты, зона и «—»
// при форматировании не мешают проверке.
function verifySectionIntegrity(sourceMessages, writtenIds, readCount, fileRows) {
  const source = Array.isArray(sourceMessages) ? sourceMessages : []
  const ids = Array.isArray(writtenIds) ? writtenIds : []
  const expectedIds = normalizeMessageIds(source)
  const expected = new Set(expectedIds)
  const timeById = new Map()
  for (const message of source) {
    const id = normalizeMessageId(message && message.messageId)
    if (id === '' || timeById.has(id)) continue
    timeById.set(id, messageEventTimeMs(message))
  }
  let orderOk = true
  let previousTime = -Infinity
  let sawUndated = false
  for (const rawId of ids) {
    const id = normalizeMessageId(rawId)
    if (id === '' || !timeById.has(id)) continue
    const time = timeById.get(id)
    if (!Number.isFinite(time)) { sawUndated = true; continue }
    if (sawUndated || time < previousTime) { orderOk = false; break }
    previousTime = time
  }
  let newestId = ''
  let newestTime = -Infinity
  for (const message of source) {
    const id = normalizeMessageId(message && message.messageId)
    if (id === '') continue
    const time = timeById.get(id)
    if (!Number.isFinite(time)) continue
    if (newestId === '' || time >= newestTime) { newestId = id; newestTime = time }
  }
  let lastDatedId = ''
  for (let index = ids.length - 1; index >= 0; index -= 1) {
    const id = normalizeMessageId(ids[index])
    if (id === '' || !timeById.has(id)) continue
    if (Number.isFinite(timeById.get(id))) { lastDatedId = id; break }
  }
  const newestMissing = newestId !== '' && lastDatedId !== newestId
  const written = new Map()
  for (const rawId of ids) {
    const id = normalizeMessageId(rawId)
    if (id === '') continue
    written.set(id, (written.get(id) || 0) + 1)
  }
  let idCount = 0
  let duplicateIds = 0
  let duplicateRows = 0
  for (const count of written.values()) {
    idCount += count
    if (count > 1) {
      duplicateIds += 1
      duplicateRows += count - 1
    }
  }
  // Число строк таблицы — все строки сообщений, включая строку с пустым ID:
  // иначе лишняя строка без ID обошла бы COUNT_MISMATCH.
  const rows = Number.isSafeInteger(fileRows) && fileRows >= 0 ? fileRows : idCount
  let missing = 0
  for (const id of expectedIds) if (!written.has(id)) missing += 1
  let extra = 0
  for (const id of written.keys()) if (!expected.has(id)) extra += 1

  const codes = []
  if (missing > 0) codes.push('MISSING_IDS')
  if (extra > 0) codes.push('EXTRA_IDS')
  if (duplicateIds > 0) codes.push('DUPLICATE_IDS')
  if (!orderOk) codes.push('ORDER_NOT_MONOTONIC')
  if (newestMissing) codes.push('NEWEST_MISSING')
  if (rows !== source.length) codes.push('COUNT_MISMATCH')

  return {
    ok: codes.length === 0,
    codes,
    counts: {
      read: Number.isSafeInteger(readCount) && readCount >= 0 ? readCount : source.length,
      window: source.length,
      file: rows,
      missing,
      extra,
      duplicateIds,
      duplicateRows
    }
  }
}

// Проверка всего файла: секции рендерятся по порядку, поэтому i-я секция MD
// соответствует i-й секции исходных данных. Ошибочные секции без таблицы идут
// после них и в сравнении не участвуют.
function verifyFileIntegrity({ text, sections } = {}) {
  const sourceSections = Array.isArray(sections) ? sections : []
  const parsed = parseMarkdownSections(text)
  const results = []
  const codes = []
  const counts = { read: 0, window: 0, file: 0, missing: 0, extra: 0, duplicateIds: 0, duplicateRows: 0 }
  for (let index = 0; index < sourceSections.length; index += 1) {
    const section = sourceSections[index]
    const parsedSection = parsed[index]
    const writtenIds = parsedSection ? parsedSection.ids : []
    const fileRows = parsedSection ? parsedSection.rows : 0
    const result = verifySectionIntegrity(section && section.messages, writtenIds, section && section.sourceRead, fileRows)
    results.push({ section, ...result })
    for (const code of result.codes) if (!codes.includes(code)) codes.push(code)
    for (const key of Object.keys(counts)) counts[key] += result.counts[key]
  }
  return { ok: codes.length === 0, codes, counts, sections: results }
}

module.exports = {
  INTEGRITY_CODES,
  normalizeMessageId,
  normalizeMessageIds,
  parseMarkdownSections,
  verifySectionIntegrity,
  verifyFileIntegrity
}
