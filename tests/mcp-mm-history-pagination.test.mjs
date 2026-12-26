// MM: история чата не обрезается на одной 200-постовой странице источника.
// read_channel отдаёт максимум 200 постов и не имеет курсора, поэтому
// продолжение читается обходом диапазонов дней (mmchat_history_range) вниз до
// начала окна глубины: с дедупликацией, дроблением неподтверждённых интервалов
// и честной остановкой по бюджету P2-13 (время / страницы / байты).
// CHAT_MESSAGE_LIMIT ставится только тогда, когда пользовательский лимит
// действительно отрезал сообщения уже после фильтра глубины.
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
const mm = require(path.join(root, 'mcp-export', 'adapters', 'mm.js'))
const bridgeMain = require(path.join(root, 'mcp-export', 'bridge', 'main.js'))

const DAY_MS = 24 * 60 * 60 * 1000
const CUTOFF_MS = Date.parse('2026-12-16T12:00:00Z')
const DEPTH_DAYS = 7
const WINDOW_START_MS = CUTOFF_MS - DEPTH_DAYS * DAY_MS
const CHAT_ID = 'team/history'
const TITLE = 'История MM'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'mm-history-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function postAt(index, ms) {
  return {
    post_id: 'p' + String(index).padStart(4, '0'),
    author: 'ivan',
    time: new Date(ms).toISOString(),
    text: 'сообщение ' + index,
    root_id: '',
    is_reply: false,
    mentions_me: false,
    edited: false,
    reactions: []
  }
}

// count постов подряд по времени: от fromMs до toMs включительно.
function historyPosts(count, fromMs, toMs) {
  const step = count > 1 ? Math.floor((toMs - fromMs) / (count - 1)) : 0
  return Array.from({ length: count }, (_, index) => postAt(index + 1, fromMs + index * step))
}

function envelope(payload) {
  return { structuredContent: payload, content: [] }
}

// Синтетический MM-коннектор: кто-то, read_channel (последние limit постов,
// без курсора) и history_range (полный диапазон дней или truncated).
// handler отдаёт уже развёрнутый ответ инструмента; обёртка CallToolResult
// нужна только мосту.
function mmConnector(posts, options = {}) {
  const calls = []
  function handler(tool, args) {
    calls.push({ tool, args: structuredClone(args) })
    if (tool === 'mmchat_whoami') return { timezone: 'UTC' }
    if (tool === 'mmchat_read_channel') {
      const limit = Number.isSafeInteger(args.limit) && args.limit > 0 ? args.limit : 200
      return { count: Math.min(limit, posts.length), posts: posts.slice(-limit) }
    }
    if (tool === 'mmchat_history_range') {
      const after = Date.parse(args.after + 'T00:00:00Z')
      const before = Date.parse(args.before + 'T00:00:00Z')
      const inRange = posts.filter(post => {
        const ms = Date.parse(post.time)
        return ms >= after && ms < before
      })
      const days = Math.round((before - after) / DAY_MS)
      const truncated = !!options.truncateMultiDayRanges && days > 1
      return {
        count: inRange.length,
        coverage: truncated ? 'truncated' : 'full',
        reason: truncated ? 'page 2: UPSTREAM_ERROR' : null,
        posts: inRange
      }
    }
    throw new Error('unexpected tool: ' + tool)
  }
  const client = {
    async request(method, params) {
      assert.equal(method, 'tools/call')
      return envelope(handler(params.name, params.arguments || {}))
    },
    async close() {}
  }
  return { client, handler, calls }
}

function manifestFor(dir, options = {}) {
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'mm-history-run',
    exportedAt: '2026-12-16T12:00:00+00:00',
    exportDir: dir,
    depthDays: options.depthDays === undefined ? DEPTH_DAYS : options.depthDays,
    chatMessageLimit: options.chatMessageLimit === undefined ? 1000 : options.chatMessageLimit,
    chats: [{
      pinId: 'mm-history',
      service: 'mm',
      chatId: CHAT_ID,
      title: TITLE,
      url: 'mattermost://' + CHAT_ID,
      projects: ['14544']
    }]
  }
}

const MM_TOOLS = ['mmchat_whoami', 'mmchat_read_channel', 'mmchat_history_range']

function registryFor(tools = MM_TOOLS) {
  return {
    version: 1,
    connectors: {
      mm: { mode: 'existing', command: process.execPath, args: [], env: {}, tools }
    }
  }
}

async function runBridge(dir, options = {}) {
  const { client, calls } = mmConnector(options.posts, options)
  const report = await bridgeMain.runExport(manifestFor(dir, options.manifest), {
    adapters: { mm },
    registry: registryFor(options.tools),
    createClient: () => client,
    log: () => {},
    now: new Date(CUTOFF_MS),
    ...(options.chatTimeoutMs ? { chatTimeoutMs: options.chatTimeoutMs } : {})
  })
  return { report, calls }
}

function contentIds(content) {
  return [...content.matchAll(/p\d{4}/g)].map(match => match[0])
}

test('MM: глубина 7 дней, >200 сообщений — обход дней собирает всю историю окна', async t => {
  const dir = tempDir(t)
  // 600 постов внутри окна глубины: страница read_channel (200) — не история.
  const posts = historyPosts(600, WINDOW_START_MS + 30 * 60 * 1000, CUTOFF_MS - 60 * 1000)
  const { report, calls } = await runBridge(dir, { posts })

  const chat = report.chats[0]
  assert.equal(chat.status, 'ok')
  assert.ok(chat.count > 200, 'страница источника не должна ограничивать окно: ' + chat.count)
  assert.equal(chat.count, 600, 'собраны все сообщения окна глубины')
  assert.equal(chat.excludedAfterCutoff, 0)
  assert.equal(chat.depth.clipped, false, 'в окне нет сообщений старше глубины')
  assert.equal(chat.limited, undefined, 'пользовательский лимит 1000 не применялся')
  assert.equal(chat.code, null, 'без метки лимита и без обрезки глубины')
  assert.equal(chat.reasons.includes('UPSTREAM_LAST_N_ONLY'), false, 'история продолжена за 200 постов')
  assert.equal(chat.reasons.includes('CHAT_MESSAGE_LIMIT'), false)

  const rangeCalls = calls.filter(call => call.tool === 'mmchat_history_range')
  assert.ok(rangeCalls.length >= 1, 'продолжение читается диапазонами дней')
  for (const call of rangeCalls) {
    assert.ok(call.args.after >= '2026-12-09', 'обход не уходит старше окна глубины: ' + call.args.after)
    assert.equal(call.args.include_thread_context, false)
  }

  const content = fs.readFileSync(report.files[0].path, 'utf8')
  const ids = contentIds(content)
  assert.equal(ids.length, 600, 'в файле ровно все сообщения окна, без потерь и дублей')
  assert.deepEqual(ids, [...ids].sort(), 'порядок строк монотонный (от старых к новым)')
  assert.equal(new Set(ids).size, ids.length, 'дублей в файле нет')
})

test('MM: настоящий пользовательский лимит режет окно и помечается CHAT_MESSAGE_LIMIT', async t => {
  const dir = tempDir(t)
  // 1500 сообщений внутри окна при лимите 500: лимит применяется после
  // глубины и не подменяется бюджетом чтения (2×500 = 1000 прочитанных).
  const posts = historyPosts(1500, WINDOW_START_MS + 30 * 60 * 1000, CUTOFF_MS - 60 * 1000)
  const { report } = await runBridge(dir, { posts, manifest: { chatMessageLimit: 500 } })

  const chat = report.chats[0]
  assert.equal(chat.status, 'ok')
  assert.equal(chat.count, 500, 'в файле ровно пользовательский лимит')
  assert.equal(chat.limited, true)
  assert.equal(chat.messageLimit, 500)
  assert.equal(chat.code, 'CHAT_MESSAGE_LIMIT')
  assert.ok(chat.reasons.includes('CHAT_MESSAGE_LIMIT'))
  assert.equal(chat.reasons.includes('RESOURCE_MESSAGE_LIMIT'), false, 'бюджет чтения не подменяет лимит')

  const content = fs.readFileSync(report.files[0].path, 'utf8')
  const ids = contentIds(content)
  assert.equal(ids.length, 500)
  assert.deepEqual(ids, [...ids].sort(), 'порядок монотонный')
  assert.equal(ids[0], 'p1001', 'сохранены самые новые 500 сообщений окна')
  assert.equal(ids[ids.length - 1], 'p1500')
})

test('MM: неподтверждённый интервал дробится и собирается целиком', async t => {
  const posts = historyPosts(600, WINDOW_START_MS + 30 * 60 * 1000, CUTOFF_MS - 60 * 1000)
  const { handler, calls } = mmConnector(posts, { truncateMultiDayRanges: true })
  const result = await mm({
    service: 'mm',
    chatId: CHAT_ID,
    title: TITLE
  }, {
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'mm-history-split',
    chatMessageLimit: 1000,
    windowStartMs: WINDOW_START_MS,
    timezone: 'UTC',
    tools: MM_TOOLS,
    async request(tool, args) { return handler(tool, args) }
  })

  assert.equal(result.messages.length, 600, 'дробление интервалов не теряет сообщения')
  assert.equal(new Set(result.messages.map(message => message.messageId)).size, 600)
  assert.equal(result.limited, undefined, 'бюджет и дробление не подменяют пользовательский лимит')
  assert.equal(result.acquisition, 'unknown', 'EOF не доказан, но история окна прочитана')
  assert.equal(result.coverage, 'truncated')
  assert.ok(result.reasons.includes('RANGE_INTERVAL_SPLIT'), 'неподтверждённый интервал назван')
  assert.equal(result.reasons.includes('UPSTREAM_LAST_N_ONLY'), false)
  assert.equal(result.reasons.includes('UPSTREAM_RANGE_UNCONFIRMED'), false)
  // Дробление идёт по дням и внутри окна глубины.
  const rangeCalls = calls.filter(call => call.tool === 'mmchat_history_range')
  assert.ok(rangeCalls.length > 1)
  for (const call of rangeCalls) assert.ok(call.args.after >= '2026-12-09')
})

// Детерминированные часы для бюджетных проверок: время двигается только
// явно, таймеры срабатывают при advance. Реальный планировщик не участвует.
function fakeClock() {
  let now = 0
  let sequence = 0
  const timers = new Map()
  function runDue() {
    const due = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)
    for (const [id, timer] of due) {
      if (timer.at > now) break
      timers.delete(id)
      timer.fn()
    }
  }
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++sequence
      timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    advance(ms) { now += ms; runDue() }
  }
}

function adapterContext(posts, options = {}) {
  const { handler, calls } = mmConnector(posts, options)
  const windowStartMs = options.windowStartMs === undefined ? WINDOW_START_MS : options.windowStartMs
  const ctx = {
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'mm-history-budget',
    // Фиксируем календарные часы: обход диапазона не должен зависеть от даты
    // запуска теста.
    now: new Date(CUTOFF_MS),
    chatMessageLimit: options.chatMessageLimit === undefined ? 1000 : options.chatMessageLimit,
    windowStartMs,
    timezone: 'UTC',
    tools: MM_TOOLS,
    ...(options.resourceLimits ? { resourceLimits: options.resourceLimits } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    async request(tool, args) {
      return handler(tool, args)
    }
  }
  return { ctx, calls }
}

test('MM: исчерпанный бюджет страниц — partial с точным кодом, а не лимит сообщений', async t => {
  // 30 дней истории: обход окна требует нескольких диапазонов, бюджет режет его.
  const windowStartMs = CUTOFF_MS - 30 * DAY_MS
  const posts = historyPosts(1200, windowStartMs + 30 * 60 * 1000, CUTOFF_MS - 60 * 1000)
  const { ctx, calls } = adapterContext(posts, {
    windowStartMs,
    resourceLimits: { maxMessages: 2000, maxPages: 2, maxBytes: 8 * 1024 * 1024, timeoutMs: 2000, deadlineMs: 5000 }
  })
  const result = await mm({ service: 'mm', chatId: CHAT_ID, title: TITLE }, ctx)

  assert.equal(calls.length, 2, 'ровно бюджет страниц: страница канала + один диапазон')
  assert.equal(result.counts.pages, 2)
  assert.ok(result.messages.length > 200, 'прочитанный префикс больше одной страницы источника')
  assert.equal(result.acquisition, 'partial')
  assert.equal(result.coverage, 'truncated')
  assert.equal(result.limited, undefined, 'бюджет чтения не выдаётся за пользовательский лимит')
  assert.ok(result.reasons.includes('RESOURCE_PAGE_LIMIT'), 'назван точный предел')
  assert.ok(result.reasons.includes('RESOURCE_LIMIT'))
})

test('MM: исчерпанный бюджет байтов — partial с RESOURCE_BYTE_LIMIT', async t => {
  const posts = historyPosts(600, WINDOW_START_MS + 30 * 60 * 1000, CUTOFF_MS - 60 * 1000)
  const { ctx, calls } = adapterContext(posts, {
    resourceLimits: { maxMessages: 1000, maxPages: 100, maxBytes: 1024, timeoutMs: 2000, deadlineMs: 5000 }
  })
  const result = await mm({ service: 'mm', chatId: CHAT_ID, title: TITLE }, ctx)

  assert.equal(calls.length, 1, 'байтовый предел останавливает чтение после первой страницы')
  assert.equal(result.messages.length, 200, 'полученная страница сохранена')
  assert.equal(result.acquisition, 'partial')
  assert.equal(result.limited, undefined)
  assert.ok(result.reasons.includes('RESOURCE_BYTE_LIMIT'))
  assert.ok(result.reasons.includes('RESOURCE_LIMIT'))
})

test('MM: исчерпанный бюджет времени — partial с RESOURCE_TIME_LIMIT', async t => {
  const posts = historyPosts(600, WINDOW_START_MS + 30 * 60 * 1000, CUTOFF_MS - 60 * 1000)
  // Раньше здесь были реальные 120 мс сна и deadline 40 мс: на загруженном
  // планировщике первый запрос мог занять весь бюджет, и calls.length становился
  // 1 вместо 2. Теперь время двигают фейковые часы внутри запроса диапазона.
  const clock = fakeClock()
  const { ctx, calls } = adapterContext(posts, {
    clock,
    resourceLimits: { maxMessages: 1000, maxPages: 100, maxBytes: 8 * 1024 * 1024, timeoutMs: 500, deadlineMs: 40 }
  })
  const request = ctx.request
  ctx.request = async (tool, args) => {
    if (tool === 'mmchat_history_range') clock.advance(1000)
    return request(tool, args)
  }
  const result = await mm({ service: 'mm', chatId: CHAT_ID, title: TITLE }, ctx)

  assert.equal(calls.length, 2, 'после истечения бюджета времени новых запросов нет')
  assert.equal(result.messages.length, 200, 'прочитанная страница сохранена')
  assert.equal(result.acquisition, 'partial')
  assert.equal(result.limited, undefined)
  assert.ok(result.reasons.includes('RESOURCE_TIME_LIMIT'))
  assert.equal(result.reasons.includes('CHAT_MESSAGE_LIMIT'), false)
})

test('MM: лимит 50 при трёх сообщениях в окне не даёт ложного CHAT_MESSAGE_LIMIT', async t => {
  const dir = tempDir(t)
  // 200 постов на странице источника, но внутри 7-дневного окна только 3:
  // объём сбора не является применённым пользовательским лимитом.
  const old = historyPosts(197, CUTOFF_MS - 60 * DAY_MS, CUTOFF_MS - 10 * DAY_MS)
  const fresh = historyPosts(3, CUTOFF_MS - 3 * 60 * 60 * 1000, CUTOFF_MS - 60 * 1000)
    .map((post, index) => ({ ...post, post_id: 'p9' + String(index + 1).padStart(3, '0') }))
  const { report } = await runBridge(dir, {
    posts: [...old, ...fresh],
    manifest: { chatMessageLimit: 50 }
  })

  const chat = report.chats[0]
  assert.equal(chat.status, 'ok')
  assert.equal(chat.count, 3, 'в файле ровно три сообщения окна')
  assert.equal(chat.excludedByDepth, 197, 'старые посты отсечены глубиной, а не лимитом')
  assert.equal(chat.limited, undefined, 'пользовательский лимит 50 не применялся')
  assert.equal(chat.code, 'DEPTH_WINDOW', 'код называет обрезку глубины, а не лимит сообщений')
  assert.equal(chat.reasons.includes('CHAT_MESSAGE_LIMIT'), false)
  assert.equal(chat.reasons.includes('UPSTREAM_LAST_N_ONLY'), false, 'обход окна глубины завершён')
  assert.equal(report.notes.some(note => note.includes('CHAT_MESSAGE_LIMIT')), false)
  assert.equal(report.truncated, true)

  const content = fs.readFileSync(report.files[0].path, 'utf8')
  assert.equal(contentIds(content).length, 3)
  assert.equal(content.includes('CHAT_MESSAGE_LIMIT'), false)
})
