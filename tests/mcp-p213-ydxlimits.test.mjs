// P2-13: бюджет чтения Телемоста и честное окно лучших кандидатов.
// Проверяем не «красивый» отчёт, а границы: малый лимит не читает историю
// целиком, частичный результат не выдаётся за пользовательский лимит,
// несортированные страницы не подменяют окно первыми сообщениями.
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
const ydx = require(path.join(root, 'mcp-export', 'adapters', 'ydx.js'))
const bridgeMain = require(path.join(root, 'mcp-export', 'bridge', 'main.js'))
const resourceBudget = require(path.join(root, 'mcp-export', 'core', 'resource-budget.js'))

const CHAT_ID = '0/11/aaaaaaaa-1111-4111-8111-111111111111'
const TITLE = 'P2-13 Телемост'
const CUTOFF_MS = Date.parse('2026-11-23T12:00:00+07:00')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'p213-ydx-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function ydxItem(id, ms, text = 'сообщение ' + id) {
  return {
    id,
    chat: { id: CHAT_ID, type: 'group' },
    author: { id: 'u-1', chat_id: CHAT_ID, display_name: 'Тест', is_bot: false },
    type: 'text',
    text,
    attachments: [],
    forwarded_messages: [],
    created_at: new Date(ms).toISOString(),
    edited_at: null
  }
}

function page(items, next) {
  return { items, next_cursor: next === undefined ? null : next }
}

function ydxCtx(pages, overrides = {}) {
  const calls = []
  const ctx = {
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'p213-test',
    chatMessageLimit: 200,
    resourceLimits: {
      maxMessages: 400,
      maxPages: 202,
      maxBytes: 8 * 1024 * 1024,
      timeoutMs: 2000,
      deadlineMs: 5000
    },
    async request(toolName, args) {
      calls.push({ toolName, args: structuredClone(args) })
      if (toolName === 'favorite_chats_list') return { chats: [{ chat_id: CHAT_ID, title: TITLE }] }
      if (toolName !== 'favorite_chat_messages_list') throw Object.assign(new Error('unexpected tool'), { code: 'TOOL_ERROR' })
      if (!args.cursor) return pages[0]
      const selected = pages[Number(String(args.cursor).replace('p213-', ''))]
      return typeof selected === 'function' ? selected(args) : selected
    },
    ...overrides
  }
  return { ctx, calls }
}

function ids(messages) {
  return messages.map(message => Number(message.messageId)).sort((left, right) => left - right)
}

test('P2-13 budget: сообщения и страницы растут от лимита, но остаются ограниченными', () => {
  assert.deepEqual(resourceBudget.buildResourceLimits(200), {
    maxMessages: 400,
    maxPages: 202,
    maxBytes: 8 * 1024 * 1024,
    timeoutMs: 30000,
    deadlineMs: 80000
  })
  assert.equal(resourceBudget.buildResourceLimits(10).maxMessages, 20)
  assert.equal(resourceBudget.buildResourceLimits(10).maxPages, 12)
  assert.equal(resourceBudget.buildResourceLimits(10000).maxMessages, 10000)
})

test('P2-13 ydx: малый лимит ограничивает страницы и сообщения, окно не названо полным', async () => {
  const pages = []
  for (let index = 0; index < 10; index += 1) {
    pages.push(page([
      ydxItem(1000 + index * 2, CUTOFF_MS - (index * 2 + 1) * 1000),
      ydxItem(1001 + index * 2, CUTOFF_MS - (index * 2 + 2) * 1000)
    ], index < 9 ? 'p213-' + (index + 1) : null))
  }
  const { ctx, calls } = ydxCtx(pages, {
    chatMessageLimit: 3,
    resourceLimits: { maxMessages: 6, maxPages: 4, maxBytes: 1024 * 1024, timeoutMs: 1000, deadlineMs: 5000 }
  })
  const result = await ydx({ title: TITLE }, ctx)
  assert.equal(calls.filter(call => call.toolName === 'favorite_chat_messages_list').length, 3, 'бюджет 6 сообщений = 3 страницы по 2')
  assert.equal(result.counts.pages, 3)
  assert.equal(result.messages.length, 3, 'в окне не больше лимита')
  assert.deepEqual(ids(result.messages), [1000, 1001, 1002], 'оставлены лучшие по времени из прочитанного')
  assert.equal(result.acquisition, 'partial')
  assert.equal(result.coverage, 'truncated')
  assert.equal(result.limited, undefined, 'бюджет чтения не выдаётся за пользовательский лимит')
  assert.ok(result.reasons.includes('RESOURCE_MESSAGE_LIMIT'))
  assert.ok(result.reasons.includes('RESOURCE_LIMIT'))
})

test('P2-13 ydx: несортированные страницы дают окно лучших кандидатов, а не первые N', async () => {
  const pages = [
    page([ydxItem(1, CUTOFF_MS - 50000), ydxItem(2, CUTOFF_MS - 60000)], 'p213-1'),
    page([ydxItem(3, CUTOFF_MS - 1000), ydxItem(4, CUTOFF_MS - 2000)], 'p213-2'),
    page([ydxItem(5, CUTOFF_MS - 70000), ydxItem(6, CUTOFF_MS - 80000)], null)
  ]
  const { ctx } = ydxCtx(pages, {
    chatMessageLimit: 2,
    resourceLimits: { maxMessages: 6, maxPages: 3, maxBytes: 1024 * 1024, timeoutMs: 1000, deadlineMs: 5000 }
  })
  const result = await ydx({ title: TITLE }, ctx)
  assert.equal(result.messages.length, 2)
  assert.deepEqual(ids(result.messages), [3, 4], 'более новые сообщения со второй страницы не потеряны')
  assert.equal(result.acquisition, 'partial')
  assert.equal(result.limited, undefined)
  assert.ok(result.reasons.includes('RESOURCE_MESSAGE_LIMIT'))
})

test('P2-13 ydx: малое время на страницу останавливает чтение и сохраняет префикс', async () => {
  const pages = [
    page([ydxItem(1, CUTOFF_MS - 1000), ydxItem(2, CUTOFF_MS - 2000)], 'p213-1'),
    () => new Promise(() => {})
  ]
  const { ctx } = ydxCtx(pages, {
    chatMessageLimit: 10,
    resourceLimits: { maxMessages: 20, maxPages: 12, maxBytes: 1024 * 1024, timeoutMs: 20, deadlineMs: 1000 }
  })
  const startedAt = Date.now()
  const result = await ydx({ title: TITLE }, ctx)
  assert.ok(Date.now() - startedAt < 2000, 'ожидание ограничено бюджетом времени')
  assert.equal(result.counts.pages, 1)
  assert.equal(result.messages.length, 2, 'прочитанный префикс сохранён')
  assert.equal(result.acquisition, 'partial')
  assert.equal(result.limited, undefined)
  assert.ok(result.reasons.includes('TIMEOUT'))
  assert.ok(result.reasons.includes('RESOURCE_TIME_LIMIT'))
})

test('P2-13 ydx: предел байтов прекращает чтение после полученной страницы', async () => {
  const pages = [
    page([ydxItem(1, CUTOFF_MS - 1000), ydxItem(2, CUTOFF_MS - 2000)], 'p213-1'),
    page([ydxItem(3, CUTOFF_MS - 3000), ydxItem(4, CUTOFF_MS - 4000)], null)
  ]
  const { ctx, calls } = ydxCtx(pages, {
    chatMessageLimit: 10,
    resourceLimits: { maxMessages: 20, maxPages: 12, maxBytes: 10, timeoutMs: 1000, deadlineMs: 5000 }
  })
  const result = await ydx({ title: TITLE }, ctx)
  assert.equal(calls.filter(call => call.toolName === 'favorite_chat_messages_list').length, 1)
  assert.equal(result.messages.length, 2)
  assert.equal(result.acquisition, 'partial')
  assert.ok(result.reasons.includes('RESOURCE_BYTE_LIMIT'))
})

test('P2-13 ydx: полный путь без исчерпания бюджета сохраняет все сообщения и формат', async () => {
  const pages = [
    page([ydxItem(1, CUTOFF_MS - 1000), ydxItem(2, CUTOFF_MS - 2000)], 'p213-1'),
    page([ydxItem(3, CUTOFF_MS - 3000), ydxItem(4, CUTOFF_MS - 4000)], null)
  ]
  const { ctx } = ydxCtx(pages)
  const result = await ydx({ title: TITLE }, ctx)
  assert.deepEqual(ids(result.messages), [1, 2, 3, 4])
  assert.equal(result.acquisition, 'unknown')
  assert.equal(result.coverage, 'truncated')
  assert.equal(result.limited, undefined)
  assert.equal(result.counts.pages, 2)
  assert.equal(result.counts.messages, 4)
  assert.equal(result.eof.proven, false)
  assert.equal(result.snapshot.proven, false)
  assert.deepEqual(Object.keys(result).sort(), [
    'acquisition', 'counts', 'coverage', 'dimensions', 'eof', 'messages',
    'reason', 'reasons', 'snapshot', 'sourceExhausted', 'warnings', 'windowReadComplete'
  ])
  assert.equal(result.sourceExhausted, true, 'курсорная пагинация дочитана до конца')
  assert.equal(result.windowReadComplete, true, 'непустое окно прочитано целиком')
  assert.ok(result.reasons.includes('EOF_UNPROVEN'))
})

test('P2-13 ydx: текстовое сообщение сохраняет текст, вложение помечено отдельно', async () => {
  const pages = [page([
    ydxItem(1, CUTOFF_MS - 1000, 'живой текст сообщения'),
    {
      id: 2,
      chat: { id: CHAT_ID, type: 'group' },
      author: { id: 'u-1', chat_id: CHAT_ID, display_name: 'Тест', is_bot: false },
      // У вложения живого коннектора поля text нет вовсе.
      type: 'image',
      attachments: [{ id: 'disk/1', name: 'screenshot-2026-09-22-16-28-21.png', size: 24965 }],
      forwarded_messages: [],
      created_at: new Date(CUTOFF_MS - 2000).toISOString()
    }
  ], null)]
  const { ctx } = ydxCtx(pages)
  const result = await ydx({ title: TITLE }, ctx)
  const text = result.messages.find(message => message.messageId === '1')
  const attachment = result.messages.find(message => message.messageId === '2')
  assert.equal(text.kind, 'text')
  assert.equal(text.text, 'живой текст сообщения')
  assert.equal(attachment.kind, 'attachment')
  assert.equal(attachment.text, '[вложение: screenshot-2026-09-22-16-28-21.png]')
  assert.equal(result.reasons.includes('YDX_TEXT_MISSING'), false, 'вложение без текста — не потеря текста')
  assert.equal(JSON.stringify(result.messages).includes('[Source did not return text]'), false)
})

test('P2-13 ydx: type=text без текста остаётся сигналом YDX_TEXT_MISSING', async () => {
  const broken = {
    id: 3,
    chat: { id: CHAT_ID, type: 'group' },
    author: { id: 'u-1', chat_id: CHAT_ID, display_name: 'Тест', is_bot: false },
    type: 'text',
    attachments: [],
    forwarded_messages: [],
    created_at: new Date(CUTOFF_MS - 3000).toISOString()
  }
  const { ctx } = ydxCtx([page([broken], null)])
  const result = await ydx({ title: TITLE }, ctx)
  assert.equal(result.messages.length, 1, 'битая текстовая запись не теряется')
  assert.equal(result.messages[0].kind, 'text')
  assert.ok(result.reasons.includes('YDX_TEXT_MISSING'))
})

function ydxBridgeChat() {
  return {
    pinId: 'y1',
    service: 'ydx',
    chatId: null,
    title: TITLE,
    url: 'https://telemost.yandex.ru/chats/0%2F11%2Faaaaaaaa-1111-4111-8111-111111111111',
    projects: ['14544']
  }
}

function ydxManifest(dir, chatMessageLimit) {
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'p213-bridge-test',
    exportedAt: '2026-11-23T12:00:00+07:00',
    exportDir: dir,
    chatMessageLimit,
    chats: [ydxBridgeChat()]
  }
}

test('P2-13 bridge: частичный Телемост не помечается пользовательским лимитом', async t => {
  const dir = tempDir(t)
  const manifest = ydxManifest(dir, 3)
  const pages = []
  for (let index = 0; index < 10; index += 1) {
    pages.push(page([
      ydxItem(1000 + index * 2, CUTOFF_MS - (index * 2 + 1) * 1000),
      ydxItem(1001 + index * 2, CUTOFF_MS - (index * 2 + 2) * 1000)
    ], index < 9 ? 'p213-' + (index + 1) : null))
  }
  let pageCalls = 0
  const client = {
    async request(method, params) {
      assert.equal(method, 'tools/call')
      if (params.name === 'favorite_chats_list') {
        return { structuredContent: { chats: [{ chat_id: CHAT_ID, title: TITLE }] } }
      }
      if (params.name === 'favorite_chat_messages_list') {
        pageCalls += 1
        const selected = params.arguments.cursor
          ? pages[Number(String(params.arguments.cursor).replace('p213-', ''))]
          : pages[0]
        return { structuredContent: selected }
      }
      throw new Error('unexpected tool')
    },
    async close() {}
  }
  const report = await bridgeMain.runExport(manifest, {
    adapters: { ydx },
    chatMessageLimit: 3,
    now: new Date(CUTOFF_MS),
    registry: {
      version: 1,
      connectors: {
        ydx: {
          mode: 'existing', command: process.execPath, args: [], env: {},
          tools: ['favorite_chats_list', 'favorite_chat_messages_list']
        }
      }
    },
    createClient: () => client,
    ydxToken: 'p213-test-token'
  })
  const chat = report.chats.find(item => item.service === 'ydx')
  assert.equal(pageCalls, 3, 'малый лимит читает только бюджет, а не всю историю')
  assert.equal(chat.count, 3)
  assert.equal(chat.acquisition, 'partial')
  assert.equal(chat.limited, undefined, 'нет доказанной полноты — нет метки пользовательского лимита')
  assert.ok(chat.reasons.includes('RESOURCE_LIMIT'))
  assert.equal(report.complete, false)
  assert.equal(report.truncated, true)
})

test('P2-13 bridge: Телемост 72 в окне, лимит 60 — первичные поля лимита при ресурсной остановке', async t => {
  const dir = tempDir(t)
  const DAY = 24 * 60 * 60 * 1000
  const inWindow = Array.from({ length: 72 }, (_, index) => ydxItem(2000 + index, CUTOFF_MS - (index + 1) * 60000))
  const old = Array.from({ length: 48 }, (_, index) => ydxItem(5000 + index, CUTOFF_MS - 31 * DAY - index * 60000))
  const all = inWindow.concat(old)
  const pages = [
    page(all.slice(0, 50), 'p213-1'),
    page(all.slice(50, 100), 'p213-2'),
    page(all.slice(100), null)
  ]
  let pageCalls = 0
  const client = {
    async request(method, params) {
      assert.equal(method, 'tools/call')
      if (params.name === 'favorite_chats_list') {
        return { structuredContent: { chats: [{ chat_id: CHAT_ID, title: TITLE }] } }
      }
      if (params.name === 'favorite_chat_messages_list') {
        pageCalls += 1
        const selected = params.arguments.cursor
          ? pages[Number(String(params.arguments.cursor).replace('p213-', ''))]
          : pages[0]
        return { structuredContent: selected }
      }
      throw new Error('unexpected tool')
    },
    async close() {}
  }
  const manifest = ydxManifest(dir, 60)
  manifest.depthDays = 30
  const report = await bridgeMain.runExport(manifest, {
    adapters: { ydx },
    chatMessageLimit: 60,
    now: new Date(CUTOFF_MS),
    registry: {
      version: 1,
      connectors: {
        ydx: {
          mode: 'existing', command: process.execPath, args: [], env: {},
          tools: ['favorite_chats_list', 'favorite_chat_messages_list']
        }
      }
    },
    createClient: () => client,
    ydxToken: 'p213-test-token'
  })
  const chat = report.chats.find(item => item.service === 'ydx')
  assert.equal(pageCalls, 3, 'бюджет 120 сообщений: три страницы')
  assert.equal(chat.count, 60)
  assert.equal(chat.status, 'ok')
  assert.equal(chat.code, 'CHAT_MESSAGE_LIMIT')
  assert.equal(chat.limited, true)
  assert.equal(chat.messageLimit, 60)
  assert.equal(chat.omitted, 12, '72 сообщения окна минус 60 сохранённых')
  assert.equal(chat.coverage, 'truncated')
  assert.equal(chat.complete, false)
  assert.ok(chat.reasons.includes('RESOURCE_LIMIT'), 'ресурсная остановка остаётся отдельной причиной')
  assert.ok(chat.reasons.includes('SOURCE_PARTIAL'))
  assert.ok(chat.reasons.includes('CHAT_MESSAGE_LIMIT'))
})

test('P2-13 bridge: Телемост 92 в окне, лимит 60 — omitted без ресурсной остановки', async t => {
  const dir = tempDir(t)
  const DAY = 24 * 60 * 60 * 1000
  const inWindow = Array.from({ length: 92 }, (_, index) => ydxItem(3000 + index, CUTOFF_MS - (index + 1) * 60000))
  const old = Array.from({ length: 13 }, (_, index) => ydxItem(6000 + index, CUTOFF_MS - 31 * DAY - index * 60000))
  const all = inWindow.concat(old)
  const pages = [
    page(all.slice(0, 50), 'p213-1'),
    page(all.slice(50, 100), 'p213-2'),
    page(all.slice(100), null)
  ]
  const client = {
    async request(method, params) {
      assert.equal(method, 'tools/call')
      if (params.name === 'favorite_chats_list') {
        return { structuredContent: { chats: [{ chat_id: CHAT_ID, title: TITLE }] } }
      }
      const selected = params.arguments.cursor
        ? pages[Number(String(params.arguments.cursor).replace('p213-', ''))]
        : pages[0]
      return { structuredContent: selected }
    },
    async close() {}
  }
  const manifest = ydxManifest(dir, 60)
  manifest.depthDays = 30
  const report = await bridgeMain.runExport(manifest, {
    adapters: { ydx },
    chatMessageLimit: 60,
    now: new Date(CUTOFF_MS),
    registry: {
      version: 1,
      connectors: {
        ydx: {
          mode: 'existing', command: process.execPath, args: [], env: {},
          tools: ['favorite_chats_list', 'favorite_chat_messages_list']
        }
      }
    },
    createClient: () => client,
    ydxToken: 'p213-test-token'
  })
  const chat = report.chats.find(item => item.service === 'ydx')
  assert.equal(chat.count, 60)
  assert.equal(chat.code, 'CHAT_MESSAGE_LIMIT')
  assert.equal(chat.limited, true)
  assert.equal(chat.messageLimit, 60)
  assert.equal(chat.omitted, 32, '92 сообщения окна минус 60 сохранённых')
  assert.equal(chat.reasons.includes('RESOURCE_LIMIT'), false, 'лента дочитана, ресурсный лимит не сработал')
  assert.ok(chat.reasons.includes('CHAT_MESSAGE_LIMIT'))
})

test('P2-13 bridge: вложение в MD помечено отдельно, время — местное со смещением', async t => {
  const dir = tempDir(t)
  const manifest = ydxManifest(dir, 10)
  const items = [
    ydxItem(1, CUTOFF_MS - 60000, 'живой текст сообщения'),
    {
      id: 2,
      chat: { id: CHAT_ID, type: 'group' },
      author: { id: 'u-1', chat_id: CHAT_ID, display_name: 'Тест', is_bot: false },
      type: 'image',
      attachments: [{ id: 'disk/1', name: 'screenshot-2026-09-22-16-28-21.png', size: 24965 }],
      forwarded_messages: [],
      created_at: new Date(CUTOFF_MS - 120000).toISOString()
    }
  ]
  const client = {
    async request(method, params) {
      assert.equal(method, 'tools/call')
      if (params.name === 'favorite_chats_list') {
        return { structuredContent: { chats: [{ chat_id: CHAT_ID, title: TITLE }] } }
      }
      if (params.name === 'favorite_chat_messages_list') {
        return { structuredContent: { items, next_cursor: null } }
      }
      throw new Error('unexpected tool')
    },
    async close() {}
  }
  const report = await bridgeMain.runExport(manifest, {
    adapters: { ydx },
    chatLimit: 10,
    chatMessageLimit: 10,
    now: new Date(CUTOFF_MS),
    registry: {
      version: 1,
      connectors: {
        ydx: {
          mode: 'existing', command: process.execPath, args: [], env: {},
          tools: ['favorite_chats_list', 'favorite_chat_messages_list']
        }
      }
    },
    createClient: () => client,
    ydxToken: 'p213-test-token'
  })
  assert.equal(report.files.length, 1)
  const content = fs.readFileSync(report.files[0].path, 'utf8')
  // Тот же вид строки времени, что у MM/MAX: местные часы файла и +07:00.
  assert.ok(content.includes('| 2026-11-23 11:59 +07:00 | Тест | живой текст сообщения | 1 |'), content)
  assert.ok(content.includes('| 2026-11-23 11:58 +07:00 | Тест | [вложение: screenshot-2026-09-22-16-28-21.png] | 2 |'), content)
  assert.equal(content.includes('[Source did not return text]'), false, 'у вложения своя пометка')
  assert.equal(content.includes('YDX_TEXT_MISSING'), false, 'вложение не считается потерей текста')
})

test('P2-13 bridge: бюджет уходит в адаптер до чтения', async t => {
  const dir = tempDir(t)
  const manifest = ydxManifest(dir, 40)
  let captured = null
  const partial = {
    messages: [{
      service: 'ydx', chatId: CHAT_ID, messageId: '1',
      timestamp: '2026-11-22T10:00:00Z', author: 'Тест', text: 'частичное', links: []
    }],
    acquisition: 'partial',
    coverage: 'truncated',
    reasons: ['RESOURCE_LIMIT'],
    eof: { proven: false, method: 'unproven', contractVersion: null },
    snapshot: { proven: false, method: 'unproven' },
    dimensions: { messages: 'partial', threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' }
  }
  const report = await bridgeMain.runExport(manifest, {
    adapters: {
      ydx: async (target, ctx) => {
        captured = ctx.resourceLimits
        assert.equal(ctx.chatMessageLimit, 40)
        return partial
      }
    },
    chatMessageLimit: 40,
    now: new Date(CUTOFF_MS)
  })
  assert.deepEqual(captured, {
    maxMessages: 80,
    maxPages: 42,
    maxBytes: 8 * 1024 * 1024,
    timeoutMs: 30000,
    deadlineMs: 90000
  })
  const chat = report.chats.find(item => item.service === 'ydx')
  assert.equal(chat.status, 'ok')
  assert.equal(chat.acquisition, 'partial')
  assert.ok(chat.reasons.includes('RESOURCE_LIMIT'))
  assert.equal(chat.limited, undefined, 'отсутствие доказанной полноты не подменено лимитом UI')
  assert.equal(report.complete, false)
  assert.equal(report.truncated, true)
  assert.equal(report.files.length, 1)
})
