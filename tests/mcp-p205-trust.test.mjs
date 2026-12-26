import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// P2-05: доверие к MCP-коннектору фиксируется при установке и перепроверяется
// перед запуском; схемы args/env закрыты на сервис; секрет не хранится в
// реестре. Тесты работают только на временных пакетах-пустышках.
const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scratchRoot = process.env.TMPDIR || os.tmpdir()

const registry = require(path.join(root, 'mcp-export', 'bridge', 'registry.js'))
const trust = require(path.join(root, 'mcp-export', 'bridge', 'trust.js'))
const install = require(path.join(root, 'mcp-export', 'registry', 'install.js'))
const { createTokenStore } = require(path.join(root, 'mcp-export', 'bridge', 'token-store.js'))
const { mergeExtraEnv } = require(path.join(root, 'mcp-export', 'bridge', 'mcp-client.js'))

const MM_EXE = 'astra-mattermost-mcp.exe'

function tempDir(t, prefix = 'p205-trust-') {
  const dir = fs.mkdtempSync(path.join(scratchRoot, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
  return file
}

function fakePackage(baseDir, contents = 'connector-package-v1') {
  const target = path.join(baseDir, 'astra-mattermost-dc-mcp', '.venv', 'Scripts', MM_EXE)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, contents)
  return target
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function mmEntry(command, overrides = {}) {
  return {
    mode: 'existing',
    command,
    args: [],
    env: {
      MMCHAT_BASE_URL: 'https://mattermost.example.com',
      MMCHAT_READ_ONLY: 'true',
      MMCHAT_FAVORITES_FILE: path.join(path.dirname(command), 'config.json')
    },
    tools: ['mmchat_whoami'],
    ...overrides
  }
}

// Минимальный MCP-сервер: initialize, tools/list, whoami. Пишет маркер, если
// реально запустился — так тест видит запуск процесса.
function writeProbeServer(dir, marker = '', name = 'probe-server.cjs') {
  const script = path.join(dir, name)
  fs.writeFileSync(script, [
    "'use strict'",
    "const readline = require('node:readline')",
    "const fs = require('node:fs')",
    marker ? `fs.writeFileSync(${JSON.stringify(marker)}, 'spawned')` : '',
    "const send = payload => process.stdout.write(JSON.stringify(payload) + String.fromCharCode(10))",
    "readline.createInterface({ input: process.stdin }).on('line', line => {",
    '  let message; try { message = JSON.parse(line) } catch { return }',
    '  const { id, method, params } = message',
    "  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'p205-probe', version: '1' } } })",
    "  if (method === 'notifications/initialized') return",
    "  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: [{ name: 'mmchat_whoami', inputSchema: { type: 'object' } }] } })",
    "  if (method === 'tools/call' && params && params.name === 'mmchat_whoami') { return send({ jsonrpc: '2.0', id, result: { structuredContent: { ok: true, user: 'tester' }, content: [] } }) }",
    "  send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'unknown tool' }] } })",
    '})',
    ''
  ].filter(Boolean).join('\n'))
  return script
}

test('P2-05 install: отпечаток пакета фиксируется и читается из реестра', async t => {
  const dir = tempDir(t)
  const baseDir = path.join(dir, 'mcp')
  const exe = fakePackage(baseDir)
  const registryPath = path.join(dir, 'state', 'connectors.json')
  const result = await install.installConnector('mm', {
    baseDir,
    registryPath,
    roots: [baseDir],
    chatHubConfig: path.join(dir, 'profile', 'config.json'),
    probe: async () => ({ ok: true, tools: ['mmchat_whoami'] })
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.entry.trust.scheme, 'sha256-v1')
  assert.equal(result.entry.trust.sha256, sha256('connector-package-v1'))
  assert.equal(result.entry.trust.bytes, Buffer.byteLength('connector-package-v1'))
  assert.match(result.entry.trust.binding, /^[a-f0-9]{64}$/)
  assert.match(result.entry.trust.package.sha256, /^[a-f0-9]{64}$/)
  assert.equal(result.entry.trust.package.files, 1)
  assert.equal(Number.isFinite(Date.parse(result.entry.trust.recordedAt)), true)

  // В реестре нет ни секретов, ни значений env: только отпечаток и привязка.
  const text = fs.readFileSync(registryPath, 'utf8')
  assert.equal(text.includes('TOKEN'), false)
  assert.equal(text.includes('SECRET'), false)
  assert.equal(text.includes(result.entry.env.MMCHAT_FAVORITES_FILE), false)

  const loaded = registry.loadRegistry(registryPath, [baseDir])
  assert.deepEqual(loaded.connectors.mm.trust, result.entry.trust)
  assert.equal(trust.verifyEntryTrust(loaded.connectors.mm, 'mm').ok, true)
  assert.equal(loaded.connectors.mm.command.toLowerCase(), path.win32.resolve(exe).toLowerCase())
})

test('P2-05 install: издатель Authenticode сохраняется, если провайдер доступен', async t => {
  const dir = tempDir(t)
  const baseDir = path.join(dir, 'mcp')
  fakePackage(baseDir)
  const registryPath = path.join(dir, 'connectors.json')
  const result = await install.installConnector('mm', {
    baseDir,
    registryPath,
    roots: [baseDir],
    signature: async () => ({ publisher: 'CN=Test Publisher', signed: true }),
    probe: async () => ({ ok: true, tools: ['mmchat_whoami'] })
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.entry.trust.publisher, 'CN=Test Publisher')
  assert.equal(result.entry.trust.signed, true)
  const loaded = registry.loadRegistry(registryPath, [baseDir])
  assert.equal(loaded.connectors.mm.trust.publisher, 'CN=Test Publisher')
})

test('P2-05 launch: подмена пути, аргументов, env или tools отклоняется', async t => {
  const dir = tempDir(t)
  const script = writeProbeServer(dir)
  const entry = mmEntry(process.execPath, { args: [script] })
  entry.trust = trust.buildTrustRecord(entry, { service: 'mm', cache: true })
  assert.equal(trust.verifyEntryTrust(entry, 'mm').ok, true)

  const pathSwap = { ...entry, command: path.win32.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'cmd.exe') }
  assert.equal(trust.verifyEntryTrust(pathSwap, 'mm').code, 'CONNECTOR_TRUST_MISMATCH')

  const argsSwap = { ...entry, args: [script, '--injected'] }
  assert.equal(trust.verifyEntryTrust(argsSwap, 'mm').code, 'CONNECTOR_TRUST_MISMATCH')

  const toolsSwap = { ...entry, tools: ['mmchat_whoami', 'mmchat_send_message'] }
  assert.equal(trust.verifyEntryTrust(toolsSwap, 'mm').code, 'CONNECTOR_TRUST_MISMATCH')

  const envSwap = { ...entry, env: { ...entry.env, MMCHAT_BASE_URL: 'https://evil.example.com' } }
  assert.equal(trust.verifyEntryTrust(envSwap, 'mm').code, 'CONNECTOR_TRUST_MISMATCH')

  // До запуска: probe не создаёт процесс у записи с подменёнными аргументами.
  const marker = path.join(dir, 'must-not-start')
  const tampered = { ...entry, args: [writeProbeServer(dir, marker, 'tampered-server.cjs')] }
  const verdict = await install.probeConnector('mm', tampered, { timeoutMs: 5000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'CONNECTOR_TRUST_MISMATCH')
  assert.equal(fs.existsSync(marker), false, 'подменённый коннектор не должен запускаться')

  // Тот же отказ на уровне запуска для подменённого пути.
  const pathVerdict = await install.probeConnector('mm', pathSwap, { timeoutMs: 500 })
  assert.equal(pathVerdict.ok, false)
  assert.equal(pathVerdict.code, 'CONNECTOR_TRUST_MISMATCH')
})

test('P2-05 launch: изменение файла пакета, а не только exe, отклоняется', t => {
  const dir = tempDir(t)
  const baseDir = path.join(dir, 'mcp')
  const exe = fakePackage(baseDir)
  const source = path.join(baseDir, 'astra-mattermost-dc-mcp', 'src', 'connector', '__init__.py')
  fs.mkdirSync(path.dirname(source), { recursive: true })
  fs.writeFileSync(source, 'VALUE = 1\n')
  const entry = mmEntry(exe)
  entry.trust = trust.buildTrustRecord(entry, { service: 'mm' })
  assert.equal(entry.trust.package.files, 2)
  assert.equal(trust.verifyEntryTrust(entry, 'mm').ok, true)

  // Кэш интерпретатора (__pycache__/*.pyc) не входит в отпечаток: его создаёт
  // сам Python при штатном запуске.
  fs.mkdirSync(path.join(path.dirname(source), '__pycache__'), { recursive: true })
  fs.writeFileSync(path.join(path.dirname(source), '__pycache__', '__init__.cpython-313.pyc'), 'cache')
  assert.equal(trust.verifyEntryTrust(entry, 'mm').ok, true)

  // Код рядом с launcher'ом изменён — запуск запрещён, хотя exe тот же.
  fs.writeFileSync(source, 'VALUE = 2\n')
  const verdict = trust.verifyEntryTrust(entry, 'mm')
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'CONNECTOR_TRUST_MISMATCH')
})

test('P2-05 launch: доверенный коннектор работает', async t => {
  const dir = tempDir(t)
  const marker = path.join(dir, 'started')
  const script = writeProbeServer(dir, marker)
  const entry = mmEntry(process.execPath, { args: [script] })
  entry.trust = trust.buildTrustRecord(entry, { service: 'mm', cache: true })
  const verdict = await install.probeConnector('mm', entry, { timeoutMs: 10000 })
  assert.equal(verdict.ok, true, JSON.stringify(verdict))
  assert.deepEqual(verdict.tools, ['mmchat_whoami'])
  assert.equal(verdict.user, 'tester')
  assert.equal(fs.existsSync(marker), true, 'доверенный коннектор действительно запущен')
})

test('P2-05 launch: отсутствие проверки не даёт молчаливый доступ', async t => {
  const dir = tempDir(t)
  const marker = path.join(dir, 'must-not-start')
  const script = writeProbeServer(dir, marker)
  // Нет trust — как у реестра старой версии: запуск запрещён.
  const legacy = mmEntry(process.execPath, { args: [script] })
  const verdict = await install.probeConnector('mm', legacy, { timeoutMs: 5000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'CONNECTOR_UNTRUSTED')
  assert.equal(fs.existsSync(marker), false, 'недоверенный коннектор не должен запускаться')

  // Trust есть, но файл недоступен: честный отказ, не «доверяем по пути».
  const missing = { ...legacy, command: path.join(dir, 'нет-такого-коннектора.exe') }
  missing.trust = trust.buildTrustRecord(legacy, { service: 'mm', cache: true })
  const unavailable = await install.probeConnector('mm', missing, { timeoutMs: 5000 })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.code, 'CONNECTOR_TRUST_UNVERIFIABLE')
  assert.equal(fs.existsSync(marker), false)
})

test('P2-05 schemas: args, env и секреты на сервис проверяются при чтении реестра', t => {
  const dir = tempDir(t)
  const baseDir = path.join(dir, 'mcp')
  const exe = path.join(baseDir, 'run.exe')
  fs.mkdirSync(baseDir, { recursive: true })
  fs.writeFileSync(exe, 'x')
  const fileFor = entry => {
    const value = mmEntry(exe, entry)
    value.trust = trust.buildTrustRecord(value, { service: 'mm' })
    return writeJson(path.join(dir, 'connectors.json'), { version: 1, connectors: { mm: value } })
  }

  // Разрешённая запись проходит строгую схему.
  assert.equal(registry.loadRegistry(fileFor({}), [baseDir]).connectors.mm.tools.length, 1)

  // Лишняя переменная окружения.
  assert.throws(
    () => registry.loadRegistry(fileFor({ env: { ...mmEntry(exe).env, EVIL_VALUE: '1' } }), [baseDir]),
    { code: 'REGISTRY_INVALID' }
  )
  // Управление загрузчиком.
  assert.throws(
    () => registry.loadRegistry(fileFor({ env: { ...mmEntry(exe).env, PATH: 'C:/evil' } }), [baseDir]),
    { code: 'REGISTRY_INVALID' }
  )
  // Снятие read-only.
  assert.throws(
    () => registry.loadRegistry(fileFor({ env: { ...mmEntry(exe).env, MMCHAT_READ_ONLY: 'false' } }), [baseDir]),
    { code: 'REGISTRY_INVALID' }
  )
  // Лишний аргумент.
  assert.throws(
    () => registry.loadRegistry(fileFor({ args: ['--dangerous'] }), [baseDir]),
    { code: 'REGISTRY_INVALID' }
  )
  // Секрет в реестре запрещён и для ydx.
  const ydxEntry = {
    mode: 'existing',
    command: exe,
    args: [],
    env: { APPDATA: 'C:/Users/tester/AppData/Roaming', YANDEX_TELEMOST_OAUTH_TOKEN: 'secret-token-1' },
    tools: ['favorite_chats_list']
  }
  ydxEntry.trust = trust.buildTrustRecord(ydxEntry, { service: 'ydx' })
  const ydxFile = writeJson(path.join(dir, 'ydx.json'), { version: 1, connectors: { ydx: ydxEntry } })
  assert.throws(() => registry.loadRegistry(ydxFile, [baseDir]), { code: 'REGISTRY_INVALID' })
})

test('P2-05 client: env записи не переопределяет PATH и загрузчики', () => {
  assert.throws(() => mergeExtraEnv({ PATH: 'C:/evil' }), { code: 'MCP_ENV_FORBIDDEN' })
  assert.throws(() => mergeExtraEnv({ NODE_OPTIONS: '--require evil' }), { code: 'MCP_ENV_FORBIDDEN' })
  assert.deepEqual(mergeExtraEnv({ MMCHAT_READ_ONLY: 'true' }), { MMCHAT_READ_ONLY: 'true' })
})

test('P2-05 secret: токен живёт в памяти до TTL и стирается', () => {
  let now = 1000
  const store = createTokenStore({ ttlMs: 100, now: () => now })
  assert.equal(store.load('token-value-123'), 'token-value-123')
  assert.equal(store.get(), 'token-value-123')
  assert.equal(store.has(), true)
  now = 1099
  assert.equal(store.expired(), false)
  assert.equal(store.get(), 'token-value-123')
  now = 1100
  assert.equal(store.expired(), true)
  assert.equal(store.get(), null)
  assert.equal(store.has(), false)

  store.load('second-token')
  now = 1150
  assert.equal(store.get(), 'second-token')
  store.clear()
  assert.equal(store.get(), null)
})
test('P2-05: схема коннектора закрывает args/env и не пропускает секреты', () => {
  const schema = require(path.join(root, 'mcp-export', 'bridge', 'connector-schema.js'))
  assert.deepEqual(schema.validateServiceArgs('mm', []), [])
  assert.throws(() => schema.validateServiceArgs('mm', ['--debug']), error => error.code === 'CONNECTOR_SCHEMA_INVALID')
  assert.deepEqual(schema.validateServiceEnv('mm', {
    MMCHAT_BASE_URL: 'https://mattermost.example.test',
    MMCHAT_READ_ONLY: 'true',
    MMCHAT_FAVORITES_FILE: 'C:/Users/test/favorites.json'
  }), {
    MMCHAT_BASE_URL: 'https://mattermost.example.test',
    MMCHAT_READ_ONLY: 'true',
    MMCHAT_FAVORITES_FILE: 'C:/Users/test/favorites.json'
  })
  // Управление загрузчиком процесса из реестра запрещено при любых настройках.
  assert.throws(() => schema.validateServiceEnv('mm', { NODE_OPTIONS: '--require evil.js' }), error => error.code === 'CONNECTOR_SCHEMA_INVALID')
  // Секрет не хранится в реестре: имя под секретным шаблоном отвергается.
  assert.throws(() => schema.validateServiceEnv('mm', { MMCHAT_TOKEN: 'secret' }), error => error.code === 'CONNECTOR_SCHEMA_INVALID')
  // Read-only Mattermost нельзя снять записью реестра.
  assert.throws(() => schema.validateServiceEnv('mm', { MMCHAT_READ_ONLY: 'false' }), error => /MMCHAT_READ_ONLY/.test(error.message))
  assert.equal(schema.isSecretEnvName('YANDEX_TELEMOST_OAUTH_TOKEN'), true)
  assert.deepEqual(schema.allowedClientEnvKeys('ydx').sort(), ['APPDATA', 'HOME', 'USERPROFILE', 'YANDEX_TELEMOST_OAUTH_TOKEN'].sort())
})

test('P2-05 migration: legacy-запись получает trust только явной одноразовой миграцией', async t => {
  const dir = tempDir(t)
  const baseDir = path.join(dir, 'mcp')
  const exe = fakePackage(baseDir)
  const registryPath = path.join(dir, 'state', 'connectors.json')
  fs.mkdirSync(path.dirname(registryPath), { recursive: true })
  writeJson(registryPath, { version: 1, connectors: { mm: mmEntry(exe) } })

  const refused = await install.migrateLegacyConnectorTrust('mm', { registryPath, roots: [baseDir] })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'CONNECTOR_TRUST_MIGRATION_REQUIRED')

  let probed = null
  const migrated = await install.migrateLegacyConnectorTrust('mm', {
    registryPath,
    roots: [baseDir],
    confirm: true,
    now: new Date('2026-12-26T00:00:00Z'),
    probe: async (service, entry) => {
      probed = entry
      return { ok: true, tools: ['mmchat_whoami'] }
    }
  })
  assert.equal(migrated.ok, true, JSON.stringify(migrated))
  assert.ok(probed && probed.trust, 'probe видит уже зафиксированный отпечаток')
  assert.equal(probed.trust.scheme, 'sha256-v1')

  const loaded = registry.loadRegistry(registryPath, [baseDir])
  assert.equal(trust.verifyEntryTrust(loaded.connectors.mm, 'mm').ok, true)
  const again = await install.migrateLegacyConnectorTrust('mm', {
    registryPath,
    roots: [baseDir],
    confirm: true,
    probe: async () => ({ ok: true, tools: ['mmchat_whoami'] })
  })
  assert.equal(again.ok, false)
  assert.equal(again.code, 'CONNECTOR_TRUST_PRESENT', 'вторая миграция запрещена')
})

test('P2-05: запись реестра v1 без trust недоверенна; легаси-обхода нет', () => {
  // Отсутствие trust определяется только для явной одноразовой миграции.
  // Runtime-пути (probe/export) обязаны отклонять такую запись.
  assert.equal(trust.isLegacyTrustEntry({ command: 'C:/x/connector.exe' }), true)
  assert.equal(trust.isLegacyTrustEntry({ command: 'C:/x/connector.exe', trust: {} }), false)
  assert.equal(trust.isLegacyTrustEntry(null), false)
  const legacy = trust.verifyEntryTrust({ command: 'C:/nope/connector.exe' }, 'mm')
  assert.equal(legacy.ok, false)
  assert.equal(legacy.code, 'CONNECTOR_UNTRUSTED')
})
