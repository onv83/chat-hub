// tests/mcp-connector-tokens.mjs — токены коннекторов: хранение, подстановка в
// env, коды ошибок и установка из исходников на Linux.
//
// Реальные токены не используются: все значения синтетические, все внешние
// процессы (python/pip) и probe подменены. Файлы живут во временном каталоге.
//
// Запуск: node --test tests/mcp-connector-tokens.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const load = name => require(path.join(ROOT, name))

const secrets = load('mcp-export/registry/secrets.js')
const tokenEnv = load('mcp-export/registry/token-env.js')
const tokenCheck = load('mcp-export/registry/token-check.js')
const platformPath = load('mcp-export/bridge/platform-path.js')
const seed = load('mcp-export/registry/seed.js')
const install = load('mcp-export/registry/install.js')
const { validateServiceEnv } = load('mcp-export/bridge/connector-schema.js')
const ui = load('renderer-core/connector-token.js')

const isWindows = process.platform === 'win32'
const TOKEN = 'synthetic-mm-token-0123456789'

function scratch(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chathub-tokens-' + name + '-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Фейковый DPAPI: шифрование обратимо и не содержит исходной строки — ровно то
// поведение, на которое рассчитывает хранилище.
function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from('enc:' + Buffer.from(String(value), 'utf8').toString('base64'), 'utf8'),
    decryptString: buffer => {
      const text = Buffer.from(buffer).toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('bad blob')
      return Buffer.from(text.slice(4), 'base64').toString('utf8')
    }
  }
}

/* ---------------------------- хранение ---------------------------- */

test('secrets: токен сохраняется, читается и удаляется; в файле нет открытого текста (DPAPI)', t => {
  const dir = scratch(t, 'dpapi')
  const file = path.join(dir, 'secrets.json')
  const storage = fakeSafeStorage()
  const saved = secrets.saveToken(file, 'mm', TOKEN, { safeStorage: storage })
  assert.equal(saved.ok, true)
  assert.equal(saved.protection, 'dpapi')
  assert.equal(secrets.tokenFor(file, 'mm', { safeStorage: storage }), TOKEN)
  const raw = fs.readFileSync(file, 'utf8')
  assert.equal(raw.includes(TOKEN), false, 'в файле только шифротекст')
  const record = JSON.parse(raw).secrets.mm
  assert.equal(record.enc, true)
  assert.equal(typeof record.value, 'string')
  // Чужой ключ (другая машина) — токена нет, но файл не ломается.
  assert.equal(secrets.tokenFor(file, 'mm', { safeStorage: { decryptString: () => { throw new Error('bad key') } } }), '')
  const status = secrets.tokenStatus(file, 'mm', { safeStorage: storage })
  assert.equal(status.present, true)
  assert.equal(status.protection, 'dpapi')
  const cleared = secrets.clearToken(file, 'mm')
  assert.deepEqual(cleared, { ok: true, removed: true })
  assert.equal(secrets.tokenFor(file, 'mm', { safeStorage: storage }), '')
  assert.equal(secrets.clearToken(file, 'mm').removed, false)
})

test('secrets: без шифрования файл пишется с правами 0600 и предупреждением', t => {
  const dir = scratch(t, 'plain')
  const file = path.join(dir, 'secrets.json')
  const saved = secrets.saveToken(file, 'ydx', 'synthetic-ydx-token', { safeStorage: null })
  assert.equal(saved.ok, true)
  assert.equal(saved.protection, 'file')
  assert.equal(saved.warning, 'SECRETS_PLAINTEXT')
  if (!isWindows) {
    const mode = fs.statSync(file).mode & 0o777
    assert.equal(mode, 0o600, 'файл секретов доступен только владельцу: ' + mode.toString(8))
  }
  const status = secrets.tokenStatus(file, 'ydx', { safeStorage: null })
  assert.equal(status.present, true)
  assert.equal(status.warning, 'SECRETS_PLAINTEXT')
  assert.equal(secrets.tokenFor(file, 'ydx', { safeStorage: null }), 'synthetic-ydx-token')
})

test('secrets: пустой и битый токен не сохраняются, повреждённый файл не перезаписывается', t => {
  const dir = scratch(t, 'invalid')
  const file = path.join(dir, 'secrets.json')
  assert.equal(secrets.normalizeToken('   ').code, 'TOKEN_EMPTY')
  assert.equal(secrets.normalizeToken('a\nb').code, 'TOKEN_INVALID')
  assert.equal(secrets.normalizeToken('x'.repeat(secrets.TOKEN_MAX_LENGTH + 1)).code, 'TOKEN_TOO_LONG')
  assert.equal(secrets.saveToken(file, 'mm', '', { safeStorage: null }).code, 'TOKEN_EMPTY')
  fs.writeFileSync(file, '{не json', 'utf8')
  const result = secrets.saveToken(file, 'mm', TOKEN, { safeStorage: null })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'SECRETS_INVALID')
  assert.equal(fs.readFileSync(file, 'utf8'), '{не json', 'повреждённый файл не затёрт')
  assert.equal(secrets.saveToken(file, 'tg', TOKEN, { safeStorage: null }).code, 'INVALID_SERVICE')
})

/* ------------------------- подстановка в env ------------------------- */

test('platform-path: семантика путей одна на процесс, исходники — в mcp-connectors', () => {
  assert.equal(typeof platformPath.p.join, 'function')
  assert.equal(platformPath.p, isWindows ? path.win32 : path.posix, 'Windows — win32, Linux — posix')
  assert.equal(platformPath.isWindows, isWindows)
  const dir = platformPath.bundledConnectorsDir()
  assert.equal(platformPath.p.isAbsolute(dir), true)
  assert.equal(dir.endsWith('mcp-connectors'), true)
  // Реестр разрешает установку из этого каталога: без него Linux-путь .venv/bin
  // лежит вне allowlist и запись была бы отвергнута.
  const { ALLOWED_ROOTS } = load('mcp-export/bridge/registry.js')
  const normalized = ALLOWED_ROOTS.map(item => platformPath.p.resolve(item).replace(/[\\/]+$/, ''))
  assert.equal(normalized.includes(platformPath.p.resolve(dir)), true)
})

test('token-env: mm получает MMCHAT_TOKEN, ydx — YANDEX_TELEMOST_OAUTH_TOKEN, max не меняется', () => {
  const base = { command: 'C:/mcp/run.exe', args: [], env: { MMCHAT_BASE_URL: 'https://mm.example' } }
  const mm = tokenEnv.withToken('mm', base, TOKEN)
  assert.equal(mm.env.MMCHAT_TOKEN, TOKEN)
  assert.equal(mm.env.MMCHAT_BASE_URL, 'https://mm.example', 'остальной env сохранён')
  assert.equal(base.env.MMCHAT_TOKEN, undefined, 'исходная запись не мутирует')
  const ydx = tokenEnv.withToken('ydx', { command: 'C:/mcp/ydx.exe', env: { HOME: '/home/u' } }, 'synthetic-ydx')
  assert.equal(ydx.env.YANDEX_TELEMOST_OAUTH_TOKEN, 'synthetic-ydx')
  assert.equal(ydx.env.HOME, '/home/u')
  const max = { command: 'C:/mcp/max.exe', env: { MAX_MCP_CONFIG: 'C:/x.json' } }
  assert.equal(tokenEnv.withToken('max', max, TOKEN), max, 'у max токена нет')
  assert.equal(tokenEnv.withToken('mm', base, ''), base, 'без токена запись не меняется')
  assert.deepEqual({ ...tokenEnv.CONNECTOR_TOKEN_ENV }, {
    mm: 'MMCHAT_TOKEN',
    ydx: 'YANDEX_TELEMOST_OAUTH_TOKEN'
  })
})

test('реестр: секретный ключ не принимается схемой env', () => {
  assert.throws(() => validateServiceEnv('mm', { MMCHAT_TOKEN: TOKEN }), /секреты не хранятся в реестре/)
  assert.throws(() => validateServiceEnv('ydx', { YANDEX_TELEMOST_OAUTH_TOKEN: TOKEN }), /секреты не хранятся в реестре/)
})

test('установка: токен не попадает в реестр коннекторов', async t => {
  const dir = scratch(t, 'registry')
  const pkg = path.join(dir, 'astra-mattermost-dc-mcp')
  const exe = seed.expectedExecutable('mm', pkg)
  fs.mkdirSync(path.dirname(exe), { recursive: true })
  fs.writeFileSync(exe, 'stub', { mode: 0o755 })
  const registryPath = path.join(dir, 'mcp', 'connectors.json')
  const result = await install.installConnector('mm', {
    baseDir: dir,
    registryPath,
    roots: [dir],
    chatHubConfig: path.join(dir, 'ChatHub', 'config.json'),
    signature: null,
    probe: async () => ({ ok: true, tools: ['mmchat_whoami'], identity: { username: 'tester' } })
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  const raw = fs.readFileSync(registryPath, 'utf8')
  assert.equal(raw.includes(TOKEN), false, 'в реестре нет токена')
  const entry = JSON.parse(raw).connectors.mm
  assert.equal('MMCHAT_TOKEN' in entry.env, false)
  assert.equal(entry.command, exe)
  // И запись с токеном, которую main передаёт в probe, тоже не меняет файл.
  const withToken = tokenEnv.withToken('mm', entry, TOKEN)
  assert.equal(withToken.env.MMCHAT_TOKEN, TOKEN)
  assert.equal(fs.readFileSync(registryPath, 'utf8'), raw, 'реестр после подстановки не изменился')
})

/* --------------------------- коды ошибок --------------------------- */

test('token-check: 401/403 → TOKEN_REJECTED, сеть → NETWORK_UNAVAILABLE, нет коннектора → CONNECTOR_MISSING', () => {
  assert.equal(tokenCheck.classifyTokenProbe({ ok: false, code: 'TOKEN_INVALID', message: 'HTTP 401 unauthorized' }).code, 'TOKEN_REJECTED')
  assert.equal(tokenCheck.classifyTokenProbe({ ok: false, code: 'PROBE_FAILED', message: 'Mattermost rejected this token (HTTP 403)' }).code, 'TOKEN_REJECTED')
  assert.equal(tokenCheck.classifyTokenProbe({ ok: false, code: 'CONNECTOR_EXIT', message: 'getaddrinfo ENOTFOUND mm.example' }).code, 'NETWORK_UNAVAILABLE')
  assert.equal(tokenCheck.classifyTokenProbe({ ok: false, code: 'NOT_INSTALLED' }).code, 'CONNECTOR_MISSING')
  const good = tokenCheck.classifyTokenProbe({ ok: true, identity: { username: 'tester', email: 'secret@example.test' } })
  assert.equal(good.ok, true)
  assert.equal(good.user, 'tester')
  assert.equal('identity' in good, false, 'полный identity не возвращается')
})

test('UI-правила: чипы состояний и расшифровка ошибок', () => {
  const installed = { installed: true, tools: ['mmchat_whoami'] }
  assert.deepEqual(
    [ui.connectorTokenChip('tg', installed, null).text, ui.connectorTokenChip('max', installed, null).text],
    ['Встроенное чтение', 'Встроенное чтение']
  )
  assert.equal(ui.connectorTokenChip('mm', { installed: false }, null).text, 'Не установлен')
  assert.equal(ui.connectorTokenChip('mm', installed, { present: false }).text, 'Нужен токен')
  assert.equal(ui.connectorTokenChip('mm', installed, { present: true, user: 'demo-user' }).text, 'Подключён: demo-user')
  assert.equal(ui.connectorTokenChip('ydx', installed, { present: true }).text, 'Подключён')
  const broken = ui.connectorTokenChip('mm', { installed: false, code: 'REGISTRY_INVALID' }, null)
  assert.equal(broken.text, 'Ошибка: REGISTRY_INVALID')
  assert.equal(broken.level, 'err')
  assert.match(ui.connectorTokenErrorText({ code: 'PROBE_FAILED', message: 'HTTP 401' }), /Токен не принят/)
  assert.match(ui.connectorTokenErrorText({ code: 'CONNECTOR_MISSING' }), /Установить\/Обновить/)
  assert.match(ui.connectorTokenErrorText({ code: 'CONNECTOR_PACKAGE_MISSING' }), /mcp-connectors/)
  assert.match(ui.connectorTokenErrorText({ code: 'CONNECTOR_EXIT', message: 'ECONNREFUSED 127.0.0.1:443' }), /VPN|прокси/)
  assert.match(ui.connectorTokenErrorText({ code: 'SECRETS_WRITE_FAILED' }), /права/)
  // Три шага «где взять токен» и подсказка о хранении.
  assert.equal(ui.connectorTokenSteps('mm').length, 3)
  assert.equal(ui.connectorTokenSteps('ydx').length, 3)
  assert.match(ui.connectorTokenHint('mm'), /не попадает/)
  assert.match(ui.connectorTokenHint('ydx'), /отдельно от настроек/)
  assert.match(ui.connectorTokenStorageNote('file', 'SECRETS_PLAINTEXT'), /0600/)
  assert.match(ui.connectorTokenStorageNote('dpapi', ''), /DPAPI/)
})

/* ---------------------- установка из исходников ---------------------- */

test('installFromSource: venv и pip создают коннектор, реестр получает путь к нему', async t => {
  const dir = scratch(t, 'source')
  const pkg = path.join(dir, 'astra-mattermost-dc-mcp')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(path.join(pkg, 'pyproject.toml'), '[project]\nname="astra-mattermost-dc-mcp"\n', 'utf8')
  const exe = seed.expectedExecutable('mm', pkg)
  const calls = []
  const result = await install.installFromSource('mm', {
    packageDir: pkg,
    registryPath: path.join(dir, 'mcp', 'connectors.json'),
    roots: [dir],
    chatHubConfig: path.join(dir, 'ChatHub', 'config.json'),
    signature: null,
    probe: async () => ({ ok: true, tools: ['mmchat_whoami'], identity: { username: 'tester' } }),
    run: (command, args, options) => {
      calls.push([command, args, options.cwd])
      if (args[0] === '-m' && args[1] === 'venv') {
        // venv создаёт python внутри .venv: дальше приложение зовёт именно его.
        fs.mkdirSync(path.dirname(exe), { recursive: true })
        fs.writeFileSync(isWindows ? path.join(pkg, '.venv', 'Scripts', 'python.exe') : path.join(pkg, '.venv', 'bin', 'python'), 'stub', { mode: 0o755 })
        return
      }
      fs.writeFileSync(exe, 'stub', { mode: 0o755 })
    }
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(calls.length, 2, 'venv и pip: ' + JSON.stringify(calls))
  assert.deepEqual(calls[0][1], ['-m', 'venv', path.join(pkg, '.venv')])
  assert.deepEqual(calls[1][1], ['-m', 'pip', 'install', '--disable-pip-version-check', '-e', '.'])
  assert.equal(calls[1][2], pkg, 'pip запускается в каталоге пакета')
  const entry = JSON.parse(fs.readFileSync(path.join(dir, 'mcp', 'connectors.json'), 'utf8')).connectors.mm
  assert.equal(entry.command, exe)
  assert.equal(entry.mode, 'bundled')
  assert.equal('MMCHAT_TOKEN' in entry.env, false)
})

test('installFromSource: нет пакета или pip упал — понятные коды, реестр не тронут', async t => {
  const dir = scratch(t, 'source-missing')
  const missing = await install.installFromSource('mm', {
    packageDir: path.join(dir, 'нет-такого'),
    registryPath: path.join(dir, 'connectors.json'),
    roots: [dir]
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'CONNECTOR_PACKAGE_MISSING')
  assert.match(missing.message, /не найден/)

  const empty = path.join(dir, 'astra-mattermost-dc-mcp')
  fs.mkdirSync(empty, { recursive: true })
  const noProject = await install.installFromSource('mm', {
    packageDir: empty,
    registryPath: path.join(dir, 'connectors.json'),
    roots: [dir]
  })
  assert.equal(noProject.code, 'CONNECTOR_PACKAGE_MISSING')
  assert.match(noProject.message, /pyproject\.toml/)

  fs.writeFileSync(path.join(empty, 'pyproject.toml'), '[project]\nname="mm"\n', 'utf8')
  const failed = await install.installFromSource('mm', {
    packageDir: empty,
    registryPath: path.join(dir, 'connectors.json'),
    roots: [dir],
    run: () => { throw new Error('pip: command not found') }
  })
  assert.equal(failed.code, 'CONNECTOR_INSTALL_FAILED')
    assert.equal(fs.existsSync(path.join(dir, 'connectors.json')), false, 'реестр не создан при отказе')
  })

  /* ---------- E-06: secrets — границы чтения/записи и identity ---------- */

  function fsError(code) {
    const error = new Error(code)
    error.code = code
    return error
  }

  function patchFsMethods(t, overrides) {
    const originals = new Map()
    for (const [method, wrap] of Object.entries(overrides)) {
      const original = fs[method]
      originals.set(method, original)
      fs[method] = wrap(original)
    }
    let restored = false
    const restore = () => {
      if (restored) return
      restored = true
      for (const [method, original] of originals) fs[method] = original
    }
    t.after(restore)
    return restore
  }

  function withElectronLoad(t, fn) {
    const Module = require('node:module')
    const original = Module._load
    Module._load = function (request, ...args) {
      if (request === 'electron') throw new Error('electron недоступен')
      return original.call(this, request, ...args)
    }
    try {
      return fn()
    } finally {
      Module._load = original
    }
  }

  function secretTempFiles(dir) {
    return fs.readdirSync(dir).filter(name => name.startsWith('.secrets-') && name.endsWith('.tmp'))
  }

  test('secrets: electronSafeStorage без electron и protectionInfo при ошибке/отсутствии DPAPI', t => {
    const info = withElectronLoad(t, () => secrets.protectionInfo())
    assert.deepEqual(info, { mode: 'file', warning: 'SECRETS_PLAINTEXT' })
    assert.deepEqual(
      secrets.protectionInfo({ safeStorage: { isEncryptionAvailable: () => { throw new Error('DPAPI недоступен') } } }),
      { mode: 'file', warning: 'SECRETS_PLAINTEXT' }
    )
    assert.deepEqual(
      secrets.protectionInfo({ safeStorage: { isEncryptionAvailable: () => false } }),
      { mode: 'file', warning: 'SECRETS_PLAINTEXT' }
    )
    assert.deepEqual(
      secrets.protectionInfo({ safeStorage: { isEncryptionAvailable: () => true } }),
      { mode: 'dpapi', warning: '' }
    )
  })

  test('secrets: readRaw отклоняет пустой путь, не-объект JSON и ошибку чтения; ENOTDIR — пустое хранилище', t => {
    const dir = scratch(t, 'read-raw')
    for (const value of ['', '   ', null, undefined]) {
      assert.throws(() => secrets.readRaw(value), error => error.code === 'SECRETS_PATH_MISSING')
    }
    const file = path.join(dir, 'secrets.json')
    for (const raw of ['null', '[]', '"строка"', '42']) {
      fs.writeFileSync(file, raw, 'utf8')
      assert.throws(() => secrets.readRaw(file), error => error.code === 'SECRETS_INVALID', raw)
    }
    fs.writeFileSync(file, JSON.stringify({ protection: 'dpapi', secrets: [], identity: [] }), 'utf8')
    assert.deepEqual(secrets.readRaw(file), { version: 1, protection: 'dpapi', secrets: {}, identity: {} })

    const parentFile = path.join(dir, 'не-каталог')
    fs.writeFileSync(parentFile, 'x', 'utf8')
    assert.deepEqual(secrets.readRaw(path.join(parentFile, 'secrets.json')), {
      version: 1,
      protection: 'file',
      secrets: {},
      identity: {}
    })

    const restore = patchFsMethods(t, { readFileSync: () => () => { throw fsError('EACCES') } })
    assert.throws(() => secrets.readRaw(file), error => error.code === 'SECRETS_READ_FAILED')
    restore()
  })

  test('secrets: writeRaw переживает ENOSYS/EINVAL fsync и чистит tmp при ошибках', t => {
    const dir = scratch(t, 'write-raw')
    const file = path.join(dir, 'secrets.json')
    for (const code of ['ENOSYS', 'EINVAL']) {
      const restore = patchFsMethods(t, { fsyncSync: () => () => { throw fsError(code) } })
      const written = secrets.writeRaw(file, { version: 1, secrets: {}, identity: {} })
      assert.equal(typeof written.mode, 'number')
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1)
      restore()
    }

    let restore = patchFsMethods(t, { fsyncSync: () => () => { throw fsError('EIO') } })
    assert.throws(
      () => secrets.writeRaw(file, { version: 1, secrets: {}, identity: {} }),
      error => error.code === 'SECRETS_WRITE_FAILED'
    )
    assert.deepEqual(secretTempFiles(dir), [], 'временный файл удалён после ошибки fsync')
    restore()

    restore = patchFsMethods(t, {
      openSync: original => function (target, flags, ...args) {
        if (String(target).includes('.secrets-')) throw fsError('EACCES')
        return original.call(fs, target, flags, ...args)
      }
    })
    assert.throws(
      () => secrets.writeRaw(file, { version: 1, secrets: {}, identity: {} }),
      error => error.code === 'SECRETS_WRITE_FAILED'
    )
    assert.deepEqual(secretTempFiles(dir), [])
    restore()

    const parentFile = path.join(dir, 'не-каталог')
    fs.writeFileSync(parentFile, 'x', 'utf8')
    assert.throws(
      () => secrets.writeRaw(path.join(parentFile, 'sub', 'secrets.json'), { version: 1 }),
      error => error.code === 'SECRETS_WRITE_FAILED'
    )
  })

  test('secrets: tokenFor/tokenStatus безопасно обрабатывают повреждённое хранилище и decodeSecret', t => {
    const dir = scratch(t, 'decode')
    const file = path.join(dir, 'secrets.json')
    fs.writeFileSync(file, '{не json', 'utf8')
    assert.equal(secrets.tokenFor(file, 'mm', { safeStorage: null }), '')
    const broken = secrets.tokenStatus(file, 'mm', { safeStorage: null })
    assert.equal(broken.readable, false)
    assert.equal(broken.present, false)
    assert.equal(broken.user, '')
    assert.equal(broken.protection, 'file')
    assert.equal(secrets.tokenFor(file, 'unknown', { safeStorage: null }), '')

    // Пустое значение, зашифрованная запись без расшифровщика и чужой ключ.
    fs.writeFileSync(file, JSON.stringify({
      protection: 'file',
      secrets: {
        mm: { value: '', enc: false },
        ydx: { value: 'ciphertext', enc: true }
      },
      identity: {}
    }), 'utf8')
    assert.equal(secrets.tokenFor(file, 'mm', { safeStorage: null }), '')
    assert.equal(secrets.tokenFor(file, 'ydx', { safeStorage: null }), '')
    assert.equal(secrets.tokenFor(file, 'ydx', { safeStorage: { decryptString: () => { throw new Error('чужой ключ') } } }), '')

    // Статус: plaintext при DPAPI остаётся file, но предупреждение не дублируется.
    fs.writeFileSync(file, JSON.stringify({
      protection: 'file',
      secrets: { mm: { value: 'plain-token', enc: false, updatedAt: '2026-12-26T00:00:00.000Z' } },
      identity: { mm: { user: 'tester' } }
    }), 'utf8')
    const plain = secrets.tokenStatus(file, 'mm', { safeStorage: fakeSafeStorage() })
    assert.equal(plain.present, true)
    assert.equal(plain.protection, 'dpapi')
    assert.equal(plain.warning, '')
    assert.equal(plain.user, 'tester')
    assert.equal(plain.updatedAt, '2026-12-26T00:00:00.000Z')
    const fileMode = secrets.tokenStatus(file, 'mm', { safeStorage: null })
    assert.equal(fileMode.protection, 'file')
    assert.equal(fileMode.warning, 'SECRETS_PLAINTEXT')
  })

  test('secrets: saveToken при ошибке шифрования и записи не создаёт файл', t => {
    const dir = scratch(t, 'save-errors')
    const file = path.join(dir, 'secrets.json')
    const encryptFails = {
      isEncryptionAvailable: () => true,
      encryptString: () => { throw new Error('DPAPI сбой') },
      decryptString: () => ''
    }
    assert.deepEqual(
      secrets.saveToken(file, 'mm', TOKEN, { safeStorage: encryptFails }),
      { ok: false, code: 'SECRETS_ENCRYPT_FAILED' }
    )
    assert.equal(fs.existsSync(file), false)

    const restore = patchFsMethods(t, { mkdirSync: () => () => { throw fsError('EACCES') } })
    assert.deepEqual(
      secrets.saveToken(file, 'mm', TOKEN, { safeStorage: null }),
      { ok: false, code: 'SECRETS_WRITE_FAILED' }
    )
    restore()
    assert.equal(fs.existsSync(file), false)
    assert.equal(secrets.normalizeToken(42).code, 'TOKEN_EMPTY')
  })

  test('secrets: identityUser нормализует строку/объект и saveIdentity/clearToken ведут lifecycle', t => {
    assert.equal(secrets.identityUser('  User\nName  '), 'User Name')
    assert.equal(secrets.identityUser('x'.repeat(200)).length, 120)
    assert.equal(secrets.identityUser({ username: 'user' }), 'user')
    assert.equal(secrets.identityUser({ login: 'login' }), 'login')
    assert.equal(secrets.identityUser({ display_name: 'Display Name' }), 'Display Name')
    assert.equal(secrets.identityUser({ displayName: 'Display Two' }), 'Display Two')
    assert.equal(secrets.identityUser({ name: 'Name' }), 'Name')
    assert.equal(secrets.identityUser({ username: 42, login: 'fallback' }), 'fallback')
    assert.equal(secrets.identityUser(null), '')
    assert.equal(secrets.identityUser({}), '')

    const dir = scratch(t, 'identity')
    const file = path.join(dir, 'secrets.json')
    assert.deepEqual(secrets.saveIdentity(file, 'tg', 'user'), { ok: false, code: 'INVALID_SERVICE' })
    assert.deepEqual(secrets.saveIdentity(file, 'mm', { username: '  tester\n' }), { ok: true, user: 'tester' })
    let status = secrets.tokenStatus(file, 'mm', { safeStorage: null })
    assert.equal(status.user, 'tester')
    assert.equal(status.present, false)

    assert.equal(secrets.saveToken(file, 'mm', TOKEN, { safeStorage: null }).ok, true)
    status = secrets.tokenStatus(file, 'mm', { safeStorage: null })
    assert.equal(status.user, 'tester', 'saveToken сохраняет identity')
    assert.equal(status.present, true)

    assert.deepEqual(secrets.saveIdentity(file, 'ydx', 'ydx-user'), { ok: true, user: 'ydx-user' })
    assert.deepEqual(secrets.clearToken(file, 'mm'), { ok: true, removed: true })
    status = secrets.tokenStatus(file, 'mm', { safeStorage: null })
    assert.equal(status.user, '', 'clearToken удаляет identity вместе с токеном')
    assert.equal(secrets.tokenStatus(file, 'ydx', { safeStorage: null }).user, 'ydx-user')

    fs.writeFileSync(file, '{не json', 'utf8')
    assert.deepEqual(secrets.saveIdentity(file, 'mm', 'user'), { ok: false, code: 'SECRETS_INVALID' })
    assert.deepEqual(secrets.clearToken(file, 'mm'), { ok: false, code: 'SECRETS_INVALID' })
  })

  test('secrets: saveIdentity/clearToken при ошибке записи возвращают SECRETS_WRITE_FAILED', t => {
    const dir = scratch(t, 'identity-write-fail')
    const file = path.join(dir, 'secrets.json')
    assert.equal(secrets.saveToken(file, 'mm', TOKEN, { safeStorage: null }).ok, true)
    const restore = patchFsMethods(t, { mkdirSync: () => () => { throw fsError('EACCES') } })
    assert.deepEqual(secrets.saveIdentity(file, 'mm', 'user'), { ok: false, code: 'SECRETS_WRITE_FAILED' })
    assert.deepEqual(secrets.clearToken(file, 'mm'), { ok: false, code: 'SECRETS_WRITE_FAILED' })
    restore()
    assert.equal(secrets.tokenFor(file, 'mm', { safeStorage: null }), TOKEN, 'токен не потерян при сбое записи')
      })

    /* ---------- E-08: install/seed — профиль, rollback, token-gate ---------- */

    function makeMmPackage(dir) {
      const pkg = path.join(dir, 'astra-mattermost-dc-mcp')
      const exe = seed.expectedExecutable('mm', pkg)
      fs.mkdirSync(path.dirname(exe), { recursive: true })
      fs.writeFileSync(exe, 'mm-stub', { mode: 0o755 })
      return { pkg, exe }
    }

    function makeMaxPackage(dir) {
      const pkg = path.join(dir, 'max-mcp-b22-runtime')
      const exe = seed.expectedExecutable('max', pkg)
      fs.mkdirSync(path.dirname(exe), { recursive: true })
      fs.writeFileSync(exe, 'max-stub', { mode: 0o755 })
      fs.writeFileSync(path.join(dir, 'max-mcp.config.json'), JSON.stringify({
        cdp_url: 'http://127.0.0.1:9222',
        allowed_chat_id: 'synthetic'
      }), 'utf8')
      return { pkg, exe }
    }

    function installOptions(dir, extra = {}) {
      return {
        baseDir: dir,
        registryPath: path.join(dir, 'mcp', 'connectors.json'),
        roots: [dir],
        chatHubConfig: path.join(dir, 'ChatHub', 'config.json'),
        signature: null,
        probe: async () => ({ ok: true, tools: ['mmchat_whoami'] }),
        ...extra
      }
    }

    async function withChildProcess(t, fake, fn) {
      const Module = require('node:module')
      const original = Module._load
      Module._load = function (request, ...args) {
        if (request === 'node:child_process') return fake
        return original.call(this, request, ...args)
      }
      try {
        return await fn()
      } finally {
        Module._load = original
      }
    }

    test('seed: sourcePackageDir/envFor/home/roaming/executableIn покрывают платформенные ветки', t => {
      const mmSource = seed.sourcePackageDir('mm')
      assert.equal(typeof mmSource, 'string')
      assert.ok(mmSource.endsWith('astra-mattermost-dc-mcp'))
      assert.equal(seed.sourcePackageDir('unknown'), null)
      assert.deepEqual(seed.envFor('unknown', 'C:/x', null), {})

      const saved = {
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        HOME: process.env.HOME
      }
      try {
        delete process.env.USERPROFILE
        delete process.env.APPDATA
        delete process.env.XDG_CONFIG_HOME
        const env = seed.envFor('ydx', 'C:/x', null)
        assert.equal(typeof env.USERPROFILE, 'string')
        assert.equal(typeof env.APPDATA, 'string')
        assert.equal(typeof env.HOME, 'string')
        const mmEnv = seed.envFor('mm', 'C:/x', null)
        assert.equal(mmEnv.MMCHAT_READ_ONLY, 'true')
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }

      const dir = scratch(t, 'seed-exe')
      const { pkg, exe } = makeMmPackage(dir)
      assert.equal(seed.executableIn('mm', pkg), exe)
      assert.equal(seed.executableIn('unknown', pkg), null)
      assert.equal(seed.expectedExecutable('mm', ''), null)
      const restore = patchFsMethods(t, {
        statSync: original => function (target, ...args) {
          if (String(target) === exe) throw fsError('EIO')
          return original.call(fs, target, ...args)
        }
      })
      assert.equal(seed.executableIn('mm', pkg), null)
      restore()
    })

    test('seed: prepareMaxProfile ошибки входа/JSON/каталога и fsync', t => {
      const dir = scratch(t, 'seed-profile')
      assert.throws(
        () => seed.prepareMaxProfile({}),
        error => error.code === 'REGISTRY_INVALID'
      )
      assert.throws(
        () => seed.prepareMaxProfile({ baseDir: dir }),
        error => error.code === 'REGISTRY_INVALID'
      )
      fs.writeFileSync(path.join(dir, 'max-mcp.config.json'), '{не json', 'utf8')
      assert.throws(
        () => seed.prepareMaxProfile({ baseDir: dir, chatHubConfig: path.join(dir, 'config.json') }),
        error => error.code === 'REGISTRY_INVALID'
      )
      fs.writeFileSync(path.join(dir, 'max-mcp.config.json'), '[]', 'utf8')
      assert.throws(
        () => seed.prepareMaxProfile({ baseDir: dir, chatHubConfig: path.join(dir, 'config.json') }),
        error => error.code === 'REGISTRY_INVALID'
      )
      fs.writeFileSync(path.join(dir, 'max-mcp.config.json'), JSON.stringify({ ok: true }), 'utf8')
      assert.throws(
        () => seed.prepareMaxProfile({ baseDir: dir }),
        error => error.code === 'REGISTRY_INVALID'
      )

      const registryPath = path.join(dir, 'state', 'connectors.json')
      let restore = patchFsMethods(t, { fsyncSync: () => () => { throw fsError('ENOSYS') } })
      const profile = seed.prepareMaxProfile({ baseDir: dir, chatHubConfig: path.join(dir, 'config.json'), registryPath })
      assert.equal(fs.existsSync(profile.tempPath), true)
            assert.equal(profile.finalPath, path.join(dir, 'state', 'max-mcp.config.json'))
            restore()
            fs.rmSync(profile.tempPath, { force: true })

            restore = patchFsMethods(t, { fsyncSync: () => () => { throw fsError('EIO') } })
      assert.throws(
        () => seed.prepareMaxProfile({ baseDir: dir, chatHubConfig: path.join(dir, 'config.json'), registryPath }),
        error => error.code === 'REGISTRY_WRITE_FAILED'
      )
      assert.deepEqual(
        fs.readdirSync(path.join(dir, 'state')).filter(name => name.startsWith('max-mcp.config.tmp-')),
        [],
        'временный профиль удалён после ошибки fsync'
      )
      restore()

      restore = patchFsMethods(t, { mkdirSync: () => () => { throw fsError('EACCES') } })
      assert.throws(
        () => seed.prepareMaxProfile({ baseDir: dir, chatHubConfig: path.join(dir, 'config.json'), registryPath }),
        error => error.code === 'REGISTRY_WRITE_FAILED'
      )
      restore()
      fs.rmSync(profile.tempPath, { force: true })
    })

    test('installConnector: невалидная запись и сбой доверия не пишут реестр', async t => {
      const dir = scratch(t, 'install-invalid')
      makeMmPackage(dir)
      const otherRoot = path.join(dir, 'empty-root')
      fs.mkdirSync(otherRoot, { recursive: true })
      const invalid = await install.installConnector('mm', installOptions(dir, { roots: [otherRoot] }))
      assert.equal(invalid.ok, false)
      assert.equal(invalid.code, 'REGISTRY_UNSAFE_COMMAND')
      assert.equal(fs.existsSync(path.join(dir, 'mcp', 'connectors.json')), false)

      const trustDir = scratch(t, 'install-trust')
      const { exe } = makeMmPackage(trustDir)
      const trust = await install.installConnector('mm', installOptions(trustDir, {
        signature: async command => {
          assert.equal(command, exe)
          fs.rmSync(exe, { force: true })
          return null
        }
      }))
      assert.equal(trust.ok, false)
      assert.equal(trust.code, 'CONNECTOR_TRUST_UNVERIFIABLE')
      assert.equal(fs.existsSync(path.join(trustDir, 'mcp', 'connectors.json')), false)
    })

    test('installConnector: сбои записи реестра дают REGISTRY_WRITE_FAILED и чистят tmp', async t => {
      for (const mode of ['mkdir', 'fsync', 'write']) {
        const dir = scratch(t, 'install-registry-' + mode)
        makeMmPackage(dir)
        const registryDir = path.join(dir, 'mcp')
        const restore = patchFsMethods(t, mode === 'mkdir'
          ? {
              mkdirSync: original => function (target, ...args) {
                if (path.resolve(target) === path.resolve(registryDir)) throw fsError('EACCES')
                return original.call(fs, target, ...args)
              }
            }
          : mode === 'fsync'
            ? { fsyncSync: () => () => { throw fsError('EIO') } }
            : {
                writeFileSync: original => function (target, ...args) {
                                  if (typeof target === 'number') throw fsError('EIO')
                                  return original.call(fs, target, ...args)
                                }
              })
        const result = await install.installConnector('mm', installOptions(dir))
        assert.equal(result.ok, false, mode)
        assert.equal(result.code, 'REGISTRY_WRITE_FAILED', mode)
        assert.equal(fs.existsSync(path.join(registryDir, 'connectors.json')), false, mode)
        if (fs.existsSync(registryDir)) {
          assert.deepEqual(
            fs.readdirSync(registryDir).filter(name => name.startsWith('.connectors-')),
            [],
            mode + ': временный файл реестра удалён'
          )
        }
        restore()
      }
    })

    test('installConnector MAX: сбой commit профиля удаляет temp и не пишет реестр', async t => {
      const dir = scratch(t, 'install-max-commit')
      makeMaxPackage(dir)
      const registryPath = path.join(dir, 'state', 'connectors.json')
      const finalPath = path.join(dir, 'state', 'max-mcp.config.json')
      const restore = patchFsMethods(t, {
        renameSync: original => function (from, to) {
          if (path.resolve(to) === path.resolve(finalPath)) throw fsError('EIO')
          return original.call(fs, from, to)
        }
      })
      const result = await install.installConnector('max', installOptions(dir, { registryPath }))
      assert.deepEqual(
        { ok: result.ok, code: result.code },
        { ok: false, code: 'REGISTRY_WRITE_FAILED' }
      )
      assert.equal(fs.existsSync(finalPath), false)
      assert.equal(fs.existsSync(registryPath), false)
      assert.deepEqual(
        fs.readdirSync(path.dirname(registryPath)).filter(name => name.startsWith('max-mcp.config.tmp-')),
        [],
        'discardProfile удалил временный профиль'
      )
      restore()
    })

    test('connectExisting: сбой доверия, probe и commit профиля обрабатываются явно', async t => {
      const trustDir = scratch(t, 'connect-trust')
      const { exe } = makeMmPackage(trustDir)
      const trust = await install.connectExisting('mm', installOptions(trustDir, {
        exePath: exe,
        signature: async () => {
          fs.rmSync(exe, { force: true })
          return null
        }
      }))
      assert.equal(trust.ok, false)
      assert.equal(trust.code, 'CONNECTOR_TRUST_UNVERIFIABLE')

      const probeDir = scratch(t, 'connect-probe')
      const probePkg = makeMmPackage(probeDir)
      await assert.rejects(
        install.connectExisting('mm', installOptions(probeDir, {
          exePath: probePkg.exe,
          probe: async () => { throw new Error('probe boom') }
        })),
        /probe boom/
      )

      const commitDir = scratch(t, 'connect-commit')
      const max = makeMaxPackage(commitDir)
      const registryPath = path.join(commitDir, 'state', 'connectors.json')
      const finalPath = path.join(commitDir, 'state', 'max-mcp.config.json')
      const restore = patchFsMethods(t, {
        renameSync: original => function (from, to) {
          if (path.resolve(to) === path.resolve(finalPath)) throw fsError('EIO')
          return original.call(fs, from, to)
        }
      })
      const committed = await install.connectExisting('max', installOptions(commitDir, {
        exePath: max.exe,
        registryPath
      }))
      assert.deepEqual(
        { ok: committed.ok, code: committed.code },
        { ok: false, code: 'REGISTRY_WRITE_FAILED' }
      )
      assert.equal(fs.existsSync(registryPath), false)
      assert.deepEqual(
        fs.readdirSync(path.dirname(registryPath)).filter(name => name.startsWith('max-mcp.config.tmp-')),
        []
      )
      restore()
    })

    test('installFromSource: defaultRunner вызывает venv/pip без shell', async t => {
      const dir = scratch(t, 'source-runner')
      const pkg = path.join(dir, 'astra-mattermost-dc-mcp')
      fs.mkdirSync(pkg, { recursive: true })
      fs.writeFileSync(path.join(pkg, 'pyproject.toml'), '[project]\nname="mm"\n', 'utf8')
      const exe = seed.expectedExecutable('mm', pkg)
      const python = isWindows
        ? path.join(pkg, '.venv', 'Scripts', 'python.exe')
        : path.join(pkg, '.venv', 'bin', 'python')
      const calls = []
      const fake = {
        execFileSync(command, args, options) {
          calls.push({ command, args, options })
          if (args[1] === 'venv') {
            fs.mkdirSync(path.dirname(python), { recursive: true })
            fs.writeFileSync(python, 'python', { mode: 0o755 })
          } else {
            fs.mkdirSync(path.dirname(exe), { recursive: true })
            fs.writeFileSync(exe, 'exe', { mode: 0o755 })
          }
        }
      }
      const result = await withChildProcess(t, fake, () => install.installFromSource('mm', installOptions(dir, {
        packageDir: pkg,
        registryPath: path.join(dir, 'state', 'connectors.json')
      })))
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(calls.length, 2)
      assert.deepEqual(calls[0].args, ['-m', 'venv', path.join(pkg, '.venv')])
      assert.deepEqual(calls[1].args, ['-m', 'pip', 'install', '--disable-pip-version-check', '-e', '.'])
      for (const call of calls) {
        assert.equal(call.options.stdio, 'pipe')
        assert.equal(call.options.windowsHide, true)
        assert.equal(call.options.timeout, 300000)
      }
    })

    test('installFromSource: нет exe после установки, невалидный roots и сбой доверия', async t => {
      const missingDir = scratch(t, 'source-no-exe')
      const missingPkg = path.join(missingDir, 'astra-mattermost-dc-mcp')
      fs.mkdirSync(missingPkg, { recursive: true })
      fs.writeFileSync(path.join(missingPkg, 'pyproject.toml'), '[project]\nname="mm"\n', 'utf8')
      const missing = await install.installFromSource('mm', installOptions(missingDir, {
        packageDir: missingPkg,
        run: () => {}
      }))
      assert.equal(missing.ok, false)
      assert.equal(missing.code, 'CONNECTOR_NOT_FOUND')
      assert.match(missing.message, /исполняемый файл/)

      const rootsDir = scratch(t, 'source-roots')
      const rootsPkg = path.join(rootsDir, 'astra-mattermost-dc-mcp')
      fs.mkdirSync(rootsPkg, { recursive: true })
      fs.writeFileSync(path.join(rootsPkg, 'pyproject.toml'), '[project]\nname="mm"\n', 'utf8')
      const rootsExe = seed.expectedExecutable('mm', rootsPkg)
      const otherRoot = path.join(rootsDir, 'empty-root')
      fs.mkdirSync(otherRoot, { recursive: true })
      const invalid = await install.installFromSource('mm', installOptions(rootsDir, {
        packageDir: rootsPkg,
        roots: [otherRoot],
        run: (command, args) => {
          if (args[1] === 'venv') {
            const python = isWindows
              ? path.join(rootsPkg, '.venv', 'Scripts', 'python.exe')
              : path.join(rootsPkg, '.venv', 'bin', 'python')
            fs.mkdirSync(path.dirname(python), { recursive: true })
            fs.writeFileSync(python, 'python', { mode: 0o755 })
          } else {
            fs.mkdirSync(path.dirname(rootsExe), { recursive: true })
            fs.writeFileSync(rootsExe, 'exe', { mode: 0o755 })
          }
        }
      }))
      assert.equal(invalid.ok, false)
      assert.equal(invalid.code, 'REGISTRY_UNSAFE_COMMAND')

      const trustDir = scratch(t, 'source-trust')
      const trustPkg = path.join(trustDir, 'astra-mattermost-dc-mcp')
      fs.mkdirSync(trustPkg, { recursive: true })
      fs.writeFileSync(path.join(trustPkg, 'pyproject.toml'), '[project]\nname="mm"\n', 'utf8')
      const trustExe = seed.expectedExecutable('mm', trustPkg)
      const trust = await install.installFromSource('mm', installOptions(trustDir, {
        packageDir: trustPkg,
        signature: async () => {
          fs.rmSync(trustExe, { force: true })
          return null
        },
        run: (command, args) => {
          if (args[1] === 'venv') {
            const python = isWindows
              ? path.join(trustPkg, '.venv', 'Scripts', 'python.exe')
              : path.join(trustPkg, '.venv', 'bin', 'python')
            fs.mkdirSync(path.dirname(python), { recursive: true })
            fs.writeFileSync(python, 'python', { mode: 0o755 })
          } else {
            fs.mkdirSync(path.dirname(trustExe), { recursive: true })
            fs.writeFileSync(trustExe, 'exe', { mode: 0o755 })
          }
        }
      }))
      assert.equal(trust.ok, false)
      assert.equal(trust.code, 'CONNECTOR_TRUST_UNVERIFIABLE')
    })

    function sourceRun(pkg, service) {
      const exe = seed.expectedExecutable(service, pkg)
      return (command, args) => {
        if (args[1] === 'venv') {
          const python = isWindows
            ? path.join(pkg, '.venv', 'Scripts', 'python.exe')
            : path.join(pkg, '.venv', 'bin', 'python')
          fs.mkdirSync(path.dirname(python), { recursive: true })
          fs.writeFileSync(python, 'python', { mode: 0o755 })
        } else {
          fs.mkdirSync(path.dirname(exe), { recursive: true })
          fs.writeFileSync(exe, 'exe', { mode: 0o755 })
        }
      }
    }

    function makeSourcePackage(dir, service, pkgName) {
      const pkg = path.join(dir, pkgName)
      fs.mkdirSync(pkg, { recursive: true })
      fs.writeFileSync(path.join(pkg, 'pyproject.toml'), '[project]\nname="synthetic"\n', 'utf8')
      return pkg
    }

    test('installFromSource: probe throw, не-token отказ и token-gate', async t => {
      const throwDir = scratch(t, 'source-probe-throw')
      const throwPkg = makeSourcePackage(throwDir, 'mm', 'astra-mattermost-dc-mcp')
      await assert.rejects(
        install.installFromSource('mm', installOptions(throwDir, {
          packageDir: throwPkg,
          run: sourceRun(throwPkg, 'mm'),
          probe: async () => { throw new Error('source probe boom') }
        })),
        /source probe boom/
      )

      const failDir = scratch(t, 'source-probe-fail')
      const failPkg = makeSourcePackage(failDir, 'mm', 'astra-mattermost-dc-mcp')
      const failed = await install.installFromSource('mm', installOptions(failDir, {
        packageDir: failPkg,
        run: sourceRun(failPkg, 'mm'),
        probe: async () => ({ ok: false, code: 'TOOLS_MISMATCH', tools: ['mmchat_whoami'] })
      }))
      assert.deepEqual(failed, { ok: false, code: 'TOOLS_MISMATCH', tools: ['mmchat_whoami'] })
      assert.equal(fs.existsSync(path.join(failDir, 'mcp', 'connectors.json')), false)

      const gateDir = scratch(t, 'source-token-gate')
      const gatePkg = makeSourcePackage(gateDir, 'mm', 'astra-mattermost-dc-mcp')
      const registryPath = path.join(gateDir, 'mcp', 'connectors.json')
      const gated = await install.installFromSource('mm', installOptions(gateDir, {
        packageDir: gatePkg,
        registryPath,
        run: sourceRun(gatePkg, 'mm'),
        probe: async () => ({ ok: false, code: 'TOKEN_INVALID', message: 'HTTP 401 unauthorized' })
      }))
      assert.equal(gated.ok, true, JSON.stringify(gated))
      assert.equal(gated.warning, 'TOKEN_REQUIRED')
      assert.equal(fs.existsSync(registryPath), true)
    })

    test('installFromSource MAX: сбой commit профиля удаляет temp и реестр не пишет', async t => {
      const dir = scratch(t, 'source-max-commit')
      const pkg = makeSourcePackage(dir, 'max', 'max-mcp-b22-runtime')
      fs.writeFileSync(path.join(dir, 'max-mcp.config.json'), JSON.stringify({ ok: true }), 'utf8')
      const registryPath = path.join(dir, 'state', 'connectors.json')
      const finalPath = path.join(dir, 'state', 'max-mcp.config.json')
      const restore = patchFsMethods(t, {
        renameSync: original => function (from, to) {
          if (path.resolve(to) === path.resolve(finalPath)) throw fsError('EIO')
          return original.call(fs, from, to)
        }
      })
      const result = await install.installFromSource('max', installOptions(dir, {
        packageDir: pkg,
        registryPath,
        run: sourceRun(pkg, 'max')
      }))
      assert.deepEqual(
        { ok: result.ok, code: result.code },
        { ok: false, code: 'REGISTRY_WRITE_FAILED' }
      )
      assert.equal(fs.existsSync(finalPath), false)
      assert.equal(fs.existsSync(registryPath), false)
      assert.deepEqual(
        fs.readdirSync(path.dirname(registryPath)).filter(name => name.startsWith('max-mcp.config.tmp-')),
        []
      )
      restore()
    })

    test('migrateLegacyConnectorTrust: подтверждение, битый/пустой реестр и ошибка probe', async t => {
      const dir = scratch(t, 'migrate')
      const registryPath = path.join(dir, 'state', 'connectors.json')
      const refused = await install.migrateLegacyConnectorTrust('mm', { registryPath, roots: [dir] })
      assert.equal(refused.ok, false)
      assert.equal(refused.code, 'CONNECTOR_TRUST_MIGRATION_REQUIRED')

      const missing = await install.migrateLegacyConnectorTrust('mm', { registryPath, roots: [dir], confirm: true })
      assert.deepEqual(
        { ok: missing.ok, code: missing.code },
        { ok: false, code: 'NOT_INSTALLED' }
      )

      fs.mkdirSync(path.dirname(registryPath), { recursive: true })
      fs.writeFileSync(registryPath, '{не json', 'utf8')
      const broken = await install.migrateLegacyConnectorTrust('mm', { registryPath, roots: [dir], confirm: true })
      assert.equal(broken.ok, false)
      assert.equal(broken.code, 'REGISTRY_INVALID')

      const baseDir = path.join(dir, 'mcp')
      const pkg = path.join(baseDir, 'astra-mattermost-dc-mcp')
      const exe = seed.expectedExecutable('mm', pkg)
      fs.mkdirSync(path.dirname(exe), { recursive: true })
      fs.writeFileSync(exe, 'legacy-exe', { mode: 0o755 })
      const entry = {
        mode: 'existing',
        command: exe,
        args: [],
        env: {
          MMCHAT_BASE_URL: 'https://mattermost.example.com',
          MMCHAT_READ_ONLY: 'true',
          MMCHAT_FAVORITES_FILE: path.join(baseDir, 'config.json')
        },
        tools: ['mmchat_whoami']
      }
      fs.writeFileSync(registryPath, JSON.stringify({ version: 1, connectors: { mm: entry } }), 'utf8')
      const probeFailed = await install.migrateLegacyConnectorTrust('mm', {
        registryPath,
        roots: [baseDir],
        confirm: true,
        probe: async () => { throw new Error('migrate probe boom') }
      })
      assert.equal(probeFailed.ok, false)
      assert.equal(probeFailed.code, 'PROBE_FAILED')
      assert.match(probeFailed.message, /migrate probe boom/)
    })
