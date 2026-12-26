// app-export-window.mjs — окно сообщений: лимит на чат, глубина, порядок,
// дедупликация, недатированные и проверка целостности файла.
// Исполняются реальные core/chat-limit.js, core/message-order.js,
// core/export-integrity.js и bridge/main.js (runExport) на синтетике.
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

function core(name) {
  return require(path.join(root, 'mcp-export', 'core', name + '.js'))
}
const bridge = () => require(path.join(root, 'mcp-export', 'bridge', 'main.js'))

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratch, 'app-export-window-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const NOW = new Date('2026-11-23T12:00:00+07:00')
const DAY = 24 * 60 * 60 * 1000

function chat(overrides = {}) {
  return {
    pinId: 'p1',
    service: 'mm',
    chatId: 'team/general',
    title: 'Общий канал',
    url: 'https://mm.example.test/team/channels/general',
    projects: ['14544'],
    ...overrides
  }
}

function message(overrides = {}) {
  return {
    service: 'mm',
    chatId: 'team/general',
    messageId: 'm1',
    timestamp: '2026-11-20T10:00:00+07:00',
    author: 'Иван',
    text: 'привет',
    links: [],
    ...overrides
  }
}

function manifest(exportDir, chats, extra = {}) {
  return { exportedAt: '2026-11-23T12:00:00+07:00', depthDays: 7, exportDir, chats, ...extra }
}

function reportFile(report) {
  return fs.readFileSync(report.files[0].path, 'utf8')
}

// --- chat-limit -------------------------------------------------------------

test('chat-limit: границы и разбор значений', () => {
  const limit = core('chat-limit')
  assert.equal(limit.DEFAULT_CHAT_MESSAGE_LIMIT, 200)
  assert.equal(limit.MAX_CHAT_MESSAGE_LIMIT, 10000)
  for (const value of [1, 10, 200, 10000]) assert.equal(limit.isValidChatMessageLimit(value), true, String(value))
  for (const value of [0, -1, 10001, 1.5, '200', null, undefined, NaN]) assert.equal(limit.isValidChatMessageLimit(value), false, String(value))
  assert.equal(limit.parseChatMessageLimit('200'), 200)
  assert.equal(limit.parseChatMessageLimit(' 10 '), 10)
  assert.equal(limit.parseChatMessageLimit('10001'), null)
  assert.equal(limit.parseChatMessageLimit('0'), null)
  assert.equal(limit.parseChatMessageLimit('1e3'), null)
  assert.equal(limit.parseChatMessageLimit('abc'), null)
  assert.equal(limit.parseChatMessageLimit(500), 500)
})

test('chat-limit: приоритет источников и пропуск невалидных', () => {
  const { resolveChatMessageLimit } = core('chat-limit')
  assert.equal(resolveChatMessageLimit(150, 200, 300), 150)
  assert.equal(resolveChatMessageLimit(undefined, '321', 300), 321)
  assert.equal(resolveChatMessageLimit(null, 0, '77'), 77)
  assert.equal(resolveChatMessageLimit('bad', null, undefined), 200)
  assert.equal(resolveChatMessageLimit(undefined, undefined, '10000'), 10000)
})

test('chat-limit: без превышения массив не меняется и limited=false', () => {
  const { applyChatMessageLimit } = core('chat-limit')
  const messages = [message({ messageId: 'a' }), message({ messageId: 'b' })]
  const result = applyChatMessageLimit(messages, 2)
  assert.equal(result.messages, messages)
  assert.deepEqual([result.limited, result.omitted, result.total], [false, 0, 2])
  // Невалидный лимит не режет ничего.
  assert.equal(applyChatMessageLimit(messages, 0).limited, false)
  assert.equal(applyChatMessageLimit(messages, '2').limited, false)
})

test('chat-limit: превышение оставляет самые новые, undated считаются старыми', () => {
  const { applyChatMessageLimit } = core('chat-limit')
  const messages = [
    message({ messageId: 'u1', timestamp: null }),
    message({ messageId: 'old', timestamp: '2026-11-18T10:00:00+07:00' }),
    message({ messageId: 'new', timestamp: '2026-11-22T10:00:00+07:00' }),
    message({ messageId: 'u2', timestamp: '' })
  ]
  const result = applyChatMessageLimit(messages, 2)
  assert.deepEqual(result.messages.map(item => item.messageId), ['old', 'new'])
  assert.deepEqual([result.limited, result.omitted, result.total], [true, 2, 4])
})

// --- message-order ----------------------------------------------------------

test('message-order: timestampToMs не превращает пустоту в 1970', () => {
  const { timestampToMs } = core('message-order')
  for (const value of [null, undefined, '', '   ', 'not-a-date', {}, []]) assert.equal(Number.isNaN(timestampToMs(value)), true, JSON.stringify(value))
  assert.equal(timestampToMs('0'), 0)
  assert.equal(timestampToMs(0), 0)
  assert.equal(timestampToMs('1700000000000'), 1700000000000)
  assert.equal(timestampToMs(new Date('2026-11-20T00:00:00Z')), Date.parse('2026-11-20T00:00:00Z'))
})

test('message-order: dayOnly и cutoffUncertain не участвуют в хронологии окна', () => {
  const { messageTimeMs, messageEventTimeMs } = core('message-order')
  const day = message({ timestamp: '2026-11-20T00:00:00+07:00', dayOnly: true })
  const uncertain = message({ timestamp: '2026-11-20T00:00:00+07:00', cutoffUncertain: true })
  assert.equal(Number.isFinite(messageTimeMs(day)), true)
  assert.equal(Number.isNaN(messageEventTimeMs(day)), true)
  assert.equal(Number.isNaN(messageEventTimeMs(uncertain)), true)
})

test('message-order: числовые id сравниваются числом, строковые — строкой, пустой в конец', () => {
  const { compareMessageIds } = core('message-order')
  assert.equal(compareMessageIds('2', '10'), -1)
  assert.equal(compareMessageIds('10', '2'), 1)
  assert.equal(compareMessageIds('b', 'a'), 1)
  assert.equal(compareMessageIds('', 'a'), 1)
  assert.equal(compareMessageIds('a', ''), -1)
  assert.equal(compareMessageIds('a', 'a'), 0)
})

test('message-order: при равном времени порядок стабилен, id решает раньше индекса', () => {
  const { orderChatMessages } = core('message-order')
  const messages = [
    message({ messageId: 'b', timestamp: '2026-11-20T10:00:00+07:00', text: 'b' }),
    message({ messageId: 'a', timestamp: '2026-11-20T10:00:00+07:00', text: 'a' }),
    message({ messageId: 'c', timestamp: '2026-11-19T10:00:00+07:00', text: 'c' }),
    message({ messageId: 'd', timestamp: '2026-11-20T10:00:00+07:00', text: 'd' })
  ]
  assert.deepEqual(orderChatMessages(messages).map(item => item.text), ['c', 'a', 'b', 'd'])
})

test('message-order: buildChatWindow — дедуп до сортировки и последние N', () => {
  const { buildChatWindow } = core('message-order')
  const entries = [
    { message: message({ messageId: 'm2', timestamp: '2026-11-20T10:00:00+07:00' }) },
    { message: message({ messageId: 'm1', timestamp: '2026-11-19T10:00:00+07:00' }) },
    { message: message({ messageId: 'm2', timestamp: '2026-11-20T10:00:00+07:00' }) },
    { message: message({ messageId: 'm3', timestamp: '2026-11-21T10:00:00+07:00' }) }
  ]
  const window = buildChatWindow(entries, 2)
  assert.deepEqual(window.messages.map(item => item.messageId), ['m2', 'm3'])
  assert.deepEqual(
    [window.total, window.unique, window.duplicates, window.limited, window.omitted, window.undated],
    [3, 3, 1, true, 1, 0]
  )
})

test('message-order: undated стоят хвостом и попадают в окно после датированных', () => {
  const { buildChatWindow } = core('message-order')
  const entries = [
    message({ messageId: 'u', timestamp: null }),
    message({ messageId: 'new', timestamp: '2026-11-22T10:00:00+07:00' }),
    message({ messageId: 'old', timestamp: '2026-11-18T10:00:00+07:00' })
  ]
  const window = buildChatWindow(entries, 2)
  // Предел сохраняет два последних по хронологии: новый + undated-хвост.
  assert.deepEqual(window.messages.map(item => item.messageId), ['new', 'u'])
  assert.equal(window.undated, 1)
  assert.equal(window.omitted, 1)
})

test('message-order: пустой id не дедуплицируется и не создаёт ложных потерь', () => {
  const { buildChatWindow } = core('message-order')
  const window = buildChatWindow([
    message({ messageId: '', timestamp: '2026-11-20T10:00:00+07:00' }),
    message({ messageId: '', timestamp: '2026-11-21T10:00:00+07:00' })
  ], 10)
  assert.equal(window.messages.length, 2)
  assert.equal(window.duplicates, 0)
})

test('message-order: дубль id между сервисами схлопывается — известное ограничение окна', () => {
  const { buildChatWindow } = core('message-order')
  // Ключ окна — только messageId (core/message-order.js), хотя dedupeMessages
  // использует service+chatId+messageId. Фиксируем фактическое поведение.
  const window = buildChatWindow([
    message({ service: 'mm', messageId: 'same', text: 'mm' }),
    message({ service: 'max', messageId: 'same', text: 'max' })
  ], 10)
  assert.deepEqual(window.messages.map(item => item.text), ['mm'])
  assert.equal(window.duplicates, 1)
})

// --- bridge: глубина, лимит, порядок ---------------------------------------

test('runExport: глубина отсекает старое, граница окна включается', async t => {
  const dir = tempDir(t)
  const start = NOW.getTime() - 7 * DAY
  const messages = [
    message({ messageId: 'before', timestamp: new Date(start - 1).toISOString() }),
    message({ messageId: 'edge', timestamp: new Date(start).toISOString() }),
    message({ messageId: 'inside', timestamp: new Date(start + 1000).toISOString() }),
    message({ messageId: 'after', timestamp: new Date(NOW.getTime() - 1000).toISOString() })
  ]
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    adapters: { mm: async () => ({ messages: messages.slice(), coverage: 'full' }) }
  })
  assert.equal(report.ok, true)
  assert.deepEqual(report.chats[0].count, 3)
  const content = reportFile(report)
  assert.equal(content.includes('| before |'), false)
  for (const id of ['edge', 'inside', 'after']) assert.ok(content.includes('| ' + id + ' |'), id)
})

test('runExport: сообщения сортируются по времени, undated — в конце, ID в отчёте', async t => {
  const dir = tempDir(t)
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    adapters: {
      mm: async () => ({
        messages: [
          message({ messageId: 'm3', timestamp: '2026-11-21T10:00:00+07:00', text: 'третье' }),
          message({ messageId: 'u1', timestamp: null, text: 'без даты' }),
          message({ messageId: 'm1', timestamp: '2026-11-19T10:00:00+07:00', text: 'первое' }),
          message({ messageId: 'm2', timestamp: '2026-11-20T10:00:00+07:00', text: 'второе' })
        ],
        coverage: 'full'
      })
    }
  })
  const rows = reportFile(report).split('\n').filter(line => /^\| .* \| m\d|^\| .* \| u1/.test(line))
  assert.deepEqual(rows.map(row => row.split(' | ')[3].replace(' |', '')), ['m1', 'm2', 'm3', 'u1'])
  assert.equal(report.chats[0].undated, 1)
  assert.equal(report.chats[0].count, 4)
})

test('runExport: дубли по стабильному ID удаляются до лимита', async t => {
  const dir = tempDir(t)
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    adapters: {
      mm: async () => ({
        messages: [
          message({ messageId: 'dup', timestamp: '2026-11-20T10:00:00+07:00', text: 'первый' }),
          message({ messageId: 'dup', timestamp: '2026-11-20T10:00:00+07:00', text: 'второй экземпляр' }),
          message({ messageId: 'other', timestamp: '2026-11-21T10:00:00+07:00', text: 'другой' })
        ],
        coverage: 'full'
      })
    }
  })
  const content = reportFile(report)
  assert.equal(content.includes('второй экземпляр'), false)
  assert.equal(report.chats[0].count, 2)
})

test('runExport: лимит на чат применяется к каждому чату отдельно', async t => {
  const dir = tempDir(t)
  const chats = [
    chat({ pinId: 'p1', chatId: 'team/one' }),
    chat({ pinId: 'p2', chatId: 'team/two', title: 'Второй' })
  ]
  const make = (chatId, prefix) => Array.from({ length: 5 }, (_, index) => message({
    service: 'mm', chatId, messageId: prefix + index, timestamp: new Date(Date.parse('2026-11-20T00:00:00Z') + index * 60000).toISOString(), text: prefix + index
  }))
  const report = await bridge().runExport(manifest(dir, chats, { chatMessageLimit: 2 }), {
    now: NOW,
    adapters: {
      mm: async target => ({ messages: make(target.chatId, target.chatId.endsWith('one') ? 'a' : 'b'), coverage: 'full' })
    }
  })
  assert.equal(report.ok, true)
  assert.deepEqual(report.chats.map(entry => entry.count), [2, 2])
  assert.ok(report.chats.every(entry => entry.limited === true && entry.messageLimit === 2 && entry.omitted === 3))
  for (const file of report.files) {
    const content = fs.readFileSync(file.path, 'utf8')
    assert.equal(content.split('\n').filter(line => /^\| .* \| [ab]\d \|$/.test(line)).length, 4)
  }
})

test('runExport: одинаковые timestamp упорядочиваются по ID и стабильны', async t => {
  const dir = tempDir(t)
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    adapters: {
      mm: async () => ({
        messages: [
          message({ messageId: '10', timestamp: '2026-11-20T10:00:00+07:00', text: 'десять' }),
          message({ messageId: '2', timestamp: '2026-11-20T10:00:00+07:00', text: 'два' }),
          message({ messageId: 'alpha', timestamp: '2026-11-20T10:00:00+07:00', text: 'альфа' }),
          message({ messageId: 'beta', timestamp: '2026-11-20T10:00:00+07:00', text: 'бета' })
        ],
        coverage: 'full'
      })
    }
  })
  const rows = reportFile(report).split('\n').filter(line => /^\| .* \| (2|10|alpha|beta) \|$/.test(line))
  assert.deepEqual(rows.map(row => row.split(' | ')[3].replace(' |', '')), ['2', '10', 'alpha', 'beta'])
})

// --- v2: cutoff, dayOnly, resource -----------------------------------------

function v2Manifest(dir, chats, extra = {}) {
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: NOW.getTime(),
    runId: 'run-window',
    exportDir: dir,
    chats,
    ...extra
  }
}

function v2Chat(overrides = {}) {
  return chat({
    prefetched: {
      messages: [],
      status: 'ok',
      acquisition: 'partial',
      coverage: 'truncated',
      runId: 'run-window',
      cutoffMs: NOW.getTime(),
      ...(overrides.prefetched || {})
    },
    ...overrides
  })
}

test('v2: сообщение на cutoff включается, позже cutoff исключается', async t => {
  const dir = tempDir(t)
  const messages = [
    { service: 'mm', chatId: 'team/general', messageId: 'edge', timestamp: NOW.getTime(), timestampMs: NOW.getTime(), kind: 'text', text: 'edge' },
    { service: 'mm', chatId: 'team/general', messageId: 'after', timestamp: NOW.getTime() + 1, timestampMs: NOW.getTime() + 1, kind: 'text', text: 'after' }
  ]
  const report = await bridge().runExport(v2Manifest(dir, [v2Chat({ prefetched: { messages } })]), {})
  assert.equal(report.chats[0].count, 1)
  assert.equal(report.chats[0].excludedAfterCutoff, 1)
  assert.ok(reportFile(report).includes('| edge |'))
  assert.equal(reportFile(report).includes('| after |'), false)
})

test('v2: dayOnly остаётся недатированным и печатается датой', async t => {
  const dir = tempDir(t)
  const messages = [
    { service: 'mm', chatId: 'team/general', messageId: 'day', timestamp: '2026-11-19T00:00:00+07:00', dayOnly: true, kind: 'text', text: 'день' },
    { service: 'mm', chatId: 'team/general', messageId: 'time', timestamp: NOW.getTime() - 3600000, timestampMs: NOW.getTime() - 3600000, kind: 'text', text: 'время' }
  ]
  const report = await bridge().runExport(v2Manifest(dir, [v2Chat({ prefetched: { messages } })]), {})
  assert.equal(report.chats[0].count, 2)
  assert.equal(report.chats[0].undated, 1)
  assert.ok(reportFile(report).includes('| 2026-11-19 '))
})

test('v2: >10000 сообщений — RESOURCE_LIMIT и сохранённый предел 10000', async t => {
  const dir = tempDir(t)
  const messages = Array.from({ length: 10001 }, (_, index) => ({
    service: 'mm', chatId: 'team/general', messageId: 'm' + index,
    timestamp: NOW.getTime() - index * 1000, timestampMs: NOW.getTime() - index * 1000, kind: 'text', text: 'x'
  }))
  const report = await bridge().runExport(v2Manifest(dir, [v2Chat({ prefetched: { messages } })], { chatMessageLimit: 10000 }), {})
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].count, 10000)
  assert.equal(report.chats[0].code, 'RESOURCE_LIMIT')
  assert.ok(report.chats[0].reasons.includes('RESOURCE_LIMIT'))
})

test('v2: строка длиннее 65536 символов — RESOURCE_LIMIT без записи лишнего', async t => {
  const dir = tempDir(t)
  const messages = [{ service: 'mm', chatId: 'team/general', messageId: 'big', timestamp: NOW.getTime(), timestampMs: NOW.getTime(), kind: 'text', text: 'x'.repeat(65537) }]
  const report = await bridge().runExport(v2Manifest(dir, [v2Chat({ prefetched: { messages } })]), {})
  assert.equal(report.chats[0].code, 'RESOURCE_LIMIT')
  assert.ok(report.chats[0].reasons.includes('RESOURCE_LIMIT'))
})

test('v2: суммарный размер сообщений чата > 8 MiB — RESOURCE_LIMIT', async t => {
  const dir = tempDir(t)
  const messages = Array.from({ length: 130 }, (_, index) => ({
    service: 'mm', chatId: 'team/general', messageId: 'm' + index,
    timestamp: NOW.getTime() - index * 1000, timestampMs: NOW.getTime() - index * 1000,
    kind: 'text', text: 'x'.repeat(65535)
  }))
  const report = await bridge().runExport(v2Manifest(dir, [v2Chat({ prefetched: { messages } })]), {})
  assert.equal(report.chats[0].code, 'RESOURCE_LIMIT')
  assert.ok(report.chats[0].count < 130)
  assert.ok(report.chats[0].reasons.includes('RESOURCE_LIMIT'))
})

test('v2: >1024 ссылок в сообщении — RESOURCE_LIMIT', async t => {
  const dir = tempDir(t)
  const messages = [{ service: 'mm', chatId: 'team/general', messageId: 'links', timestamp: NOW.getTime(), timestampMs: NOW.getTime(), kind: 'text', text: 'x', links: Array.from({ length: 1025 }, (_, index) => 'https://x/' + index) }]
  const report = await bridge().runExport(v2Manifest(dir, [v2Chat({ prefetched: { messages } })]), {})
  assert.equal(report.chats[0].code, 'RESOURCE_LIMIT')
})

test('v2: дубль messageId обнуляет identity и остаётся одной строкой', async t => {
  const dir = tempDir(t)
  const messages = [
    { service: 'mm', chatId: 'team/general', messageId: 'dup', timestamp: NOW.getTime() - 1000, timestampMs: NOW.getTime() - 1000, kind: 'text', text: 'one' },
    { service: 'mm', chatId: 'team/general', messageId: 'dup', timestamp: NOW.getTime() - 2000, timestampMs: NOW.getTime() - 2000, kind: 'text', text: 'two' }
  ]
  const report = await bridge().runExport(v2Manifest(dir, [v2Chat({ prefetched: { messages } })]), {})
  assert.equal(report.chats[0].count, 1)
  assert.equal(report.chats[0].integrity.ok, true)
  assert.ok(report.chats[0].reasons.includes('IDENTITY_UNCONFIRMED'))
})

test('v2: TG prefetched лимит сохраняет первичные поля и omitted', async t => {
  const dir = tempDir(t)
  const messages = Array.from({ length: 60 }, (_, index) => message({
    service: 'tg',
    chatId: '-1001',
    messageId: 'tg:' + index,
    timestamp: new Date(NOW.getTime() - (index + 1) * 60000).toISOString(),
    text: 'tg ' + index
  }))
  const prefetched = {
    messages,
    status: 'ok',
    acquisition: 'limited',
    coverage: 'truncated',
    code: 'TG_MESSAGE_LIMIT',
    reasons: ['TG_MESSAGE_LIMIT'],
    limited: true,
    messageLimit: 60,
    omitted: 36,
    counts: { emitted: 60, undated: 0, omittedOverLimit: 40, omittedInWindow: 36 },
    runId: 'run-window',
    cutoffMs: NOW.getTime()
  }
  const report = await bridge().runExport(v2Manifest(dir, [v2Chat({
    pinId: 'ptg', service: 'tg', chatId: '-1001', title: 'TG чат',
    url: 'https://web.telegram.org/k/#-1001', prefetched
  })], { chatMessageLimit: 60 }), {})
  const chat = report.chats[0]
  assert.equal(chat.status, 'ok')
  assert.equal(chat.count, 60)
  assert.equal(chat.code, 'CHAT_MESSAGE_LIMIT')
  assert.equal(chat.limited, true)
  assert.equal(chat.messageLimit, 60)
  assert.equal(chat.omitted, 36)
  assert.equal(chat.coverage, 'truncated')
  assert.equal(chat.complete, false)
  assert.ok(chat.reasons.includes('TG_MESSAGE_LIMIT'))
  assert.ok(chat.reasons.includes('CHAT_MESSAGE_LIMIT'))
})

test('v2: TG prefetched лимит вне окна не подменяет первичные поля', async t => {
  const dir = tempDir(t)
  const messages = Array.from({ length: 60 }, (_, index) => message({
    service: 'tg',
    chatId: '-1001',
    messageId: 'tg:' + index,
    timestamp: new Date(NOW.getTime() - (index + 1) * 60000).toISOString(),
    text: 'tg ' + index
  }))
  const prefetched = {
    messages,
    status: 'ok',
    acquisition: 'limited',
    coverage: 'truncated',
    code: 'TG_MESSAGE_LIMIT',
    reasons: ['TG_MESSAGE_LIMIT'],
    limited: true,
    messageLimit: 60,
    omitted: 0,
    runId: 'run-window',
    cutoffMs: NOW.getTime()
  }
  const report = await bridge().runExport(v2Manifest(dir, [v2Chat({
    pinId: 'ptg', service: 'tg', chatId: '-1001', title: 'TG чат',
    url: 'https://web.telegram.org/k/#-1001', prefetched
  })], { chatMessageLimit: 60 }), {})
  const chat = report.chats[0]
  assert.equal(chat.count, 60)
  assert.equal(chat.limited, undefined, 'лимит резал только сообщения старше окна глубины')
  assert.equal(chat.omitted, undefined)
  assert.equal(chat.messageLimit, undefined)
  assert.equal(chat.code, null)
    assert.equal(chat.coverage, 'full', 'лимит резал только сообщения вне окна — окно покрыто')
    assert.equal(chat.sourceCoverage, 'full')
    assert.equal(chat.windowCovered, true)
    assert.equal(chat.windowComplete, true)
    assert.equal(chat.complete, true, 'полнота запрошенного окна подтверждена')
    assert.equal(report.complete, true)
    assert.ok(chat.reasons.includes('TG_MESSAGE_LIMIT'))
})

// --- export-integrity -------------------------------------------------------

function sectionFor(messages, extra = {}) {
  return { service: 'mm', title: 'Общий', url: 'https://mm.example.test/team/channels/general', messages, ...extra }
}

function markdownFor(messages, options = {}) {
  const { renderProjectFile } = core('markdown')
  return renderProjectFile({
    project: '14544',
    exportedAt: '2026-11-23T12:00:00+07:00',
    depthDays: 7,
    chatSections: [sectionFor(messages)],
    ...options
  })
}

test('integrity: корректный файл проходит все коды', () => {
  const { verifyFileIntegrity } = core('export-integrity')
  const messages = [
    message({ messageId: 'm1', timestamp: '2026-11-19T10:00:00+07:00' }),
    message({ messageId: 'm2', timestamp: '2026-11-20T10:00:00+07:00' })
  ]
  const verdict = verifyFileIntegrity({ text: markdownFor(messages), sections: [sectionFor(messages)] })
  assert.equal(verdict.ok, true)
  assert.deepEqual(verdict.codes, [])
  assert.equal(verdict.counts.read, 2)
  assert.equal(verdict.counts.file, 2)
})

test('integrity: MISSING_IDS/EXTRA_IDS/DUPLICATE_IDS по ID строк', () => {
  const { verifySectionIntegrity } = core('export-integrity')
  const source = [message({ messageId: 'a' }), message({ messageId: 'b' })]
  assert.deepEqual(verifySectionIntegrity(source, ['a'], 2, 1).codes, ['MISSING_IDS', 'NEWEST_MISSING', 'COUNT_MISMATCH'])
  assert.deepEqual(verifySectionIntegrity(source, ['a', 'b', 'x'], 2, 3).codes, ['EXTRA_IDS', 'COUNT_MISMATCH'])
  assert.deepEqual(verifySectionIntegrity(source, ['a', 'a', 'b'], 2, 3).codes, ['DUPLICATE_IDS', 'COUNT_MISMATCH'])
})

test('integrity: ORDER_NOT_MONOTONIC и хвост undated', () => {
  const { verifySectionIntegrity } = core('export-integrity')
  const source = [
    message({ messageId: 'old', timestamp: '2026-11-19T10:00:00+07:00' }),
    message({ messageId: 'new', timestamp: '2026-11-20T10:00:00+07:00' }),
    message({ messageId: 'undated', timestamp: null })
  ]
  assert.equal(verifySectionIntegrity(source, ['old', 'new', 'undated'], 3, 3).ok, true)
  assert.deepEqual(verifySectionIntegrity(source, ['new', 'old', 'undated'], 3, 3).codes, ['ORDER_NOT_MONOTONIC', 'NEWEST_MISSING'])
  assert.deepEqual(verifySectionIntegrity(source, ['undated', 'old', 'new'], 3, 3).codes, ['ORDER_NOT_MONOTONIC'])
})

test('integrity: NEWEST_MISSING ловит потерю самого нового', () => {
  const { verifySectionIntegrity } = core('export-integrity')
  const source = [
    message({ messageId: 'a', timestamp: '2026-11-19T10:00:00+07:00' }),
    message({ messageId: 'b', timestamp: '2026-11-20T10:00:00+07:00' })
  ]
  assert.deepEqual(verifySectionIntegrity(source, ['a'], 2, 1).codes, ['MISSING_IDS', 'NEWEST_MISSING', 'COUNT_MISMATCH'])
})

test('integrity: COUNT_MISMATCH считает все строки, включая пустой ID', () => {
  const { verifySectionIntegrity } = core('export-integrity')
  const source = [message({ messageId: 'a' })]
  const result = verifySectionIntegrity(source, ['a'], 1, 2)
  assert.deepEqual(result.codes, ['COUNT_MISMATCH'])
})

test('export-integrity: parseMarkdownSections разбирает экранированный ID и служебные секции', () => {
  const { parseMarkdownSections } = core('export-integrity')
  const text = [
    '## Mattermost · Общий',
    '| Время | Автор | Текст и ссылки | Message ID |',
    '|---|---|---|---|',
    '| 2026-11-20 10:00 +07:00 | Иван | a \\| b | m\\|1 |',
    '## MAX · Ошибка',
    'reason: нет данных',
    ''
  ].join('\n')
  const sections = parseMarkdownSections(text)
  assert.equal(sections.length, 2)
  assert.deepEqual(sections[0].ids, ['m|1'])
  assert.equal(sections[0].rows, 1)
  assert.deepEqual(sections[1].ids, [])
})
