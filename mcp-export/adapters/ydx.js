'use strict'

// Адаптер Яндекс Телемоста: нормализует ответы готового коннектора избранного
// (favorite_chats_list / favorite_chat_messages_list). Текст берётся из поля
// text (живой коннектор 3.11.3): у type=text оно есть всегда, а у вложений,
// системных событий и удалённых сообщений его нет вовсе. Такие строки не
// теряются и не выдают себя за текст — у них отдельная пометка. Пересланные
// сообщения не выгружаются — только текст, автор и время.

// Адресация — точным названием из пина: chat_id в конфиге ChatHub не хранится.
const { buildChatWindow } = require('../core/message-order')
const {
  MAX_RESOURCE_MESSAGES,
  MAX_RESOURCE_PAGES,
  MAX_RESOURCE_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_DEADLINE_MS
} = require('../core/resource-budget')

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi
// Хвостовая пунктуация и закрывающая скобка не входят в ссылку.
const TRAILING_RE = /[.,;:)!?\]]+$/
// Коннектор принимает limit 1..50; глубже листаем курсором.
const PAGE_LIMIT = 50
// Потолок выгрузки одного чата: 10 страниц × 50 сообщений.
const MAX_PAGES = 10
const MAX_MESSAGES = PAGE_LIMIT * MAX_PAGES
const DEFAULT_CHAT_MESSAGE_LIMIT = 200

function positiveLimit(value, max) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : null
}

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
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

// Время коннектора — created_at (ISO-8601). Неразбираемое время не отбрасываем:
// мост сам посчитает сообщение undated.
function timestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value !== 'string' || value.trim() === '') return NaN
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  return Date.parse(value)
}

function timestampOf(item) {
  const value = item.created_at
  if (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))) {
    const numeric = Number(value)
    // Date TimeClip задаёт и диапазон, и целые миллисекунды для фильтра и MD.
    const clipped = Number.isFinite(numeric) ? new Date(numeric).getTime() : NaN
    return Number.isFinite(clipped) ? clipped : null
  }
  if (typeof value === 'string' && value.trim() !== '') return value
  return null
}

// Resolve a pin by the same URL identity used by the favorites gateway. Never
// select by title when a URL is present: titles need not be unique.
function matchChatIdForTarget(chats, target) {
  if (!target || !target.url) return matchChatId(chats, target && target.title)
  let url
  try { url = new URL(target.url) } catch { throw fail('CHAT_NOT_FOUND', 'Invalid favorite URL') }
  if (url.protocol !== 'https:' || !['telemost.yandex.ru', 'telemost.360.yandex.ru'].includes(url.hostname) ||
      url.port || url.username || url.password || url.search || url.hash) throw fail('CHAT_NOT_FOUND', 'Invalid favorite URL')
  const guid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
  const pathname = url.pathname.replace(/\/+$/, '')
  let id = null
  let peer = null
  try {
    if (pathname.startsWith('/chats/')) {
      const encoded = pathname.slice('/chats/'.length)
      if (encoded.includes('/')) throw new Error('invalid')
      const decoded = decodeURIComponent(encoded).toLowerCase()
      if (!new RegExp(`^(0|[1-9]\\d*)/(0|[1-9]\\d*)/${guid}$`).test(decoded)) throw new Error('invalid')
      id = decoded
    } else if (pathname.startsWith('/user/')) {
      peer = pathname.slice('/user/'.length).toLowerCase()
      if (!new RegExp(`^${guid}$`).test(peer)) throw new Error('invalid')
    } else throw new Error('invalid')
  } catch { throw fail('CHAT_NOT_FOUND', 'Invalid favorite URL') }
  const candidates = new Set(chats.map(chat => chat && typeof chat.chat_id === 'string' ? chat.chat_id.toLowerCase() : '')
    .filter(value => id ? value === id : new RegExp(`^${guid}_${guid}$`).test(value) && value.split('_').includes(peer)))
  if (candidates.size !== 1) throw fail(candidates.size ? 'MULTIPLE_CHATS' : 'CHAT_NOT_FOUND', 'Favorite identity not uniquely available')
  const selected = [...candidates][0]
  const entry = chats.find(chat => chat && typeof chat.chat_id === 'string' && chat.chat_id.toLowerCase() === selected)
  return entry.chat_id
}

// Legacy callers with no URL retain the unique-title lookup.
function matchChatId(chats, title) {
  const needle = typeof title === 'string' ? title : ''
  if (!needle) throw fail('CHAT_NOT_FOUND', 'У пина нет названия чата Телемоста.')
  const found = chats.filter(chat => chat && typeof chat.title === 'string' && chat.title === needle)
  if (!found.length) throw fail('CHAT_NOT_FOUND', `Чат «${needle}» не найден среди избранных.`)
  if (found.length > 1) throw fail('MULTIPLE_CHATS', `Несколько избранных чатов с названием «${needle}».`)
  const chatId = found[0].chat_id
  if (typeof chatId !== 'string' || chatId.trim() === '') {
    throw fail('MALFORMED_RESPONSE', 'Избранный чат Телемоста без chat_id.')
  }
  return chatId
}

// Описание вложения: имя файла (или тип, если имени нет), одной строкой и с
// ограничением длины — пометка не должна раздувать ячейку и ломать таблицу.
const ATTACHMENT_TYPE_LABELS = {
  image: 'изображение', gallery: 'галерея', file: 'файл', video: 'видео',
  audio: 'аудио', voice: 'голосовое сообщение', sticker: 'стикер'
}
const MARKER_NAME_LIMIT = 120

function markerText(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > MARKER_NAME_LIMIT ? `${text.slice(0, MARKER_NAME_LIMIT - 1)}…` : text
}

function attachmentMarker(item) {
  const attachments = Array.isArray(item.attachments) ? item.attachments : []
  const names = []
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') continue
    const type = typeof attachment.type === 'string' ? attachment.type.trim().toLowerCase() : ''
    const name = markerText(attachment.name) || ATTACHMENT_TYPE_LABELS[type] || markerText(type)
    if (name && !names.includes(name)) names.push(name)
  }
  if (!names.length) return '[вложение]'
  return `${names.length > 1 ? '[вложения' : '[вложение'}: ${names.join(', ')}]`
}

// Текст сообщения и его вид. text — поле живого коннектора, content — его алиас
// в мосте: читаем оба, чтобы текст не терялся при смене имени поля. Отсутствие
// текста у вложения/системного события/удалённого сообщения — норма, а не
// потеря: у такой строки своя пометка. YDX_TEXT_MISSING остаётся только для
// настоящего текстового сообщения, у которого текст пропал.
function messageContent(item) {
  if (!item || typeof item !== 'object') return { text: '[Source did not return text]', kind: 'text', textMissing: true }
  const value = typeof item.text === 'string' ? item.text : (typeof item.content === 'string' ? item.content : null)
  if (typeof value === 'string' && value.trim() !== '') return { text: value, kind: 'text', textMissing: false }
  const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : ''
  if (Array.isArray(item.attachments) && item.attachments.length > 0) {
    return { text: attachmentMarker(item), kind: 'attachment', textMissing: false }
  }
  if (type === 'system') return { text: '[системное сообщение]', kind: 'system', textMissing: false }
  if (type === 'deleted') return { text: '[сообщение удалено]', kind: 'deleted', textMissing: false }
  if (!type || type === 'text') return { text: '[Source did not return text]', kind: 'text', textMissing: true }
  return { text: `[сообщение без текста: ${markerText(type)}]`, kind: 'other', textMissing: false }
}

function toMessage(chatId, item, content) {
  if (!item || typeof item !== 'object' || item.id === undefined || item.id === null || String(item.id).trim() === '') {
    throw fail('MALFORMED_RESPONSE', 'В ответе Телемоста сообщение без id.')
  }
  const body = content || messageContent(item)
  const displayName = item.author && typeof item.author.display_name === 'string'
    ? item.author.display_name.trim()
    : ''
  return {
    service: 'ydx',
    chatId,
    messageId: String(item.id),
    kind: body.kind,
    author: displayName || '—',
    timestamp: timestampOf(item),
    text: body.text,
    links: extractLinks(body.text)
  }
}

// Допустимый код ошибки коннектора для причины усечения; иначе общий код.
function errorCode(error) {
  const allowed = new Set(['TOOL_ERROR', 'TOOL_RESULT_INVALID', 'MALFORMED_RESPONSE', 'REQUEST_TIMEOUT', 'CONNECTOR_EXIT', 'CONNECTOR_SPAWN', 'PROTOCOL_ERROR', 'MCP_ERROR', 'TIMEOUT'])
  try {
    const code = error && error.code
    return allowed.has(code) ? code : 'TOOL_ERROR'
  } catch { return 'TOOL_ERROR' }
}

// Hash the whole JSON source record, not just a text prefix. A missing crypto
// implementation leaves the digest unknown while local dedup remains exact.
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

// v2 is opt-in. Legacy calls keep their original behaviour until the bridge is migrated.
async function allHistory(target, ctx) {
  const reasons = new Set()
  const seen = new Map()
  const cursors = new Set()
  let stalledPages = 0
  let pages = 0
  let scanned = 0
  let bytes = 0
  let excludedAfterCutoff = 0
  let duplicates = 0
  let status = 'unknown'
  // Курсорная пагинация дочитана до конца без лимита/ошибки. Порядок выдачи
  // Телемоста не подтверждён, но прочитаны все страницы: вместе с фильтром
  // глубины моста это доказывает пустое окно, а не «источник не подтвердил».
  let sourceExhausted = false
  let chatId = null
  // Окно лучших кандидатов: храним не больше пользовательского лимита, даже
  // если источник отдаёт страницы быстрее, чем мы успеваем их разобрать.
  let windowMessages = []
  let budgetStopped = false
  // Сколько сообщений внутри окна глубины отброшено окном кандидатов из-за
  // пользовательского лимита. Это не бюджет чтения: RESOURCE_* остаётся
  // отдельной причиной, а omitted нужен мосту для первичных полей лимита.
  let omittedInWindow = 0
  // Нижняя граница окна уже встречалась в выдаче (страница без сообщений
  // окна). Если бюджет оборвал чтение раньше, точное omitted не объявляем:
  // непрочитанные страницы ещё могут содержать сообщения окна.
  let windowBoundarySeen = false
  // No verified source-specific proof provider exists in this adapter yet.
  // Plain context assertions and remote cursor/EOF fields never prove EOF.
  // Контракт пагинации Телемоста не подтверждает ни порядок выдачи, ни EOF,
  // поэтому «достаточно старая страница» не дает права остановиться раньше
  // бюджета и выдать окно за самые новые сообщения.
  const limits = ctx.resourceLimits || {}
  const userLimit = positiveLimit(ctx.chatMessageLimit, MAX_RESOURCE_MESSAGES) ||
    positiveLimit(ctx.limit, MAX_RESOURCE_MESSAGES) ||
    DEFAULT_CHAT_MESSAGE_LIMIT
  const maxMessages = Math.min(
    positiveLimit(limits.maxMessages, MAX_RESOURCE_MESSAGES) || MAX_RESOURCE_MESSAGES,
    Math.max(1, userLimit * 2)
  )
  const retainLimit = Math.min(userLimit, maxMessages)
  const maxPages = Math.min(
    positiveLimit(limits.maxPages, MAX_RESOURCE_PAGES) || MAX_RESOURCE_PAGES,
    Math.max(1, retainLimit + 2)
  )
  const depthStartMs = Number.isFinite(ctx.windowStartMs) ? ctx.windowStartMs : null
  const maxBytes = positiveLimit(limits.maxBytes, MAX_RESOURCE_BYTES) || MAX_RESOURCE_BYTES
  const timeoutMs = positiveLimit(limits.timeoutMs, 120000) || DEFAULT_REQUEST_TIMEOUT_MS
  const deadlineMs = positiveLimit(limits.deadlineMs, 120000) || DEFAULT_DEADLINE_MS
  const deadlineAt = Date.now() + deadlineMs
  const cancelled = () => !!(ctx.signal && ctx.signal.aborted)
  function budgetStop(reason) {
    if (!budgetStopped) {
      status = 'partial'
      reasons.add(reason)
      reasons.add('RESOURCE_LIMIT')
    }
    budgetStopped = true
  }
  function windowEntries(messages) {
    return messages.map(message => ({ message, time: timestampMs(message.timestamp) }))
  }
  function withinWindow(message) {
    if (depthStartMs === null) return true
    const time = timestampMs(message && message.timestamp)
    // Undated сообщения мост сохраняет хвостом окна, поэтому лимит тоже мог
    // их отбросить: считаем их входящими в окно.
    return !Number.isFinite(time) || time >= depthStartMs
  }
  function mergeWindow(entries) {
    const merged = windowEntries(windowMessages).concat(entries)
    let before = 0
    for (const entry of merged) if (withinWindow(entry.message)) before += 1
    const next = buildChatWindow(merged, retainLimit)
    let after = 0
    for (const message of next.messages) if (withinWindow(message)) after += 1
    if (before > after) omittedInWindow += before - after
    windowMessages = next.messages
  }
  async function boundedRequest(tool, args) {
    const remaining = deadlineAt - Date.now()
    if (!(remaining > 0)) throw fail('TIMEOUT', 'TIMEOUT')
    const waitMs = Math.max(1, Math.min(timeoutMs, remaining))
    let timer
    let onAbort
    try {
      const pending = [
        Promise.resolve().then(() => ctx.request(tool, args)),
        new Promise((resolve, reject) => { timer = setTimeout(() => reject(fail('TIMEOUT', 'TIMEOUT')), waitMs) })
      ]
      if (ctx.signal) pending.push(new Promise((resolve, reject) => {
        onAbort = () => reject(fail('CANCELLED', 'CANCELLED'))
        if (ctx.signal.aborted) onAbort()
        else ctx.signal.addEventListener('abort', onAbort, { once: true })
      }))
      return await Promise.race(pending)
    } finally {
      clearTimeout(timer)
      if (onAbort) ctx.signal.removeEventListener('abort', onAbort)
    }
  }
  function result() {
    reasons.add('EOF_UNPROVEN')
    reasons.add('SNAPSHOT_UNPROVEN')
    reasons.add('IDENTITY_UNPROVEN')
    const list = [...reasons]
    // omitted — только когда прочитана вся лента или достигнута нижняя
    // граница окна: иначе бюджет мог оборвать чтение внутри окна, и часть
    // отсечённых сообщений ещё неизвестна.
    const omitted = (sourceExhausted || windowBoundarySeen) ? omittedInWindow : 0
    // C-09: курсорная лента дочитана до конца, лимиты/ошибки не вмешивались,
    // и в окне глубины есть сообщения. Это положительное доказательство
    // покрытия непустого окна: раньше sourceExhausted использовался мостом
    // только для пустого окна.
    const windowReadComplete = sourceExhausted && !budgetStopped && status === 'unknown' &&
      windowMessages.some(message => withinWindow(message))
    return {
      messages: windowMessages, acquisition: status, coverage: status === 'complete' ? 'full' : 'truncated',
      sourceExhausted,
      ...(windowReadComplete ? { windowReadComplete: true } : {}),
      ...(omitted > 0 ? { omitted } : {}),
      reason: list.join(', ') || undefined, reasons: list,
      eof: { proven: false, method: 'unproven', contractVersion: null },
      snapshot: { proven: false, method: 'unproven' },
      counts: { pages, messages: windowMessages.length, excludedAfterCutoff, duplicates },
      dimensions: { messages: status, threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' },
      warnings: ['THREADS_UNVERIFIED', 'ATTACHMENTS_UNVERIFIED', 'UNSUPPORTED_TYPES_UNVERIFIED']
    }
  }
  if (!Number.isSafeInteger(ctx.cutoffMs) || typeof ctx.runId !== 'string' || !ctx.runId) {
    status = 'error'; reasons.add('INVALID_REQUEST'); return result()
  }
  if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED'); return result() }
  try {
    const listed = await boundedRequest('favorite_chats_list', {})
    if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED'); return result() }
    if (!listed || !Array.isArray(listed.chats)) throw fail('MALFORMED_RESPONSE', 'MALFORMED_RESPONSE')
    chatId = matchChatIdForTarget(listed.chats, target)
    let cursor = null
    for (;;) {
      if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED'); break }
      if (Date.now() >= deadlineAt) { budgetStop('RESOURCE_TIME_LIMIT'); break }
      if (scanned >= maxMessages) { budgetStop('RESOURCE_MESSAGE_LIMIT'); break }
      if (pages >= maxPages) { budgetStop('RESOURCE_PAGE_LIMIT'); break }
      if (bytes >= maxBytes) { budgetStop('RESOURCE_BYTE_LIMIT'); break }
      const page = await boundedRequest('favorite_chat_messages_list', cursor === null ? { chat_id: chatId, limit: PAGE_LIMIT } : { cursor })
      if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED'); break }
      if (!page || !Array.isArray(page.items)) throw fail('MALFORMED_RESPONSE', 'MALFORMED_RESPONSE')
      pages += 1
      bytes += Buffer.byteLength(JSON.stringify(page), 'utf8')
      // Сообщения сверх бюджета не разбираем: страница уже получена, но
      // окно лучших кандидатов не должно расти вместе с историей.
      const remainingMessages = Math.max(0, maxMessages - scanned)
      const messageBudgetHit = page.items.length > remainingMessages
      const items = page.items.slice(0, remainingMessages)
      scanned += items.length
      // Нижняя граница окна: страница целиком старше окна глубины. Смотрим
      // всю полученную страницу, а не только обработанный бюджетный срез:
      // если в непрочитанном остатке страницы есть сообщения окна, граница
      // ещё не доказана. До границы omitted мог быть неполным, после —
      // бюджетная остановка уже не скрывает число отсечённых.
      if (depthStartMs !== null && !windowBoundarySeen && page.items.length) {
        let relevant = false
        for (const item of page.items) {
          const ms = timestampMs(timestampOf(item))
          if (!Number.isFinite(ms) || ms >= depthStartMs) { relevant = true; break }
        }
        if (!relevant) windowBoundarySeen = true
      }
      let progress = false
      const pageEntries = []
      for (const item of items) {
        const hasId = !!(item && ((typeof item.id === 'string' && item.id.trim() !== '') || (typeof item.id === 'number' && Number.isFinite(item.id))))
        if (!hasId || !seen.has(String(item.id))) progress = true
        // Вложение/системное событие без текста — нормальная запись источника;
        // YDX_TEXT_MISSING ставится только когда текст пропал у type=text.
        const content = messageContent(item)
        if (content.textMissing) reasons.add('YDX_TEXT_MISSING')
        const message = toMessage(chatId, hasId ? item : { ...item, id: '__undetermined__' }, content)
        if (!hasId) { message.messageId = null; reasons.add('MESSAGE_ID_UNPROVEN') }
        // A timezone-less string is not a proven absolute instant.
        if (typeof message.timestamp === 'string' && !Number.isFinite(Number(message.timestamp)) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(message.timestamp.trim())) message.timestamp = null
        const ms = timestampMs(message.timestamp)
        if (Number.isFinite(ms) && ms > ctx.cutoffMs) { excludedAfterCutoff++; continue }
        if (!Number.isFinite(ms)) reasons.add('UNDATED_MESSAGE')
        const signature = canonicalVersion(item)
        if (hasId) {
          const key = String(item.id)
          const previous = seen.get(key)
          if (previous !== undefined) {
            if (previous === signature) { duplicates++; continue }
            reasons.add('MESSAGE_VERSION_CONFLICT')
            continue
          }
          seen.set(key, signature)
        }
        message.sourceId = hasId ? message.messageId : null
        message.versionDigest = versionDigest(signature)
        if (!message.versionDigest) reasons.add('VERSION_DIGEST_UNAVAILABLE')
        // A newly retained message is progress even for an already-seen ID.
        progress = true
        pageEntries.push({ message, time: ms })
      }
      mergeWindow(pageEntries)
      // These unverified negative hints only downgrade; no live wire contract is assumed.
      if (page.snapshot === false) reasons.add('UNVERIFIED_SNAPSHOT_LOSS_SIGNAL')
      if (page.identity === false) reasons.add('UNVERIFIED_IDENTITY_LOSS_SIGNAL')
      if (page.error != null && page.error !== false) {
        reasons.add('UNVERIFIED_PAGE_ERROR_SIGNAL')
        status = windowMessages.length ? 'partial' : 'error'
        break
      }
      if (messageBudgetHit || scanned >= maxMessages) { budgetStop('RESOURCE_MESSAGE_LIMIT'); break }
      if (bytes >= maxBytes) { budgetStop('RESOURCE_BYTE_LIMIT'); break }
      if (Date.now() >= deadlineAt) { budgetStop('RESOURCE_TIME_LIMIT'); break }
      const next = page.next_cursor
      if (next === undefined || next === null || next === '') { sourceExhausted = true; break }
      stalledPages = progress ? 0 : stalledPages + 1
      if (stalledPages >= 32) { status = 'partial'; reasons.add('NO_PROGRESS'); break }
      if (typeof next !== 'string') throw fail('MALFORMED_RESPONSE', 'MALFORMED_RESPONSE')
      if (cursors.has(next)) { status = 'partial'; reasons.add('CURSOR_CYCLE'); break }
      cursors.add(next)
      cursor = next
    }
  } catch (error) {
    if (cancelled()) { status = 'cancelled'; reasons.add('CANCELLED') }
    else {
      if (error && error.code === 'TIMEOUT') reasons.add('RESOURCE_TIME_LIMIT')
      status = windowMessages.length ? 'partial' : 'error'
      reasons.add(errorCode(error))
    }
  }
  return result()
}

module.exports = async function adapt(target, ctx) {
  if (ctx && ctx.scope === 'all_history') return allHistory(target, ctx)
  const windowStartMs = Number.isFinite(ctx && ctx.windowStartMs) ? ctx.windowStartMs : null

  const listed = await ctx.request('favorite_chats_list', {})
  if (!listed || !Array.isArray(listed.chats)) {
    throw fail('MALFORMED_RESPONSE', 'Ответ Телемоста без массива избранных чатов.')
  }
  const chatId = matchChatId(listed.chats, target && target.title)

  const messages = []
  let cursor = null
  let pages = 0
  let coverage = 'truncated'
  let reason = null

  for (;;) {
    // Первая страница адресуется chat_id + limit, следующие — только курсором.
    const pageNumber = pages + 1
    const args = cursor === null ? { chat_id: chatId, limit: PAGE_LIMIT } : { cursor }
    try {
      const page = await ctx.request('favorite_chat_messages_list', args)
      if (!page || !Array.isArray(page.items)) {
        throw fail('MALFORMED_RESPONSE', 'Ответ Телемоста без массива items.')
      }
      pages += 1

      // Этот интерфейс не отличает конец истории от отсутствующего cursor.
      const next = typeof page.next_cursor === 'string' && page.next_cursor ? page.next_cursor : null
      for (const item of page.items) {
        const message = toMessage(chatId, item)
        const ms = timestampMs(message.timestamp)
        // Порядок страниц и сообщений не гарантирован: пропускаем только этот элемент.
        if (windowStartMs !== null && Number.isFinite(ms) && ms < windowStartMs) continue
        messages.push(message)
        // В этом контракте ни лимит, ни cursor не доказывают конец истории.
        if (messages.length >= MAX_MESSAGES) {
          return { messages, coverage: 'truncated', reason: 'лимит 500 сообщений; полнота не подтверждена' }
        }
      }

      if (next === null) {
        reason = 'cursor не подтверждает конец истории'
        break
      }
      // Десятая страница с живым курсором — потолок выгрузки.
      if (pages >= MAX_PAGES) {
        reason = 'лимит 10 страниц; полнота не подтверждена'
        break
      }
      cursor = next
    } catch (error) {
      // Ошибка на странице после успешной первой не отменяет уже прочитанное:
      // останавливаем пагинацию, помечаем усечение и сохраняем причину.
      // Ошибка первой страницы (и favorite_chats_list выше) — провал чата.
      // До любого сохранённого префикса первая страница не может считаться успешной.
      if (pages === 0 || (pageNumber === 1 && messages.length === 0)) throw error
      reason = `страница ${pageNumber}: ${errorCode(error)}`
      coverage = 'truncated'
      break
    }
  }

  const result = { messages, coverage }
  if (reason) result.reason = reason
  return result
}
