'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const { ALLOWED_ROOTS, defaultRegistryPath, loadRegistry, validateConnector } = require('../bridge/registry')
const { unwrapToolResult } = require('../bridge/mcp-client')
const { buildTrustRecord, verifyEntryTrust, migrateLegacyTrustEntry } = require('../bridge/trust')
const { candidates, prepareMaxProfile, sourcePackageDir, expectedExecutable } = require('./seed')
const { isWindows, p } = require('../bridge/platform-path')
const { identityUser } = require('./secrets')

const DEFAULT_PROBE_TIMEOUT_MS = 45000
// Безвредная проверка личности: только она вызывается при probe, переписки не читаются.
const WHOAMI_TOOLS = Object.freeze({ mm: 'mmchat_whoami', max: 'max_whoami' })

function makeError(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

function codeOf(error, fallback) {
  if (error && typeof error.code === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(error.code)) return error.code
  const match = /^([A-Za-z][A-Za-z0-9_]*):/.exec(String(error && error.message || ''))
  return match ? match[1] : fallback
}

function rootsOf(value) {
  return Array.isArray(value) && value.length ? value : ALLOWED_ROOTS
}

function messageOf(error) {
  return String(error && error.message ? error.message : error || '')
}

// A-14: из ответа whoami наружу нужен только короткий user. Полный объект
// (email, id, роли и возможные служебные поля) остаётся внутри процесса и не
// становится частью IPC-контракта renderer.
function pickIdentity(value, safe) {
  const user = identityUser(value)
  if (!user) return null
  const clean = safe(user)
  return clean ? String(clean).slice(0, 120) : null
}

// Проверка соединения: tools/list, сверка с ожидаемыми инструментами и whoami.
// Клиент всегда закрывается, секреты из env в ответ не попадают.
async function probeConnector(service, entry, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_PROBE_TIMEOUT_MS
  const create = typeof options.createClient === 'function'
    ? options.createClient
    : require('../bridge/mcp-client').createClient
  const target = entry && typeof entry === 'object' ? entry : {}
  // P2-05: перед запуском процесса перепроверяем отпечаток установки. Если
  // проверка недоступна (нет trust/файл не читается) — честный отказ, а не
  // доверие по расположению. Внедрённый createClient процесс не запускает.
  if (options.trustChecked !== true && typeof options.createClient !== 'function') {
    const trust = verifyEntryTrust(target, service)
    if (!trust.ok) {
      return { ok: false, code: trust.code, message: trust.message }
    }
  }

  let client = null
  let timer = null
  const safe = text => {
    const raw = String(text === undefined || text === null ? '' : text)
    if (!client || typeof client.redact !== 'function') return raw
    try { return client.redact(raw) } catch { return raw }
  }

  const inspect = async () => {
    const listed = await client.tools()
    const tools = (Array.isArray(listed) ? listed : [])
      .filter(name => typeof name === 'string' && name.length > 0)
    const desired = Array.isArray(target.tools) ? target.tools : []
    if (desired.some(name => !tools.includes(name))) {
      return { ok: false, code: 'TOOLS_MISMATCH', tools }
    }
    const whoami = WHOAMI_TOOLS[service]
    // Неизвестному сервису whoami не назначаем: проверяем только протокол.
    if (!whoami) return { ok: true, tools, user: null }
    const raw = await client.request('tools/call', { name: whoami, arguments: {} })
    // Ответ FastMCP — CallToolResult: разворачиваем до полезной нагрузки.
    const payload = unwrapToolResult(raw)
    // F3: коннектор может ответить {ok:false, code}: личность не подтверждена,
    // успешной проверкой это не считается. P2-2: code тоже проходит redact.
    if (payload && typeof payload === 'object' && payload.ok === false) {
      const code = typeof payload.code === 'string' && payload.code ? safe(payload.code) : 'IDENTITY_FAILED'
      return { ok: false, code }
    }
    return { ok: true, tools, user: pickIdentity(payload, safe) }
  }

  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(makeError('PROBE_TIMEOUT', `проверка ${service} не уложилась в ${timeoutMs} мс`))
    }, timeoutMs + 1000)
  })

  try {
    client = create({ command: target.command, args: target.args, env: target.env, timeoutMs })
    if (!client || typeof client.tools !== 'function' || typeof client.request !== 'function') {
      throw makeError('PROBE_FAILED', 'клиент MCP не создан')
    }
    return await Promise.race([inspect(), deadline])
  } catch (error) {
    const code = codeOf(error, 'PROBE_FAILED')
    return {
      ok: false,
      // Таймаут отдельного запроса и общий дедлайн — одна и та же беда для пользователя.
      // P2-2: и код, и сообщение печатаются только после client.redact.
      code: safe(code === 'REQUEST_TIMEOUT' ? 'PROBE_TIMEOUT' : code),
      message: safe(messageOf(error))
    }
  } finally {
    if (timer) {
      try { clearTimeout(timer) } catch {}
    }
    if (client) {
      try { await client.close() } catch {}
    }
  }
}

function readRegistryOrEmpty(filePath, roots) {
  try {
    // Чужие записи при установке не переписываем и не отбрасываем: строгие
    // схемы применяются при чтении мостом. Новые записи валидируются строго в
    // buildEntry.
    return loadRegistry(filePath, rootsOf(roots), { allowExtraArgs: true, allowExtraEnv: true })
  } catch (error) {
    if (error && error.code === 'REGISTRY_MISSING') return { version: 1, connectors: {} }
    throw error
  }
}

// Атомарная запись: временный файл в том же каталоге, затем rename.
function writeRegistryAtomic(filePath, registry) {
  const directory = path.dirname(filePath)
  try {
    fs.mkdirSync(directory, { recursive: true })
  } catch (error) {
    throw makeError('REGISTRY_WRITE_FAILED', `не удалось создать каталог реестра: ${directory}`)
  }
  const payload = JSON.stringify({ version: 1, connectors: registry.connectors }, null, 2) + '\n'
  const temporary = path.join(directory, `.connectors-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`)
  let descriptor
  try {
    descriptor = fs.openSync(temporary, 'wx')
    fs.writeFileSync(descriptor, payload, 'utf8')
    try {
      fs.fsyncSync(descriptor)
    } catch (error) {
      if (error.code !== 'ENOSYS' && error.code !== 'EINVAL') throw error
    }
    fs.closeSync(descriptor)
    descriptor = undefined
    fs.renameSync(temporary, filePath)
  } catch {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor) } catch {}
    }
    try { fs.rmSync(temporary, { force: true }) } catch {}
    throw makeError('REGISTRY_WRITE_FAILED', `не удалось записать реестр: ${filePath}`)
  }
}

function buildEntry(mode, command, base, roots, service) {
  try {
    return {
      ok: true,
      entry: validateConnector({
        mode,
        command,
        args: base ? base.args : [],
        env: base ? base.env : {},
        tools: base ? base.desiredTools : []
      }, rootsOf(roots), service)
    }
  } catch (error) {
    return { ok: false, code: codeOf(error, 'REGISTRY_INVALID'), message: messageOf(error) }
  }
}

// P2-05: отпечаток фиксируется до probe (проверяем именно тот файл, который
// будем запускать) и пересчитывается после commit профиля MAX, когда меняется
// путь в env записи. Подпись/издатель — если системный провайдер доступен.
async function attachTrust(entry, service, options = {}) {
  const previous = entry.trust
  let signature = null
  if (!previous && typeof options.signature === 'function') {
    try { signature = await options.signature(entry.command) } catch { signature = null }
  }
  const trust = buildTrustRecord(entry, {
    service,
    signature,
    now: options.now,
    cache: options.trustCache === true,
    reuse: previous
  })
  // Второй вызов внутри установки (после commit профиля MAX) меняет только
  // env: отпечатки файла и пакета уже посчитаны, повторно не читаем 100+ МБ.
  if (previous && previous.scheme === trust.scheme) {
    trust.sha256 = previous.sha256
    trust.bytes = previous.bytes
    if (previous.package) trust.package = previous.package
    if (previous.publisher) trust.publisher = previous.publisher
    if (typeof previous.signed === 'boolean') trust.signed = previous.signed
  }
  entry.trust = trust
  return entry
}

// F1: MAX читает chat_hub_config из своего конфига, поэтому для профиля ChatHub
// генерируем копию конфига пакета и подменяем env.MAX_MCP_CONFIG.
// P2-3: пишем временный файл, final появится только после успешного probe.
// Без chatHubConfig поведение прежнее: путь к исходному конфигу.
function withMaxProfile(service, candidate, options, registryPath) {
  if (service !== 'max') return { ok: true }
  const chatHubConfig = typeof options.chatHubConfig === 'string' ? options.chatHubConfig.trim() : ''
  if (!chatHubConfig) return { ok: true }
  // P2-1: исходник берём из каталога выбранного пакета, а не из ~/mcp.
  const baseDir = candidate && typeof candidate.baseDir === 'string' ? candidate.baseDir : options.baseDir
  try {
    const profile = prepareMaxProfile({ baseDir, chatHubConfig, registryPath })
    candidate.env = { ...candidate.env, MAX_MCP_CONFIG: profile.tempPath }
    return { ok: true, tempPath: profile.tempPath, finalPath: profile.finalPath }
  } catch (error) {
    return { ok: false, code: codeOf(error, 'REGISTRY_INVALID'), message: messageOf(error) }
  }
}

// Любая ошибка probe/валидации: временный профиль удаляем, final не трогаем.
function discardProfile(profile) {
  if (!profile || typeof profile.tempPath !== 'string' || !profile.tempPath) return
  try { fs.rmSync(profile.tempPath, { force: true }) } catch {}
}

// Успешный probe: temp → final, в реестр попадает финальный путь.
function commitProfile(profile, entry) {
  if (!profile || typeof profile.tempPath !== 'string' || !profile.tempPath) return { ok: true }
  try {
    fs.renameSync(profile.tempPath, profile.finalPath)
  } catch {
    return {
      ok: false,
      code: 'REGISTRY_WRITE_FAILED',
      message: `не удалось зафиксировать профиль MAX: ${profile.finalPath}`
    }
  }
  entry.env = { ...entry.env, MAX_MCP_CONFIG: profile.finalPath }
  return { ok: true }
}

function probeFailure(verdict) {
  if (verdict && verdict.ok === true) return null
  const result = {
    ok: false,
    code: verdict && typeof verdict.code === 'string' && verdict.code ? verdict.code : 'PROBE_FAILED'
  }
  if (verdict && Array.isArray(verdict.tools)) result.tools = verdict.tools.slice()
  if (verdict && typeof verdict.message === 'string' && verdict.message) result.message = verdict.message
  return result
}

// Коннектор может стартовать, но не пройти проверку из-за отсутствия токена —
// это не поломка установки: запись реестра нужна, чтобы затем принять токен
// через «Подключить» и повторить probe уже с ним.
function isTokenGateFailure(failed) {
  if (!failed) return false
  const text = String(failed.code || '') + ' ' + String(failed.message || '')
  return /token|keychain|credential|unauthor|not logged|401|403/i.test(text)
}

function storeEntry(service, registryPath, roots, entry) {
  let registry
  try {
    registry = readRegistryOrEmpty(registryPath, roots)
  } catch (error) {
    return { ok: false, code: codeOf(error, 'REGISTRY_INVALID'), message: messageOf(error) }
  }
  registry.connectors[service] = entry
  try {
    writeRegistryAtomic(registryPath, registry)
  } catch (error) {
    return { ok: false, code: codeOf(error, 'REGISTRY_WRITE_FAILED'), message: messageOf(error) }
  }
  return { ok: true, entry }
}

// Установка из готового пакета: реестр пишется только после успешной проверки.
async function installConnector(service, options = {}) {
  const registryPath = options.registryPath || defaultRegistryPath()
  const roots = rootsOf(options.roots)
  const probe = typeof options.probe === 'function' ? options.probe : probeConnector
  const candidate = candidates(service, { baseDir: options.baseDir, chatHubConfig: options.chatHubConfig })
  if (!candidate) {
    return { ok: false, code: 'CONNECTOR_NOT_FOUND', message: 'пакет коннектора не найден' }
  }
  const profile = withMaxProfile(service, candidate, options, registryPath)
  if (!profile.ok) return profile
  const built = buildEntry('bundled', candidate.command, candidate, roots, service)
  if (!built.ok) {
    discardProfile(profile)
    return built
  }
  // P2-05: сначала фиксируем отпечаток пакета, затем запускаем probe.
  const trusted = await attachTrust(built.entry, service, options)
    .then(() => ({ ok: true }))
    .catch(error => ({ ok: false, code: codeOf(error, 'CONNECTOR_TRUST_UNVERIFIABLE'), message: messageOf(error) }))
  if (!trusted.ok) {
    discardProfile(profile)
    return trusted
  }

  let verdict
  try {
    verdict = await probe(service, built.entry, options.probeOptions)
  } catch (error) {
    // Профиль не фиксируем, пока проверка не завершилась успехом.
    discardProfile(profile)
    throw error
  }
  const failed = probeFailure(verdict)
  if (failed && !isTokenGateFailure(failed)) {
    discardProfile(profile)
    return failed
  }
  // Отсутствие токена — не поломка установки: запись реестра нужна, чтобы
  // «Подключить» принял токен и повторил probe уже с ним.
  const tokenGate = !!failed
  const committed = commitProfile(profile, built.entry)
  if (!committed.ok) {
    discardProfile(profile)
    return committed
  }
  // Профиль MAX меняет путь в env — привязка пересчитывается под финальную запись.
  const finalTrust = await attachTrust(built.entry, service, options)
    .then(() => ({ ok: true }))
    .catch(error => ({ ok: false, code: codeOf(error, 'CONNECTOR_TRUST_UNVERIFIABLE'), message: messageOf(error) }))
  if (!finalTrust.ok) return finalTrust
  const stored = storeEntry(service, registryPath, roots, built.entry)
  if (stored.ok && tokenGate) stored.warning = 'TOKEN_REQUIRED'
  return stored
}

// Подключение уже распакованного exe: путь приходит из диалога выбора каталога,
// command валидируется теми же корнями, что и запись реестра.
async function connectExisting(service, options = {}) {
  const registryPath = options.registryPath || defaultRegistryPath()
  const roots = rootsOf(options.roots)
  const probe = typeof options.probe === 'function' ? options.probe : probeConnector
  const exePath = typeof options.exePath === 'string' ? options.exePath.trim() : ''
  if (!exePath) {
    return { ok: false, code: 'CONNECTOR_NOT_FOUND', message: 'файл коннектора не выбран' }
  }
  // P2-1: исходник MAX читается из выбранного каталога. Без baseDir не
  // подставляем ~/mcp — там может лежать чужой cdp_url/allowed_chat_id.
  const baseDir = typeof options.baseDir === 'string' ? options.baseDir.trim() : ''
  if (!baseDir) {
    return { ok: false, code: 'CONNECTOR_NOT_FOUND', message: 'каталог пакета коннектора не передан' }
  }
  const base = candidates(service, { baseDir, chatHubConfig: options.chatHubConfig })
  if (!base) {
    return { ok: false, code: 'CONNECTOR_NOT_FOUND', message: 'пакет коннектора не найден' }
  }
  const profile = withMaxProfile(service, base, { ...options, baseDir }, registryPath)
  if (!profile.ok) return profile
  const built = buildEntry('existing', exePath, base, roots, service)
  if (!built.ok) {
    discardProfile(profile)
    return built
  }
  // P2-05: доверие фиксируется по выбранному exe до probe.
  const trusted = await attachTrust(built.entry, service, options)
    .then(() => ({ ok: true }))
    .catch(error => ({ ok: false, code: codeOf(error, 'CONNECTOR_TRUST_UNVERIFIABLE'), message: messageOf(error) }))
  if (!trusted.ok) {
    discardProfile(profile)
    return trusted
  }

  let verdict
  try {
    verdict = await probe(service, built.entry, options.probeOptions)
  } catch (error) {
    discardProfile(profile)
    throw error
  }
  const failed = probeFailure(verdict)
  if (failed && !isTokenGateFailure(failed)) {
    discardProfile(profile)
    return failed
  }
  // Отсутствие токена — не поломка установки: запись реестра нужна, чтобы
  // «Подключить» принял токен и повторил probe уже с ним.
  const tokenGate = !!failed
  const committed = commitProfile(profile, built.entry)
  if (!committed.ok) {
    discardProfile(profile)
    return committed
  }
  // Финальный env MAX — часть привязки.
  const finalTrust = await attachTrust(built.entry, service, options)
    .then(() => ({ ok: true }))
    .catch(error => ({ ok: false, code: codeOf(error, 'CONNECTOR_TRUST_UNVERIFIABLE'), message: messageOf(error) }))
  if (!finalTrust.ok) return finalTrust
  const stored = storeEntry(service, registryPath, roots, built.entry)
  if (stored.ok && tokenGate) stored.warning = 'TOKEN_REQUIRED'
  return stored
}

// Установка из исходников репозитория (<repo>/mcp-connectors/<service>).
// Windows-раскладка — готовый .exe; на Linux пакета нет, поэтому «Установить/
// Обновить» означает: создать venv внутри каталога исходников, поставить пакет
// в editable-режиме и записать в реестр путь .venv/bin/<console_script>.
// Внешние команды внедряются через options.run — тесты не запускают pip.
const SOURCE_INSTALL_TIMEOUT_MS = 300000

function defaultRunner(command, args, options) {
  // execFileSync без shell: аргументы не склеиваются в строку команды.
  const { execFileSync } = require('node:child_process')
  execFileSync(command, args, { stdio: 'pipe', windowsHide: true, timeout: options.timeoutMs })
}

function packageHasProject(dir) {
  for (const marker of ['pyproject.toml', 'setup.py', 'setup.cfg']) {
    try {
      if (fs.statSync(p.join(dir, marker)).isFile()) return true
    } catch {}
  }
  return false
}

function venvPython(venvDir) {
  return isWindows ? p.join(venvDir, 'Scripts', 'python.exe') : p.join(venvDir, 'bin', 'python')
}

function sourceInstallError(code, message) {
  return { ok: false, code, message }
}

async function installFromSource(service, options = {}) {
  const registryPath = options.registryPath || defaultRegistryPath()
  const roots = rootsOf(options.roots)
  const probe = typeof options.probe === 'function' ? options.probe : probeConnector
  const run = typeof options.run === 'function' ? options.run : defaultRunner
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : SOURCE_INSTALL_TIMEOUT_MS
  const packageDir = typeof options.packageDir === 'string' && options.packageDir.trim()
    ? p.resolve(options.packageDir.trim())
    : sourcePackageDir(service)
  if (!packageDir) return sourceInstallError('CONNECTOR_PACKAGE_MISSING', 'для сервиса нет исходников коннектора')
  if (!fs.existsSync(packageDir) || !fs.statSync(packageDir).isDirectory()) {
    return sourceInstallError('CONNECTOR_PACKAGE_MISSING', `каталог коннектора не найден: ${packageDir}`)
  }
  if (!packageHasProject(packageDir)) {
    return sourceInstallError('CONNECTOR_PACKAGE_MISSING', `в каталоге нет pyproject.toml/setup.py: ${packageDir}`)
  }
  const venvDir = p.join(packageDir, '.venv')
  const python = venvPython(venvDir)
  try {
    if (!fs.existsSync(python)) {
      const systemPython = typeof options.python === 'string' && options.python.trim() ? options.python.trim() : 'python3'
      run(systemPython, ['-m', 'venv', venvDir], { cwd: packageDir, timeoutMs })
    }
    run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '-e', '.'], { cwd: packageDir, timeoutMs })
  } catch (error) {
    const reason = error && error.message ? String(error.message) : ''
    return sourceInstallError(
      'CONNECTOR_INSTALL_FAILED',
      'не удалось подготовить venv/pip' + (reason ? `: ${reason.slice(0, 200)}` : '')
    )
  }
  const command = expectedExecutable(service, packageDir)
  if (!command || !fs.existsSync(command)) {
    return sourceInstallError('CONNECTOR_NOT_FOUND', `после установки не найден исполняемый файл: ${command || packageDir}`)
  }
  const base = candidates(service, { baseDir: p.dirname(packageDir), chatHubConfig: options.chatHubConfig })
    || candidates(service, { baseDir: packageDir, chatHubConfig: options.chatHubConfig })
  if (!base) return sourceInstallError('CONNECTOR_PACKAGE_MISSING', `пакет коннектора не распознан: ${packageDir}`)
  // Профиль MAX нужен и здесь: коннектор читает chat_hub_config из своего конфига.
  const profile = withMaxProfile(service, base, { ...options, baseDir: packageDir }, registryPath)
  if (!profile.ok) return profile
  const built = buildEntry('bundled', command, base, roots, service)
  if (!built.ok) {
    discardProfile(profile)
    return built
  }
  const trusted = await attachTrust(built.entry, service, options)
    .then(() => ({ ok: true }))
    .catch(error => ({ ok: false, code: codeOf(error, 'CONNECTOR_TRUST_UNVERIFIABLE'), message: messageOf(error) }))
  if (!trusted.ok) {
    discardProfile(profile)
    return trusted
  }
  let verdict
  try {
    verdict = await probe(service, built.entry, options.probeOptions)
  } catch (error) {
    discardProfile(profile)
    throw error
  }
  const failed = probeFailure(verdict)
  if (failed && !isTokenGateFailure(failed)) {
    discardProfile(profile)
    return failed
  }
  // Отсутствие токена — не поломка установки: запись реестра нужна, чтобы
  // «Подключить» принял токен и повторил probe уже с ним.
  const tokenGate = !!failed
  const committed = commitProfile(profile, built.entry)
  if (!committed.ok) {
    discardProfile(profile)
    return committed
  }
  const finalTrust = await attachTrust(built.entry, service, options)
    .then(() => ({ ok: true }))
    .catch(error => ({ ok: false, code: codeOf(error, 'CONNECTOR_TRUST_UNVERIFIABLE'), message: messageOf(error) }))
  if (!finalTrust.ok) return finalTrust
  const stored = storeEntry(service, registryPath, roots, built.entry)
  if (stored.ok && tokenGate) stored.warning = 'TOKEN_REQUIRED'
  return stored
}

// Явная одноразовая миграция legacy-записи (реестр v1 без trust). Runtime
// такие записи не запускает: сначала владелец должен подтвердить миграцию,
// после чего текущий файл фиксируется отпечатком и запись сохраняется уже с
// trust. Повторный вызов отклоняется — trust существует. options.probe,
// если передан, проверяет коннектор до записи реестра.
async function migrateLegacyConnectorTrust(service, options = {}) {
  if (options.confirm !== true) {
    return {
      ok: false,
      code: 'CONNECTOR_TRUST_MIGRATION_REQUIRED',
      message: 'требуется явное подтверждение одноразовой миграции доверия'
    }
  }
  const registryPath = options.registryPath || defaultRegistryPath()
  const roots = rootsOf(options.roots)
  let registry
  try {
    registry = readRegistryOrEmpty(registryPath, roots)
  } catch (error) {
    return { ok: false, code: codeOf(error, 'REGISTRY_INVALID'), message: messageOf(error) }
  }
  const entry = registry.connectors ? registry.connectors[service] : null
  if (!entry) {
    return { ok: false, code: 'NOT_INSTALLED', message: 'коннектор не установлен' }
  }
  const migrated = migrateLegacyTrustEntry(entry, service, {
    confirm: true,
    now: options.now,
    signature: options.signature
  })
  if (!migrated.ok) return migrated
  if (typeof options.probe === 'function') {
    let verdict
    try {
      verdict = await options.probe(service, migrated.entry, { trustChecked: true })
    } catch (error) {
      return { ok: false, code: codeOf(error, 'PROBE_FAILED'), message: messageOf(error) }
    }
    const failed = probeFailure(verdict)
    if (failed) return failed
  }
  return storeEntry(service, registryPath, roots, migrated.entry)
}

module.exports = {
  connectExisting,
  installConnector,
  installFromSource,
  migrateLegacyConnectorTrust,
  migrateLegacyTrust: migrateLegacyConnectorTrust,
  probeConnector,
  readRegistryOrEmpty
}
