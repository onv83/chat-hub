'use strict'

// Хранилище токенов коннекторов: отдельный файл рядом с профилем, не реестр
// коннекторов и не config.json.
//
// Почему отдельно: реестр (<userData>/mcp/connectors.json) и config.json — это
// настройки, они попадают в бэкапы и в отчёты о состоянии. Токен там жить не
// должен. Поэтому:
//   * Windows — значение шифруется Electron safeStorage (DPAPI, ключ привязан к
//     учётной записи ОС) и лежит в secrets.json как base64;
//   * Linux/macOS — если safeStorage недоступен (нет keyring), файл пишется с
//     правами 0600, а UI получает предупреждение SECRETS_PLAINTEXT;
//   * новых npm-зависимостей нет: только safeStorage, если он есть.
//
// Формат: { version: 1, protection: 'dpapi'|'file', secrets: { mm|ydx: {value, enc, updatedAt} },
//           identity: { mm|ydx: { user, at } } }
// identity — не секрет: короткое имя пользователя для чипа «Подключён: <user>».

const fs = require('node:fs')
const crypto = require('node:crypto')

const { p, isWindows } = require('../bridge/platform-path')

const SECRETS_VERSION = 1
const TOKEN_MAX_LENGTH = 8192
const IDENTITY_MAX_LENGTH = 120
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const SERVICE_TOKENS = Object.freeze({
  mm: 'MMCHAT_TOKEN',
  ydx: 'YANDEX_TELEMOST_OAUTH_TOKEN'
})

function makeError(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

// safeStorage грузится лениво: в node-тестах electron нет, и модуль обязан
// работать без него. Любая ошибка загрузки = шифрование недоступно.
function electronSafeStorage() {
  try {
    const electron = require('electron')
    const storage = electron && electron.safeStorage
    return storage && typeof storage.encryptString === 'function' ? storage : null
  } catch {
    return null
  }
}

function protectionInfo(options = {}) {
  const storage = options.safeStorage === undefined ? electronSafeStorage() : options.safeStorage
  if (storage && typeof storage.isEncryptionAvailable === 'function') {
    try {
      if (storage.isEncryptionAvailable() === true) return { mode: 'dpapi', warning: '' }
    } catch {}
  }
  // Шифрование недоступно: файл остаётся с правами 0600, но это надо сказать
  // пользователю прямо, а не делать вид, что секрет защищён.
  return { mode: 'file', warning: 'SECRETS_PLAINTEXT' }
}

function readRaw(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw makeError('SECRETS_PATH_MISSING', 'путь файла секретов не передан')
  }
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { version: SECRETS_VERSION, protection: 'file', secrets: {}, identity: {} }
    }
    throw makeError('SECRETS_READ_FAILED', `не удалось прочитать файл секретов: ${filePath}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw makeError('SECRETS_INVALID', `файл секретов не JSON: ${filePath}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeError('SECRETS_INVALID', 'файл секретов должен быть объектом')
  }
  return {
    version: SECRETS_VERSION,
    protection: parsed.protection === 'dpapi' ? 'dpapi' : 'file',
    secrets: parsed.secrets && typeof parsed.secrets === 'object' && !Array.isArray(parsed.secrets) ? parsed.secrets : {},
    identity: parsed.identity && typeof parsed.identity === 'object' && !Array.isArray(parsed.identity) ? parsed.identity : {}
  }
}

// Атомарная запись с правами 0600 на POSIX. На Windows chmod может не
// примениться — защиту там даёт DPAPI.
function writeRaw(filePath, payload) {
  const directory = p.dirname(filePath)
  try {
    fs.mkdirSync(directory, { recursive: true })
  } catch {
    throw makeError('SECRETS_WRITE_FAILED', `не удалось создать каталог секретов: ${directory}`)
  }
  const text = JSON.stringify(payload, null, 2) + '\n'
  const temporary = p.join(directory, `.secrets-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`)
  let descriptor
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600)
    fs.writeFileSync(descriptor, text, 'utf8')
    try {
      fs.fsyncSync(descriptor)
    } catch (error) {
      if (error.code !== 'ENOSYS' && error.code !== 'EINVAL') throw error
    }
    fs.closeSync(descriptor)
    descriptor = undefined
    if (!isWindows) fs.chmodSync(temporary, 0o600)
    fs.renameSync(temporary, filePath)
    if (!isWindows) fs.chmodSync(filePath, 0o600)
  } catch {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor) } catch {}
    }
    try { fs.rmSync(temporary, { force: true }) } catch {}
    throw makeError('SECRETS_WRITE_FAILED', `не удалось записать файл секретов: ${filePath}`)
  }
  return { mode: fs.statSync(filePath).mode & 0o777 }
}

// Проверка значения до записи: пустой/управляющие символы/слишком длинный
// токен отвергаются, а не сохраняются «как есть».
function normalizeToken(value) {
  if (typeof value !== 'string') return { ok: false, code: 'TOKEN_EMPTY' }
  const token = value.trim()
  if (!token) return { ok: false, code: 'TOKEN_EMPTY' }
  if (CONTROL_CHARS.test(token)) return { ok: false, code: 'TOKEN_INVALID' }
  if (token.length > TOKEN_MAX_LENGTH) return { ok: false, code: 'TOKEN_TOO_LONG' }
  return { ok: true, token }
}

function decodeSecret(record, service, storage) {
  if (!record || typeof record !== 'object' || typeof record.value !== 'string' || !record.value) return ''
  if (record.enc === true) {
    if (!storage || typeof storage.decryptString !== 'function') return ''
    try {
      return String(storage.decryptString(Buffer.from(record.value, 'base64')) || '')
    } catch {
      // Ключ DPAPI чужой (другая учётная запись) или значение повреждено:
      // это не «токен есть», а «токен не прочитать».
      return ''
    }
  }
  return record.value
}

// Токен сервиса или пустая строка. Ошибка чтения файла не роняет вызывающего:
// без токена коннектор просто попросит его ввести.
function tokenFor(filePath, service, options = {}) {
  if (!SERVICE_TOKENS[service]) return ''
  let data
  try {
    data = readRaw(filePath)
  } catch {
    return ''
  }
  const storage = options.safeStorage === undefined ? electronSafeStorage() : options.safeStorage
  const token = decodeSecret(data.secrets[service], service, storage)
  const checked = normalizeToken(token)
  return checked.ok ? checked.token : ''
}

// Состояние для UI: есть ли токен, как он защищён, кто подтверждён probe.
function tokenStatus(filePath, service, options = {}) {
  const info = protectionInfo(options)
  let data = { secrets: {}, identity: {}, protection: 'file' }
  let readable = true
  try {
    data = readRaw(filePath)
  } catch {
    readable = false
  }
  const storage = options.safeStorage === undefined ? electronSafeStorage() : options.safeStorage
  const token = readable ? decodeSecret(data.secrets[service], service, storage) : ''
  const record = data.secrets[service]
  const identity = data.identity[service] && typeof data.identity[service] === 'object' ? data.identity[service] : null
  const user = identity && typeof identity.user === 'string' ? identity.user : ''
  return {
    service,
    present: Boolean(token),
    protection: record && record.enc === true ? 'dpapi' : (info.mode === 'dpapi' && token ? 'dpapi' : 'file'),
    warning: info.mode === 'file' ? info.warning : '',
    readable,
    user,
    updatedAt: record && typeof record.updatedAt === 'string' ? record.updatedAt : ''
  }
}

function saveToken(filePath, service, value, options = {}) {
  if (!SERVICE_TOKENS[service]) return { ok: false, code: 'INVALID_SERVICE' }
  const checked = normalizeToken(value)
  if (!checked.ok) return { ok: false, code: checked.code }
  let data
  try {
    data = readRaw(filePath)
  } catch (error) {
    // Повреждённый файл не перезаписываем молча: иначе один сбой чтения
    // стирает ранее сохранённый токен другого сервиса.
    return { ok: false, code: error && error.code ? error.code : 'SECRETS_INVALID' }
  }
  const info = protectionInfo(options)
  const storage = options.safeStorage === undefined ? electronSafeStorage() : options.safeStorage
  let record
  if (info.mode === 'dpapi') {
    let encrypted
    try {
      encrypted = storage.encryptString(checked.token)
    } catch {
      return { ok: false, code: 'SECRETS_ENCRYPT_FAILED' }
    }
    record = { value: Buffer.from(encrypted).toString('base64'), enc: true, updatedAt: new Date().toISOString() }
  } else {
    record = { value: checked.token, enc: false, updatedAt: new Date().toISOString() }
  }
  const payload = {
    version: SECRETS_VERSION,
    protection: info.mode,
    secrets: { ...data.secrets, [service]: record },
    identity: data.identity
  }
  let written
  try {
    written = writeRaw(filePath, payload)
  } catch (error) {
    return { ok: false, code: error && error.code ? error.code : 'SECRETS_WRITE_FAILED' }
  }
  return { ok: true, protection: info.mode, warning: info.warning, mode: written.mode }
}

function saveIdentity(filePath, service, identity) {
  if (!SERVICE_TOKENS[service]) return { ok: false, code: 'INVALID_SERVICE' }
  let data
  try {
    data = readRaw(filePath)
  } catch {
    return { ok: false, code: 'SECRETS_INVALID' }
  }
  const user = identityUser(identity)
  const payload = {
    version: SECRETS_VERSION,
    protection: data.protection,
    secrets: data.secrets,
    identity: { ...data.identity, [service]: { user, at: new Date().toISOString() } }
  }
  try {
    writeRaw(filePath, payload)
  } catch {
    return { ok: false, code: 'SECRETS_WRITE_FAILED' }
  }
  return { ok: true, user }
}

// Короткое имя пользователя из ответа whoami: только строка, без путей и
// служебных полей. Пустое значение допустимо — чип покажет «Подключён».
function identityUser(identity) {
  const normalize = value => {
    if (typeof value !== 'string') return ''
    const text = value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim()
    return text ? text.slice(0, IDENTITY_MAX_LENGTH) : ''
  }
  if (typeof identity === 'string') return normalize(identity)
  if (!identity || typeof identity !== 'object') return ''
  for (const key of ['username', 'login', 'user', 'display_name', 'displayName', 'name']) {
    const user = normalize(identity[key])
    if (user) return user
  }
  return ''
}

function clearToken(filePath, service) {
  if (!SERVICE_TOKENS[service]) return { ok: false, code: 'INVALID_SERVICE' }
  let data
  try {
    data = readRaw(filePath)
  } catch (error) {
    return { ok: false, code: error && error.code ? error.code : 'SECRETS_INVALID' }
  }
  if (!data.secrets[service]) return { ok: true, removed: false }
  const secrets = { ...data.secrets }
  delete secrets[service]
  const identity = { ...data.identity }
  delete identity[service]
  try {
    writeRaw(filePath, { version: SECRETS_VERSION, protection: data.protection, secrets, identity })
  } catch (error) {
    return { ok: false, code: error && error.code ? error.code : 'SECRETS_WRITE_FAILED' }
  }
  return { ok: true, removed: true }
}

module.exports = {
  SERVICE_TOKENS,
  TOKEN_MAX_LENGTH,
  clearToken,
  identityUser,
  normalizeToken,
  protectionInfo,
  readRaw,
  saveIdentity,
  saveToken,
  tokenFor,
  tokenStatus,
  writeRaw
}
