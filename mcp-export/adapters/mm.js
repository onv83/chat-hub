'use strict'

// Адаптер Mattermost: нормализует range/read ответы коннектора.

const { classifyCoverage } = require('../core/coverage')
const { dedupeMessages } = require('../core/dedupe')
const {
  MAX_RESOURCE_MESSAGES,
  MAX_RESOURCE_PAGES,
  MAX_RESOURCE_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_DEADLINE_MS
} = require('../core/resource-budget')

// Смещение в конце времени: Z, +07:00 или +0700.
const DAY_MS = 24 * 60 * 60 * 1000
const OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i
// Порог чисел эпохи: миллисекунды и секунды.
const MS_LIMIT = 1e12
const SEC_LIMIT = 1e9
const URL_RE = /https?:\/\/[^\s<>"'`]+/gi
// Хвостовая пунктуация и закрывающая скобка не входят в ссылку.
const TRAILING_RE = /[.,;:)!?\]]+$/
// Mattermost отдаёт текст поста как HTML (<br>, <p>, <a>). В Markdown-таблицу
// он попадал тегами, и файл читался как HTML.
const ENTITY_MAP = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…'
}

function decodeEntities(value) {
  return String(value == null ? '' : value).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const hex = code[1] === 'x' || code[1] === 'X'
      const num = parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10)
      return Number.isFinite(num) && num > 0 && num <= 0x10ffff ? String.fromCodePoint(num) : match
    }
    const key = code.toLowerCase()
    return Object.prototype.hasOwnProperty.call(ENTITY_MAP, key) ? ENTITY_MAP[key] : match
  })
}

function htmlToText(value) {
  let text = String(value == null ? '' : value)
  text = text.replace(/<br\s*\/?>/gi, '\n')
  text = text.replace(/<a\b[^>]*href\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (match, href, label) => {
    const visible = decodeEntities(String(label).replace(/<[^>]+>/g, '')).trim()
    return visible && visible !== href ? visible + ' (' + href + ')' : href
  })
  text = text.replace(/<li[^>]*>/gi, '- ')
  text = text.replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
  text = text.replace(/<[^>]+>/g, '')
  text = decodeEntities(text)
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

// Число эпохи: >= 1e12 — миллисекунды, >= 1e9 — секунды.
function localPartsAt(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(ms))
  return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]))
}

function offsetMinutesAt(ms, timeZone) {
  const parts = localPartsAt(ms, timeZone)
  const localMs = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second)
  )
  return Math.round((localMs - ms) / 60000)
}

function formatEpochIso(ms, timeZone) {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15 || typeof timeZone !== 'string' || !timeZone) return null
  const parts = localPartsAt(ms, timeZone)
  const offset = offsetMinutesAt(ms, timeZone)
  const sign = offset < 0 ? '-' : '+'
  const absolute = Math.abs(offset)
  const hours = String(Math.floor(absolute / 60)).padStart(2, '0')
  const minutes = String(absolute % 60).padStart(2, '0')
  const fraction = ((ms % 1000) + 1000) % 1000
  const millis = fraction ? `.${String(Math.trunc(fraction)).padStart(3, '0')}` : ''
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${millis}${sign}${hours}:${minutes}`
}

function epochIso(value, timeZone) {
  if (!Number.isFinite(value)) return null
  const ms = value >= MS_LIMIT ? value : value >= SEC_LIMIT ? value * 1000 : null
  return ms === null ? null : formatEpochIso(ms, timeZone)
}

function offsetlessIso(value, timeZone) {
  if (typeof timeZone !== 'string' || !timeZone) return null
  const wallMs = Date.parse(`${value}Z`)
  if (!Number.isFinite(wallMs)) return null
  let actualMs = wallMs - offsetMinutesAt(wallMs, timeZone) * 60 * 1000
  actualMs = wallMs - offsetMinutesAt(actualMs, timeZone) * 60 * 1000
  return formatEpochIso(actualMs, timeZone)
}

// Offsetless Mattermost times are local wall-clock values only when the authenticated
// connector timezone confirms how to interpret them. Without that context they stay undated.
function normalizeTimestamp(value, timeZone) {
  if (typeof value === 'number') return epochIso(value, timeZone)
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  // Строка из одних цифр — тоже время эпохи.
  if (/^\d+$/.test(text)) return epochIso(Number(text), timeZone)
  if (OFFSET_RE.test(text)) return Number.isFinite(Date.parse(text)) ? text : null
  return offsetlessIso(text, timeZone)
}

function extractLinks(text) {
  if (typeof text !== 'string') return []
  const links = []
  for (const match of text.matchAll(URL_RE)) {
    const link = match[0].replace(TRAILING_RE, '')
    if (link && !links.includes(link)) links.push(link)
  }
  return links
}

// chatId приходит как '<team>/<channel>' или '<team>/@person'.
function splitChatId(chatId) {
  const raw = typeof chatId === 'string' ? chatId.trim() : ''
  const slash = raw.indexOf('/')
  if (slash <= 0 || slash === raw.length - 1) {
    throw fail('BAD_CHAT_ID', 'Некорректный идентификатор чата Mattermost.')
  }
  const team = raw.slice(0, slash)
  const target = raw.slice(slash + 1)
  if (!team || !target || target === '@') {
    throw fail('BAD_CHAT_ID', 'Некорректный идентификатор чата Mattermost.')
  }
  return { team, target }
}

function buildArgs(chatId, limit) {
  const { team, target } = splitChatId(chatId)
  if (target.startsWith('@')) {
    // person — username без '@'; для личной переписки team не передаётся.
    return { person: target.slice(1), limit }
  }
  return { channel: target, team, limit, include_thread_replies: true }
}

function buildDaySummaryArgs(chatId, date) {
  const { team, target } = splitChatId(chatId)
  const address = target.startsWith('@')
    ? { person: target.slice(1) }
    : { channel: target, team }
  return { ...address, date, include_thread_context: false }
}

function supportsHistoryRange(ctx) {
  if (!ctx || typeof ctx !== 'object') return false
  if (typeof ctx.hasTool === 'function') return ctx.hasTool('mmchat_history_range')
  return Array.isArray(ctx.tools) && ctx.tools.includes('mmchat_history_range')
}

function supportsDaySummary(ctx) {
  if (!ctx || typeof ctx !== 'object') return false
  if (typeof ctx.hasTool === 'function') return ctx.hasTool('mmchat_day_summary')
  return Array.isArray(ctx.tools) && ctx.tools.includes('mmchat_day_summary')
}

function buildHistoryRangeArgs(chatId, after, before) {
  const { team, target } = splitChatId(chatId)
  const address = target.startsWith('@')
    ? { person: target.slice(1) }
    : { channel: target, team }
  return { ...address, after, before, include_thread_context: true }
}

async function timezoneOf(ctx) {
  let timeZone = ctx && typeof ctx.timezone === 'string' ? ctx.timezone.trim() : ''
  if (!timeZone && ctx && typeof ctx.getTimezone === 'function') {
    const confirmed = await ctx.getTimezone()
    timeZone = typeof confirmed === 'string' ? confirmed.trim() : ''
  }
  if (!timeZone) {
    throw fail('TIMEZONE_UNCONFIRMED', 'Для Mattermost range не подтверждён timezone пользователя.')
  }
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(0))
  } catch {
    throw fail('TIMEZONE_UNCONFIRMED', 'Mattermost вернул некорректный timezone пользователя.')
  }
  return timeZone
}

async function optionalTimezoneOf(ctx) {
  const hasTimezone = ctx && typeof ctx.timezone === 'string' && ctx.timezone.trim()
  const canFetchTimezone = ctx && typeof ctx.getTimezone === 'function'
    && (!Array.isArray(ctx.tools) || ctx.tools.includes('mmchat_whoami'))
  if (!hasTimezone && !canFetchTimezone) return ''
  return timezoneOf(ctx)
}

function dateKeyAt(value, timeZone) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) {
    throw fail('PAGINATION_CONTEXT_INVALID', 'Для Mattermost range передана некорректная дата.')
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date)
}

function nextDateKey(dateKey) {
  const date = new Date(`${dateKey}T00:00:00Z`)
  if (!Number.isFinite(date.getTime())) {
    throw fail('PAGINATION_CONTEXT_INVALID', 'Для Mattermost pagination передана некорректная дата.')
  }
  return new Date(date.getTime() + DAY_MS).toISOString().slice(0, 10)
}

function calendarDayCount(firstDay, lastDay) {
  const firstMs = Date.parse(`${firstDay}T00:00:00Z`)
  const lastMs = Date.parse(`${lastDay}T00:00:00Z`)
  if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs) || lastMs < firstMs) return NaN
  return Math.floor((lastMs - firstMs) / DAY_MS) + 1
}

function errorCode(error) {
  const allowed = new Set(['TOOL_ERROR', 'TOOL_RESULT_INVALID', 'MALFORMED_RESPONSE', 'TIMEOUT', 'REQUEST_TIMEOUT', 'CONNECTOR_EXIT', 'CONNECTOR_SPAWN', 'PROTOCOL_ERROR'])
  return error && allowed.has(error.code) ? error.code : 'TOOL_ERROR'
}

function safePartialReason(value) {
  if (typeof value !== 'string') return 'UPSTREAM_PARTIAL'
  const page = /^page (\d{1,6}): (UPSTREAM_ERROR|INVALID_POSTS_RESPONSE)$/.exec(value.trim())
  if (page) return `page ${page[1]}: ${page[2]}`
  const limit = /^page limit (\d{1,6}) reached$/.exec(value.trim())
  return limit ? `page limit ${limit[1]} reached` : 'UPSTREAM_PARTIAL'
}

function toMessage(source, post, timeZone) {
  if (!post || typeof post !== 'object' || post.post_id === undefined || post.post_id === null || String(post.post_id).trim() === '') {
    throw fail('MALFORMED_RESPONSE', 'В ответе Mattermost пост без post_id.')
  }
  if (typeof post.text !== 'string') {
    throw fail('MALFORMED_RESPONSE', 'В ответе Mattermost пост без text.')
  }
  const author = typeof post.author === 'string' && post.author.trim() !== '' ? post.author : '—'
  const text = htmlToText(post.text)
  return {
    service: 'mm',
    chatId: source.chatId,
    messageId: String(post.post_id),
    author,
    timestamp: normalizeTimestamp(post.time, timeZone),
    text,
    links: extractLinks(text)
  }
}

// Самое старое разбираемое время в миллисекундах.
function oldestTimestamp(messages) {
  let oldest
  for (const message of messages) {
    const ms = Date.parse(message.timestamp)
    if (!Number.isFinite(ms)) continue
    if (oldest === undefined || ms < oldest) oldest = ms
  }
  return oldest
}

function flattenDaySummary(target, result, timeZone) {
  if (!result || !Array.isArray(result.conversations)) {
    throw fail('MALFORMED_RESPONSE', 'Ответ Mattermost day_summary без массива conversations.')
  }
  const messages = []
  for (const conversation of result.conversations) {
    if (!conversation || typeof conversation !== 'object') {
      throw fail('MALFORMED_RESPONSE', 'Ответ Mattermost содержит некорректную conversation.')
    }
    // root_from_earlier — служебный контекст, он старше запрошенного дня и
    // не должен попадать в точный диапазон выгрузки.
    if (conversation.root && conversation.root_from_earlier !== true) {
      messages.push(toMessage(target, conversation.root, timeZone))
    }
    for (const reply of Array.isArray(conversation.replies) ? conversation.replies : []) {
      messages.push(toMessage(target, reply, timeZone))
    }
  }
  return messages
}

async function readRange(target, ctx) {
  const windowStartMs = Number(ctx && ctx.windowStartMs)
  const nowValue = ctx && ctx.now instanceof Date ? ctx.now.getTime() : Date.now()
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(nowValue) || nowValue < windowStartMs) {
    throw fail('PAGINATION_CONTEXT_INVALID', 'Для Mattermost range нужны windowStartMs и now.')
  }
  const timeZone = await timezoneOf(ctx)
  const firstDay = dateKeyAt(windowStartMs, timeZone)
  const lastDay = dateKeyAt(nowValue, timeZone)
  const before = nextDateKey(lastDay)
  const result = await ctx.request(
    'mmchat_history_range',
    buildHistoryRangeArgs(target.chatId, firstDay, before)
  )
  if (!result || !Array.isArray(result.posts)) {
    throw fail('MALFORMED_RESPONSE', 'Ответ Mattermost range без массива posts.')
  }
  const messages = result.posts.map(post => toMessage(target, post, timeZone))
  if (result.coverage !== 'full' && result.coverage !== 'truncated') {
    throw fail('MALFORMED_RESPONSE', 'Ответ Mattermost range без корректного coverage.')
  }
  return {
    messages: dedupeMessages(messages),
    timezone: timeZone,
    coverage: result.coverage,
    reason: result.coverage === 'truncated' ? safePartialReason(result.reason) : undefined
  }
}

async function readPaged(target, ctx) {
  const windowStartMs = Number(ctx && ctx.windowStartMs)
  const nowValue = ctx && ctx.now instanceof Date ? ctx.now.getTime() : Date.now()
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(nowValue) || nowValue < windowStartMs) {
    throw fail('PAGINATION_CONTEXT_INVALID', 'Для Mattermost pagination нужны windowStartMs и now.')
  }

  const timeZone = await timezoneOf(ctx)
  const firstDay = dateKeyAt(windowStartMs, timeZone)
  const lastDay = dateKeyAt(nowValue, timeZone)
  const dayCount = calendarDayCount(firstDay, lastDay)
  if (!Number.isSafeInteger(dayCount) || dayCount < 1 || dayCount > 32) {
    throw fail('PAGINATION_LIMIT', 'Диапазон Mattermost превышает 32 дневные страницы.')
  }

  const messages = []
  const partialReasons = []
  let date = firstDay
  for (let dayIndex = 0; dayIndex < dayCount; dayIndex += 1, date = nextDateKey(date)) {
    try {
      const result = await ctx.request('mmchat_day_summary', buildDaySummaryArgs(target.chatId, date))
      messages.push(...flattenDaySummary(target, result, timeZone))
      if (result.coverage === 'truncated' || result.coverage === 'window') {
        partialReasons.push(`день ${date}: ${safePartialReason(result.reason)}`)
      }
    } catch (error) {
      // Уже собранные дни сохраняются; мост дополнительно применяет точную
      // millisecond-границу и помечает файл truncated по причине сбоя страницы.
      if (messages.length > 0 || partialReasons.length > 0) {
        return {
          messages: dedupeMessages(messages),
          coverage: 'truncated',
          reason: [...partialReasons, `день ${date}: ${errorCode(error)}`].join('; ')
        }
      }
      throw error
    }
  }

  return {
    messages: dedupeMessages(messages),
    coverage: 'truncated',
    reason: partialReasons.length ? partialReasons.join('; ') : 'mmchat_history_range unavailable; mmchat_day_summary fallback is bounded but not a range guarantee'
  }
}

// Digest the entire JSON source record with recursively sorted object keys.
// If crypto is unavailable, retain the full canonical signature locally but
// expose no digest and never claim the identity contract was verified.
let createVersionHash = null
try { createVersionHash = require('node:crypto').createHash } catch {}
function canonicalVersion(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalVersion).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => JSON.stringify(key) + ':' + canonicalVersion(value[key])).join(',') + '}'
  }
  const encoded = JSON.stringify(value)
  return encoded === undefined ? 'null' : encoded
}
function versionDigest(signature) {
  return createVersionHash ? createVersionHash('sha256').update(signature, 'utf8').digest('hex') : null
}

// The optional historyPage callback is an experimental injection point only; it
// is not an installed or verified MCP tool. No cursor/page contract exists in the
// installed tool set: the registry offers whoami, list_channels, read_channel,
// history_range and day_summary. A run therefore sweeps adjacent calendar
// intervals, each requested at most once.
const RANGE_FLOOR_MS = Date.parse('1970-01-01T00:00:00Z')
const RANGE_MAX_CHUNK_DAYS = 3660
const RANGE_CHUNK_GROWTH = 4
const RANGE_MAX_RECONNECTS = 2

// Codes after which the stdio client is unusable (killed process, broken framing).
// They are recoverable only through a fresh connection.
function transportFatal(error) {
  return !!(error && ['PROTOCOL_ERROR', 'CONNECTOR_EXIT', 'CONNECTOR_SPAWN', 'REQUEST_TIMEOUT'].includes(error.code))
}

async function allHistory(target, ctx) {
  const messages = []
  const reasons = new Set()
  const ids = new Map()
  const cursors = new Set()
  const sourceIds = new Set()
  let stalledPages = 0
  let pages = 0
  let excludedAfterCutoff = 0
  let duplicates = 0
  let rangeRequests = 0
  let reconnects = 0
  let status = 'unknown'
  // Пустота чата подтверждается только двумя независимыми полными чтениями
  // одного и того же чата: основной проход вернул 0 сообщений без ошибок и
  // отдельный полный запрос тоже вернул 0 без ошибок. Два пустых окна внутри
  // одного обхода подтверждением не считаются: в страничном режиме проход
  // заканчивается на первой пустой странице без курсора, и второго чтения
  // может не быть вовсе. Любой непустой ответ или любая ошибка запрещают claim.
  let emptyResponses = 0
  let emptyConfirmed = false
  // Обход дошёл до нижней границы окна глубины (или до конца истории): это
  // доказывает покрытие запрошенного окна, даже если чат содержит только
  // сообщения старше него. Без этого флага ноль в окне остаётся неизвестностью.
  let historyExhausted = false
  let windowEmptyConfirmed = false
  let failureSeen = false
  // Предел сообщений на чат задаёт мост. Это пользовательское окно, а не бюджет
  // чтения: он считается только по сообщениям внутри глубины, уже после
  // отсечения старых. Пока в окне не больше N сообщений, обрезки нет.
  const chatMessageLimit = Number.isSafeInteger(ctx.chatMessageLimit) && ctx.chatMessageLimit > 0
    ? Math.min(ctx.chatMessageLimit, 10000) : null
  let limited = false
  // No currently verified source-specific proof provider is implemented here.
  // In particular neither historyContract nor page.eof is an authorization.
  const limits = ctx.resourceLimits || {}
  // P2-13: единый бюджет чтения одного чата — время, страницы, сообщения и
  // байты. Он ограничивает сбор и честно помечается своим кодом; за
  // пользовательский лимит сообщений он не выдаётся.
  const maxMessages = Math.min(MAX_RESOURCE_MESSAGES, Number.isSafeInteger(limits.maxMessages) && limits.maxMessages > 0 ? limits.maxMessages : MAX_RESOURCE_MESSAGES)
  const maxPages = Math.min(MAX_RESOURCE_PAGES, Number.isSafeInteger(limits.maxPages) && limits.maxPages > 0 ? limits.maxPages : MAX_RESOURCE_PAGES)
  const maxBytes = Math.min(MAX_RESOURCE_BYTES, Number.isSafeInteger(limits.maxBytes) && limits.maxBytes > 0 ? limits.maxBytes : MAX_RESOURCE_BYTES)
  const timeoutMs = Number.isSafeInteger(limits.timeoutMs) && limits.timeoutMs > 0 ? limits.timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS
  const deadlineMs = Number.isSafeInteger(limits.deadlineMs) && limits.deadlineMs > 0 ? limits.deadlineMs : DEFAULT_DEADLINE_MS
  // Тестовый крючок: бюджет времени можно проверить на детерминированных
  // часах и таймерах. В обычном запуске используются Date.now и глобальные
  // setTimeout/clearTimeout, поэтому поведение не меняется.
  const injectedClock = ctx.clock && typeof ctx.clock === 'object' ? ctx.clock : null
  const nowMs = injectedClock && typeof injectedClock.now === 'function' ? () => injectedClock.now() : () => Date.now()
  const setTimer = injectedClock && typeof injectedClock.setTimeout === 'function'
    ? (fn, ms) => injectedClock.setTimeout(fn, ms)
    : (fn, ms) => setTimeout(fn, ms)
  const clearTimer = injectedClock && typeof injectedClock.clearTimeout === 'function'
    ? id => injectedClock.clearTimeout(id)
    : id => clearTimeout(id)
  // Return the collected prefix before the bridge's 120s per-chat timeout,
  // which otherwise discards the adapter's still-running result entirely.
  let deadlineAt = nowMs() + deadlineMs
  const cancelled = () => !!(ctx.signal && ctx.signal.aborted)
  // Глубина: сообщения старше windowStartMs мост отсекает как excludedByDepth.
  // Читать их незачем, поэтому день начала окна — нижняя граница обхода.
  const depthStartMs = Number.isFinite(ctx.windowStartMs) ? ctx.windowStartMs : null
  let bytes = 0
  // Сколько сообщений реально попало в окно глубины: только они измеряют
  // пользовательский лимит. Объём сбора вместе со старыми постами — нет.
  let windowRetained = 0
  let budgetStopped = false
  function budgetStop(code) {
    if (!budgetStopped) {
      status = 'partial'
      reasons.add(code)
      reasons.add('RESOURCE_LIMIT')
    }
    budgetStopped = true
  }

  async function bounded(fn) {
    if (nowMs() >= deadlineAt) throw fail('TIMEOUT', 'TIMEOUT')
    let timer
    let onAbort
    try {
      const pending = [
        Promise.resolve().then(fn),
        new Promise((resolve, reject) => { timer = setTimer(() => reject(fail('TIMEOUT', 'TIMEOUT')), Math.max(1, Math.min(timeoutMs, deadlineAt - nowMs())) ) })
      ]
      if (ctx.signal) pending.push(new Promise((resolve, reject) => {
        onAbort = () => reject(fail('CANCELLED', 'CANCELLED'))
        if (ctx.signal.aborted) onAbort()
        else ctx.signal.addEventListener('abort', onAbort, { once: true })
      }))
      return await Promise.race(pending)
    } finally {
      clearTimer(timer)
      if (onAbort) ctx.signal.removeEventListener('abort', onAbort)
    }
  }
  function result() {
    reasons.add('EOF_UNPROVEN')
    reasons.add('SNAPSHOT_UNPROVEN')
    reasons.add('IDENTITY_UNPROVEN')
    // Пустота подтверждена двумя нулями: «только последние N» больше не
    // описывает источник и не должно выглядеть как сбой.
    if (emptyConfirmed) reasons.delete('UPSTREAM_LAST_N_ONLY')
    const list = [...reasons]
    const emptyWindow = emptyConfirmed || windowEmptyConfirmed
    // C-09: обход дошёл до границы окна/конца истории, ошибок и лимитов не
    // было, и в окне есть сообщения. Раньше этот факт (historyExhausted)
    // возвращался только для пустого окна через windowEmptyConfirmed.
    const windowReadComplete = historyExhausted && !failureSeen && !limited && !budgetStopped &&
      status === 'unknown' && windowRetained > 0 && pages > 0
    return {
      messages, acquisition: status, coverage: emptyWindow ? 'empty' : (status === 'complete' ? 'full' : 'truncated'),
      reason: list.join(', ') || undefined, reasons: list,
      ...(limited ? { limited: true } : {}),
      ...(emptyConfirmed ? { emptyConfirmed: true, emptyNote: 'источник дважды вернул 0 сообщений, ошибок нет' } : {}),
      ...(windowEmptyConfirmed ? { windowEmptyConfirmed: true, emptyMethod: 'mm_history_exhausted' } : {}),
      ...(windowReadComplete ? { windowReadComplete: true } : {}),
      eof: { proven: false, method: 'unproven', contractVersion: null },
      snapshot: { proven: false, method: 'unproven' },
      counts: { pages, messages: messages.length, excludedAfterCutoff, duplicates, rangeRequests, reconnects, emptyResponses },
      dimensions: { messages: status, threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' },
      warnings: ['THREADS_UNVERIFIED', 'ATTACHMENTS_UNVERIFIED', 'UNSUPPORTED_TYPES_UNVERIFIED']
    }
  }
  if (!Number.isSafeInteger(ctx.cutoffMs) || typeof ctx.runId !== 'string' || !ctx.runId) {
    status = 'error'; reasons.add('INVALID_REQUEST'); return result()
  }
  if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED'); return result() }
  try {
    let timeZone = ''
    try {
      timeZone = await bounded(() => optionalTimezoneOf(ctx))
    } catch (error) {
      // The very first probe can also die with the transport: reconnect once
      // instead of returning an empty chat for the whole run.
      failureSeen = true
      if (cancelled() || !transportFatal(error) || typeof ctx.reconnect !== 'function' || reconnects >= RANGE_MAX_RECONNECTS) throw error
      reconnects += 1
      reasons.add(errorCode(error))
      await bounded(() => ctx.reconnect())
      timeZone = await bounded(() => optionalTimezoneOf(ctx))
    }
    let cursor = null
    let rangeAttempted = false
    let rangeWindows = []
    // A conservative estimate for MCP's structuredContent + text envelope.
    // Larger valid replies are re-read in calendar slices, never declared full.
    const rangeBytes = Number.isSafeInteger(limits.rangeResponseBytes) && limits.rangeResponseBytes >= 256
      ? Math.min(limits.rangeResponseBytes, 1024 * 1024) : 1024 * 1024
    const mcpPaged = typeof ctx.hasTool === 'function' && ctx.hasTool('mmchat_history_page')
    const paged = typeof ctx.historyPage === 'function' || mcpPaged
    // Range sweep bookkeeping. Intervals are requested newest first and never
    // twice: rangeSeen makes a repeated traversal impossible by construction.
    const rangeSeen = new Set()
    let rangeCursorMs = null
    let rangeChunkDays = 7
    let rangeBytesPerDay = null
    function rangeDayKey(ms) { return new Date(ms).toISOString().slice(0, 10) }
    function rangeDayStart(key) { return Date.parse(`${key}T00:00:00Z`) }
    // Нижняя граница обхода — день начала окна глубины. Дни старше неё в файл
    // не попадут (мост отсекает их по глубине), поэтому не читаются вовсе:
    // раньше обход уходил в 1970 год и тратил весь бюджет времени.
    let rangeFloorMs = RANGE_FLOOR_MS
    if (depthStartMs !== null) {
      try {
        rangeFloorMs = Math.max(RANGE_FLOOR_MS, rangeDayStart(dateKeyAt(depthStartMs, timeZone)))
      } catch {
        rangeFloorMs = RANGE_FLOOR_MS
      }
    }
    function rangeDays(window) {
      if (!window) return 0
      const days = Math.floor((rangeDayStart(window.before) - rangeDayStart(window.after)) / DAY_MS)
      return Number.isFinite(days) && days > 0 ? days : 0
    }
    function rangeQueue(window) {
      if (rangeDays(window) < 1) return false
      const key = `${window.after}|${window.before}`
      if (rangeSeen.has(key)) return false
      rangeSeen.add(key)
      rangeWindows.unshift(window)
      return true
    }
    function rangeSplit(window, retryNewer) {
      const days = rangeDays(window)
      if (days < 2) return false
      const middle = rangeDayKey(rangeDayStart(window.after) + Math.floor(days / 2) * DAY_MS)
      if (middle === window.after || middle === window.before) return false
      let queued = false
      if (rangeQueue({ after: window.after, before: middle })) queued = true
      // Newer half next, so a later failure keeps the most useful prefix.
      if (retryNewer && rangeQueue({ after: middle, before: window.before })) queued = true
      return queued
    }
    function rangeRefill() {
      while (!rangeWindows.length) {
        if (!Number.isFinite(rangeCursorMs) || rangeCursorMs <= RANGE_FLOOR_MS) return false
        // Окно глубины исчерпано: более старые дни в выгрузку не входят.
        if (rangeCursorMs <= rangeFloorMs) return false
        const remaining = Math.round((rangeCursorMs - rangeFloorMs) / DAY_MS)
        if (remaining < 1) return false
        const days = Math.max(1, Math.min(remaining, RANGE_MAX_CHUNK_DAYS, rangeChunkDays))
        const startMs = rangeCursorMs - days * DAY_MS
        const window = { after: rangeDayKey(startMs), before: rangeDayKey(rangeCursorMs) }
        rangeCursorMs = startMs
        rangeQueue(window)
      }
      return true
    }
    function rangePlan(timeZone, prefixOldestMs, cutoffMs) {
      // Start strictly below the already received prefix: at most one partially
      // covered calendar day is re-read, never whole newer weeks.
      let endKey = nextDateKey(dateKeyAt(cutoffMs, timeZone))
      if (Number.isFinite(prefixOldestMs)) {
        const dayAfterOldest = nextDateKey(dateKeyAt(prefixOldestMs, timeZone))
        if (rangeDayStart(dayAfterOldest) < rangeDayStart(endKey)) endKey = dayAfterOldest
      }
      rangeCursorMs = Math.max(rangeFloorMs, rangeDayStart(endKey))
      const total = Math.round((rangeCursorMs - rangeFloorMs) / DAY_MS)
      // Префикс уже покрывает всё окно глубины: обходить нечего.
      if (!Number.isFinite(total) || total < 1) return false
      rangeChunkDays = Math.max(1, Math.min(7, total))
      return rangeRefill()
    }
    for (;;) {
      if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED'); break }
      if (pages >= maxPages) { budgetStop('RESOURCE_PAGE_LIMIT'); break }
      if (bytes >= maxBytes) { budgetStop('RESOURCE_BYTE_LIMIT'); break }
      if (nowMs() >= deadlineAt) { budgetStop('RESOURCE_TIME_LIMIT'); break }
      const rangePage = !paged && rangeAttempted
      if (rangePage && !rangeRefill()) {
        // Every planned interval was requested exactly once: the sweep covered
        // the window from cutoff down to its lower boundary.
        reasons.delete('UPSTREAM_LAST_N_ONLY')
        historyExhausted = true
        status = 'unknown'
        break
      }
      const currentWindow = rangePage ? rangeWindows.shift() : null
      let page
      try {
        page = await bounded(() => paged
          ? (mcpPaged && typeof ctx.historyPage !== 'function'
              ? ctx.request('mmchat_history_page', { ...buildArgs(target.chatId, 100), limit: undefined, include_thread_replies: undefined, page: cursor === null ? 0 : Number(cursor) })
              : ctx.historyPage({ chatId: target.chatId, cursor, cutoffMs: ctx.cutoffMs, runId: ctx.runId, signal: ctx.signal }))
          : currentWindow
            ? ctx.request('mmchat_history_range', { ...buildHistoryRangeArgs(target.chatId, currentWindow.after, currentWindow.before), include_thread_context: false })
            : ctx.request('mmchat_read_channel', buildArgs(target.chatId, 200)))
      } catch (error) {
        if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED'); break }
        failureSeen = true
        const limitExceeded = !!(error && error.limitExceeded === true)
        // Собственный ограничитель времени — это предел чтения, а не сбой
        // источника: код бюджета P2-13 называется прямо.
        if (error && error.code === 'TIMEOUT') reasons.add('RESOURCE_TIME_LIMIT')
        // A transport failure leaves the stdio client unusable: either reconnect
        // to a fresh client and keep the prefix, or stop explicitly as truncated.
        const recoverable = transportFatal(error) && typeof ctx.reconnect === 'function' &&
          reconnects < RANGE_MAX_RECONNECTS && nowMs() < deadlineAt
        reasons.add(limitExceeded ? 'RESOURCE_RANGE_SIZE_LIMIT' : errorCode(error))
        if (!recoverable) { status = messages.length ? 'partial' : 'error'; break }
        reconnects += 1
        if (currentWindow) {
          // The interval was not received: narrower halves are the only safe retry.
          if (!rangeSplit(currentWindow, true)) { status = messages.length ? 'partial' : 'error'; break }
          reasons.add('RANGE_INTERVAL_SPLIT')
          rangeChunkDays = Math.max(1, Math.floor(rangeDays(currentWindow) / 2) || 1)
        } else if (!rangeAttempted) {
          // The prefix page died: sweep the bounded window instead of returning nothing.
          rangeAttempted = true
          if (!rangePlan(timeZone, undefined, ctx.cutoffMs)) { status = messages.length ? 'partial' : 'error'; break }
        } else {
          status = messages.length ? 'partial' : 'error'
          break
        }
        try {
          await bounded(() => ctx.reconnect())
        } catch (reconnectError) {
          status = messages.length ? 'partial' : 'error'
          reasons.add(errorCode(reconnectError))
          failureSeen = true
          break
        }
        continue
      }
      if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED'); break }
      if (!page || !Array.isArray(page.posts)) throw fail('MALFORMED_RESPONSE', 'MALFORMED_RESPONSE')
      pages++
      // Тот же ответ считается и в байтовом бюджете чата, и в оценке размера
      // диапазона: один serialize на страницу.
      const pageBytes = paged ? 0 : Buffer.byteLength(JSON.stringify(page), 'utf8')
      bytes += pageBytes
      let stopped = false
      let progress = false
      for (const post of page.posts) {
        const hasId = !!(post && ((typeof post.post_id === 'string' && post.post_id.trim() !== '') || (typeof post.post_id === 'number' && Number.isFinite(post.post_id))))
        if (!hasId || !sourceIds.has(String(post.post_id))) progress = true
        if (hasId) sourceIds.add(String(post.post_id))
        const message = toMessage(target, hasId ? post : { ...post, post_id: '__undetermined__' }, timeZone)
        if (!hasId) { message.messageId = null; reasons.add('MESSAGE_ID_UNPROVEN') }
        const ms = message.timestamp === null ? NaN : Date.parse(message.timestamp)
        if (Number.isFinite(ms) && ms > ctx.cutoffMs) { excludedAfterCutoff++; continue }
        if (!Number.isFinite(ms)) reasons.add('UNDATED_MESSAGE')
        const signature = canonicalVersion(post)
        message.sourceId = hasId ? message.messageId : null
        message.versionDigest = versionDigest(signature)
        if (!message.versionDigest) reasons.add('VERSION_DIGEST_UNAVAILABLE')
        const variants = hasId ? ids.get(message.messageId) : null
        if (variants && variants.has(signature)) { duplicates++; continue }
        if (variants) reasons.add('MESSAGE_VERSION_CONFLICT')
        // Бюджет сообщений считается по окну глубины: посты старше него в файл
        // не попадут и не должны съедать ни пользовательский лимит, ни бюджет
        // чтения. Недоказуемая дата остаётся в окне (мост пометит DEPTH_UNDATED).
        const inWindow = depthStartMs === null || !Number.isFinite(ms) || ms >= depthStartMs
        // Абсолютный предел массива не даёт одной странице источника растянуть
        // память. Бюджет окна (maxMessages) проверяется на границе страницы:
        // страницы приходят от старых к новым, и обрывать её середину значило
        // бы потерять самые новые сообщения этой страницы.
        if (inWindow && windowRetained >= MAX_RESOURCE_MESSAGES) { budgetStop('RESOURCE_MESSAGE_LIMIT'); stopped = true; break }
        if (messages.length >= MAX_RESOURCE_MESSAGES) { budgetStop('RESOURCE_MESSAGE_LIMIT'); stopped = true; break }
        if (hasId) {
          if (!variants) ids.set(message.messageId, new Set([signature]))
          else variants.add(signature)
        }
        messages.push(message)
        // Сообщения внутри глубины — это и есть окно пользовательского лимита.
        if (inWindow) windowRetained += 1
        // A newly retained version is progress even for an already-seen ID.
        progress = true
      }
      // Negative hints are untrusted and may only downgrade; they do not
      // establish that a real connector implements these synthetic fields.
      if (page.snapshot === false) reasons.add('UNVERIFIED_SNAPSHOT_LOSS_SIGNAL')
      if (page.identity === false) reasons.add('UNVERIFIED_IDENTITY_LOSS_SIGNAL')
      if (page.error != null && page.error !== false) {
        reasons.add('UNVERIFIED_PAGE_ERROR_SIGNAL')
        failureSeen = true
        status = messages.length ? 'partial' : 'error'
        break
      }
      // Пустой ответ считается только для диагностики: сам проход (страница
      // или окно) пустоту не подтверждает, для этого нужно второе чтение ниже.
      if (page.posts.length === 0) emptyResponses += 1
      if (stopped) break
      // Пользовательский лимит применён только тогда, когда внутри окна
      // глубины действительно больше N сообщений: объём сбора, включая посты
      // старше окна, сам по себе ограничением не является.
      if (chatMessageLimit !== null && windowRetained > chatMessageLimit) {
        limited = true
        break
      }
      // Бюджет окна проверяется на границе страницы: вышедший за него ответ уже
      // получен целиком, но новые страницы читать незачем.
      if (windowRetained >= maxMessages) { budgetStop('RESOURCE_MESSAGE_LIMIT'); break }
      if (bytes >= maxBytes) { budgetStop('RESOURCE_BYTE_LIMIT'); break }
      if (!paged) {
        if (rangePage) {
          const estimate = pageBytes * 2.5
          const days = rangeDays(currentWindow)
          rangeRequests += 1
          if (days > 0) {
            const perDay = Math.round(estimate / days)
            rangeBytesPerDay = rangeBytesPerDay === null ? perDay : Math.round((rangeBytesPerDay + perDay) / 2)
          }
          const oversized = estimate > rangeBytes
          if (page.coverage !== 'full') {
            // Интервал не подтверждён целиком: сохраняем полученное, но терять
            // остаток нельзя — читаем этот же интервал половинами.
            failureSeen = true
            if (days > 1 && rangeSplit(currentWindow, true)) {
              reasons.add('RANGE_INTERVAL_SPLIT')
              rangeChunkDays = Math.max(1, Math.floor(days / 2) || 1)
              continue
            }
            status = messages.length ? 'partial' : 'error'
            reasons.add('UPSTREAM_RANGE_UNCONFIRMED')
            break
          }
          if (oversized) {
            // The reply is already materialized, so an interval it proved full is
            // never re-requested: only still-unread, older intervals get narrower.
            rangeChunkDays = Math.max(1, Math.min(rangeChunkDays, Math.floor(days / 2) || 1))
          } else if (rangeBytesPerDay !== null && rangeBytesPerDay > 0) {
            const budget = Math.max(1, Math.floor((rangeBytes * 0.5) / rangeBytesPerDay))
            rangeChunkDays = Math.max(1, Math.min(RANGE_MAX_CHUNK_DAYS, rangeChunkDays * RANGE_CHUNK_GROWTH, budget))
          }
          if (rangeRefill()) continue
          // All bounded intervals were answered, but no trusted snapshot proves
          // the complete history or the stability of the moving source.
          reasons.delete('UPSTREAM_LAST_N_ONLY')
          status = 'unknown'
          break
        }
        // Страница источника ограничена: read_channel отдаёт не больше 200
        // постов и не имеет курсора. Это граница страницы, а не истории;
        // ниже она продолжается обходом диапазонов дней. Если страница не
        // обрезана, короче 200 — в ней вся история канала, обходить нечего.
        const prefixCut = page.posts.length >= 200
        if (prefixCut) reasons.add('UPSTREAM_LAST_N_ONLY')
        if (prefixCut && supportsHistoryRange(ctx) && timeZone && !cancelled()) {
          // Bound every initial request before it reaches the MCP transport.
          // A large all-history response can otherwise kill the 8 MiB stdout
          // framing before the adaptive response-size split has a chance to run.
          // The first interval keeps the proven 7-day size; later intervals grow
          // only after the measured bytes/day allow it. The sweep starts below the
          // received prefix, so newer days are not read a second time.
          const planned = rangePlan(timeZone, oldestTimestamp(messages), ctx.cutoffMs)
          rangeAttempted = true
          if (!planned) {
            // Префикс уже покрывает всё окно глубины: его самый старый пост
            // не новее нижней границы, обходить нечего.
            reasons.delete('UPSTREAM_LAST_N_ONLY')
            historyExhausted = true
            status = 'unknown'
            break
          }
          continue
        }
        if (prefixCut) status = 'partial'
        else historyExhausted = true
        break
      }
      if (mcpPaged && page.page_limit === true) { status = 'partial'; reasons.add('RESOURCE_PAGE_LIMIT'); break }
      const next = page.next_cursor
      if (next === undefined || next === null || next === '') {
        // Курсор кончился: прочитана вся доступная история чата.
        historyExhausted = true
        break
      }
      stalledPages = progress ? 0 : stalledPages + 1
      if (stalledPages >= 32) { status = 'partial'; reasons.add('NO_PROGRESS'); break }
      if (typeof next !== 'string') throw fail('MALFORMED_RESPONSE', 'MALFORMED_RESPONSE')
      if (cursors.has(next)) { status = 'partial'; reasons.add('CURSOR_CYCLE'); break }
      cursors.add(next)
      cursor = next
    }
    // Подтверждение пустоты: отдельное полное чтение того же чата. Основной
    // проход уже вернул 0 сообщений без ошибок и без предела, но в страничном
    // режиме он делает ровно один запрос и завершается на пустой странице без
    // курсора — второго чтения там нет. Второе чтение идёт своим полным
    // запросом read_channel, а не окном того же обхода.
    if (!emptyConfirmed && !cancelled() && !failureSeen && !limited &&
        messages.length === 0 && status === 'unknown' && pages > 0) {
      // Обход мог занять весь бюджет времени: второму чтению нужен свой
      // небольшой запас, который всё равно укладывается в таймаут моста.
      deadlineAt = Math.max(deadlineAt, nowMs() + 5000)
      let witness = null
      let witnessError = null
      try {
        witness = await bounded(() => ctx.request('mmchat_read_channel', buildArgs(target.chatId, 200)))
        if (!witness || !Array.isArray(witness.posts)) throw fail('MALFORMED_RESPONSE', 'MALFORMED_RESPONSE')
      } catch (error) {
        witnessError = error
      }
      if (witnessError) {
        // Ошибка второго чтения не маскируется: код остаётся, пустота не
        // подтверждается.
        failureSeen = true
        if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED') }
        else { status = 'error'; reasons.add(errorCode(witnessError)) }
      } else if (witness.error != null && witness.error !== false) {
        failureSeen = true
        reasons.add('UNVERIFIED_PAGE_ERROR_SIGNAL')
        status = 'error'
      } else if (witness.posts.length === 0 && !(Number.isFinite(witness.count) && witness.count > 0)) {
        // Второе чтение независимо подтвердило те же 0 сообщений.
        emptyResponses += 1
        emptyConfirmed = true
      }
    }
    // Окно доказано пустым: обход покрыл его целиком, ошибок и пределов не
    // было, а внутри окна не осталось ни одного сообщения.
    windowEmptyConfirmed = !emptyConfirmed && historyExhausted && !failureSeen && !limited && !budgetStopped &&
      status === 'unknown' && windowRetained === 0 && pages > 0
  } catch (error) {
    failureSeen = true
    if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED') }
    else {
      status = messages.length ? 'partial' : 'error'
      try { reasons.add(errorCode(error)) } catch { reasons.add('TOOL_ERROR') }
    }
  }
  return result()
}

module.exports = async function adapt(target, ctx) {
  if (ctx && ctx.scope === 'all_history') return allHistory(target, ctx)
  if (supportsHistoryRange(ctx)) return readRange(target, ctx)
  if (supportsDaySummary(ctx)) return readPaged(target, ctx)
  const limit = Number.isFinite(ctx && ctx.limit) ? ctx.limit : 200
  const args = buildArgs(target.chatId, limit)
  const timeZone = await optionalTimezoneOf(ctx)
  const result = await ctx.request('mmchat_read_channel', args)
  if (!result || !Array.isArray(result.posts)) {
    throw fail('MALFORMED_RESPONSE', 'Ответ Mattermost без массива posts.')
  }
  const messages = result.posts.map(post => toMessage(target, post, timeZone))
  const count = Number.isFinite(result.count) ? result.count : messages.length
  const coverage = classifyCoverage({
    kind: 'paged',
    limit,
    count,
    oldestTs: oldestTimestamp(messages),
    windowStartMs: ctx && ctx.windowStartMs
  })
  // Одинаковые посты могут прийти из треда и из канала — оставляем один.
  return { messages: dedupeMessages(messages), coverage }
}
