// app-export-adapters.mjs — адаптеры выгрузки на синтетических ответах.
// Реальные mcp-export/adapters/{mm,max,ydx}.js исполняются с поддельным ctx:
// ни коннектор, ни сеть, ни профиль не участвуют. TG в mcp-export не имеет
// адаптера: чат приходит prefetched-окном из renderer — его синтетические
// формы проверяются в app-export-bridge.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { YDX_CHAT_ID, YDX_CHAT_TITLE, ydxFavoriteChats, ydxItem } from './fixtures/ydx-responses.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function adapter(name) {
  return require(path.join(root, 'mcp-export', 'adapters', name + '.js'))
}

test('index: TG не имеет адаптера в mcp-export — только prefetched-окно', () => {
  const index = require(path.join(root, 'mcp-export', 'adapters', 'index.js'))
  assert.deepEqual(Object.keys(index).sort(), ['max', 'mm', 'ydx'])
  assert.equal(index.tg, undefined)
})

const NOW = Date.parse('2026-11-23T04:45:00Z')
const DAY = 24 * 60 * 60 * 1000
const WINDOW_START = NOW - 7 * DAY

function mmTarget(overrides = {}) {
  return {
    pinId: 'pin-1',
    service: 'mm',
    chatId: 'astra/town-square',
    title: 'Общий',
    url: 'https://mm.example.test/astra/channels/town-square',
    projects: ['14544'],
    ...overrides
  }
}

function ctxFor(responder, overrides = {}) {
  const calls = []
  const ctx = {
    limit: 200,
    windowStartMs: WINDOW_START,
    now: new Date(NOW),
    timezone: 'Asia/Novosibirsk',
    tools: [],
    async request(toolName, args) {
      calls.push({ toolName, args: JSON.parse(JSON.stringify(args === undefined ? null : args)) })
      return responder(toolName, args)
    },
    ...overrides
  }
  return { ctx, calls }
}

const fail = (code, message = code) => Object.assign(new Error(message), { code })
const post = (overrides = {}) => ({
  post_id: 'p1', author: 'Иван', time: '2026-11-22T10:00:00+07:00', text: 'привет', ...overrides
})
// Страница источника отдаёт не больше 200 постов: только такая страница
// считается «обрезанной» и требует обхода диапазонов дней (0.6.1).
const bigPage = (count) => Array.from({ length: count }, (_, index) => post({
  post_id: 'p' + index,
  time: new Date(NOW - index * 60 * 1000).toISOString()
}))

// --- Mattermost: выбор инструмента ------------------------------------------

test('mm: без range/day_summary читает read_channel с limit и include_thread_replies', async () => {
  const { ctx, calls } = ctxFor(() => ({ posts: [post()], count: 1 }))
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.deepEqual(calls, [{ toolName: 'mmchat_read_channel', args: { channel: 'town-square', team: 'astra', limit: 200, include_thread_replies: true } }])
  assert.equal(result.coverage, 'full')
  assert.equal(result.messages.length, 1)
})

test('mm: hasTool важнее статического tools и выбирает history_range', async () => {
  const { ctx, calls } = ctxFor(tool => tool === 'mmchat_whoami'
    ? { timezone: 'UTC' }
    : { posts: [post({ time: '2026-11-22T10:00:00Z' })], coverage: 'full', count: 1 }, {
    tools: ['mmchat_day_summary'],
    hasTool: name => name === 'mmchat_history_range'
  })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.deepEqual(calls.map(call => call.toolName), ['mmchat_history_range'])
  assert.equal(calls[0].args.after, '2026-11-16')
  assert.equal(calls[0].args.before, '2026-11-24')
  assert.equal(result.coverage, 'full')
  assert.equal(result.timezone, 'Asia/Novosibirsk')
})

test('mm: range без подтверждённого timezone — TIMEZONE_UNCONFIRMED, без запроса range', async () => {
  const { ctx, calls } = ctxFor(() => ({ posts: [], coverage: 'full' }), { timezone: '', tools: ['mmchat_history_range'] })
  await assert.rejects(adapter('mm')(mmTarget(), ctx), error => error.code === 'TIMEZONE_UNCONFIRMED')
  assert.deepEqual(calls, [])
})

test('mm: day_summary собирает дни, но честно даёт truncated fallback', async () => {
  const { ctx, calls } = ctxFor((tool, args) => {
    assert.equal(tool, 'mmchat_day_summary')
    return {
      conversations: [{
        root: post({ post_id: 'root-' + args.date, time: `${args.date}T09:00:00+07:00` }),
        replies: [post({ post_id: 'reply-' + args.date, time: `${args.date}T10:00:00+07:00` })]
      }],
      coverage: 'full'
    }
  }, { tools: ['mmchat_day_summary'] })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(calls.length, 8, 'неделя + границы дней: 8 календарных страниц')
  assert.equal(result.messages.length, 16)
  assert.equal(result.coverage, 'truncated')
  assert.match(result.reason, /mmchat_history_range unavailable/)
})

test('mm: day_summary пропускает root_from_earlier и разбирает replies', async () => {
  const { ctx } = ctxFor(() => ({
    conversations: [
      { root: post({ post_id: 'old-root' }), root_from_earlier: true, replies: [post({ post_id: 'r1' })] },
      { root: post({ post_id: 'root' }), replies: [post({ post_id: 'r2' })] }
    ],
    coverage: 'full'
  }), { tools: ['mmchat_day_summary'] })
  const result = await adapter('mm')(mmTarget({}), ctx)
  assert.deepEqual(result.messages.map(message => message.messageId), ['r1', 'root', 'r2'])
})

test('mm: day_summary с ошибкой дня после собранного сохраняет префикс и причину', async () => {
  let day = 0
  const { ctx } = ctxFor(() => {
    day += 1
    if (day === 2) throw fail('REQUEST_TIMEOUT')
    return { conversations: [{ root: post({ post_id: 'day-' + day }) }], coverage: 'full' }
  }, { tools: ['mmchat_day_summary'] })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.messages.length, 1)
  assert.equal(result.coverage, 'truncated')
  assert.match(result.reason, /день \d{4}-\d{2}-\d{2}: REQUEST_TIMEOUT/)
})

test('mm: day_summary с ошибкой первого дня пробрасывает код', async () => {
  const { ctx } = ctxFor(() => { throw fail('TOOL_ERROR') }, { tools: ['mmchat_day_summary'] })
  await assert.rejects(adapter('mm')(mmTarget(), ctx), error => error.code === 'TOOL_ERROR')
})

test('mm: диапазон больше 32 календарных дней — PAGINATION_LIMIT', async () => {
  const { ctx, calls } = ctxFor(() => ({ conversations: [] }), {
    tools: ['mmchat_day_summary'],
    windowStartMs: NOW - 40 * DAY
  })
  await assert.rejects(adapter('mm')(mmTarget(), ctx), error => error.code === 'PAGINATION_LIMIT')
  assert.deepEqual(calls, [])
})

test('mm: причина усечения — только фиксированный текст, не произвольный', async () => {
  const { ctx } = ctxFor(() => ({ posts: [post()], coverage: 'truncated', reason: 'page 12: UPSTREAM_ERROR' }), { tools: ['mmchat_history_range'] })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.reason, 'page 12: UPSTREAM_ERROR')
  const secret = ctxFor(() => ({ posts: [post()], coverage: 'truncated', reason: 'token=SUPER-SECRET-123456' }), { tools: ['mmchat_history_range'] })
  const filtered = await adapter('mm')(mmTarget(), secret.ctx)
  assert.equal(filtered.reason, 'UPSTREAM_PARTIAL')
})

test('mm: ответ range без coverage — MALFORMED_RESPONSE', async () => {
  const { ctx } = ctxFor(tool => tool === 'mmchat_whoami' ? { timezone: 'UTC' } : { posts: [] }, {
    tools: ['mmchat_history_range']
  })
  await assert.rejects(adapter('mm')(mmTarget(), ctx), error => error.code === 'MALFORMED_RESPONSE')
})

test('mm: все формы неверного chatId дают BAD_CHAT_ID', async () => {
  for (const chatId of ['', 'astra', 'astra/', '/general', 'astra/@']) {
    const { ctx } = ctxFor(() => ({ posts: [] }))
    await assert.rejects(adapter('mm')(mmTarget({ chatId }), ctx), error => error.code === 'BAD_CHAT_ID', JSON.stringify(chatId))
  }
})

test('mm: timestamp без timezone остаётся undated, с явным offset сохраняется', async () => {
  const { ctx } = ctxFor(() => ({
    posts: [
      post({ post_id: 'a', time: '2026-11-22T10:00:00' }),
      post({ post_id: 'b', time: '2026-11-22T10:00:00+07:00' })
    ],
    count: 2
  }), { timezone: '' })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.messages.find(message => message.messageId === 'a').timestamp, null)
  assert.equal(result.messages.find(message => message.messageId === 'b').timestamp, '2026-11-22T10:00:00+07:00')
})

test('mm: HTML ссылка в тексте и декодирование сущностей', async () => {
  const { ctx } = ctxFor(() => ({
    posts: [post({ text: '<p>A &amp; B</p><a href="https://x.test/1">ссылка</a><br>C' })],
    count: 1
  }))
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.messages[0].text, 'A & B\nссылка (https://x.test/1)\nC')
  assert.deepEqual(result.messages[0].links, ['https://x.test/1'])
})

test('mm: пустой author становится тире, пустой text допустим', async () => {
  const { ctx } = ctxFor(() => ({ posts: [post({ author: '  ', text: '' })], count: 1 }))
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.messages[0].author, '—')
  assert.equal(result.messages[0].text, '')
})

// --- Mattermost all_history --------------------------------------------------

function mmAllCtx(responder, overrides = {}) {
  return ctxFor(responder, {
    scope: 'all_history',
    cutoffMs: NOW,
    runId: 'run-1',
    ...overrides
  })
}

test('mm all: без cutoff/runId — status error и INVALID_REQUEST', async () => {
  const { ctx } = ctxFor(() => ({}), { scope: 'all_history', cutoffMs: undefined, runId: undefined })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.acquisition, 'error')
  assert.ok(result.reasons.includes('INVALID_REQUEST'))
  assert.deepEqual(result.messages, [])
})

test('mm all: отменённый signal до старта — cancelled и без запросов', async () => {
  const controller = new AbortController()
  controller.abort()
  const { ctx, calls } = mmAllCtx(() => ({ posts: [] }), { signal: controller.signal })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.acquisition, 'cancelled')
  assert.ok(result.reasons.includes('CANCELLED'))
  assert.equal(calls.length, 0)
})

test('mm all: два пустых чтения подтверждают пустой чат', async () => {
  const { ctx, calls } = mmAllCtx(() => ({ posts: [], count: 0 }), { tools: [] })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.emptyConfirmed, true)
  assert.equal(result.coverage, 'empty')
  assert.ok(result.reasons.includes('EMPTY_CONFIRMED') === false)
  assert.equal(calls.filter(call => call.toolName === 'mmchat_read_channel').length, 2)
  assert.equal(result.counts.emptyResponses, 2)
})

test('mm all: второе чтение с ошибкой не подтверждает пустоту', async () => {
  let reads = 0
  const { ctx } = mmAllCtx(() => {
    reads += 1
    if (reads === 2) throw fail('REQUEST_TIMEOUT')
    return { posts: [], count: 0 }
  })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(Boolean(result.emptyConfirmed), false)
  assert.equal(result.acquisition, 'error')
  assert.ok(result.reasons.includes('REQUEST_TIMEOUT'))
})

test('mm all: непустой второй ответ не подтверждает пустоту', async () => {
  let reads = 0
  const { ctx } = mmAllCtx(() => {
    reads += 1
    return reads === 1 ? { posts: [], count: 0 } : { posts: [post()], count: 1 }
  })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(Boolean(result.emptyConfirmed), false)
  assert.equal(result.acquisition, 'unknown')
})

test('mm all: chatMessageLimit останавливает чтение и помечает limited', async () => {
  const { ctx, calls } = mmAllCtx(() => ({ posts: [post({ post_id: 'p1' }), post({ post_id: 'p2' }), post({ post_id: 'p3' })], count: 3 }), { chatMessageLimit: 2 })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.limited, true)
  assert.equal(result.messages.length, 3, 'адаптер отдаёт прочитанное, финальный лимит применяет мост')
  assert.equal(calls.length, 1, 'дальше не листает')
})

test('mm all: дубликат версии отбрасывается, конфликт версий сохраняется с причиной', async () => {
  const { ctx } = mmAllCtx(() => ({
    posts: [
      post({ post_id: 'same', text: 'версия 1' }),
      post({ post_id: 'same', text: 'версия 1' }),
      post({ post_id: 'same', text: 'версия 2' }),
      post({ post_id: 'other', text: 'другой' })
    ],
    count: 4
  }))
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.deepEqual(result.messages.map(message => message.text), ['версия 1', 'версия 2', 'другой'])
  assert.equal(result.counts.duplicates, 1)
  assert.ok(result.reasons.includes('MESSAGE_VERSION_CONFLICT'))
})

test('mm all: сообщение без id сохраняется с MESSAGE_ID_UNPROVEN и без messageId', async () => {
  const { ctx } = mmAllCtx(() => ({ posts: [{ author: 'A', time: '2026-11-22T10:00:00+07:00', text: 'без id' }], count: 1 }))
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].messageId, null)
  assert.ok(result.reasons.includes('MESSAGE_ID_UNPROVEN'))
})

test('mm all: resource maxMessages ограничивает и даёт partial', async () => {
  const { ctx } = mmAllCtx(() => ({ posts: [post({ post_id: 'a' }), post({ post_id: 'b' }), post({ post_id: 'c' })], count: 3 }), {
    resourceLimits: { maxMessages: 2 }
  })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.acquisition, 'partial')
  assert.ok(result.reasons.includes('RESOURCE_MESSAGE_LIMIT'))
  // Бюджет окна проверяется на границе страницы: уже полученный ответ не режется
  // посередине, иначе терялись бы самые новые сообщения этой страницы.
  assert.equal(result.messages.length, 3)
})

test('mm all: бюджет окна останавливает чтение следующих страниц', async () => {
  // 0.6.1 (1f195ef): страница в 200 постов больше не обрезает историю — она
  // читается целиком, а бюджет окна закрывает пагинацию на её границе.
  const { ctx, calls } = mmAllCtx(() => ({ posts: bigPage(200), count: 200 }), {
    resourceLimits: { maxMessages: 2 },
    tools: ['mmchat_history_range']
  })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.acquisition, 'partial')
  assert.ok(result.reasons.includes('RESOURCE_MESSAGE_LIMIT'))
  assert.equal(result.messages.length, 200, 'полученная страница сохранена целиком')
  assert.deepEqual(calls.map(call => call.toolName), ['mmchat_read_channel'], 'диапазоны после бюджета не читаются')
})

test('mm all: страничный курсор собирает страницы и ловит цикл курсора', async () => {
  const pages = [
    { posts: [post({ post_id: 'a' })], next_cursor: 'c1' },
    { posts: [post({ post_id: 'b' })], next_cursor: 'c1' }
  ]
  let index = 0
  const { ctx } = mmAllCtx(() => pages[Math.min(index++, pages.length - 1)], {
    historyPage: async () => pages[Math.min(index++, pages.length - 1)]
  })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.deepEqual(result.messages.map(message => message.messageId), ['a', 'b'])
  assert.equal(result.acquisition, 'partial')
  assert.ok(result.reasons.includes('CURSOR_CYCLE'))
})

test('mm all: страница с next_cursor не-строкой — MALFORMED_RESPONSE', async () => {
  let served = false
  const { ctx } = mmAllCtx(() => ({ posts: [post()], next_cursor: 42 }), {
    historyPage: async () => {
      if (served) return { posts: [], next_cursor: null }
      served = true
      return { posts: [post()], next_cursor: 42 }
    }
  })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.acquisition, 'partial')
  assert.ok(result.reasons.includes('MALFORMED_RESPONSE'))
})

test('mm all: page_limit страницы — RESOURCE_PAGE_LIMIT', async () => {
  const { ctx } = mmAllCtx(() => ({}), {
    historyPage: async () => ({ posts: [post()], page_limit: true, next_cursor: 'more' }),
    hasTool: name => name === 'mmchat_history_page'
  })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.acquisition, 'partial')
  assert.ok(result.reasons.includes('RESOURCE_PAGE_LIMIT'))
})

test('mm all: range-ошибка после префикса сохраняет прочитанное и даёт partial', async () => {
  // Обход диапазонов начинается только после полной 200-постовой страницы:
  // короткая страница — это вся история канала (0.6.1).
  const { ctx } = mmAllCtx((tool) => {
    if (tool === 'mmchat_read_channel') return { posts: bigPage(200), count: 200 }
    if (tool === 'mmchat_history_range') throw fail('REQUEST_TIMEOUT')
    return { timezone: 'UTC' }
  }, { tools: ['mmchat_whoami', 'mmchat_history_range'] })
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.messages.length, 200, 'прочитанный префикс сохранён')
  assert.equal(result.acquisition, 'partial')
  assert.ok(result.reasons.includes('REQUEST_TIMEOUT') || result.reasons.includes('RANGE_INTERVAL_SPLIT'))
})

test('mm all: отмена signal во время запроса — cancelled', async () => {
  const controller = new AbortController()
  const { ctx } = mmAllCtx(() => new Promise((resolve) => {
    setTimeout(() => resolve({ posts: [], count: 0 }), 50)
  }), { signal: controller.signal })
  const pending = adapter('mm')(mmTarget(), ctx)
  setImmediate(() => controller.abort())
  const result = await pending
  assert.equal(result.acquisition, 'cancelled')
})

test('mm: HTML-сущности, списки и неизвестная сущность', async () => {
  const { ctx } = ctxFor(() => ({
    posts: [post({ text: '<ul><li>A &laquo;X&raquo;</li><li>B &#65; &#x42; &unknown;</li></ul>' })],
    count: 1
  }))
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.equal(result.messages[0].text, '- A «X»\n- B A B &unknown;')
})

test('mm: некорректная IANA timezone — TIMEZONE_UNCONFIRMED', async () => {
  const { ctx } = ctxFor(() => ({ posts: [], coverage: 'full' }), { timezone: 'Bad/Zone', tools: ['mmchat_history_range'] })
  await assert.rejects(adapter('mm')(mmTarget(), ctx), error => error.code === 'TIMEZONE_UNCONFIRMED')
})

test('mm all: короткая страница — вся история, range-обход не нужен', async () => {
  // 0.6.1 (1f195ef): read_channel отдаёт до 200 постов и не имеет курсора.
  // Страница короче 200 — это вся история канала, поэтому обход диапазонов
  // не запускается, а полнота не объявляется доказанной (acquisition unknown).
  const { ctx, calls } = ctxFor(() => ({}), { scope: 'all_history', cutoffMs: NOW, runId: 'r', timezone: 'UTC', tools: ['mmchat_history_range'] })
  ctx.request = async (tool, args) => {
    calls.push({ toolName: tool, args })
    if (tool === 'mmchat_read_channel') return { posts: [post({ post_id: 'prefix' })], count: 1 }
    if (tool === 'mmchat_history_range') throw new Error('range не должен запрашиваться')
    return {}
  }
  const result = await adapter('mm')(mmTarget(), ctx)
  assert.deepEqual(calls.map(call => call.toolName), ['mmchat_read_channel'])
  assert.equal(result.messages.length, 1)
  assert.equal(result.acquisition, 'unknown')
  assert.equal(result.reasons.includes('UPSTREAM_LAST_N_ONLY'), false)
  assert.ok(result.reasons.includes('EOF_UNPROVEN'), 'полнота не доказана')
})

test('mm all: полная 200-постовая страница продолжается обходом диапазонов', async () => {
  // Тот же 0.6.1: страница ровно в 200 постов может быть обрезана, поэтому
  // ниже неё читаются диапазоны дней — по одному запросу на интервал.
  const { ctx, calls } = mmAllCtx((tool) => {
    if (tool === 'mmchat_read_channel') return { posts: bigPage(200), count: 200 }
    if (tool === 'mmchat_history_range') return { posts: [], count: 0, coverage: 'full' }
    return {}
  }, { tools: ['mmchat_history_range'] })
  const result = await adapter('mm')(mmTarget(), ctx)
  const rangeCalls = calls.filter(call => call.toolName === 'mmchat_history_range')
  assert.ok(rangeCalls.length >= 1, 'диапазоны запрошены')
  assert.equal(rangeCalls[0].args.before, '2026-11-24', 'обход начинается с дня после самого старого поста префикса')
  assert.equal(result.acquisition, 'unknown', 'обход окна не выдаётся за доказанную полноту')
})

test('mm: day_summary с некорректной conversation — MALFORMED_RESPONSE', async () => {
  const { ctx } = ctxFor(() => ({ conversations: [null], coverage: 'full' }), { tools: ['mmchat_day_summary'] })
  await assert.rejects(adapter('mm')(mmTarget(), ctx), error => error.code === 'MALFORMED_RESPONSE')
})

// --- MAX -------------------------------------------------------------------

function maxTarget(overrides = {}) {
  return { pinId: 'pmax', service: 'max', chatId: '123456', title: 'MAX чат', url: 'https://web.max.ru/123456', projects: ['14544'], ...overrides }
}

test('max: BAD_CHAT_ID для пустого идентификатора', async () => {
  const { ctx } = ctxFor(() => ({}))
  for (const chatId of ['', '   ', null, undefined]) {
    await assert.rejects(adapter('max')(maxTarget({ chatId }), ctx), error => error.code === 'BAD_CHAT_ID')
  }
})

test('max: limit берётся из chatMessageLimit, но не больше 10000', async () => {
  const { ctx, calls } = ctxFor(() => ({ messages: [], chat_id: 1 }), { chatMessageLimit: 50000 })
  await adapter('max')(maxTarget(), ctx)
  assert.deepEqual(calls[0], { toolName: 'max_read_history', args: { chat: '123456', limit: 10000 } })
})

test('max: без chatMessageLimit используется ctx.limit', async () => {
  const { ctx, calls } = ctxFor(() => ({ messages: [], chat_id: 1 }), { limit: 77 })
  await adapter('max')(maxTarget(), ctx)
  assert.equal(calls[0].args.limit, 77)
})

test('max: chat_id из ответа имеет приоритет, пустой — исходный chat', async () => {
  const { ctx } = ctxFor(() => ({ chat_id: 999, messages: [{ index: 0, text: 'x', timestamp: 1700000000 }] }))
  const one = await adapter('max')(maxTarget(), ctx)
  assert.equal(one.messages[0].messageId, 'max:999:0')
  const empty = ctxFor(() => ({ chat_id: null, messages: [{ index: 1, text: 'x', timestamp: null }] }))
  const two = await adapter('max')(maxTarget(), empty.ctx)
  assert.equal(two.messages[0].messageId, 'max:123456:1')
})

test('max: NO_MESSAGES исключением и в теле — пустое окно без ошибки', async () => {
  const thrown = ctxFor(() => { throw fail('NO_MESSAGES') })
  assert.deepEqual(await adapter('max')(maxTarget(), thrown.ctx), { messages: [], coverage: 'window' })
  const body = ctxFor(() => ({ ok: false, code: 'NO_MESSAGES' }))
  assert.deepEqual(await adapter('max')(maxTarget(), body.ctx), { messages: [], coverage: 'window' })
})

test('max: ошибка в теле {ok:false, code, message} пробрасывается с кодом', async () => {
  const { ctx } = ctxFor(() => ({ ok: false, code: 'CHAT_NOT_FOUND', message: 'нет чата' }))
  await assert.rejects(adapter('max')(maxTarget(), ctx), error => error.code === 'CHAT_NOT_FOUND' && error.message === 'нет чата')
})

test('max: неверная схема, index и text дают MALFORMED_RESPONSE', async () => {
  for (const payload of [
    null,
    {},
    { ok: false, messages: [] },
    { ok: true, messages: 'no' },
    { ok: true, messages: [{ text: 'x' }] },
    { ok: true, messages: [{ index: 1 }] },
    { ok: true, messages: [{ index: Number.NaN, text: 'x' }] }
  ]) {
    const { ctx } = ctxFor(() => payload)
    await assert.rejects(adapter('max')(maxTarget(), ctx), error => error.code === 'MALFORMED_RESPONSE', JSON.stringify(payload))
  }
})

test('max: timestamp — секунды, миллисекунды, ISO и offsetless, мусор остаётся null', async () => {
  const rows = [
    [{ index: 0, text: 's', timestamp: 1700000000 }, '2023-11-15T05:13:20+07:00'],
    [{ index: 1, text: 'ms', timestamp: 1700000000000 }, '2023-11-15T05:13:20+07:00'],
    [{ index: 2, text: 'iso', timestamp: '2026-11-22T10:00:00Z' }, '2026-11-22T10:00:00Z'],
    [{ index: 3, text: 'local', timestamp: '2026-11-22T10:00:00' }, '2026-11-22T10:00:00+07:00'],
    [{ index: 4, text: 'bad', timestamp: 0 }, null],
    [{ index: 5, text: 'bad2', timestamp: 'not-a-date' }, null],
    [{ index: 6, text: 'none', timestamp: null }, null]
  ]
  const { ctx } = ctxFor(() => ({ chat_id: 1, messages: rows.map(row => row[0]) }))
  const result = await adapter('max')(maxTarget(), ctx)
  assert.deepEqual(result.messages.map(message => message.timestamp), rows.map(row => row[1]))
})

test('max: отрицательный chatId принимается, ссылки чистятся от пунктуации', async () => {
  const { ctx, calls } = ctxFor(() => ({
    chat_id: -42,
    messages: [{ index: 0, text: 'См. https://x.test/a, и (https://x.test/b).', timestamp: null }]
  }))
  const result = await adapter('max')(maxTarget({ chatId: '-42' }), ctx)
  assert.equal(calls[0].args.chat, '-42')
  assert.equal(result.messages[0].messageId, 'max:-42:0')
  assert.deepEqual(result.messages[0].links, ['https://x.test/a', 'https://x.test/b'])
})

// --- Yandex Telemost: legacy ------------------------------------------------

const YDX_GUID = 'aaaaaaaa-1111-4111-8111-111111111111'
const YDX_URL = 'https://telemost.yandex.ru/chats/0%2F11%2F' + YDX_GUID

function ydxTarget(overrides = {}) {
  return { pinId: 'pydx', service: 'ydx', chatId: null, title: YDX_CHAT_TITLE, url: YDX_URL, projects: ['14544'], ...overrides }
}

test('ydx: legacy ищет по title и адресует первую страницу chat_id+limit 50', async () => {
  const { ctx, calls } = ctxFor(tool => tool === 'favorite_chats_list'
    ? ydxFavoriteChats
    : { items: [ydxItem()], next_cursor: null }, { windowStartMs: WINDOW_START })
  const result = await adapter('ydx')(ydxTarget({ url: '' }), ctx)
  assert.deepEqual(calls[0], { toolName: 'favorite_chats_list', args: {} })
  assert.deepEqual(calls[1], { toolName: 'favorite_chat_messages_list', args: { chat_id: YDX_CHAT_ID, limit: 50 } })
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].messageId, '101')
})

test('ydx: legacy выбирает только по title, одинаковые названия неоднозначны', async () => {
  const chats = {
    chats: [
      { chat_id: YDX_CHAT_ID, title: 'Одинаковое' },
      { chat_id: '0/22/bbbbbbbb-2222-4222-8222-222222222222', title: 'Одинаковое' }
    ]
  }
  const { ctx } = ctxFor(tool => tool === 'favorite_chats_list' ? chats : { items: [], next_cursor: null })
  await assert.rejects(adapter('ydx')(ydxTarget({ title: 'Одинаковое' }), ctx), error => error.code === 'MULTIPLE_CHATS')
})

test('ydx: legacy не валидирует URL — решение принимается по title', async () => {
  // Legacy-контракт: matchChatId(listed.chats, target.title). URL проверяется
  // только в all_history (matchChatIdForTarget), поэтому здесь он не влияет.
  const { ctx } = ctxFor(tool => tool === 'favorite_chats_list' ? { chats: [{ chat_id: YDX_CHAT_ID, title: YDX_CHAT_TITLE }] } : { items: [], next_cursor: null })
  const wrong = ctxFor(tool => tool === 'favorite_chats_list' ? { chats: [{ chat_id: YDX_CHAT_ID, title: YDX_CHAT_TITLE }] } : { items: [], next_cursor: null })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.messages.length, 0)
  const withBadUrl = await adapter('ydx')(ydxTarget({ url: 'https://evil.example/chats/x' }), wrong.ctx)
  assert.equal(withBadUrl.messages.length, 0)
})

test('ydx all: несколько кандидатов URL — ошибка с общим кодом TOOL_ERROR', async () => {
  const peer = 'bbbbbbbb-2222-4222-8222-222222222222'
  const url = 'https://telemost.yandex.ru/user/' + peer
  const { ctx } = ydxAllCtx(() => ({ chats: [
    { chat_id: 'aaaaaaaa-1111-4111-8111-111111111111_' + peer, title: 'A' },
    { chat_id: 'cccccccc-3333-4333-8333-333333333333_' + peer, title: 'B' }
  ] }))
  const result = await adapter('ydx')(ydxTarget({ url }), ctx)
  assert.equal(result.acquisition, 'error')
  assert.ok(result.reasons.includes('TOOL_ERROR'))
})

test('ydx: страницы идут по курсору, глубина отсекает старые, потолок 500', async () => {
  let page = 0
  const { ctx, calls } = ctxFor((tool, args) => {
    if (tool === 'favorite_chats_list') return ydxFavoriteChats
    page += 1
    if (args.cursor === 'c2') {
      return { items: [ydxItem({ id: 3, created_at: '2026-11-10T00:00:00Z' })], next_cursor: null }
    }
    return {
      items: [
        ydxItem({ id: 1, created_at: '2026-11-22T00:00:00Z' }),
        ydxItem({ id: 2, created_at: '2026-11-21T00:00:00Z' })
      ],
      next_cursor: 'c2'
    }
  }, { windowStartMs: WINDOW_START })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.messages.length, 2, 'старое сообщение за окном отброшено')
  assert.deepEqual(calls.slice(1).map(call => call.args), [{ chat_id: YDX_CHAT_ID, limit: 50 }, { cursor: 'c2' }])
})

test('ydx: ошибка второй страницы сохраняет префикс и причину', async () => {
  let page = 0
  const { ctx } = ctxFor((tool) => {
    if (tool === 'favorite_chats_list') return ydxFavoriteChats
    page += 1
    if (page === 2) throw fail('TOOL_ERROR')
    return { items: [ydxItem({ id: 1 })], next_cursor: 'next' }
  })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.messages.length, 1)
  assert.equal(result.coverage, 'truncated')
  assert.match(result.reason, /страница 2: TOOL_ERROR/)
})

test('ydx: ошибка первой страницы — ошибка чата, не пустой truncated', async () => {
  let page = 0
  const { ctx } = ctxFor((tool) => {
    if (tool === 'favorite_chats_list') return ydxFavoriteChats
    page += 1
    throw fail('REQUEST_TIMEOUT')
  })
  await assert.rejects(adapter('ydx')(ydxTarget(), ctx), error => error.code === 'REQUEST_TIMEOUT')
})

test('ydx: item без id и неверный ответ — MALFORMED_RESPONSE, без текста — пометка', async () => {
  const cases = [
    { items: [{ text: 'x' }], next_cursor: null },
    { nope: [] }
  ]
  for (const payload of cases) {
    const { ctx } = ctxFor(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : payload)
    await assert.rejects(adapter('ydx')(ydxTarget(), ctx), error => error.code === 'MALFORMED_RESPONSE', JSON.stringify(payload))
  }
  // 0.6.1 (5328494): сообщение с id, но без текста — не ошибка ответа: это
  // вложение/системное событие либо потерянный текст, строка получает
  // placeholder и причину YDX_TEXT_MISSING, а не отказ чата.
  const { ctx } = ydxAllCtx(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : { items: [{ id: '1' }], next_cursor: null })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].text, '[Source did not return text]')
  assert.ok(result.reasons.includes('YDX_TEXT_MISSING'))
})

test('ydx: 10 страниц по 50 сообщений упираются в 500 и дают truncated', async () => {
  let page = 0
  const { ctx } = ctxFor((tool) => {
    if (tool === 'favorite_chats_list') return ydxFavoriteChats
    page += 1
    const items = []
    for (let index = 0; index < 50; index += 1) {
      items.push(ydxItem({ id: page * 1000 + index, text: 't', created_at: '2026-11-22T00:00:00Z' }))
    }
    return { items, next_cursor: 'c' + (page + 1) }
  })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.messages.length, 500)
  assert.equal(result.coverage, 'truncated')
  assert.match(result.reason, /лимит 500 сообщений/)
})

test('ydx: вложения и пересланные не выгружаются, author display_name', async () => {
  const { ctx } = ctxFor(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : {
    items: [ydxItem({ attachments: [{ type: 'file', name: 'secret.pdf' }], forwarded_messages: [{ text: 'secret-forward' }] })],
    next_cursor: null
  })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.messages[0].author, 'Иван Петров')
  assert.equal(JSON.stringify(result.messages).includes('secret.pdf'), false)
  assert.equal(JSON.stringify(result.messages).includes('secret-forward'), false)
  assert.ok(result.messages[0].links.includes('https://example.test/plan?id=7'))
})

// --- Yandex Telemost: all_history ------------------------------------------

function ydxAllCtx(responder, overrides = {}) {
  return ctxFor(responder, { scope: 'all_history', cutoffMs: NOW, runId: 'run-1', ...overrides })
}

test('ydx all: без cutoff/runId — error INVALID_REQUEST', async () => {
  const { ctx } = ctxFor(() => ({}), { scope: 'all_history', cutoffMs: undefined, runId: '' })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.acquisition, 'error')
  assert.ok(result.reasons.includes('INVALID_REQUEST'))
})

test('ydx all: отмена до старта — cancelled', async () => {
  const controller = new AbortController()
  controller.abort()
  const { ctx, calls } = ydxAllCtx(() => ({}), { signal: controller.signal })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.acquisition, 'cancelled')
  assert.equal(calls.length, 0)
})

test('ydx all: сообщения после cutoff исключаются, старые и undated остаются с причинами', async () => {
  const items = [
    ydxItem({ id: 1, created_at: '2026-11-22T00:00:00Z' }),
    ydxItem({ id: 2, created_at: '2026-12-01T00:00:00Z' }),
    ydxItem({ id: 3, created_at: '2026-11-01T00:00:00Z' }),
    ydxItem({ id: 4, created_at: '' })
  ]
  const { ctx } = ydxAllCtx(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : { items, next_cursor: null })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  // P2-13: окно кандидатов упорядочено по времени, недоказуемая дата — в конце.
  assert.deepEqual(result.messages.map(message => message.messageId), ['3', '1', '4'])
  assert.equal(result.counts.excludedAfterCutoff, 1)
  assert.ok(result.reasons.includes('UNDATED_MESSAGE'))
})

test('ydx all: текст отсутствует — placeholder и YDX_TEXT_MISSING, id отсутствует — MESSAGE_ID_UNPROVEN', async () => {
  const { ctx } = ydxAllCtx(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : {
    items: [{ id: '1', text: null, created_at: '2026-11-22T00:00:00Z' }, { text: 'no id', created_at: '2026-11-22T00:00:00Z' }],
    next_cursor: null
  })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.messages[0].text, '[Source did not return text]')
  assert.ok(result.reasons.includes('YDX_TEXT_MISSING'))
  assert.equal(result.messages[1].messageId, null)
  assert.ok(result.reasons.includes('MESSAGE_ID_UNPROVEN'))
})

test('ydx all: дубль и конфликт версий различаются', async () => {
  const one = ydxItem({ id: 1, text: 'версия 1' })
  const two = ydxItem({ id: 1, text: 'версия 1' })
  const three = ydxItem({ id: 1, text: 'версия 2' })
  const { ctx } = ydxAllCtx(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : { items: [one, two, three], next_cursor: null })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  // P2-13: в Телемосте окно хранит ОДНУ строку на id (первую версию), а не
  // массив всех версий; расхождение всё равно видно: identical-дубль считается
  // в counts.duplicates, другая версия — отдельная причина MESSAGE_VERSION_CONFLICT.
  assert.deepEqual(result.messages.map(message => message.text), ['версия 1'])
  assert.equal(result.counts.duplicates, 1)
  assert.ok(result.reasons.includes('MESSAGE_VERSION_CONFLICT'))
})

test('ydx all: resource maxMessages ограничивает и даёт partial', async () => {
  const { ctx } = ydxAllCtx(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : {
    items: [ydxItem({ id: 1 }), ydxItem({ id: 2 }), ydxItem({ id: 3 })],
    next_cursor: null
  }, { resourceLimits: { maxMessages: 2 } })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.acquisition, 'partial')
  assert.ok(result.reasons.includes('RESOURCE_MESSAGE_LIMIT'))
  assert.equal(result.messages.length, 2)
})

test('ydx all: цикл курсора и отсутствие прогресса останавливают пагинацию', async () => {
  let page = 0
  const cycle = ydxAllCtx(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : (page += 1, { items: [ydxItem({ id: page })], next_cursor: 'same' }))
  const cycleResult = await adapter('ydx')(ydxTarget(), cycle.ctx)
  assert.equal(cycleResult.acquisition, 'partial')
  assert.ok(cycleResult.reasons.includes('CURSOR_CYCLE'))
  assert.equal(cycleResult.messages.length, 2)

  let stalled = 0
  const noProgress = ydxAllCtx(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : (stalled += 1, { items: [], next_cursor: 'c' + stalled }))
  const stalledResult = await adapter('ydx')(ydxTarget(), noProgress.ctx)
  assert.equal(stalledResult.acquisition, 'partial')
  assert.ok(stalledResult.reasons.includes('NO_PROGRESS'))
})

test('ydx all: страница с error сигналом сохраняет префикс и partial', async () => {
  let page = 0
  const { ctx } = ydxAllCtx(tool => {
    if (tool === 'favorite_chats_list') return ydxFavoriteChats
    page += 1
    return page === 1 ? { items: [ydxItem({ id: 1 })], next_cursor: 'c2' } : { items: [], next_cursor: null, error: 'boom' }
  })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.messages.length, 1)
  assert.equal(result.acquisition, 'partial')
  assert.ok(result.reasons.includes('UNVERIFIED_PAGE_ERROR_SIGNAL'))
})

test('ydx all: timeout запроса — REQUEST_TIMEOUT-класс причины, а не зависание', async () => {
  const { ctx } = ydxAllCtx(() => new Promise(() => {}), {
    resourceLimits: { timeoutMs: 20 }
  })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.acquisition, 'error')
  assert.ok(result.reasons.includes('TIMEOUT'))
})

test('ydx all: malformed список избранного — MALFORMED_RESPONSE', async () => {
  const { ctx } = ydxAllCtx(() => ({ chats: 'no' }))
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.acquisition, 'error')
  assert.ok(result.reasons.includes('MALFORMED_RESPONSE'))
})

test('ydx all: URL-идентичность обязательна и уникальна', async () => {
  const list = { chats: [{ chat_id: YDX_CHAT_ID, title: 'A' }] }
  const { ctx } = ydxAllCtx(tool => tool === 'favorite_chats_list' ? list : { items: [], next_cursor: null })
  const ok = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(ok.acquisition, 'unknown')

  const bad = ydxAllCtx(() => list)
  const result = await adapter('ydx')(ydxTarget({ url: 'https://telemost.yandex.ru/chats/9%2F9%2F' + 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }), bad.ctx)
  assert.equal(result.acquisition, 'error')
  assert.ok(result.reasons.includes('TOOL_ERROR'))
})

test('ydx: sourceId и versionDigest остаются внутренними полями сообщения', async () => {
  const { ctx } = ydxAllCtx(tool => tool === 'favorite_chats_list' ? ydxFavoriteChats : { items: [ydxItem({ id: 55 })], next_cursor: null })
  const result = await adapter('ydx')(ydxTarget(), ctx)
  assert.equal(result.messages[0].sourceId, '55')
  assert.match(result.messages[0].versionDigest, /^[0-9a-f]{64}$/)
})
