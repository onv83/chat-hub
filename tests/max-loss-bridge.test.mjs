// MAX через мост: большой синтетический чат целиком попадает в файл, а
// непрочитанный источник даёт HISTORY_UNCONFIRMED с причиной, не молчание.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bridge = require(path.join(root, 'mcp-export', 'bridge', 'main.js'))
const scratchRoot = process.env.TMPDIR || os.tmpdir()

const CUTOFF_MS = Date.parse('2026-12-16T23:59:00+07:00')
const TITLE = 'MAX синтетический большой чат'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'max-loss-bridge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function registryFile(dir) {
  const file = path.join(dir, 'connectors.json')
  fs.writeFileSync(file, JSON.stringify({ version: 1, connectors: {} }))
  return file
}

function fakeStdout() {
  const chunks = []
  return { chunks, stream: { write: chunk => { chunks.push(String(chunk)); return true } } }
}

function maxChat(overrides = {}) {
  return {
    pinId: 'pmax',
    service: 'max',
    chatId: '-777',
    title: TITLE,
    url: 'https://web.max.ru/-777',
    projects: ['14544'],
    prefetched: {
      messages: [],
      coverage: 'truncated',
      truncated: true,
      status: 'ok',
      code: null,
      acquisition: 'unknown',
      reasons: ['MAX_SOURCE_COMPLETENESS_UNPROVEN', 'MAX_OVERLAP_UNPROVEN'],
      eof: { proven: false, method: 'unverified_dom', contractVersion: null },
      snapshot: { proven: false, method: 'unverified_dom' },
      ...overrides
    }
  }
}

function manifestFor(dir, chat) {
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'max-loss-bridge-run',
    exportedAt: '2026-12-16T23:00:00+07:00',
    exportDir: dir,
    chatMessageLimit: 340,
    selectedChats: [{ pinId: chat.pinId, service: chat.service }],
    chats: [chat]
  }
}

async function runBridge(t, chat) {
  const dir = tempDir(t)
  const stdout = fakeStdout()
  const report = await bridge.main(['--manifest', '-', '--out', dir, '--registry', registryFile(dir), '--chat-limit', '340'], {
    stdin: Readable.from([Buffer.from(JSON.stringify(manifestFor(dir, chat)), 'utf8')]),
    stdout: stdout.stream,
    registry: { version: 1, connectors: {} },
    adapters: {},
    now: new Date('2026-12-16T23:00:00+07:00'),
    log: () => {}
  })
  return { dir, report }
}

function syntheticMessages(count) {
  const messages = []
  for (let index = 0; index < count; index += 1) {
    const minutes = 8 * 60 + index
    const timestamp = '2026-12-16T' + String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0') + ':00+07:00'
    messages.push({
      service: 'max', chatId: '-777', messageId: 'max:/-777:' + index,
      author: index % 2 ? 'Пётр' : 'Иван', timestamp, dayOnly: false,
      text: 'сообщение ' + index, links: []
    })
  }
  return messages
}

test('MAX мост: 120 сообщений окна — все строки в файле, код не HISTORY_UNCONFIRMED', async t => {
  const messages = syntheticMessages(120)
  const { report } = await runBridge(t, maxChat({ messages }))
  assert.equal(report.ok, true, JSON.stringify(report.errors))
  assert.equal(report.chats.length, 1)
  const chat = report.chats[0]
  assert.equal(chat.status, 'ok')
  assert.notEqual(chat.code, 'HISTORY_UNCONFIRMED')
  assert.equal(chat.count, 120)
  assert.equal(report.files.length, 1)
  const text = fs.readFileSync(report.files[0].path, 'utf8')
  const rows = text.split('\n').filter(line => /^\| \d{4}-\d{2}-\d{2} /.test(line))
  assert.equal(rows.length, 120, 'все 120 сообщений в файле')
  assert.ok(text.includes('| сообщение 0 |'), 'первое сообщение на месте')
  assert.ok(text.includes('| сообщение 119 |'), 'свежее сообщение на месте')
  // Лимит не сработал: 120 < 340.
  assert.equal(chat.limited, undefined)
})

test('MAX мост: непрочитанный источник — HISTORY_UNCONFIRMED с причиной, без пустого файла', async t => {
  const { report } = await runBridge(t, maxChat({
    messages: [],
    code: 'MAX_WINDOW_UNAVAILABLE',
    reasons: ['MAX_SOURCE_COMPLETENESS_UNPROVEN', 'MAX_WINDOW_UNAVAILABLE', 'MAX_OVERLAP_UNPROVEN']
  }))
  const chat = report.chats[0]
  assert.equal(chat.status, 'skipped')
  assert.equal(chat.code, 'HISTORY_UNCONFIRMED')
  assert.equal(chat.reasons.includes('MAX_WINDOW_UNAVAILABLE'), true, JSON.stringify(chat.reasons))
  assert.equal(typeof chat.reason, 'string')
  assert.ok(chat.reason.includes('MAX_WINDOW_UNAVAILABLE'), 'причина названа: ' + chat.reason)
  assert.equal(report.files.length, 0, 'пустой файл не пишется')
  assert.deepEqual(report.errors, [], 'один пропущенный чат не валит выгрузку ошибкой')
})

test('MAX мост: живая вьюха закрыла дыру — причина видна в отчёте', async t => {
  const { report } = await runBridge(t, maxChat({
    messages: syntheticMessages(20),
    reasons: ['MAX_SOURCE_COMPLETENESS_UNPROVEN', 'MAX_OVERLAP_UNPROVEN', 'MAX_LIVE_VIEW_FALLBACK', 'HISTORY_ROOT_MISSING']
  }))
  const chat = report.chats[0]
  assert.equal(chat.status, 'ok')
  assert.equal(chat.count, 20)
  assert.equal(chat.reasons.includes('MAX_LIVE_VIEW_FALLBACK'), true, JSON.stringify(chat.reasons))
  assert.equal(chat.reasons.includes('HISTORY_ROOT_MISSING'), true)
  assert.equal(report.files.length, 1)
})
