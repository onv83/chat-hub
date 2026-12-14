'use strict'

// Единый хронологический порядок окна сообщений чата.
//
// Один порядок для всех сервисов (mm, max, tg, ydx) и для обоих путей —
// адаптерного и готового (prefetched). Применяется ровно один раз: до записи
// MD и до проверки целостности, поэтому «новые» сообщения не могут оказаться
// в середине файла, а старые — в конце.
//
// Правила:
//   1. время — unix ms; строковые и числовые метки приводятся к одному виду;
//   2. при равном времени — числовой message id (если id числовой), иначе
//      id как строка; при полном равенстве — исходный порядок (стабильность);
//   3. сообщения без надёжной даты не выбрасываются и не идут в начало:
//      они стоят хвостом окна (прежний маркер undated в MD — «—»);
//   4. дедуп по id выполняется до сортировки: один id — одна строка;
//   5. предел «самые новые N» применяется после дедупа и сортировки.

// Дата сообщения в unix ms. null/undefined/пустая строка — это отсутствие
// даты, а не 1970 год; числовые строки — уже ms (как в остальном мосте).
function timestampToMs(value) {
  if (value === null || value === undefined) return NaN
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : NaN
  if (typeof value !== 'string' && typeof value !== 'number') return NaN
  if (typeof value === 'string' && value.trim() === '') return NaN
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  return typeof value === 'string' ? Date.parse(value) : NaN
}

function messageTimeMs(message) {
  if (!message || typeof message !== 'object') return NaN
  if (message.timestampMs !== undefined) return timestampToMs(message.timestampMs)
  return timestampToMs(message.timestamp)
}

// Надёжность даты в терминах окна: dayOnly (известен только день) и
// cutoffUncertain (метка не подтверждена мостом) — это отсутствие времени.
// Такие сообщения стоят хвостом и в проверке монотонности не участвуют.
function messageEventTimeMs(message) {
  if (!message || typeof message !== 'object') return NaN
  if (message.cutoffUncertain === true || message.dayOnly === true) return NaN
  return messageTimeMs(message)
}

function messageIdText(message) {
  const value = message && message.messageId
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).trim() : ''
  if (typeof value !== 'string') return ''
  return value.trim()
}

// Числовой id — целое в безопасном диапазоне разбора BigInt. Всё остальное
// (в том числе «max:chat:12», '1e3', пустая строка) сравнивается как строка.
const INTEGER_ID_RE = /^[+-]?\d{1,18}$/

function integerId(text) {
  return INTEGER_ID_RE.test(text) ? BigInt(text) : null
}

// Пустой id — в конец: строка без идентификатора не может быть «новее».
function compareMessageIds(left, right) {
  if (left === right) return 0
  if (left === '') return 1
  if (right === '') return -1
  const a = integerId(left)
  const b = integerId(right)
  if (a !== null && b !== null && a !== b) return a < b ? -1 : 1
  return left < right ? -1 : 1
}

function compareMessageEntries(left, right) {
  const leftDated = Number.isFinite(left.time)
  const rightDated = Number.isFinite(right.time)
  if (leftDated !== rightDated) return leftDated ? -1 : 1
  if (leftDated && left.time !== right.time) return left.time < right.time ? -1 : 1
  const byId = compareMessageIds(left.id, right.id)
  if (byId !== 0) return byId
  return left.index - right.index
}

function makeEntry(message, index, time) {
  return {
    message,
    index,
    time: Number.isFinite(time) ? time : NaN,
    id: messageIdText(message)
  }
}

// Записи окна из сообщений. timeOf по умолчанию — семантика окна.
function toEntries(messages, timeOf) {
  const list = Array.isArray(messages) ? messages : []
  const resolve = typeof timeOf === 'function' ? timeOf : messageEventTimeMs
  return list.map((message, index) => makeEntry(message, index, resolve(message)))
}

// Хронологический порядок сообщений: время, затем id, затем исходный порядок.
function orderChatMessages(messages, timeOf) {
  return toEntries(messages, timeOf)
    .sort(compareMessageEntries)
    .map(entry => entry.message)
}

// Окно чата: дедуп по id, хронологическая сортировка, затем последние N.
// entries — [{ message, time }] (time = unix ms или NaN); допустимы и сами
// сообщения, тогда время считается по семантике окна.
// Возвращает окно в хронологическом порядке: датированные по возрастанию,
// undated — хвостом. Предел считается по дедуплицированному окну, поэтому
// omitted — это ровно число отброшенных сортировкой старых сообщений.
function buildChatWindow(entries, limit) {
  const list = Array.isArray(entries) ? entries : []
  const seen = new Set()
  const unique = []
  let duplicates = 0
  // Дедуп: один id — одна строка, остаётся первое вхождение (порядок источника),
  // затем окно сортируется уже без повторов.
  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index]
    const isEntry = raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'message')
    const message = isEntry ? raw.message : raw
    const explicitTime = isEntry && raw.time !== undefined ? raw.time : messageEventTimeMs(message)
    const entry = makeEntry(message, index, explicitTime)
    if (entry.id !== '') {
      if (seen.has(entry.id)) { duplicates += 1; continue }
      seen.add(entry.id)
    }
    unique.push(entry)
  }
  unique.sort(compareMessageEntries)
  const total = unique.length
  const capped = Number.isSafeInteger(limit) && limit >= 1 && total > limit
  const kept = capped ? unique.slice(total - limit) : unique
  const datedMessages = []
  for (const entry of kept) if (Number.isFinite(entry.time)) datedMessages.push(entry.message)
  return {
    messages: kept.map(entry => entry.message),
    datedMessages,
    total,
    unique: total,
    duplicates,
    limited: capped,
    omitted: total - kept.length,
    undated: kept.length - datedMessages.length
  }
}

module.exports = {
  timestampToMs,
  messageTimeMs,
  messageEventTimeMs,
  messageIdText,
  compareMessageIds,
  compareMessageEntries,
  orderChatMessages,
  buildChatWindow
}
