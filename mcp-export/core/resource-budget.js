'use strict'

// Единый бюджет чтения одного чата: время, страницы, сообщения и байты.
//
// Мост вычисляет бюджет до вызова адаптера, а не после получения результата.
// Пользовательский лимит сообщений задаёт размер окна, но сам по себе не
// доказывает, что прочитанное окно — самые новые сообщения: контракт
// Телемоста не подтверждает ни порядок выдачи, ни EOF. Поэтому бюджет — это
// предохранитель чтения, а не замена доказательству полноты.

const MAX_RESOURCE_MESSAGES = 10000
const MAX_RESOURCE_PAGES = 10000
const MAX_RESOURCE_BYTES = 8 * 1024 * 1024
const DEFAULT_CHAT_MESSAGE_LIMIT = 200
const DEFAULT_REQUEST_TIMEOUT_MS = 30000
const DEFAULT_DEADLINE_MS = 80000

function positiveInt(value, max) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : null
}

// maxMessages — потолок прочитанных сообщений, maxPages — потолок страниц.
// Два окна сообщений на пользовательский лимит дают запас на дедупликацию и
// неполные страницы, но не позволяют читать историю «до 100 000» ради окна в
// 200 строк.
function buildResourceLimits(chatMessageLimit, options = {}) {
  const userLimit = positiveInt(chatMessageLimit, MAX_RESOURCE_MESSAGES) || DEFAULT_CHAT_MESSAGE_LIMIT
  const maxMessages = Math.min(MAX_RESOURCE_MESSAGES, Math.max(1, userLimit * 2))
  const maxPages = Math.min(MAX_RESOURCE_PAGES, Math.max(1, userLimit + 2))
  return {
    maxMessages,
    maxPages,
    maxBytes: positiveInt(options.maxBytes, MAX_RESOURCE_BYTES) || MAX_RESOURCE_BYTES,
    timeoutMs: positiveInt(options.timeoutMs, 120000) || DEFAULT_REQUEST_TIMEOUT_MS,
    deadlineMs: positiveInt(options.deadlineMs, 120000) || DEFAULT_DEADLINE_MS
  }
}

module.exports = {
  MAX_RESOURCE_MESSAGES,
  MAX_RESOURCE_PAGES,
  MAX_RESOURCE_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_DEADLINE_MS,
  buildResourceLimits
}
