'use strict'

// P2-05: время жизни секрета ограничено прогоном и TTL.
//
// Токен Яндекса приходит в env моста, сразу изымается из process.env и
// кладётся сюда. Хранилище живёт только в памяти процесса: нет файла, нет
// реестра, нет настройки. По истечении TTL значение больше не выдаётся —
// новые клиенты коннектора получают TOKEN_EXPIRED, уже открытые продолжают
// работу. Значение стирается при завершении прогона (clear).
const DEFAULT_TTL_MS = 30 * 60 * 1000
const MAX_TTL_MS = 24 * 60 * 60 * 1000

function createTokenStore(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const requested = Number(options.ttlMs)
  const ttlMs = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, MAX_TTL_MS)
    : DEFAULT_TTL_MS
  let token = ''
  let expiresAt = 0

  function clear() {
    token = ''
    expiresAt = 0
  }

  return {
    ttlMs,
    load(value) {
      if (typeof value !== 'string' || value.trim() === '') {
        clear()
        return null
      }
      token = value
      expiresAt = now() + ttlMs
      return token
    },
    // Значение выдаётся, пока не истёк TTL. Просроченное стирается.
    get() {
      if (!token) return null
      if (now() >= expiresAt) {
        clear()
        return null
      }
      return token
    },
    expired() {
      return token !== '' && now() >= expiresAt
    },
    has() {
      return token !== '' && now() < expiresAt
    },
    clear
  }
}

module.exports = { DEFAULT_TTL_MS, MAX_TTL_MS, createTokenStore }
