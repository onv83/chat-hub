'use strict'

// renderer-core/message-limit.js — единая схема лимита сообщений на чат.
//
// Две стороны контракта заданы явно и не подменяют друг друга:
//   UI/экспорт (renderer и main): 10..1000 шаг 10, по умолчанию 200.
//     Это пользовательский диапазон бегунка и подтверждённого плана main:
//     он уже, чтобы случайный ввод не растягивал выгрузку.
//   Мост/CLI/env (mcp-export): 1..10000, по умолчанию 200.
//     Прямой запуск моста принимает весь диапазон ресурсного предела
//     (10000 сообщений / 8 MiB), не оглядываясь на узкий UI.
// Инвариант согласования: BRIDGE_MIN <= UI_MIN < UI_MAX <= BRIDGE_MAX.
// Значения обеих сторон живут только здесь; mcp-export/core/chat-limit.js
// реэкспортирует этот модуль, а main.js держит те же числа с явной пометкой
// (его ветка clamp с предупреждениями — отдельное поведение, не копия normalize).
//
// Модуль не читает DOM и сеть. В браузере выставляет глобальные имена, в Node
// работает как CommonJS: так один файл обслуживает renderer, main-тесты и мост.

;(function (root) {
const UI_CHAT_MESSAGE_LIMIT = Object.freeze({ min: 10, max: 1000, step: 10, default: 200 })
const BRIDGE_CHAT_MESSAGE_LIMIT = Object.freeze({ min: 1, max: 10000, default: 200 })

// UI/экспортный контракт: те же имена, что читает renderer.js.
const MCP_CHAT_MESSAGE_LIMIT_MIN = UI_CHAT_MESSAGE_LIMIT.min
const MCP_CHAT_MESSAGE_LIMIT_MAX = UI_CHAT_MESSAGE_LIMIT.max
const MCP_CHAT_MESSAGE_LIMIT_STEP = UI_CHAT_MESSAGE_LIMIT.step
const MCP_CHAT_MESSAGE_LIMIT_DEFAULT = UI_CHAT_MESSAGE_LIMIT.default

// Контракт моста/CLI: имена сохранены для mcp-export/core/chat-limit.js.
const DEFAULT_CHAT_MESSAGE_LIMIT = BRIDGE_CHAT_MESSAGE_LIMIT.default
const MAX_CHAT_MESSAGE_LIMIT = BRIDGE_CHAT_MESSAGE_LIMIT.max

// Недопустимое значение (0, 5000, NaN, мусорная строка) не попадает ни в
// конфиг, ни в запрос: возвращаем прежнее допустимое, иначе 200.
function normalizeMcpChatMessageLimit(value, fallback = MCP_CHAT_MESSAGE_LIMIT_DEFAULT) {
  const basis = Number.isSafeInteger(fallback) &&
    fallback >= MCP_CHAT_MESSAGE_LIMIT_MIN && fallback <= MCP_CHAT_MESSAGE_LIMIT_MAX
    ? fallback : MCP_CHAT_MESSAGE_LIMIT_DEFAULT
  const raw = typeof value === 'string' && value.trim() ? Number(value) : value
  if (!Number.isSafeInteger(raw)) return basis
  if (raw < MCP_CHAT_MESSAGE_LIMIT_MIN || raw > MCP_CHAT_MESSAGE_LIMIT_MAX) return basis
  return raw
}

// Число, которое уйдёт в ближайшую выгрузку: читается из конфига в момент
// запуска, поэтому новое значение работает без перезапуска.
function mcpChatExportLimit(cfg) {
  return normalizeMcpChatMessageLimit(cfg && cfg.mcpExportChatMessageLimit)
}

// --- Контракт моста/CLI (прежний mcp-export/core/chat-limit.js) ---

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

const api = {
  UI_CHAT_MESSAGE_LIMIT,
  BRIDGE_CHAT_MESSAGE_LIMIT,
  MCP_CHAT_MESSAGE_LIMIT_MIN,
  MCP_CHAT_MESSAGE_LIMIT_MAX,
  MCP_CHAT_MESSAGE_LIMIT_STEP,
  MCP_CHAT_MESSAGE_LIMIT_DEFAULT,
  DEFAULT_CHAT_MESSAGE_LIMIT,
  MAX_CHAT_MESSAGE_LIMIT,
  normalizeMcpChatMessageLimit,
  mcpChatExportLimit,
  isValidChatMessageLimit,
  parseChatMessageLimit,
  resolveChatMessageLimit,
  applyChatMessageLimit
}
if (typeof module === 'object' && module.exports) module.exports = api
else {
  Object.assign(root, api)
  root.ChatHubMessageLimit = api
}
})(typeof globalThis !== 'undefined' ? globalThis : this)
