// app-export-registry.mjs — реестр коннекторов, доверие (trust/attestation) и
// коды ошибок коннекторов. Исполняются реальные bridge/registry.js,
// registry/install.js (probeConnector) и bridge/main.js (runExport/trust).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scratch = path.join(process.env.LOCALAPPDATA || path.dirname(root), 'hermes/cache/scratch')
fs.mkdirSync(scratch, { recursive: true })

function bridge(name) {
  return require(path.join(root, 'mcp-export', 'bridge', name + '.js'))
}
function registryModule() {
  return require(path.join(root, 'mcp-export', 'bridge', 'registry.js'))
}
function installModule() {
  return require(path.join(root, 'mcp-export', 'registry', 'install.js'))
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratch, 'app-export-registry-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
  return file
}

function entry(overrides = {}) {
  return {
    mode: 'existing',
    command: process.execPath,
    args: [],
    env: {},
    tools: ['mmchat_read_channel'],
    ...overrides
  }
}

function registryFile(dir, connectors = { mm: entry() }) {
  return writeJson(path.join(dir, 'connectors.json'), { version: 1, connectors })
}

const rootsForExec = () => [path.dirname(process.execPath)]

// --- loadRegistry -----------------------------------------------------------

test('registry: отсутствие файла — REGISTRY_MISSING', () => {
  const { loadRegistry } = registryModule()
  const dir = tempDir({ after() {} })
  try {
    assert.throws(() => loadRegistry(path.join(dir, 'nope.json'), rootsForExec()), error => error.code === 'REGISTRY_MISSING')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('registry: битый JSON, не объект, version и connectors проверяются', t => {
  const { loadRegistry } = registryModule()
  const dir = tempDir(t)
  const cases = [
    ['not json', /REGISTRY_INVALID/],
    ['[]', /REGISTRY_INVALID/],
    ['{"version":2,"connectors":{}}', /version/],
    ['{"version":1}', /connectors/],
    ['{"version":1,"connectors":[]}', /connectors/],
    ['{"version":1,"connectors":{"":{}}}', /непустой строкой/]
  ]
  for (const [text, pattern] of cases) {
    const file = path.join(dir, 'r.json')
    fs.writeFileSync(file, text)
    assert.throws(() => loadRegistry(file, rootsForExec()), pattern, text)
  }
})

test('registry: валидная запись нормализуется, args/env/tools получают значения', t => {
  const { loadRegistry } = registryModule()
  const dir = tempDir(t)
  // P2-05: args и env заданы закрытыми схемами на сервис. Для mm args запрещены,
  // env — только MMCHAT_* (read-only обязателен по смыслу схемы).
  const file = registryFile(dir, {
    mm: entry({ mode: 'bundled', env: { MMCHAT_BASE_URL: 'https://im.example.test', MMCHAT_READ_ONLY: 'true' }, tools: ['mmchat_read_channel', 'mmchat_whoami'] })
  })
  const registry = loadRegistry(file, rootsForExec())
  assert.deepEqual(Object.keys(registry.connectors), ['mm'])
  assert.equal(registry.connectors.mm.mode, 'bundled')
  assert.equal(registry.connectors.mm.command, process.execPath)
  assert.deepEqual(registry.connectors.mm.args, [])
  assert.deepEqual(registry.connectors.mm.env, { MMCHAT_BASE_URL: 'https://im.example.test', MMCHAT_READ_ONLY: 'true' })
  assert.deepEqual(registry.connectors.mm.tools, ['mmchat_read_channel', 'mmchat_whoami'])
})

test('registry: свободные args/env вне схемы сервиса отвергаются (P2-05)', t => {
  const { loadRegistry } = registryModule()
  const dir = tempDir(t)
  // Схема mm: args пустые, env только MMCHAT_*. Секреты и PATH-подобные ключи
  // не хранятся в реестре; клиент тоже не даёт их переопределить.
  const rejected = [
    entry({ args: ['--x'] }),
    entry({ env: { A: '1' } }),
    entry({ env: { PATH: 'C:/evil' } }),
    entry({ env: { YANDEX_TELEMOST_OAUTH_TOKEN: 'secret' } }),
    entry({ env: { MMCHAT_BASE_URL: 'x'.repeat(5000) } })
  ]
  let index = 0
  for (const value of rejected) {
    const file = registryFile(dir, { mm: value })
    const copy = path.join(dir, 'r' + index++ + '.json')
    fs.copyFileSync(file, copy)
    assert.throws(() => loadRegistry(copy, rootsForExec()), error => error.code === 'REGISTRY_INVALID', JSON.stringify(value))
  }
  // MAX: единственный разрешённый ключ — MAX_MCP_CONFIG.
  const maxFile = registryFile(dir, { max: entry({ env: { MAX_MCP_CONFIG: 'C:/max.json' } }) })
  assert.equal(loadRegistry(maxFile, rootsForExec()).connectors.max.env.MAX_MCP_CONFIG, 'C:/max.json')
  const wrongEnv = registryFile(dir, { max: entry({ env: { MMCHAT_READ_ONLY: 'true' } }) })
  assert.throws(() => loadRegistry(wrongEnv, rootsForExec()), error => error.code === 'REGISTRY_INVALID')
})

test('registry: mode, shell, command, args, env, tools — каждый отказ своим кодом', t => {
  const { validateConnector } = registryModule()
  const roots = rootsForExec()
  const cases = [
    [null, 'REGISTRY_INVALID'],
    [{ ...entry(), shell: 'cmd' }, 'REGISTRY_UNSAFE_COMMAND'],
    [entry({ mode: 'portable' }), 'REGISTRY_INVALID'],
    [entry({ command: 'relative/run.exe' }), 'REGISTRY_UNSAFE_COMMAND'],
    [entry({ command: '' }), 'REGISTRY_UNSAFE_COMMAND'],
    [entry({ command: '\\\\\\\\server\\\\share\\\\run.exe' }), 'REGISTRY_UNSAFE_COMMAND'],
    [entry({ command: 'C:/Windows/System32/cmd.exe' }), 'REGISTRY_UNSAFE_COMMAND'],
    [entry({ command: 'C:/x\u0000/y.exe' }), 'REGISTRY_UNSAFE_COMMAND'],
    [entry({ args: 'x' }), 'REGISTRY_INVALID'],
    [entry({ args: [1] }), 'REGISTRY_INVALID'],
    [entry({ args: ['a\u0000b'] }), 'REGISTRY_INVALID'],
    [entry({ env: [] }), 'REGISTRY_INVALID'],
    [entry({ env: { A: 1 } }), 'REGISTRY_INVALID'],
    [entry({ tools: [] }), 'REGISTRY_INVALID'],
    [entry({ tools: [1] }), 'REGISTRY_INVALID'],
    [entry({ tools: [''] }), 'REGISTRY_INVALID']
  ]
  for (const [value, code] of cases) {
    assert.throws(() => validateConnector(value, roots), error => error.code === code, JSON.stringify(value))
  }
})

test('registry: command внутри разрешённого корня принимается, вне — нет', t => {
  const { validateConnector } = registryModule()
  const dir = tempDir(t)
  const inside = path.join(dir, 'bin', 'connector.exe')
  const validated = validateConnector(entry({ command: inside }), [dir])
  assert.equal(validated.command, path.win32.resolve(inside))
  assert.throws(() => validateConnector(entry({ command: path.join(dir, '..', 'outside.exe') }), [dir]), error => error.code === 'REGISTRY_UNSAFE_COMMAND')
})

// --- probeConnector ---------------------------------------------------------

function fakeClient(overrides = {}) {
  const calls = { tools: 0, request: [], close: 0 }
  const client = {
    async tools() { calls.tools += 1; return overrides.tools || ['mmchat_read_channel', 'mmchat_whoami'] },
    async request(method, params) {
      calls.request.push({ method, params })
      if (typeof overrides.request === 'function') return overrides.request(method, params)
      return { structuredContent: { username: 'ivan', timezone: 'UTC' }, content: [] }
    },
    async close() { calls.close += 1 },
    redact: text => overrides.secret ? String(text).split(overrides.secret).join('***') : String(text),
    ...(overrides.client || {})
  }
  return { client, calls }
}

test('probe: успешная проверка mm — tools, whoami и закрытие клиента', async () => {
  const { probeConnector } = installModule()
  const { client, calls } = fakeClient()
  const verdict = await probeConnector('mm', entry({ tools: ['mmchat_read_channel', 'mmchat_whoami'] }), { createClient: () => client, timeoutMs: 1000 })
  assert.equal(verdict.ok, true)
  assert.deepEqual(verdict.tools, ['mmchat_read_channel', 'mmchat_whoami'])
  assert.equal(verdict.user, 'ivan')
  assert.equal(calls.request[0].params.name, 'mmchat_whoami')
  assert.equal(calls.close, 1)
})

test('probe: отсутствие ожидаемого инструмента — TOOLS_MISMATCH без whoami', async () => {
  const { probeConnector } = installModule()
  const { client, calls } = fakeClient({ tools: ['mmchat_read_channel'] })
  const verdict = await probeConnector('mm', entry({ tools: ['mmchat_read_channel', 'mmchat_whoami'] }), { createClient: () => client, timeoutMs: 1000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'TOOLS_MISMATCH')
  assert.deepEqual(verdict.tools, ['mmchat_read_channel'])
  assert.equal(calls.request.length, 0)
  assert.equal(calls.close, 1)
})

test('probe: whoami {ok:false} — код ошибки, а не успех', async () => {
  const { probeConnector } = installModule()
  const { client } = fakeClient({ request: () => ({ structuredContent: { ok: false, code: 'IDENTITY_BROKEN' }, content: [] }) })
  const verdict = await probeConnector('mm', entry({ tools: ['mmchat_whoami'] }), { createClient: () => client, timeoutMs: 1000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'IDENTITY_BROKEN')
})

test('probe: секрет из env не попадает в code/message/identity', async () => {
  const { probeConnector } = installModule()
  const secret = 'SUPER-SECRET-VALUE'
  const { client } = fakeClient({
    secret,
    request: () => ({ structuredContent: { ok: false, code: secret, message: 'echo ' + secret }, content: [] })
  })
  const verdict = await probeConnector('mm', entry({ tools: ['mmchat_whoami'], env: { SECRET_TOKEN: secret } }), { createClient: () => client, timeoutMs: 1000 })
  assert.equal(verdict.ok, false)
  assert.equal(JSON.stringify(verdict).includes(secret), false)
  assert.equal(verdict.code, '***')
})

test('probe: сервис без whoami проверяется только по tools', async () => {
  const { probeConnector } = installModule()
  const { client, calls } = fakeClient({ tools: ['custom_tool'] })
  const verdict = await probeConnector('custom', entry({ tools: ['custom_tool'] }), { createClient: () => client, timeoutMs: 1000 })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.user, null)
  assert.equal(calls.request.length, 0)
})

test('probe: REQUEST_TIMEOUT клиента превращается в PROBE_TIMEOUT', async () => {
  const { probeConnector } = installModule()
  const { client, calls } = fakeClient({
    client: { async tools() { throw Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' }) } }
  })
  const verdict = await probeConnector('mm', entry(), { createClient: () => client, timeoutMs: 1000 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'PROBE_TIMEOUT')
  assert.equal(calls.close, 1)
})

test('probe: зависший клиент упирается в общий дедлайн', async () => {
  const { probeConnector } = installModule()
  const { client, calls } = fakeClient({ client: { tools: () => new Promise(() => {}) } })
  const verdict = await probeConnector('mm', entry(), { createClient: () => client, timeoutMs: 10 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'PROBE_TIMEOUT')
  assert.equal(calls.close, 1)
})

test('probe: createClient не создал клиента или бросил — PROBE_FAILED', async () => {
  const { probeConnector } = installModule()
  const invalid = await probeConnector('mm', entry(), { createClient: () => null, timeoutMs: 1000 })
  assert.equal(invalid.code, 'PROBE_FAILED')
  const thrown = await probeConnector('mm', entry(), { createClient: () => { throw new Error('boom') }, timeoutMs: 1000 })
  assert.equal(thrown.code, 'PROBE_FAILED')
})

// --- installConnector / connectExisting -------------------------------------

function makePackage(baseDir, service) {
  const spec = service === 'mm'
    ? { dir: 'astra-mattermost-dc-mcp', exe: 'astra-mattermost-mcp.exe' }
    : service === 'max'
      ? { dir: 'max-mcp-b22-runtime', exe: 'max-user-history-mcp.exe' }
      : { dir: 'yandex-telemost-favorites-mcp', exe: 'yandex-telemost-favorites-mcp.exe' }
  const dir = path.join(baseDir, spec.dir, '.venv', 'Scripts')
  fs.mkdirSync(dir, { recursive: true })
  const exe = path.join(dir, spec.exe)
  fs.writeFileSync(exe, 'synthetic connector')
  return { dir: path.join(baseDir, spec.dir), exe }
}

test('install: успешная установка mm пишет реестр после probe', async t => {
  const dir = tempDir(t)
  const pkg = makePackage(dir, 'mm')
  const registryPath = path.join(dir, 'state', 'connectors.json')
  const verdict = await installModule().installConnector('mm', {
    baseDir: dir,
    registryPath,
    roots: [dir],
    probe: async (service, entry) => {
      assert.equal(service, 'mm')
      assert.deepEqual(entry.tools, ['mmchat_whoami', 'mmchat_list_channels', 'mmchat_read_channel', 'mmchat_history_range', 'mmchat_day_summary'])
      assert.equal(entry.mode, 'bundled')
      return { ok: true, tools: entry.tools }
    }
  })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.entry.command, pkg.exe)
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'))
  assert.equal(registry.version, 1)
  assert.deepEqual(Object.keys(registry.connectors), ['mm'])
  assert.equal(registry.connectors.mm.command, pkg.exe)
})

test('install: отказ probe не пишет реестр', async t => {
  const dir = tempDir(t)
  makePackage(dir, 'mm')
  const registryPath = path.join(dir, 'state', 'connectors.json')
  const verdict = await installModule().installConnector('mm', {
    baseDir: dir,
    registryPath,
    roots: [dir],
    probe: async () => ({ ok: false, code: 'PROBE_TIMEOUT', tools: [] })
  })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'PROBE_TIMEOUT')
  assert.equal(fs.existsSync(registryPath), false)
})

test('install: отсутствие пакета — CONNECTOR_NOT_FOUND, исключение probe пробрасывается', async t => {
  const dir = tempDir(t)
  const registryPath = path.join(dir, 'connectors.json')
  const missing = await installModule().installConnector('mm', { baseDir: dir, registryPath, roots: [dir], probe: async () => ({ ok: true }) })
  assert.equal(missing.code, 'CONNECTOR_NOT_FOUND')
  makePackage(dir, 'mm')
  await assert.rejects(installModule().installConnector('mm', {
    baseDir: dir, registryPath, roots: [dir], probe: async () => { throw new Error('probe blew up') }
  }), /probe blew up/)
  assert.equal(fs.existsSync(registryPath), false)
})

test('install: MAX-профиль фиксируется только после успешного probe', async t => {
  const dir = tempDir(t)
  makePackage(dir, 'max')
  fs.writeFileSync(path.join(dir, 'max-mcp.config.json'), JSON.stringify({ chat_hub_config: 'old', cdp_url: 'http://127.0.0.1:1' }))
  const chatHubConfig = path.join(dir, 'profile-config.json')
  fs.writeFileSync(chatHubConfig, '{}')
  const registryPath = path.join(dir, 'state', 'connectors.json')
  let probeEnv = ''
  const verdict = await installModule().installConnector('max', {
    baseDir: dir,
    chatHubConfig,
    registryPath,
    roots: [dir],
    probe: async (service, entry) => {
      probeEnv = entry.env.MAX_MCP_CONFIG
      const profile = JSON.parse(fs.readFileSync(probeEnv, 'utf8'))
      assert.equal(profile.chat_hub_config, path.win32.resolve(chatHubConfig))
      return { ok: true, tools: entry.tools }
    }
  })
  assert.equal(verdict.ok, true)
  const final = path.join(dir, 'state', 'max-mcp.config.json')
  assert.equal(fs.existsSync(final), true)
  assert.equal(verdict.entry.env.MAX_MCP_CONFIG, final)
  assert.equal(fs.existsSync(probeEnv), false, 'временный профиль переименован')
  assert.equal(JSON.parse(fs.readFileSync(registryPath, 'utf8')).connectors.max.env.MAX_MCP_CONFIG, final)
})

test('install: провал MAX probe удаляет временный профиль и не создаёт final', async t => {
  const dir = tempDir(t)
  makePackage(dir, 'max')
  fs.writeFileSync(path.join(dir, 'max-mcp.config.json'), '{}')
  fs.writeFileSync(path.join(dir, 'profile-config.json'), '{}')
  const registryPath = path.join(dir, 'state', 'connectors.json')
  let probeEnv = ''
  const verdict = await installModule().installConnector('max', {
    baseDir: dir,
    chatHubConfig: path.join(dir, 'profile-config.json'),
    registryPath,
    roots: [dir],
    probe: async (service, entry) => { probeEnv = entry.env.MAX_MCP_CONFIG; return { ok: false, code: 'PROBE_FAILED' } }
  })
  assert.equal(verdict.code, 'PROBE_FAILED')
  assert.equal(fs.existsSync(probeEnv), false)
  assert.equal(fs.existsSync(path.join(dir, 'state', 'max-mcp.config.json')), false)
})

test('install: MAX без исходного конфига — REGISTRY_INVALID, без chatHubConfig — прежний путь', async t => {
  const dir = tempDir(t)
  makePackage(dir, 'max')
  const registryPath = path.join(dir, 'connectors.json')
  const noSource = await installModule().installConnector('max', {
    baseDir: dir, chatHubConfig: path.join(dir, 'x.json'), registryPath, roots: [dir],
    probe: async () => ({ ok: true })
  })
  assert.equal(noSource.code, 'REGISTRY_INVALID')
  fs.writeFileSync(path.join(dir, 'max-mcp.config.json'), '{}')
  // Без chatHubConfig профиль не генерируется: это документированный legacy-путь.
  const noProfile = await installModule().installConnector('max', {
    baseDir: dir, registryPath, roots: [dir], probe: async (service, entry) => ({ ok: true, tools: entry.tools })
  })
  assert.equal(noProfile.ok, true)
  assert.equal(fs.existsSync(path.join(dir, 'max-mcp.config.json')), true)
})

test('connectExisting: выбранный exe записывается как existing после probe', async t => {
  const dir = tempDir(t)
  const pkg = makePackage(dir, 'mm')
  const chosen = path.join(dir, 'chosen', 'connector.exe')
  fs.mkdirSync(path.dirname(chosen), { recursive: true })
  fs.writeFileSync(chosen, 'x')
  const registryPath = path.join(dir, 'connectors.json')
  const result = await installModule().connectExisting('mm', {
    baseDir: dir,
    exePath: chosen,
    registryPath,
    roots: [dir],
    probe: async (service, entry) => {
      assert.equal(entry.command, chosen)
      assert.equal(entry.mode, 'existing')
      return { ok: true, tools: entry.tools }
    }
  })
  assert.equal(result.ok, true)
  assert.equal(result.entry.command, chosen)
  assert.equal(result.entry.mode, 'existing')
  assert.equal(fs.existsSync(registryPath), true)
  assert.ok(pkg.exe)
})

test('connectExisting: нет exe/baseDir/пакета — CONNECTOR_NOT_FOUND', async t => {
  const dir = tempDir(t)
  const registryPath = path.join(dir, 'connectors.json')
  for (const options of [
    { baseDir: dir, registryPath, roots: [dir] },
    { exePath: path.join(dir, 'x.exe'), registryPath, roots: [dir] },
    { baseDir: dir, exePath: path.join(dir, 'x.exe'), registryPath, roots: [dir] }
  ]) {
    const result = await installModule().connectExisting('mm', { ...options, probe: async () => ({ ok: true }) })
    assert.equal(result.code, 'CONNECTOR_NOT_FOUND', JSON.stringify(options))
  }
})

// --- trust: trustedSourceVerifiers -----------------------------------------

const CUTOFF = Date.parse('2026-11-23T04:45:00Z')
const RUN = 'run-trust'

function proofMessage() {
  return {
    service: 'max', chatId: '777', messageId: 'max:777:0',
    timestamp: CUTOFF - 3600000, timestampMs: CUTOFF - 3600000,
    kind: 'text', text: 'доверенное сообщение', author: 'Иван', links: []
  }
}

function trustedResult() {
  return {
    messages: [proofMessage()],
    status: 'ok', acquisition: 'complete', coverage: 'full',
    runId: RUN, cutoffMs: CUTOFF,
    eof: { proven: true, method: 'test_eof', contractVersion: '1' },
    snapshot: { proven: true, method: 'test_snapshot' },
    identity: { proven: true, method: 'test_identity' },
    timestamps: { proven: true, method: 'test_timestamps' },
    types: { proven: true, method: 'test_types' },
    lossless: { proven: true, method: 'test_lossless' },
    dimensions: { messages: 'complete', threads: 'complete', attachments: 'complete', unsupportedTypes: 'complete' },
    reasons: []
  }
}

function trustedChat(prefetched = trustedResult()) {
  return {
    pinId: 'pmax', service: 'max', chatId: '777', title: 'MAX чат',
    url: 'https://web.max.ru/777', projects: ['14544'], prefetched
  }
}

function v2Manifest(dir, chat) {
  return { schemaVersion: 2, scope: 'all_history', cutoffMs: CUTOFF, runId: RUN, exportDir: dir, chats: [chat] }
}

function verifierFor(overrides = {}) {
  return (result, binding) => ({
    service: binding.service,
    chatKey: binding.chatKey,
    pinId: binding.pinId,
    runId: binding.runId,
    cutoffMs: binding.cutoffMs,
    contentSha256: binding.contentSha256,
    snapshotId: 'snapshot-1',
    eof: { proven: true, method: 'test_eof', contractVersion: '1' },
    snapshot: { proven: true, method: 'test_snapshot' },
    identity: { proven: true, method: 'test_identity' },
    timestamps: { proven: true, method: 'test_timestamps' },
    types: { proven: true, method: 'test_types' },
    lossless: { proven: true, method: 'test_lossless' },
    dimensions: { messages: 'complete', threads: 'complete', attachments: 'complete', unsupportedTypes: 'complete' },
    ...overrides
  })
}

test('trust: проверенный verifier даёт complete, provenance и readback', async t => {
  const dir = tempDir(t)
  const report = await bridge('main').runExport(v2Manifest(dir, trustedChat()), {
    trustedSourceVerifiers: { max: verifierFor() }
  })
  assert.equal(report.ok, true)
  assert.equal(report.complete, true)
  assert.equal(report.truncated, false)
  assert.equal(report.chats[0].acquisition, 'complete')
  assert.equal(report.chats[0].complete, true)
  assert.equal(report.chats[0].provenance.verified, true)
  assert.match(report.chats[0].provenance.contentSha256, /^[0-9a-f]{64}$/)
  assert.match(report.chats[0].provenance.snapshotIdSha256, /^[0-9a-f]{64}$/)
  assert.equal(report.files[0].readback, 'verified')
  assert.match(report.files[0].sha256, /^[0-9a-f]{64}$/)
})

test('trust: без verifier доказательства источника не принимаются', async t => {
  const dir = tempDir(t)
  const report = await bridge('main').runExport(v2Manifest(dir, trustedChat()), {})
  assert.equal(report.chats[0].acquisition, 'unknown')
  assert.equal(report.complete, false)
  assert.equal(report.chats[0].provenance, undefined, 'без verifier provenance не выдаётся')
  // 0.6.1: TRUSTED_PROVENANCE_MISSING — общая метка «независимого доказательства
  // нет». Когда источник сам доказал покрытие окна, она снимается, чтобы
  // покрытое окно не выглядело необработанным сбоем. Запрет на provenance при
  // этом остаётся в силе (проверено выше).
  assert.equal(report.chats[0].complete, false)
  assert.equal(report.chats[0].provenance?.verified, undefined)
})

test('trust: подделанный runId/contentSha/snapshotId отвергается', async t => {
  const dir = tempDir(t)
  const variants = [
    verifierFor({ runId: 'other-run' }),
    verifierFor({ contentSha256: 'f'.repeat(64) }),
    verifierFor({ snapshotId: 'bad snapshot id' }),
    verifierFor({ service: 'mm' }),
    verifierFor({ chatKey: 'other' }),
    verifierFor({ snapshotId: '' })
  ]
  for (const verifier of variants) {
    const report = await bridge('main').runExport(v2Manifest(dir, trustedChat()), { trustedSourceVerifiers: { max: verifier } })
    assert.equal(report.chats[0].provenance, undefined, JSON.stringify(verifier))
    assert.equal(report.complete, false)
  }
})

test('trust: verifier без evidence-полей не делает acquisition complete', async t => {
  const dir = tempDir(t)
  const bare = (result, binding) => ({
    service: binding.service, chatKey: binding.chatKey, runId: binding.runId,
    cutoffMs: binding.cutoffMs, contentSha256: binding.contentSha256, snapshotId: 'snap-1'
  })
  const report = await bridge('main').runExport(v2Manifest(dir, trustedChat()), { trustedSourceVerifiers: { max: bare } })
  assert.equal(report.chats[0].acquisition, 'unknown')
  assert.equal(report.complete, false)
  // 0.6.1: привязка verifier'а (service/chatKey/runId/cutoff/contentSha/snapshot)
  // даёт provenance байтов, но БЕЗ evidence-полей (eof/snapshot/identity/
  // dimensions) полнота не подтверждается: acquisition остаётся unknown, а
  // отчёт — не complete.
  assert.equal(report.chats[0].complete, false, 'acquisition complete не выставляется')
  assert.equal(report.truncated, true)
})

test('trust: исключение verifier не ломает выгрузку', async t => {
  const dir = tempDir(t)
  const report = await bridge('main').runExport(v2Manifest(dir, trustedChat()), {
    trustedSourceVerifiers: { max: () => { throw new Error('verifier down') } }
  })
  assert.equal(report.ok, true)
  assert.equal(report.chats[0].provenance, undefined)
  assert.equal(report.complete, false)
})

test('trust: несоответствие identity сообщения лишает provenance', async t => {
  const dir = tempDir(t)
  const broken = trustedResult()
  broken.messages = [{ ...proofMessage(), chatId: 'other' }]
  const report = await bridge('main').runExport(v2Manifest(dir, trustedChat(broken)), {
    trustedSourceVerifiers: { max: verifierFor() }
  })
  assert.equal(report.chats[0].provenance, undefined, 'чужая identity лишает provenance')
  assert.equal(report.chats[0].complete, false)
  assert.equal(report.complete, false, 'отчёт не может быть полным без подтверждённой identity')
  // 0.6.1: IDENTITY_UNCONFIRMED — общая метка отсутствия независимого
  // доказательства; при доказанном покрытии окна она снимается, а отказ в
  // provenance и в полном вердикте (выше) остаётся.
})

// --- коды ошибок коннекторов через bridge ----------------------------------

function connectorChat(service = 'mm') {
  return {
    pinId: 'p1', service,
    chatId: service === 'ydx' ? null : 'team/general',
    title: 'Чат', url: service === 'ydx' ? 'https://telemost.yandex.ru/chats/x' : 'https://mm.example.test/team/channels/general',
    projects: ['14544']
  }
}

function manifestLegacy(dir, chat, extra = {}) {
  return { exportedAt: '2026-11-23T12:00:00+07:00', depthDays: 7, exportDir: dir, chats: [chat], ...extra }
}

test('codes: TOOL_NOT_ALLOWED — инструмент вне белого списка реестра', async t => {
  const dir = tempDir(t)
  let requested = 0
  const report = await bridge('main').runExport(manifestLegacy(dir, connectorChat()), {
    now: new Date('2026-11-23T12:00:00+07:00'),
    registry: { version: 1, connectors: { mm: entry({ tools: ['mmchat_whoami'] }) } },
    adapters: { mm: async (target, ctx) => { requested += 1; await ctx.request('mmchat_read_channel', {}); return { messages: [] } } },
    createClient: () => ({ request: async () => ({}), close: async () => {} })
  })
  assert.equal(requested, 1)
  assert.equal(report.chats[0].code, 'TOOL_NOT_ALLOWED')
  assert.equal(report.ok, false)
})

test('codes: CONNECTOR_MISSING — сервис без записи реестра', async t => {
  const dir = tempDir(t)
  const report = await bridge('main').runExport(manifestLegacy(dir, connectorChat()), {
    now: new Date('2026-11-23T12:00:00+07:00'),
    registry: { version: 1, connectors: {} },
    adapters: { mm: async (target, ctx) => { await ctx.request('mmchat_read_channel', {}); return { messages: [] } } }
  })
  assert.equal(report.chats[0].code, 'CONNECTOR_MISSING')
})

test('codes: разрешённые транспортные коды сохраняются, неизвестный — как есть', async t => {
  const dir = tempDir(t)
  const allowed = ['REQUEST_TIMEOUT', 'CONNECTOR_EXIT', 'CONNECTOR_SPAWN', 'PROTOCOL_ERROR', 'ADAPTER_INVALID', 'TIMEZONE_UNCONFIRMED', 'TOOL_ERROR', 'TOKEN_MISSING', 'CHAT_NOT_FOUND']
  for (const code of allowed) {
    const report = await bridge('main').runExport(manifestLegacy(dir, connectorChat()), {
      now: new Date('2026-11-23T12:00:00+07:00'),
      adapters: { mm: async () => { throw Object.assign(new Error(code), { code }) } }
    })
    assert.equal(report.chats[0].code, code, code)
  }
  // 0.6.1 (F4): закрытый whitelist убран — иначе TOOL_ERROR/TOKEN_MISSING/
  // CHAT_NOT_FOUND схлопывались в один adapter_error. Код адаптера проходит
  // как метка (codeOf пропускает только [A-Za-z][A-Za-z0-9_]*), а без кода
  // остаётся общий adapter_error.
  const unknown = await bridge('main').runExport(manifestLegacy(dir, connectorChat()), {
    now: new Date('2026-11-23T12:00:00+07:00'),
    adapters: { mm: async () => { throw Object.assign(new Error('custom'), { code: 'CUSTOM_CONNECTOR_FAILURE' }) } }
  })
  assert.equal(unknown.chats[0].code, 'CUSTOM_CONNECTOR_FAILURE')

  const noCode = await bridge('main').runExport(manifestLegacy(dir, connectorChat()), {
    now: new Date('2026-11-23T12:00:00+07:00'),
    adapters: { mm: async () => { throw new Error('без кода') } }
  })
  assert.equal(noCode.chats[0].code, 'adapter_error')

  const badCode = await bridge('main').runExport(manifestLegacy(dir, connectorChat()), {
    now: new Date('2026-11-23T12:00:00+07:00'),
    adapters: { mm: async () => { throw Object.assign(new Error('x'), { code: 'плохой код; rm -rf' }) } }
  })
  assert.equal(badCode.chats[0].code, 'adapter_error', 'произвольный текст кодом не становится')
})

test('codes: CHAT_TIMEOUT при зависшем адаптере', async t => {
  const dir = tempDir(t)
  const report = await bridge('main').runExport(manifestLegacy(dir, connectorChat()), {
    now: new Date('2026-11-23T12:00:00+07:00'),
    chatTimeoutMs: 20,
    adapters: { mm: async () => new Promise(() => {}) }
  })
  assert.equal(report.chats[0].code, 'CHAT_TIMEOUT')
  assert.equal(report.ok, false)
})

test('codes: ydx без токена не поднимает коннектор и отдаёт TOKEN_MISSING', async t => {
  const dir = tempDir(t)
  let clients = 0
  const report = await bridge('main').runExport(manifestLegacy(dir, connectorChat('ydx')), {
    now: new Date('2026-11-23T12:00:00+07:00'),
    registry: { version: 1, connectors: { ydx: entry({ command: process.execPath, args: [], tools: ['favorite_chats_list'] }) } },
    adapters: { ydx: require(path.join(root, 'mcp-export', 'adapters', 'ydx.js')) },
    createClient: () => { clients += 1; throw new Error('не должен создаваться') }
  })
  assert.equal(clients, 0)
  // 0.6.1: TOKEN_MISSING больше не схлопывается в adapter_error — точный код
  // источника доходит до отчёта (закрытый whitelist кодов убран).
  assert.equal(report.chats[0].code, 'TOKEN_MISSING')
  assert.equal(report.ok, false)
})
