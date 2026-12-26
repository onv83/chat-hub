// Волна 4 аудита 26.12: C-09 — положительное покрытие непустого окна MM/YDX
// доходит до complete только после проверки записанного файла. Обрезка
// глубиной/лимитом по-прежнему полного результата не даёт.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bridgeMain = require(path.join(root, 'mcp-export', 'bridge', 'main.js'))
const mmAdapter = require(path.join(root, 'mcp-export', 'adapters', 'mm.js'))
const ydxAdapter = require(path.join(root, 'mcp-export', 'adapters', 'ydx.js'))

const CUTOFF_MS = Date.parse('2026-11-23T12:00:00+07:00')
const DAY_MS = 24 * 60 * 60 * 1000
const MM_CHAT_ID = 'team/general'
const YDX_CHAT_ID = '0/11/aaaaaaaa-1111-4111-8111-111111111111'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'wave4-c09-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function mmPost(id, ms, text) {
  return { post_id: id, author: 'Иван', time: new Date(ms).toISOString(), text, threads: [] }
}

function mmCtx(posts, overrides = {}) {
  return {
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'wave4-mm',
    windowStartMs: CUTOFF_MS - 7 * DAY_MS,
    timezone: 'UTC',
    tools: [],
    chatMessageLimit: 200,
    resourceLimits: { maxMessages: 400, maxPages: 202, maxBytes: 8 * 1024 * 1024, timeoutMs: 2000, deadlineMs: 5000 },
    async request(tool) {
      if (tool !== 'mmchat_read_channel') throw Object.assign(new Error('unexpected ' + tool), { code: 'TOOL_ERROR' })
      return { posts, count: posts.length, coverage: 'full' }
    },
    ...overrides
  }
}

function ydxItem(id, ms, text) {
  return {
    id,
    chat: { id: YDX_CHAT_ID, type: 'group' },
    author: { id: 'u-1', chat_id: YDX_CHAT_ID, display_name: 'Иван', is_bot: false },
    type: 'text',
    text,
    attachments: [],
    forwarded_messages: [],
    created_at: new Date(ms).toISOString(),
    edited_at: null
  }
}

function ydxCtx(pages, overrides = {}) {
  return {
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'wave4-ydx',
    windowStartMs: CUTOFF_MS - 7 * DAY_MS,
    chatMessageLimit: 200,
    resourceLimits: { maxMessages: 400, maxPages: 202, maxBytes: 8 * 1024 * 1024, timeoutMs: 2000, deadlineMs: 5000 },
    async request(tool, args) {
      if (tool === 'favorite_chats_list') return { chats: [{ chat_id: YDX_CHAT_ID, title: 'Телемост' }] }
      if (tool !== 'favorite_chat_messages_list') throw Object.assign(new Error('unexpected ' + tool), { code: 'TOOL_ERROR' })
      if (!args.cursor) return pages[0]
      return pages[Number(String(args.cursor).replace('wave4-', ''))]
    },
    ...overrides
  }
}

test('C-09 MM adapter: непустое окно, дочитанное до конца, получает windowReadComplete', async () => {
  const posts = [mmPost('m1', CUTOFF_MS - 60000, 'свежее'), mmPost('m2', CUTOFF_MS - 120000, 'ещё')]
  const result = await mmAdapter({ chatId: MM_CHAT_ID, title: 'Общий' }, mmCtx(posts))
  assert.equal(result.acquisition, 'unknown')
  assert.equal(result.windowReadComplete, true)
})

test('C-09 MM adapter: лимит/обрыв не даёт windowReadComplete', async () => {
  const posts = [mmPost('m1', CUTOFF_MS - 60000, 'один'), mmPost('m2', CUTOFF_MS - 120000, 'два')]
  const limited = await mmAdapter({ chatId: MM_CHAT_ID, title: 'Общий' }, mmCtx(posts, { chatMessageLimit: 1 }))
  assert.equal(limited.limited, true)
  assert.equal(limited.windowReadComplete, undefined)
})

test('C-09 YDX adapter: непустое окно, дочитанное до конца, получает windowReadComplete', async () => {
  const pages = [
    { items: [ydxItem(1, CUTOFF_MS - 60000, 'раз')], next_cursor: 'wave4-1' },
    { items: [ydxItem(2, CUTOFF_MS - 120000, 'два')], next_cursor: null }
  ]
  const result = await ydxAdapter({ title: 'Телемост' }, ydxCtx(pages))
  assert.equal(result.sourceExhausted, true)
  assert.equal(result.windowReadComplete, true)
})

function mmManifest(dir, chatId = MM_CHAT_ID) {
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'wave4-mm-run',
    exportedAt: '2026-11-23T12:00:00+07:00',
    exportDir: dir,
    depthDays: 30,
    chatMessageLimit: 500,
    chats: [{
      pinId: 'mm-wave4',
      service: 'mm',
      chatId,
      title: 'Общий',
      url: 'https://mm.example.test/team/channels/general',
      projects: ['14544']
    }]
  }
}

async function runMmBridge(dir, posts) {
  const manifest = mmManifest(dir)
  const client = {
    async request(method, params) {
      assert.equal(method, 'tools/call')
      if (params.name === 'mmchat_whoami') return { structuredContent: { timezone: 'UTC' } }
      if (params.name === 'mmchat_read_channel') return { structuredContent: { posts, count: posts.length, coverage: 'full' } }
      throw new Error('unexpected tool: ' + params.name)
    },
    async close() {}
  }
  return bridgeMain.runExport(manifest, {
    registry: { connectors: { mm: { tools: ['mmchat_whoami', 'mmchat_read_channel'] } } },
    clients: { mm: client },
    adapters: { mm: mmAdapter },
    log: () => {},
    now: new Date(CUTOFF_MS)
  })
}

test('C-09 bridge MM: полное непустое окно без verifier становится complete после проверки файла', async t => {
  const dir = tempDir(t)
  const manifest = mmManifest(dir)
  const posts = [mmPost('m1', CUTOFF_MS - 60000, 'свежее'), mmPost('m2', CUTOFF_MS - 120000, 'ещё')]
  const client = {
    async request(method, params) {
      assert.equal(method, 'tools/call')
      if (params.name === 'mmchat_whoami') return { structuredContent: { timezone: 'UTC' } }
      if (params.name === 'mmchat_read_channel') return { structuredContent: { posts, count: posts.length, coverage: 'full' } }
      throw new Error('unexpected tool: ' + params.name)
    },
    async close() {}
  }
  const report = await bridgeMain.runExport(manifest, {
    registry: { connectors: { mm: { tools: ['mmchat_whoami', 'mmchat_read_channel'] } } },
    clients: { mm: client },
    adapters: { mm: mmAdapter },
    log: () => {},
    now: new Date(CUTOFF_MS)
  })
  const chat = report.chats[0]
  assert.equal(chat.status, 'ok')
  assert.equal(chat.acquisition, 'unknown', 'адаптер не выставляет complete')
  assert.equal(chat.windowCovered, true)
  assert.equal(chat.sourceCoverage, 'full')
  assert.equal(chat.windowComplete, true)
  assert.equal(chat.fileVerification, 'verified')
  assert.equal(chat.complete, true)
  assert.equal(report.complete, true)
  assert.equal(report.truncated, false)
  const text = fs.readFileSync(report.files[0].path, 'utf8')
  assert.doesNotMatch(text, /^partial: true$/m)
})

test('C-09 bridge YDX: sourceExhausted непустого окна даёт complete, но обрезка глубиной — нет', async t => {
  const dir = tempDir(t)
  const chatId = YDX_CHAT_ID
  const base = {
    pinId: 'ydx-wave4',
    service: 'ydx',
    chatId,
    title: 'Телемост',
    url: 'https://telemost.yandex.ru/chats/' + encodeURIComponent(chatId),
    projects: ['14544']
  }
  const fresh = {
    service: 'ydx', chatId, messageId: 'y1',
    timestamp: '2026-11-22T10:00:00.000Z', kind: 'text', author: 'Иван', text: 'свежее', links: []
  }
  const old = {
    service: 'ydx', chatId, messageId: 'y0',
    timestamp: '2026-10-01T10:00:00.000Z', kind: 'text', author: 'Иван', text: 'старое', links: []
  }
  const manifest = {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'wave4-ydx-run',
    exportedAt: '2026-11-23T12:00:00+07:00',
    exportDir: dir,
    depthDays: 30,
    chatMessageLimit: 500,
    chats: [base]
  }
  const complete = await bridgeMain.runExport(manifest, {
    adapters: { ydx: async () => ({ acquisition: 'unknown', coverage: 'truncated', sourceExhausted: true, messages: [fresh] }) },
    log: () => {}, now: new Date(CUTOFF_MS)
  })
  assert.equal(complete.chats[0].sourceCoverage, 'full')
  assert.equal(complete.chats[0].windowComplete, true)
  assert.equal(complete.chats[0].complete, true)
  assert.equal(complete.complete, true)

  const clipped = await bridgeMain.runExport({ ...manifest, exportDir: tempDir(t) }, {
    adapters: { ydx: async () => ({ acquisition: 'unknown', coverage: 'truncated', sourceExhausted: true, messages: [fresh, old] }) },
    log: () => {}, now: new Date(CUTOFF_MS)
  })
  assert.equal(clipped.chats[0].excludedByDepth, 1)
  assert.equal(clipped.chats[0].sourceCoverage, 'full', 'окно покрыто, хотя выгрузка ограничена глубиной')
  assert.equal(clipped.chats[0].complete, false, 'обрезка глубиной не даёт полного результата')
  assert.equal(clipped.complete, false)
})

// C-09 follow-up: DISPLAY_FIELDS_NORMALIZED — это не формальность, а реальная
// потеря точности в MD. formatTimestamp печатает только минуты (секунды и
// миллисекунды не восстановить), а links сливаются в текстовую ячейку. Поэтому
// полное чтение окна и verified-файл не дают права на complete: покрытие окна
// остаётся full, но lossless-пометка и причина обязаны сохраниться.
test('C-09 follow-up: секунды в timestamp блокируют windowComplete, но не покрытие окна', async t => {
  const dir = tempDir(t)
  const posts = [
    mmPost('m1', CUTOFF_MS - 60000 + 12345, 'секунды'),
    mmPost('m2', CUTOFF_MS - 120000 + 6789, 'миллисекунды')
  ]
  const report = await runMmBridge(dir, posts)
  const chat = report.chats[0]

  assert.equal(chat.status, 'ok')
  assert.equal(chat.acquisition, 'partial')
  assert.equal(chat.sourceCoverage, 'full')
  assert.equal(chat.windowCovered, true)
  assert.equal(chat.fileVerification, 'verified')
  assert.ok(chat.reasons.includes('DISPLAY_FIELDS_NORMALIZED'))
  assert.deepEqual(chat.evidence.lossless, { proven: false, method: null })
  assert.equal(chat.windowComplete, undefined)
  assert.equal(chat.complete, false)
  assert.equal(report.complete, false)

  const text = fs.readFileSync(report.files[0].path, 'utf8')
  assert.ok(text.includes('| 2026-11-23 04:59 Z |'), 'MD печатает время только до минут')
  assert.equal(text.includes('04:59:12'), false, 'секунды в MD не сохраняются')
})

test('C-09 follow-up: links сливаются в текст — complete остаётся false, URL сохраняется', async t => {
  const dir = tempDir(t)
  const posts = [mmPost('m1', CUTOFF_MS - 60000, 'смотри https://example.test/doc')]
  const report = await runMmBridge(dir, posts)
  const chat = report.chats[0]

  assert.equal(chat.status, 'ok')
  assert.equal(chat.acquisition, 'partial')
  assert.equal(chat.sourceCoverage, 'full')
  assert.equal(chat.windowCovered, true)
  assert.equal(chat.fileVerification, 'verified')
  assert.ok(chat.reasons.includes('DISPLAY_FIELDS_NORMALIZED'))
  assert.deepEqual(chat.evidence.lossless, { proven: false, method: null })
  assert.equal(chat.windowComplete, undefined)
  assert.equal(chat.complete, false)

  const text = fs.readFileSync(report.files[0].path, 'utf8')
  const row = text.split('\n').find(line => line.includes('смотри'))
  assert.ok(row, 'строка сообщения должна быть в MD')
  assert.equal(row.split('https://example.test/doc').length - 1, 1, 'URL сохранён в текстовой ячейке')
})

test('C-09 follow-up: минутные timestamps без links — положительная ветка complete сохранена', async t => {
  const dir = tempDir(t)
  const posts = [
    mmPost('m1', CUTOFF_MS - 60000, 'свежее'),
    mmPost('m2', CUTOFF_MS - 120000, 'ещё')
  ]
  const report = await runMmBridge(dir, posts)
  const chat = report.chats[0]

  assert.equal(chat.status, 'ok')
  assert.equal(chat.sourceCoverage, 'full')
  assert.equal(chat.windowCovered, true)
  assert.equal(chat.fileVerification, 'verified')
  assert.equal(chat.reasons.includes('DISPLAY_FIELDS_NORMALIZED'), false)
  assert.equal(chat.windowComplete, true)
  assert.equal(chat.complete, true)
  assert.equal(report.complete, true)
})