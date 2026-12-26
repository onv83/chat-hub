'use strict'

// Подстановка токена в env коннектора.
//
// Реестр и config.json токенов не содержат (схема env отвергает имена с
// TOKEN/SECRET), поэтому единственная точка появления секрета — env конкретного
// процесса. Функция не пишет на диск и не логирует значение: на вход запись
// реестра и токен, на выход — новая запись с одним добавленным ключом.
//
// Имена совпадают с ожиданиями коннекторов:
//   mm  — MMCHAT_TOKEN          (headless-режим Mattermost MCP);
//   ydx — YANDEX_TELEMOST_OAUTH_TOKEN (коннектор избранного Телемоста).

const CONNECTOR_TOKEN_ENV = Object.freeze({
  mm: 'MMCHAT_TOKEN',
  ydx: 'YANDEX_TELEMOST_OAUTH_TOKEN'
})

function tokenEnvKey(service) {
  return Object.prototype.hasOwnProperty.call(CONNECTOR_TOKEN_ENV, service) ? CONNECTOR_TOKEN_ENV[service] : ''
}

// Копия записи с токеном в env. Без токена возвращается исходная запись
// (та же ссылка) — вызывающий код не должен считать, что секрет «пустой».
function withToken(service, entry, token) {
  const key = tokenEnvKey(service)
  if (!key || typeof token !== 'string' || token === '') return entry
  const base = entry && entry.env && typeof entry.env === 'object' ? entry.env : {}
  return { ...entry, env: { ...base, [key]: token } }
}

module.exports = { CONNECTOR_TOKEN_ENV, tokenEnvKey, withToken }
