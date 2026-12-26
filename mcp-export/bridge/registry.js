'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { SERVICE_SCHEMAS, validateServiceArgs, validateServiceEnv } = require('./connector-schema')
const { validateTrustRecord } = require('./trust')
const { isWindows, p, bundledConnectorsDir } = require('./platform-path')

function makeError(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

function localAppData() {
  if (isWindows) {
    if (process.env.LOCALAPPDATA) return process.env.LOCALAPPDATA
    return p.join(os.homedir(), 'AppData', 'Local')
  }
  // Linux: каталог состояния ChatHub — по XDG, как у остальных приложений.
  if (process.env.XDG_CONFIG_HOME) return process.env.XDG_CONFIG_HOME
  return p.join(os.homedir(), '.config')
}

// Узкое исключение allowlist: ровно каталог интеграции Яндекс Телемоста в
// hermes/integrations. Разрешил пользователь для пакета YANDEX-ADAPTER: не весь
// hermes и не integrations целиком — соседние каталоги и hermes/bin остаются
// вне корней, поэтому исключение не расширяет ничего, кроме одного коннектора.
// На Linux интеграция ставится из <repo>/mcp-connectors, Windows-путь там
// смысла не имеет.
const YANDEX_INTEGRATION_ROOT = isWindows
  ? p.resolve(localAppData(), 'hermes', 'integrations', 'yandex-telemost-favorites-mcp')
  : p.resolve(bundledConnectorsDir(), 'yandex-telemost-favorites-mcp')

// Разрешённые корни установки коннекторов. Каталог исходников репозитория
// (<repo>/mcp-connectors) нужен Linux-установке: там создаётся venv, и запись
// реестра указывает на .venv/bin внутри репозитория.
const ALLOWED_ROOTS = Object.freeze([
  p.resolve(os.homedir(), 'mcp'),
  p.resolve(localAppData(), 'ChatHub', 'mcp'),
  YANDEX_INTEGRATION_ROOT,
  p.resolve(bundledConnectorsDir())
])

function defaultRegistryPath() {
  if (process.env.CHATHUB_MCP_REGISTRY) return process.env.CHATHUB_MCP_REGISTRY
  return p.join(localAppData(), 'ChatHub', 'mcp', 'connectors.json')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeRoots(roots) {
  const list = Array.isArray(roots) && roots.length ? roots : ALLOWED_ROOTS
  const normalized = []
  for (const root of list) {
    if (typeof root !== 'string' || root.trim() === '') continue
    normalized.push(normalizeRootKey(p.resolve(root)))
  }
  return normalized
}

function insideRoot(target, root) {
  return target === root || target.startsWith(root + p.sep)
}

// Windows-пути регистронезависимы, POSIX — нет: сравнение не должно склеивать
// два разных каталога на Linux.
function normalizeRootKey(value) {
  const text = String(value).replace(/[\\/]+$/, '')
  return isWindows ? text.toLowerCase() : text
}

function realPathOrNull(target) {
  try {
    const real = typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(target)
      : fs.realpathSync(target)
    return typeof real === 'string' ? real : null
  } catch {
    return null
  }
}

function validateCommand(command, roots) {
  if (typeof command !== 'string' || command.trim() === '' || command.includes('\0')) {
    throw makeError('REGISTRY_UNSAFE_COMMAND', 'command должен быть непустым абсолютным путём')
  }
  if (!p.isAbsolute(command)) {
    throw makeError('REGISTRY_UNSAFE_COMMAND', `относительный command запрещён: ${command}`)
  }
  if (command.startsWith('\\\\') || command.startsWith('//')) {
    throw makeError('REGISTRY_UNSAFE_COMMAND', `UNC-путь запрещён: ${command}`)
  }
  const resolved = p.resolve(command)
  const candidate = normalizeRootKey(resolved)
  if (!roots.some(root => insideRoot(candidate, root))) {
    throw makeError('REGISTRY_UNSAFE_COMMAND', `command вне разрешённых корней: ${resolved}`)
  }
  // M9-R2 D4: junction/symlink внутри корня не обходит allowlist — сверяем realpath.
  // Несуществующий путь проверяем только по resolve, как раньше.
  if (fs.existsSync(resolved)) {
    const real = realPathOrNull(resolved)
    if (!real) throw makeError('REGISTRY_UNSAFE_COMMAND', `не удалось разрешить command: ${resolved}`)
    const realCandidate = normalizeRootKey(real)
    const realRoots = roots.map(root => {
      const realRoot = realPathOrNull(root)
      return realRoot ? normalizeRootKey(realRoot) : root
    })
    if (!realRoots.some(root => insideRoot(realCandidate, root))) {
      throw makeError('REGISTRY_UNSAFE_COMMAND', `command ведёт за пределы разрешённых корней: ${resolved}`)
    }
  }
  return resolved
}

function validateArgs(args, service, options) {
  try {
    return validateServiceArgs(service, args, options)
  } catch (error) {
    throw makeError('REGISTRY_INVALID', error && error.message ? error.message : 'args не по схеме сервиса')
  }
}

function validateEnv(env, service, options) {
  try {
    return validateServiceEnv(service, env, options)
  } catch (error) {
    throw makeError('REGISTRY_INVALID', error && error.message ? error.message : 'env не по схеме сервиса')
  }
}

function validateTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) {
    throw makeError('REGISTRY_INVALID', 'tools должен быть непустым массивом имён')
  }
  const result = []
  for (const tool of tools) {
    if (typeof tool !== 'string' || tool.trim() === '') {
      throw makeError('REGISTRY_INVALID', 'tools должен содержать непустые строки')
    }
    result.push(tool)
  }
  return result
}

// Проверка одной записи реестра. roots можно переопределить в тестах.
// service включает закрытую схему args/env; без него — только общая проверка
// типов (используется тестами путей и старыми вызовами).
function validateConnector(entry, roots, service, options = {}) {
  if (!isPlainObject(entry)) throw makeError('REGISTRY_INVALID', 'запись коннектора должна быть объектом')
  if (Object.prototype.hasOwnProperty.call(entry, 'shell')) {
    throw makeError('REGISTRY_UNSAFE_COMMAND', 'ключ shell запрещён')
  }
  if (entry.mode !== 'bundled' && entry.mode !== 'existing') {
    throw makeError('REGISTRY_INVALID', 'mode должен быть bundled или existing')
  }
  const command = validateCommand(entry.command, normalizeRoots(roots))
  const result = {
    mode: entry.mode,
    command,
    args: validateArgs(entry.args, service, options),
    env: validateEnv(entry.env, service, options),
    tools: validateTools(entry.tools)
  }
  // P2-05: отпечаток установки — часть записи. Отсутствие trust допустимо
  // только для чтения старого реестра: запуск такую запись не получит.
  if (entry.trust !== undefined) {
    try {
      result.trust = validateTrustRecord(entry.trust)
    } catch (error) {
      throw makeError('REGISTRY_INVALID', error && error.message ? error.message : 'некорректная запись доверия')
    }
  }
  return result
}

// P2-14: реестр читается точечно. Вызывающий перечисляет сервисы, которые
// реально нужны запуску; записи остальных сервисов не валидируются и не
// попадают в результат. Без services сохраняется полная проверка — так реестр
// читают установка, статус и старые вызовы.
function loadRegistry(filePath, roots, options = {}) {
  const target = filePath || defaultRegistryPath()
  const only = Array.isArray(options.services)
    ? new Set(options.services.filter(service => typeof service === 'string' && service !== ''))
    : null
  let raw
  try {
    raw = fs.readFileSync(target, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw makeError('REGISTRY_MISSING', `реестр не найден: ${target}`)
    }
    throw makeError('REGISTRY_INVALID', `не удалось прочитать реестр: ${target}`)
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw makeError('REGISTRY_INVALID', `реестр не является JSON: ${target}`)
  }

  if (!isPlainObject(parsed)) throw makeError('REGISTRY_INVALID', 'реестр должен быть объектом')
  if (parsed.version !== 1) throw makeError('REGISTRY_INVALID', `version должен быть 1, получено: ${parsed.version}`)
  if (!isPlainObject(parsed.connectors)) throw makeError('REGISTRY_INVALID', 'connectors должен быть объектом')

  const connectors = {}
  for (const [service, entry] of Object.entries(parsed.connectors)) {
    if (only && !only.has(service)) continue
    if (typeof service !== 'string' || service.trim() === '') {
      throw makeError('REGISTRY_INVALID', 'имя сервиса должно быть непустой строкой')
    }
    // P2-05: неизвестный сервис не имеет схемы — запись не принимается.
    if (!Object.prototype.hasOwnProperty.call(SERVICE_SCHEMAS, service)) {
      throw makeError('REGISTRY_INVALID', `неизвестный сервис в реестре: ${service}`)
    }
    connectors[service] = validateConnector(entry, roots, service, options)
  }
  return { version: 1, connectors }
}

module.exports = {
  ALLOWED_ROOTS,
  SERVICE_SCHEMAS,
  YANDEX_INTEGRATION_ROOT,
  defaultRegistryPath,
  loadRegistry,
  validateConnector
}
