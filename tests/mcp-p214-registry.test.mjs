// P2-14: выгрузка из открытых представлений не должна зависеть от внешнего
// реестра. Проверяем три границы: полностью подготовленный пакет TG/MAX не
// читает реестр; нужному коннектору без настройки достаётся понятный код
// CONNECTOR_MISSING, а не ошибка чтения источника; чужие записи реестра не
// валидируются и не читаются.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scratchRoot = process.env.TMPDIR || os.tmpdir()
const bridgeMain = require(path.join(root, 'mcp-export', 'bridge', 'main.js'))
const registryModule = require(path.join(root, 'mcp-export', 'bridge', 'registry.js'))
const trustModule = require(path.join(root, 'mcp-export', 'bridge', 'trust.js'))
const adaptersModule = require(path.join(root, 'mcp-export', 'adapters'))

const CUTOFF_MS = Date.parse('2026-11-23T12:00:00+07:00')
const NOW = new Date('2026-11-23T12:00:00+07:00')

function tempDir(t, prefix = 'p214-registry-') {
  const dir = fs.mkdtempSync(path.join(scratchRoot, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
  return file
}

function fakeStdout() {
  const chunks = []
  return { chunks, stream: { write: chunk => { chunks.push(String(chunk)); return true } } }
}

function prefetchedChat(service, pinId, chatId, title) {
  return {
    pinId,
    service,
    chatId,
    title,
    url: service === 'tg' ? 'https://web.telegram.org/k/#' + chatId : 'https://web.max.ru/' + chatId,
    projects: ['14544'],
    prefetched: {
      messages: [{
        service,
        chatId,
        messageId: service + ':' + pinId,
        timestamp: '2026-11-22T10:00:00+07:00',
        author: 'Иван',
        text: 'сообщение ' + service,
        links: []
      }],
      coverage: 'full',
      status: 'ok',
      code: null
    }
  }
}

function manifestV2(exportDir, chats) {
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'p214-run',
    exportedAt: '2026-11-23T12:00:00+07:00',
    exportDir,
    chatMessageLimit: 200,
    chats
  }
}

function mmChat() {
  return {
    pinId: 'mm-1',
    service: 'mm',
    chatId: 'team/general',
    title: 'Общий канал',
    url: 'mattermost://team/general',
    projects: ['14544']
  }
}

function legacyManifest(exportDir, chats) {
  return { exportDir, depthDays: 7, chats }
}

function fakeClient(calls) {
  return {
    async request(method, params) {
      const name = params && params.name
      calls.push(name)
      if (name === 'mmchat_whoami') return { structuredContent: { timezone: 'UTC' } }
      return {
        structuredContent: {
          posts: [{ post_id: 'post-1', author: 'tester', time: '2026-11-22T10:00:00Z', text: 'привет' }],
          count: 1,
          coverage: 'full',
          reason: null,
          threads: []
        }
      }
    },
    async close() {},
    redact: text => String(text === undefined || text === null ? '' : text)
  }
}

test('P2-14: полностью подготовленный пакет TG/MAX не читает отсутствующий реестр', async t => {
  const dir = tempDir(t)
  const out = tempDir(t, 'p214-out-')
  const manifestPath = writeJson(path.join(dir, 'manifest.json'), manifestV2(out, [
    prefetchedChat('tg', 'tg-1', '@test', 'Тестовый Telegram'),
    prefetchedChat('max', 'max-1', '777', 'Тестовый MAX')
  ]))
  const registryPath = path.join(dir, 'нет-реестра.json')
  const stdout = fakeStdout()
  const realRead = fs.readFileSync
  let registryReads = 0
  fs.readFileSync = function (target, ...rest) {
    if (target === registryPath) registryReads += 1
    return realRead.call(fs, target, ...rest)
  }
  let report
  try {
    report = await bridgeMain.main([
      '--manifest', manifestPath,
      '--out', out,
      '--registry', registryPath
    ], { stdout: stdout.stream, adapters: {}, log: () => {}, now: NOW })
  } finally {
    fs.readFileSync = realRead
  }

  assert.equal(fs.existsSync(registryPath), false, 'файла реестра нет')
  assert.equal(registryReads, 0, 'полностью подготовленный пакет не должен читать реестр')
  assert.equal(report.ok, true, JSON.stringify(report.errors))
  assert.equal(report.files.length, 2)
  assert.deepEqual(report.chats.map(chat => chat.status), ['ok', 'ok'])
})

test('P2-14: битый реестр не ломает выгрузку полностью подготовленного пакета', async t => {
  const dir = tempDir(t)
  const out = tempDir(t, 'p214-out-')
  const manifestPath = writeJson(path.join(dir, 'manifest.json'), manifestV2(out, [
    prefetchedChat('tg', 'tg-1', '@test', 'Тестовый Telegram'),
    prefetchedChat('max', 'max-1', '777', 'Тестовый MAX')
  ]))
  const registryPath = path.join(dir, 'connectors.json')
  fs.writeFileSync(registryPath, '{ это не json')
  const stdout = fakeStdout()

  const report = await bridgeMain.main([
    '--manifest', manifestPath,
    '--out', out,
    '--registry', registryPath
  ], { stdout: stdout.stream, adapters: {}, log: () => {}, now: NOW })

  assert.equal(report.ok, true, JSON.stringify(report.errors))
  assert.equal(report.files.length, 2)
  assert.deepEqual(report.chats.map(chat => chat.status), ['ok', 'ok'])
})

test('P2-14: нужный коннектор без настройки даёт CONNECTOR_MISSING', async t => {
  const dir = tempDir(t)
  const out = tempDir(t, 'p214-out-')
  const manifestPath = writeJson(path.join(dir, 'manifest.json'), legacyManifest(out, [mmChat()]))
  const registryPath = writeJson(path.join(dir, 'connectors.json'), { version: 1, connectors: {} })
  const stdout = fakeStdout()
  const calls = []

  const report = await bridgeMain.main([
    '--manifest', manifestPath,
    '--out', out,
    '--registry', registryPath
  ], {
    stdout: stdout.stream,
    adapters: {
      mm: async (chat, ctx) => ctx.request('mmchat_read_channel', { channel: 'general' })
    },
    log: () => {},
    now: NOW
  })

  assert.equal(report.ok, false)
  assert.equal(report.chats.length, 1)
  assert.equal(report.chats[0].status, 'error')
  assert.equal(report.chats[0].code, 'CONNECTOR_MISSING')
  assert.equal(report.errors.length, 1)
  assert.equal(report.errors[0].code, 'CONNECTOR_MISSING')
  assert.match(report.errors[0].message, /коннектор не настроен: mm/)
  assert.deepEqual(calls, [], 'коннектор не должен запускаться')
  assert.deepEqual(fs.readdirSync(out), [], 'неполный чат не даёт файла')
})

test('P2-14: ошибка чтения источника сохраняет свой код, а не выдаёт себя за настройку', async t => {
  const dir = tempDir(t)
  const out = tempDir(t, 'p214-out-')
  const manifestPath = writeJson(path.join(dir, 'manifest.json'), legacyManifest(out, [mmChat()]))
  const registryPath = writeJson(path.join(dir, 'connectors.json'), {
    version: 1,
    connectors: {
      mm: {
        mode: 'existing',
        command: process.execPath,
        args: [],
        env: {},
        tools: ['mmchat_read_channel']
      }
    }
  })
  const stdout = fakeStdout()

  const report = await bridgeMain.main([
    '--manifest', manifestPath,
    '--out', out,
    '--registry', registryPath
  ], {
    stdout: stdout.stream,
    adapters: {
      mm: async () => {
        const error = new Error('CONNECTOR_EXIT: коннектор завершился')
        error.code = 'CONNECTOR_EXIT'
        throw error
      }
    },
    registryRoots: [path.dirname(process.execPath)],
    log: () => {},
    now: NOW
  })

  assert.equal(report.ok, false)
  assert.equal(report.chats[0].code, 'CONNECTOR_EXIT')
  assert.notEqual(report.chats[0].code, 'CONNECTOR_MISSING')
  assert.equal(report.errors[0].code, 'CONNECTOR_EXIT')
})

test('P2-14: probe читает только запись нужного сервиса', async t => {
  const dir = tempDir(t)
  const baseDir = path.join(dir, 'mcp')
  fs.mkdirSync(baseDir, { recursive: true })
  const exe = path.join(baseDir, 'run.exe')
  fs.writeFileSync(exe, 'x')
  const mmEntry = {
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
  // P2-05: probe проверяет доверие до запуска, поэтому запись подписываем.
  mmEntry.trust = trustModule.buildTrustRecord(mmEntry, { service: 'mm' })
  const registryPath = writeJson(path.join(dir, 'connectors.json'), {
    version: 1,
    connectors: {
      mm: mmEntry,
      max: {
        mode: 'existing',
        command: path.win32.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'cmd.exe'),
        args: [],
        env: {},
        tools: ['max_whoami']
      }
    }
  })
  const stdout = fakeStdout()
  const payload = await bridgeMain.main(['--probe', 'mm'], {
    registryPath,
    registryRoots: [baseDir],
    stdout: stdout.stream,
    createClient: () => ({
      async tools() { return ['mmchat_whoami'] },
      async request() { return { structuredContent: { user: 'tester' } } },
      async close() {},
      redact: text => String(text === undefined || text === null ? '' : text)
    })
  })

  assert.equal(payload.ok, true, JSON.stringify(payload))
  assert.equal(payload.service, 'mm')
  assert.deepEqual(payload.tools, ['mmchat_whoami'])
})

test('P2-14: чужие записи реестра не читаются и не валидируются', async t => {
  const dir = tempDir(t)
  const baseDir = path.join(dir, 'mcp')
  fs.mkdirSync(baseDir, { recursive: true })
  const exe = path.join(baseDir, 'run.exe')
  fs.writeFileSync(exe, 'x')
  const mmEntry = {
    mode: 'existing',
    command: exe,
    args: [],
    env: {
      MMCHAT_BASE_URL: 'https://mattermost.example.com',
      MMCHAT_READ_ONLY: 'true',
      MMCHAT_FAVORITES_FILE: path.join(baseDir, 'config.json')
    },
    tools: ['mmchat_whoami', 'mmchat_history_range']
  }
  // Чужая запись заведомо невалидна: команда вне разрешённых корней.
  const brokenMax = {
    mode: 'existing',
    command: path.win32.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'cmd.exe'),
    args: [],
    env: {},
    tools: ['max_whoami']
  }
  const registryPath = writeJson(path.join(dir, 'connectors.json'), {
    version: 1,
    connectors: { mm: mmEntry, max: brokenMax }
  })

  // Контроль: полная загрузка действительно видит сломанную чужую запись.
  assert.throws(
    () => registryModule.loadRegistry(registryPath, [baseDir]),
    { code: 'REGISTRY_UNSAFE_COMMAND' }
  )

  // Точечная загрузка возвращает только нужный сервис.
  const loaded = registryModule.loadRegistry(registryPath, [baseDir], { services: ['mm'] })
  assert.deepEqual(Object.keys(loaded.connectors), ['mm'])
  assert.equal(loaded.connectors.mm.command.toLowerCase(), path.win32.resolve(exe).toLowerCase())

  // Сквозная выгрузка: сломанный чужой коннектор не мешает MM.
  const out = tempDir(t, 'p214-out-')
  const manifestPath = writeJson(path.join(dir, 'manifest.json'), legacyManifest(out, [mmChat()]))
  const stdout = fakeStdout()
  const calls = []
  const report = await bridgeMain.main([
    '--manifest', manifestPath,
    '--out', out,
    '--registry', registryPath
  ], {
    stdout: stdout.stream,
    adapters: adaptersModule,
    registryRoots: [baseDir],
    createClient: () => fakeClient(calls),
    log: () => {},
    now: NOW
  })

  assert.equal(report.ok, true, JSON.stringify(report.errors))
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].count, 1)
  assert.equal(report.files.length, 1)
  assert.ok(calls.includes('mmchat_whoami'), 'нужный коннектор использован')
  assert.ok(calls.includes('mmchat_history_range'), 'нужный коннектор прочитал чат')
})
