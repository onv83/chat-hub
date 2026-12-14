'use strict'

// Единый предел сообщений на один чат при выгрузке.
//
// Значение разрешается один раз в мосте и применяется к каждому чату любого
// сервиса (mm, max, tg, ydx) одинаково: и к адаптерам, и к готовым (prefetched)
// сообщениям. Адаптеры получают уже разрешённое число через ctx.chatMessageLimit
// и могут остановить сбор раньше, не листая лишнее.

const DEFAULT_CHAT_MESSAGE_LIMIT = 200
// Больше 10000 сообщений один чат всё равно не отдаст: мост режет запуск по
// ресурсному лимиту 10000 сообщений/8 MiB.
const MAX_CHAT_MESSAGE_LIMIT = 10000

function isValidChatMessageLimit(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_CHAT_MESSAGE_LIMIT
}

// CLI/env приходят строками. Мусор не превращается в предел: null означает
// «источник значения не задан», и разрешение идёт к следующему источнику.
function parseChatMessageLimit(value) {
  if (isValidChatMessageLimit(value)) return value
  if (typeof value === 'string') {
    const text = value.trim()
    if (!/^\d{1,5}$/.test(text)) return null
    const numeric = Number(text)
    return isValidChatMessageLimit(numeric) ? numeric : null
  }
  return null
}

// Порядок: явный параметр запуска, конфиг запуска (manifest), env, дефолт.
// Невалидный источник пропускается, чтобы опечатка в env не отменяла выгрузку.
function resolveChatMessageLimit(...sources) {
  for (const source of sources) {
    const value = parseChatMessageLimit(source)
    if (value !== null) return value
  }
  return DEFAULT_CHAT_MESSAGE_LIMIT
}

function messageTime(message) {
  const value = message && message.timestamp
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric
    return Date.parse(value)
  }
  return NaN
}

// Самые новые `limit` сообщений в хронологическом порядке.
//
// Хронология: по возрастанию времени; при равном времени — исходный порядок.
// Сообщения без достоверного времени не могут быть доказанно новее
// датированных, поэтому считаются самыми старыми и при срабатывании лимита
// отбрасываются первыми. Если сообщений не больше лимита, массив возвращается
// как есть: поведение и порядок не меняются, лимит не считается сработавшим.
function applyChatMessageLimit(messages, limit) {
  const list = Array.isArray(messages) ? messages : []
  if (!isValidChatMessageLimit(limit) || list.length <= limit) {
    return { messages: list, limited: false, omitted: 0, total: list.length }
  }
  const ordered = list.map((message, index) => ({ message, index, time: messageTime(message) }))
    .sort((left, right) => {
      const leftDated = Number.isFinite(left.time)
      const rightDated = Number.isFinite(right.time)
      if (leftDated !== rightDated) return leftDated ? 1 : -1
      if (leftDated && left.time !== right.time) return left.time - right.time
      return left.index - right.index
    })
  const kept = ordered.slice(ordered.length - limit).map(item => item.message)
  return { messages: kept, limited: true, omitted: list.length - limit, total: list.length }
}

module.exports = {
  DEFAULT_CHAT_MESSAGE_LIMIT,
  MAX_CHAT_MESSAGE_LIMIT,
  isValidChatMessageLimit,
  parseChatMessageLimit,
  resolveChatMessageLimit,
  applyChatMessageLimit
}
