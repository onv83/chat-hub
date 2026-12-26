'use strict'

// P2-05: доверие к коннектору — не расположение файла, а зафиксированный при
// установке отпечаток пакета.
//
// При установке/подключении считаем SHA-256 самого исполняемого файла и
// привязку записи реестра (сервис, command, args, несекретный env, tools).
// Перед каждым запуском обе величины пересчитываются: подмена файла, пути,
// аргументов, окружения или списка инструментов даёт отказ. Если файл не
// читается, честно отказываем (CONNECTOR_TRUST_UNVERIFIABLE), а не «доверяем
// по пути». Записи без trust (реестры старых версий) считаются недоверенными:
// их нужно переустановить или подключить заново.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const { isSecretEnvName } = require('./connector-schema')
const { isWindows, p } = require('./platform-path')

const TRUST_SCHEME = 'sha256-v1'
const HASH_CHUNK_BYTES = 1024 * 1024
const SHA256_HEX = /^[a-f0-9]{64}$/
const MAX_PUBLISHER_LENGTH = 512
// Пределы обхода пакета: защита от гигантских/циклических каталогов.
const MAX_PACKAGE_FILES = 50000
const MAX_PACKAGE_BYTES = 1024 * 1024 * 1024
const PACKAGE_SKIP_DIRS = new Set(['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'])

function makeError(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

function normalizeCommand(value) {
  const resolved = p.resolve(String(value === undefined || value === null ? '' : value))
  return isWindows ? resolved.toLowerCase() : resolved
}

// Секретные ключи не входят в привязку: токен добавляется в env клиента уже
// после проверки доверия и не должен менять отпечаток записи.
function bindingEnv(env) {
  const result = Object.create(null)
  if (!env || typeof env !== 'object' || Array.isArray(env)) return result
  for (const key of Object.keys(env).sort()) {
    if (isSecretEnvName(key)) continue
    result[key] = String(env[key])
  }
  return result
}

function listOfStrings(value) {
  return Array.isArray(value) ? value.map(item => String(item)) : []
}

function bindingDigest(service, entry) {
  const payload = JSON.stringify({
    service: typeof service === 'string' ? service : '',
    command: normalizeCommand(entry && entry.command),
    args: listOfStrings(entry && entry.args),
    env: bindingEnv(entry && entry.env),
    tools: listOfStrings(entry && entry.tools)
  })
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex')
}

function hashFile(filePath, deps = {}) {
  const fsImpl = deps.fs || fs
  try {
    const stat = fsImpl.statSync(filePath)
    if (!stat.isFile()) throw makeError('CONNECTOR_TRUST_UNVERIFIABLE', `не файл: ${filePath}`)
    const hash = crypto.createHash('sha256')
    const descriptor = fsImpl.openSync(filePath, 'r')
    let bytes = 0
    try {
      const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
      for (;;) {
        const read = fsImpl.readSync(descriptor, buffer, 0, buffer.length, null)
        if (!read) break
        bytes += read
        hash.update(buffer.subarray(0, read))
      }
    } finally {
      try { fsImpl.closeSync(descriptor) } catch {}
    }
    return { sha256: hash.digest('hex'), bytes }
  } catch (error) {
    if (error && error.code === 'CONNECTOR_TRUST_UNVERIFIABLE') throw error
    throw makeError(
      'CONNECTOR_TRUST_UNVERIFIABLE',
      `не удалось прочитать пакет коннектора: ${error && error.message ? error.message : error}`
    )
  }
}

// Каталог пакета для стандартной раскладки '<pkg>/.venv/Scripts/<exe>' (Windows)
// либо '<pkg>/.venv/bin/<exe>' (Linux). Для произвольного exe пакет не угадываем:
// доверие остаётся на самом файле.
function packageRootOf(command) {
  if (typeof command !== 'string' || command.trim() === '') return null
  const scripts = p.dirname(p.resolve(command))
  if (!isWindows && p.basename(scripts).toLowerCase() !== 'bin') return null
  if (isWindows && p.basename(scripts).toLowerCase() !== 'scripts') return null
  const venv = p.dirname(scripts)
  if (p.basename(venv).toLowerCase() !== '.venv') return null
  return p.dirname(venv)
}

function walkPackage(root) {
  const fsImpl = fs
  const files = []
  const stack = [{ dir: root, rel: '' }]
  let totalBytes = 0
  while (stack.length) {
    const current = stack.pop()
    let entries
    try {
      entries = fsImpl.readdirSync(current.dir, { withFileTypes: true })
    } catch (error) {
      throw makeError('CONNECTOR_TRUST_UNVERIFIABLE', `не удалось прочитать каталог пакета: ${current.dir}`)
    }
    for (const entry of entries) {
      const relative = current.rel ? `${current.rel}/${entry.name}` : entry.name
      const absolute = p.join(current.dir, entry.name)
      if (entry.isSymbolicLink()) {
        let target = ''
        try { target = String(fsImpl.readlinkSync(absolute)) } catch {}
        files.push({ kind: 'link', relative, target })
        continue
      }
      if (entry.isDirectory()) {
        if (PACKAGE_SKIP_DIRS.has(entry.name)) continue
        stack.push({ dir: absolute, rel: relative })
        continue
      }
      if (!entry.isFile()) continue
      let stat
      try { stat = fsImpl.statSync(absolute) } catch {
        throw makeError('CONNECTOR_TRUST_UNVERIFIABLE', `не удалось прочитать файл пакета: ${absolute}`)
      }
      totalBytes += stat.size
      if (files.length + 1 > MAX_PACKAGE_FILES || totalBytes > MAX_PACKAGE_BYTES) {
        throw makeError('CONNECTOR_TRUST_UNVERIFIABLE', 'пакет коннектора превышает предел проверки')
      }
      files.push({ kind: 'file', relative, absolute })
    }
  }
  files.sort((left, right) => left.relative < right.relative ? -1 : (left.relative > right.relative ? 1 : 0))
  return files
}

// Отпечаток всего пакета: пути, размеры и содержимое файлов. Кэши Python
// (__pycache__, *.pyc) исключены — их создаёт сам интерпретатор при запуске.
function hashPackage(root, options = {}) {
  const files = walkPackage(root)
  const hash = crypto.createHash('sha256')
  let bytes = 0
  for (const item of files) {
    if (item.kind === 'link') {
      hash.update(`L\0${item.relative}\0${item.target}\n`, 'utf8')
      continue
    }
    const digest = hashFile(item.absolute, options)
    bytes += digest.bytes
    hash.update(`F\0${item.relative}\0${digest.bytes}\0${digest.sha256}\n`, 'utf8')
  }
  return { sha256: hash.digest('hex'), files: files.length, bytes }
}
// Кэш только для сборки отпечатков в тестах: один и тот же node.exe
// хэшируется десятки раз. Проверка перед запуском кэш не использует.
const digestCache = new Map()

function cachedHashFile(filePath, deps) {
  if (deps.cache !== true) return hashFile(filePath, deps)
  const fsImpl = deps.fs || fs
  let stat
  try {
    stat = fsImpl.statSync(filePath)
  } catch {
    return hashFile(filePath, deps)
  }
  if (!stat.isFile()) return hashFile(filePath, deps)
  const key = normalizeCommand(filePath)
  const hit = digestCache.get(key)
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) {
    return { sha256: hit.sha256, bytes: hit.bytes }
  }
  const digest = hashFile(filePath, deps)
  digestCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, sha256: digest.sha256, bytes: digest.bytes })
  return digest
}

function normalizePublisher(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim()
  return text.length > MAX_PUBLISHER_LENGTH ? text.slice(0, MAX_PUBLISHER_LENGTH) : text
}

// Отпечаток записи. options.signature — результат проверки подписи, если
// системный провайдер доступен: { publisher, signed }. Сам хеш остаётся
// основным якорем; издатель — дополнительная улика в реестре.
function buildTrustRecord(entry, options = {}) {
  const target = entry && typeof entry === 'object' ? entry : {}
  // Второй вызов при установке переиспользует уже посчитанные отпечатки:
  // меняется только env (путь профиля MAX), файлы читать заново не нужно.
  const reuse = options.reuse && typeof options.reuse === 'object' ? options.reuse : null
  const reusable = reuse && reuse.scheme === TRUST_SCHEME &&
    typeof reuse.sha256 === 'string' && SHA256_HEX.test(reuse.sha256) &&
    Number.isSafeInteger(reuse.bytes)
  const digest = reusable
    ? { sha256: reuse.sha256, bytes: reuse.bytes }
    : cachedHashFile(target.command, options)
  const nowMs = options.now instanceof Date
    ? options.now.getTime()
    : (Number.isFinite(options.now) ? options.now : Date.now())
  const trust = {
    scheme: TRUST_SCHEME,
    sha256: digest.sha256,
    bytes: digest.bytes,
    binding: bindingDigest(options.service, target),
    recordedAt: new Date(nowMs).toISOString()
  }
  // Стандартный пакет '<pkg>/.venv/Scripts/<exe>': фиксируем весь каталог,
  // иначе код рядом с 46-КБ launcher'ом остался бы непроверенным.
  const packageRoot = packageRootOf(target.command)
  if (packageRoot) {
    trust.package = reusable && reuse.package
      ? { sha256: reuse.package.sha256, files: reuse.package.files, bytes: reuse.package.bytes }
      : hashPackage(packageRoot, options)
  }
  const signature = options.signature
  if (signature && typeof signature === 'object') {
    const publisher = normalizePublisher(signature.publisher)
    if (publisher) trust.publisher = publisher
    if (typeof signature.signed === 'boolean') trust.signed = signature.signed
  }
  return trust
}

function validateTrustRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw makeError('CONNECTOR_UNTRUSTED', 'запись доверия отсутствует или имеет неверный формат')
  }
  if (value.scheme !== TRUST_SCHEME) {
    throw makeError('CONNECTOR_UNTRUSTED', `неизвестная схема доверия: ${String(value.scheme)}`)
  }
  if (typeof value.sha256 !== 'string' || !SHA256_HEX.test(value.sha256)) {
    throw makeError('CONNECTOR_UNTRUSTED', 'некорректный хеш доверия')
  }
  if (!Number.isSafeInteger(value.bytes) || value.bytes < 0) {
    throw makeError('CONNECTOR_UNTRUSTED', 'некорректный размер пакета в записи доверия')
  }
  if (typeof value.binding !== 'string' || !SHA256_HEX.test(value.binding)) {
    throw makeError('CONNECTOR_UNTRUSTED', 'некорректная привязка записи доверия')
  }
  if (typeof value.recordedAt !== 'string' || Number.isNaN(Date.parse(value.recordedAt))) {
    throw makeError('CONNECTOR_UNTRUSTED', 'некорректная дата записи доверия')
  }
  const result = {
    scheme: value.scheme,
    sha256: value.sha256,
    bytes: value.bytes,
    binding: value.binding,
    recordedAt: value.recordedAt
  }
  if (value.package !== undefined) {
    const pkg = value.package
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg) ||
        typeof pkg.sha256 !== 'string' || !SHA256_HEX.test(pkg.sha256) ||
        !Number.isSafeInteger(pkg.files) || pkg.files < 0 ||
        !Number.isSafeInteger(pkg.bytes) || pkg.bytes < 0) {
      throw makeError('CONNECTOR_UNTRUSTED', 'некорректный отпечаток пакета в записи доверия')
    }
    result.package = { sha256: pkg.sha256, files: pkg.files, bytes: pkg.bytes }
  }
  if (value.publisher !== undefined) {
    if (typeof value.publisher !== 'string' || value.publisher.trim() === '' ||
        value.publisher.length > MAX_PUBLISHER_LENGTH || /[\x00-\x1f\x7f]/.test(value.publisher)) {
      throw makeError('CONNECTOR_UNTRUSTED', 'некорректный издатель в записи доверия')
    }
    result.publisher = value.publisher
  }
  if (value.signed !== undefined) {
    if (typeof value.signed !== 'boolean') throw makeError('CONNECTOR_UNTRUSTED', 'некорректный признак подписи')
    result.signed = value.signed
  }
  return result
}

// Проверка перед запуском: отпечаток файла + привязка записи.
// Возвращает { ok, code?, message? }; никогда не бросает.
// Реестр v1 не содержит отпечатка trust. Это НЕ разрешение на запуск: такая
// запись остаётся недоверенной во всех runtime-путях. Единственный способ
// вернуть её в работу — явная одноразовая миграция: вызвать
// migrateLegacyTrustEntry(..., { confirm: true }) и сохранить возвращённую
// запись. После появления trust повторная миграция невозможна.
function isLegacyTrustEntry(entry) {
  return !!entry && typeof entry === 'object' && entry.trust === undefined
}

// Явная одноразовая миграция legacy-записи. Без confirm:true не делает ничего;
// при уже существующем trust отказывает, поэтому второй раз «смигрировать»
// подменённую запись нельзя. Возвращает новую запись, исходную не мутирует.
function migrateLegacyTrustEntry(entry, service, options = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, code: 'CONNECTOR_UNTRUSTED', message: 'запись коннектора отсутствует или имеет неверный формат' }
  }
  if (entry.trust !== undefined) {
    return { ok: false, code: 'CONNECTOR_TRUST_PRESENT', message: 'запись уже содержит trust: повторная миграция запрещена' }
  }
  if (options.confirm !== true) {
    return { ok: false, code: 'CONNECTOR_TRUST_MIGRATION_REQUIRED', message: 'требуется явное подтверждение одноразовой миграции доверия' }
  }
  try {
    const trust = buildTrustRecord(entry, {
      service,
      now: options.now,
      signature: options.signature,
      cache: options.cache === true
    })
    return { ok: true, entry: { ...entry, trust }, trust }
  } catch (error) {
    return {
      ok: false,
      code: error && error.code ? error.code : 'CONNECTOR_TRUST_UNVERIFIABLE',
      message: error && error.message ? error.message : 'не удалось зафиксировать доверие при миграции'
    }
  }
}

function verifyEntryTrust(entry, service, options = {}) {
  let trust
  try {
    trust = validateTrustRecord(entry && entry.trust)
  } catch (error) {
    return { ok: false, code: error.code || 'CONNECTOR_UNTRUSTED', message: error.message }
  }
  if (!entry || typeof entry.command !== 'string' || entry.command.trim() === '') {
    return { ok: false, code: 'CONNECTOR_UNTRUSTED', message: 'у записи доверия нет command' }
  }
  let digest
  try {
    digest = hashFile(entry.command, options)
  } catch (error) {
    return {
      ok: false,
      code: 'CONNECTOR_TRUST_UNVERIFIABLE',
      message: `не удалось перепроверить пакет коннектора: ${error && error.message ? error.message : error}`
    }
  }
  if (digest.sha256 !== trust.sha256 || digest.bytes !== trust.bytes) {
    return {
      ok: false,
      code: 'CONNECTOR_TRUST_MISMATCH',
      message: 'файл коннектора изменился после установки: запуск запрещён'
    }
  }
  const packageRoot = packageRootOf(entry.command)
  if (packageRoot) {
    if (!trust.package) {
      return {
        ok: false,
        code: 'CONNECTOR_UNTRUSTED',
        message: 'нет отпечатка пакета коннектора: переустановите коннектор'
      }
    }
    let pkg
    try {
      pkg = hashPackage(packageRoot, options)
    } catch (error) {
      return {
        ok: false,
        code: 'CONNECTOR_TRUST_UNVERIFIABLE',
        message: `не удалось перепроверить пакет коннектора: ${error && error.message ? error.message : error}`
      }
    }
    if (pkg.sha256 !== trust.package.sha256 || pkg.files !== trust.package.files || pkg.bytes !== trust.package.bytes) {
      return {
        ok: false,
        code: 'CONNECTOR_TRUST_MISMATCH',
        message: 'файлы пакета коннектора изменились после установки: запуск запрещён'
      }
    }
  } else if (trust.package) {
    return {
      ok: false,
      code: 'CONNECTOR_TRUST_MISMATCH',
      message: 'раскладка пакета коннектора изменилась после установки'
    }
  }
  if (bindingDigest(service, entry) !== trust.binding) {
    return {
      ok: false,
      code: 'CONNECTOR_TRUST_MISMATCH',
      message: 'аргументы, окружение или список инструментов коннектора изменились после установки'
    }
  }
  return { ok: true, trust }
}

function assertEntryTrust(entry, service, options = {}) {
  const verdict = verifyEntryTrust(entry, service, options)
  if (verdict.ok) return verdict.trust
  throw makeError(verdict.code, verdict.message)
}

module.exports = {
  TRUST_SCHEME,
  assertEntryTrust,
  bindingDigest,
  buildTrustRecord,
  hashFile,
  validateTrustRecord,
  verifyEntryTrust,
  isLegacyTrustEntry,
  migrateLegacyTrustEntry,
  migrateLegacyTrust: migrateLegacyTrustEntry
}
