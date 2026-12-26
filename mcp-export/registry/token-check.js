'use strict'

// Проверка токена перед сохранением: результат probe сводится к понятному коду.
//
// Кнопка «Проверить и сохранить» сначала запускает коннектор с токеном в env и
// только при успехе пишет секрет. Поэтому один и тот же ответ probe должен
// одинаково читаться и в main, и в тестах: успех — личность пользователя,
// 401/403 — «токен не принят», отказ сети — «нет связи», отсутствие коннектора —
// «сначала установите».

const NETWORK_RE = /econnrefused|enotfound|etimedout|eai_again|econnreset|eproto|socket hang up|fetch failed|network is unreachable|temporary failure in name resolution/i
const AUTH_RE = /unauthor|forbidden|token_invalid|invalid_token|token_rejected|auth_failed|invalid.*token|expired/i
const { identityUser } = require('./secrets')

function textOf(verdict) {
  const code = verdict && typeof verdict.code === 'string' ? verdict.code : ''
  const message = verdict && typeof verdict.message === 'string' ? verdict.message : ''
  return { code, message, both: code + ' ' + message }
}

function classifyTokenProbe(verdict) {
  if (!verdict || typeof verdict !== 'object') {
    return { ok: false, code: 'PROBE_FAILED', message: 'коннектор не ответил' }
  }
  if (verdict.ok === true) {
    // A-14: в renderer/токен-хранилище возвращается только короткое имя
    // пользователя, а не весь объект whoami.
    const user = identityUser(verdict.user !== undefined ? verdict.user : verdict.identity)
    return { ok: true, code: '', user }
  }
  const { code, message, both } = textOf(verdict)
  if (/\b(401|403)\b/.test(message) || AUTH_RE.test(both)) {
    return { ok: false, code: 'TOKEN_REJECTED', message: message || 'токен не принят коннектором' }
  }
  if (NETWORK_RE.test(both)) {
    return { ok: false, code: 'NETWORK_UNAVAILABLE', message: message || 'нет связи с сервером' }
  }
  if (code === 'NOT_INSTALLED') {
    return { ok: false, code: 'CONNECTOR_MISSING', message: message || 'коннектор не установлен' }
  }
  return { ok: false, code: code || 'PROBE_FAILED', message }
}

module.exports = { classifyTokenProbe }
