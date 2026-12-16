'use strict'

// Мостовая сторона лимита сообщений. Единая схема (константы, разбор CLI/env и
// «самые новые N») живёт в renderer-core/message-limit.js: этот файл только
// реэкспортирует её под прежними именами для mcp-export/bridge/main.js и
// app-delivery-check. Диапазон моста — 1..10000, он шире UI-диапазона 10..1000.

const limit = require('../../renderer-core/message-limit.js')

module.exports = {
  DEFAULT_CHAT_MESSAGE_LIMIT: limit.DEFAULT_CHAT_MESSAGE_LIMIT,
  MAX_CHAT_MESSAGE_LIMIT: limit.MAX_CHAT_MESSAGE_LIMIT,
  isValidChatMessageLimit: limit.isValidChatMessageLimit,
  parseChatMessageLimit: limit.parseChatMessageLimit,
  resolveChatMessageLimit: limit.resolveChatMessageLimit,
  applyChatMessageLimit: limit.applyChatMessageLimit
}
