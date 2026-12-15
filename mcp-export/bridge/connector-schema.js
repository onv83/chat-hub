'use strict'

// P2-05: схемы аргументов и переменных окружения на сервис.
//
// Реестр — это граница доверия между настройками ChatHub и процессом
// коннектора. Строковая проверка «это массив строк / объект строк» пропускала
// лишние аргументы и переменные: запись реестра могла подменить PATH, добавить
// загрузчик (NODE_OPTIONS/PYTHONPATH) или положить секрет в настройки. Здесь
// закрытый список: сервис получает только те ключи, которые ему действительно
// нужны, и только с ожидаемым значением.

const path = require('node:path')

const MAX_ENV_VALUE_LENGTH = 4096
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
// Секреты не хранятся в реестре: имя под секретным шаблоном отвергается.
const SECRET_ENV_NAME = /TOKEN|SECRET|PASSWORD|PASS|KEY|CREDENTIAL/i

// Ключи управления загрузчиком/процессом. Они не могут приходить из реестра
// ни при каких настройках: иначе доверенный exe загрузит чужой код.
const PROTECTED_ENV_KEYS = Object.freeze(new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMDRIVE', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP',
  'HOMEDRIVE', 'HOMEPATH', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'ELECTRON_RUN_AS_NODE', 'ELECTRON_ENABLE_LOGGING',
  'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONUSERBASE', 'PYTHONNOUSERSITE',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH'
]))

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isSecretEnvName(key) {
  return SECRET_ENV_NAME.test(String(key))
}

function schemaError(message) {
  const error = new Error(message)
  error.code = 'CONNECTOR_SCHEMA_INVALID'
  return error
}

// Типы значений: путь Windows, http(s)-адрес, булев флаг в виде строки.
function checkValue(key, type, value) {
  if (typeof value !== 'string') throw schemaError(`env.${key} должен быть строкой`)
  if (value.length > MAX_ENV_VALUE_LENGTH) throw schemaError(`env.${key} длиннее ${MAX_ENV_VALUE_LENGTH} символов`)
  if (CONTROL_CHARS.test(value)) throw schemaError(`env.${key} содержит управляющие символы`)
  if (type === 'path' && !path.win32.isAbsolute(value)) throw schemaError(`env.${key} должен быть абсолютным путём`)
  if (type === 'url' && !/^https?:\/\/[^\s]+$/i.test(value)) throw schemaError(`env.${key} должен быть http(s)-адресом`)
  if (type === 'bool' && value !== 'true' && value !== 'false') throw schemaError(`env.${key} должен быть true или false`)
}

// Закрытые схемы трёх сервисов ChatHub. args — точный список: у коннекторов
// нет свободных аргументов, всё нужное передаётся через env.
const SERVICE_SCHEMAS = Object.freeze({
  mm: Object.freeze({
    args: Object.freeze([]),
    env: Object.freeze({
      MMCHAT_BASE_URL: 'url',
      MMCHAT_READ_ONLY: 'bool',
      MMCHAT_FAVORITES_FILE: 'path'
    })
  }),
  max: Object.freeze({
    args: Object.freeze([]),
    env: Object.freeze({
      MAX_MCP_CONFIG: 'path'
    })
  }),
  ydx: Object.freeze({
    args: Object.freeze([]),
    env: Object.freeze({
      APPDATA: 'path',
      USERPROFILE: 'path',
      HOME: 'path'
    })
  })
})

// Секрет Яндекса живёт только в памяти main/моста и попадает лишь в env
// конкретного клиента. В реестр этот ключ не пишется и схемой не принимается.
const RUNTIME_ENV_KEYS = Object.freeze({
  ydx: Object.freeze(['YANDEX_TELEMOST_OAUTH_TOKEN'])
})

function schemaFor(service) {
  return Object.prototype.hasOwnProperty.call(SERVICE_SCHEMAS, service) ? SERVICE_SCHEMAS[service] : null
}

// options.allowExtraArgs/allowExtraEnv — только для тестовых фикстур:
// production-загрузка реестра всегда strict.
function validateServiceArgs(service, args, options = {}) {
  if (!Array.isArray(args)) throw schemaError('args должен быть массивом строк')
  const result = []
  for (const value of args) {
    if (typeof value !== 'string') throw schemaError('args должен быть массивом строк')
    if (value.includes('\0')) throw schemaError('args не может содержать \\0')
    result.push(value)
  }
  if (!service || options.allowExtraArgs === true) return result
  const schema = schemaFor(service)
  if (!schema) throw schemaError(`нет схемы аргументов для сервиса ${service}`)
  if (result.length !== schema.args.length) {
    throw schemaError(`args для сервиса ${service} запрещены`)
  }
  for (let index = 0; index < schema.args.length; index += 1) {
    if (result[index] !== schema.args[index]) {
      throw schemaError(`args[${index}] не разрешён для сервиса ${service}`)
    }
  }
  return result
}

function validateServiceEnv(service, env, options = {}) {
  if (env === undefined) return {}
  if (!isPlainObject(env)) throw schemaError('env должен быть объектом строк')
  const schema = service ? schemaFor(service) : null
  if (service && !schema && options.allowExtraEnv !== true) {
    throw schemaError(`нет схемы env для сервиса ${service}`)
  }
  const result = {}
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_NAME.test(key)) throw schemaError(`env.${key}: недопустимое имя переменной`)
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw schemaError(`env.${key}: имя переменной зарезервировано`)
    }
    if (PROTECTED_ENV_KEYS.has(key)) throw schemaError(`env.${key} управляет загрузкой процесса и запрещён`)
    if (isSecretEnvName(key) && options.allowExtraEnv !== true) {
      throw schemaError(`env.${key}: секреты не хранятся в реестре`)
    }
    if (!schema || !Object.prototype.hasOwnProperty.call(schema.env, key)) {
      if (options.allowExtraEnv !== true) throw schemaError(`env.${key} не разрешён для сервиса ${service}`)
      if (typeof value !== 'string') throw schemaError(`env.${key} должен быть строкой`)
      if (value.length > MAX_ENV_VALUE_LENGTH) throw schemaError(`env.${key} длиннее ${MAX_ENV_VALUE_LENGTH} символов`)
      if (CONTROL_CHARS.test(value)) throw schemaError(`env.${key} содержит управляющие символы`)
      result[key] = value
      continue
    }
    checkValue(key, schema.env[key], value)
    // ChatHub читает Mattermost только в режиме read-only: запись из реестра
    // не может снять этот флаг.
    if (key === 'MMCHAT_READ_ONLY' && value !== 'true') {
      throw schemaError('env.MMCHAT_READ_ONLY должен быть true')
    }
    result[key] = value
  }
  return result
}

// Ключи, которые разрешены клиенту конкретного сервиса: схема + run-time
// секрет. Используется для диагностики и точечных проверок, не для фильтрации
// фикстур.
function allowedClientEnvKeys(service) {
  const schema = schemaFor(service)
  const keys = schema ? Object.keys(schema.env) : []
  for (const key of RUNTIME_ENV_KEYS[service] || []) keys.push(key)
  return keys
}

module.exports = {
  MAX_ENV_VALUE_LENGTH,
  PROTECTED_ENV_KEYS,
  RUNTIME_ENV_KEYS,
  SERVICE_SCHEMAS,
  allowedClientEnvKeys,
  isSecretEnvName,
  schemaFor,
  validateServiceArgs,
  validateServiceEnv
}
