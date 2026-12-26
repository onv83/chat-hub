'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { writeFileAtomic, describeWriteError } = require('../core/write')
const { fileName, renderProjectFile } = require('../core/markdown')
const { fileNameFromTitle, isSafeFileName } = require('../core/naming')
const { classifyCoverage, classifyAcquisition } = require('../core/coverage')
const { dedupeMessages } = require('../core/dedupe')
const { resolveChatMessageLimit, isValidChatMessageLimit, parseChatMessageLimit } = require('../core/chat-limit')
// P2-13: единый бюджет чтения чата вычисляется до вызова адаптера.
const { buildResourceLimits } = require('../core/resource-budget')
// Порядок окна — единственная точка: дедуп по id, хронологическая сортировка,
// «самые новые N». Применяется до записи MD и до проверки целостности.
const { buildChatWindow } = require('../core/message-order')
const { verifyFileIntegrity, INTEGRITY_CODES } = require('../core/export-integrity')
const { createClient, redact, unwrapToolResult } = require('./mcp-client')
const { loadRegistry, SERVICE_SCHEMAS } = require('./registry')
const { verifyEntryTrust } = require('./trust')
const { createTokenStore } = require('./token-store')
const { buildReport, writeStdout } = require('./report')
// P2-12: общие пределы чтения и планирование имён — одна реализация на мост и main.
const { readUtf8Stream, limitFromEnv, DEFAULT_MAX_MANIFEST_BYTES } = require('../core/byte-stream')
const { normalizeEntryName, prepareEntries, findOwnedName, hasOwnerMarker } = require('../core/naming-plan')

const DAY_MS = 24 * 60 * 60 * 1000
// v2 без depthDays — пакет старой сборки: сохраняем прежний дефолт глубины,
// чтобы окно не стало внезапно бесконечным.
const DEFAULT_DEPTH_DAYS = 7

// Автоматическая DEV-приёмка: CHATHUB_DEV_DATA переносит профиль, но запуск
// непроверенного коннектора и его подмену разрешает только явный
// CHATHUB_DEV_EXPORT_OK=1. В прод-режиме флаг не действует — отпечаток и
// привязка записи (P2-05) обязательны, иначе CONNECTOR_UNTRUSTED.
function devAcceptanceMode() {
  return !!process.env.CHATHUB_DEV_DATA && process.env.CHATHUB_DEV_EXPORT_OK === '1'
}

// Глубина окна из manifest: только целое 1..30 (assertManifest уже проверил
// явное значение); отсутствие даёт дефолт.
function depthDaysOf(manifest) {
  return Number.isInteger(manifest && manifest.depthDays) ? manifest.depthDays : DEFAULT_DEPTH_DAYS
}
// Fixed TG diagnostics that may cross the report boundary. A code is a label,
// never proof of the source: identity and feed-owner checks remain authoritative.
const TG_BRIDGE_CODES = new Set([
  'TG_INVALID_REQUEST', 'TG_CANCELLED', 'TG_TIMEOUT', 'TG_READ_FAILED',
  'TG_IDENTITY_MISMATCH', 'TG_INITIAL_EMPTY_GRACE_EXHAUSTED', 'TG_INVALID_MESSAGE',
  'TG_ID_VERSION_CONFLICT', 'TG_ID_MISSING', 'TG_NO_PROGRESS', 'TG_SCROLL_FAILED',
  'TG_DRIVER_FAILED', 'TG_ENGINE_FAILED', 'TG_PREVIOUS_SCROLL_PENDING',
  'TG_VIEW_NOT_READY', 'TG_RUN_MISMATCH', 'TG_WIRE_FAILED', 'TG_HOST_TIMEOUT',
  'TG_HOST_FAILED', 'TG_WIRE_INVALID', 'TG_WIRE_SEQUENCE', 'TG_MESSAGE_LIMIT',
  'TG_FEED_OWNER_MISMATCH', 'TG_FEED_CONTENT_CHANGED', 'TG_PEER_NOT_READY',
  'TG_CHAT_EMPTY_DEACTIVATED', 'TG_CHAT_UNAVAILABLE', 'TG_TOP_REACHED',
  'TG_CHAT_DEADLINE',
  'TG_WEBK_NOT_READY', 'TG_ACTIVE_VIEW_BLOCKED', 'TG_SESSION_AUTH',
  'SOURCE_PARTIAL', 'HISTORY_EMPTY'
])
// Codes that name a concrete TG failure cause. SOURCE_PARTIAL stays a
// completeness marker, not an error cause.
const TG_ERROR_CAUSES = new Set([
  'TG_TIMEOUT', 'TG_FEED_OWNER_MISMATCH', 'TG_FEED_CONTENT_CHANGED', 'TG_NO_PROGRESS',
  'TG_PEER_NOT_READY', 'TG_IDENTITY_MISMATCH', 'TG_READ_FAILED', 'TG_SCROLL_FAILED',
  'TG_DRIVER_FAILED', 'TG_ENGINE_FAILED', 'TG_INITIAL_EMPTY_GRACE_EXHAUSTED',
  'TG_VIEW_NOT_READY', 'TG_WIRE_FAILED', 'TG_WIRE_INVALID', 'TG_WIRE_SEQUENCE',
  'TG_HOST_TIMEOUT', 'TG_HOST_FAILED', 'TG_PREVIOUS_SCROLL_PENDING', 'TG_CHAT_UNAVAILABLE',
  'TG_CHAT_DEADLINE',
  'TG_WEBK_NOT_READY', 'TG_ACTIVE_VIEW_BLOCKED', 'TG_SESSION_AUTH',
  'HISTORY_EMPTY'
])

// Fixed MAX diagnostics that may cross the report boundary. Same contract as
// TG: a code is a label, never proof of the source.
const MAX_BRIDGE_CODES = new Set(['MAX_SOURCE_COMPLETENESS_UNPROVEN', 'MAX_OVERLAP_UNPROVEN', 'MAX_OVERLAP_AMBIGUOUS', 'MAX_UNSUPPORTED_FIELDS', 'MAX_TIMESTAMP_UNCERTAIN', 'MAX_IDENTITY_CHANGED', 'MAX_WINDOW_UNAVAILABLE', 'MAX_RESOURCE_LIMIT', 'MAX_METRICS_UNAVAILABLE', 'MAX_SCROLL_STALLED', 'MAX_SCROLL_CYCLE', 'MAX_CHAT_TIMEOUT', 'MAX_WINDOW_UNSTABLE', 'MAX_FEED_NOT_READY', 'MAX_LIVE_VIEW_MERGED', 'MAX_LIVE_VIEW_FALLBACK', 'MAX_HOST_TIMEOUT', 'MAX_HOST_FAILED', 'MAX_CANCELLED', 'MAX_CUTOFF_REQUIRED', 'MAX_JOURNAL_NOT_PERSISTED', 'MAX_AFTER_CUTOFF_EXCLUDED', 'MAX_REQUEST_INVALID', 'MAX_VIEW_MISSING', 'MAX_SESSION_LOST', 'MAX_PREVIOUS_GUEST_PENDING', 'MAX_RUN_MISMATCH', 'MAX_WIRE_INVALID', 'MAX_WIRE_SEQUENCE', 'MAX_COLLECT_FAILED', 'CHAT_NOT_FOUND', 'MULTIPLE_CHATS', 'SWITCH_TIMEOUT', 'HISTORY_ROOT_MISSING', 'HISTORY_EMPTY', 'MALFORMED_DOM'])
// A deactivated empty group exists on the server but has nothing to export.
// This is a confirmed empty chat, not a source failure: no file, no error.
const TG_EMPTY_DEACTIVATED_CODE = 'TG_CHAT_EMPTY_DEACTIVATED'
const TG_EMPTY_NOTE = 'чат существует, но деактивирован и пуст: выгружать нечего'
// A non-empty connector failure forbids EMPTY_CONFIRMED.
const MM_CONNECTOR_FAILURES = new Set([
  'UPSTREAM_RANGE_UNCONFIRMED', 'RESOURCE_RANGE_SIZE_LIMIT', 'RESOURCE_MESSAGE_LIMIT',
  'RESOURCE_PAGE_LIMIT', 'RESOURCE_TIME_LIMIT', 'RESOURCE_BYTE_LIMIT', 'RESOURCE_LIMIT',
  'PROTOCOL_ERROR', 'REQUEST_TIMEOUT', 'TIMEOUT',
  'CONNECTOR_EXIT', 'CONNECTOR_SPAWN', 'TOOL_ERROR', 'TOOL_RESULT_INVALID',
  'MALFORMED_RESPONSE'
])
const MM_EMPTY_NOTE = 'источник дважды вернул 0 сообщений, ошибок нет'
const EMPTY_WINDOW_NOTE = 'в окне глубины нет сообщений; источник дочитан до границы окна или конца истории'
// These labels only say that independent evidence is missing. When the source
// itself proved the requested window is covered (or proved it empty), repeating
// them paints a complete window as an unconfirmed failure. Concrete source
// diagnostics (MAX_*_UNPROVEN, TG_*) stay: they describe real caveats.
const GENERIC_PROOF_NOISE = new Set([
  'EOF_UNCONFIRMED', 'EOF_UNPROVEN',
  'SNAPSHOT_UNCONFIRMED', 'SNAPSHOT_UNPROVEN',
  'IDENTITY_UNCONFIRMED', 'IDENTITY_UNPROVEN',
  'TIMESTAMPS_UNCONFIRMED', 'TYPES_UNCONFIRMED',
  'LOSSLESS_UNCONFIRMED', 'DIMENSIONS_UNCONFIRMED',
  'COMPLETENESS_UNCONFIRMED',
  'TRUSTED_PROVENANCE_MISSING', 'RUN_UNCONFIRMED', 'SOURCE_DIAGNOSTIC_UNCONFIRMED'
])

// Source-supplied proof that the requested depth window contains no messages.
// Count zero alone is never proof: only a full read to the window boundary/EOF
// (MM range sweep or two empty reads, TG history top after rewind, MAX feed
// bottom/depth boundary) or a trusted verifier's EOF attestation may confirm it.
// Any resource limit, run mismatch, error or partial read returns null and the
// chat keeps the honest HISTORY_UNCONFIRMED outcome.
function emptyWindowEvidence({ service, result, acquisition, count, depthUndated, chatLimited, resourceLimited, runMismatch }) {
  if (!result || count !== 0 || depthUndated > 0 || chatLimited || resourceLimited || runMismatch) return null
  const status = typeof result.status === 'string' ? result.status : 'ok'
  if (['error', 'unavailable', 'cancelled', 'skipped'].includes(status)) return null
  if (acquisition && ['error', 'cancelled', 'partial'].includes(acquisition.acquisition)) return null
  if (service === 'mm') {
    const failures = Array.isArray(result.reasons) ? result.reasons : []
    if (failures.some(reason => MM_CONNECTOR_FAILURES.has(reason))) return null
    if (result.emptyConfirmed === true) return 'mm_empty_confirmed'
    if (result.windowEmptyConfirmed === true) return 'mm_window_complete'
  }
  if (service === 'tg') {
    if (result.empty === true && result.code === TG_EMPTY_DEACTIVATED_CODE) return 'tg_empty_deactivated'
    // Движок начал с самых новых (rewind) и упёрся в лимит на сообщениях
    // старше окна: новее их в чате нет, поэтому окно глубины пусто, хотя верх
    // истории не достигнут. Флаг ставит только движок, не текст источника.
    if (result.emptyWindowConfirmed === true) return 'tg_window_empty'
    // TG engine "complete" means: rewind to the newest message succeeded and
    // the history top was reached after the grace windows. Combined with zero
    // retained messages this proves the window is empty.
    if (status === 'ok' && result.acquisition === 'complete') return 'tg_history_complete'
  }
  // YDX-адаптер дочитал курсорную пагинацию до конца без лимитов и ошибок.
  // Порядок API не подтверждён, но прочитаны все страницы: если после фильтра
  // глубины не осталось сообщений, окно пусто.
  if (service === 'ydx' && result.sourceExhausted === true) return 'ydx_history_exhausted'
  if (service === 'max' && result.emptyWindowConfirmed === true) return 'max_window_empty'
  if (service === 'max' && status === 'ok' && result.coverage === 'full') return 'max_feed_covered'
  // Trusted verifier attestation: the source proved EOF/snapshot itself.
  if (acquisition && acquisition.acquisition === 'complete' && acquisition.eof && acquisition.eof.proven === true) return 'source_eof_proven'
  return null
}

// The source proved it read the window down to its boundary (or to EOF). This
// allows the file to say "not partial" without claiming the whole history was
// exported: the depth window is the requested scope.
function windowCoverageProven({ service, result, acquisition, resourceLimited, runMismatch, chatLimited, depthUndated, limitOnlyOutsideWindow }) {
  if (!result || resourceLimited || runMismatch || chatLimited || depthUndated > 0) return false
  const status = typeof result.status === 'string' ? result.status : 'ok'
  if (['error', 'unavailable', 'cancelled', 'skipped', 'partial'].includes(status)) return false
  // Сырой claim источника: displayFieldsNormalized (секунды в MD) делает
  // acquisition «partial», но это потеря рендера, а не обрыв чтения окна.
  const rawAcquisition = typeof result.acquisition === 'string' ? result.acquisition : ''
  if (['error', 'cancelled', 'partial'].includes(rawAcquisition)) return false
  // TG: движок остановился на пользовательском лимите, но все отсечённые
  // сообщения оказались старше окна глубины. Значит окно он прошёл целиком:
  // лимит ограничил только историю вне запрошенного окна.
  if (limitOnlyOutsideWindow === true && service === 'tg' && status === 'ok') return true
  if (acquisition && acquisition.acquisition === 'complete') return true
  // Доверенный verifier доказал EOF, а источник заявил полное чтение: окно
  // покрыто, даже если отчёт понизил acquisition из-за нормализации полей.
  if (acquisition && acquisition.eof && acquisition.eof.proven === true && rawAcquisition === 'complete') return true
  if (service === 'tg' && status === 'ok' && result.acquisition === 'complete') return true
  if (service === 'max' && status === 'ok' && result.coverage === 'full') return true
  // C-09: MM/YDX дочитали непустое окно до границы/конца ленты. Это такое же
  // положительное доказательство покрытия, как complete у TG/MAX, хотя
  // acquisition остаётся unknown: trusted snapshot у адаптеров отсутствует.
  if (service === 'mm' && result.windowReadComplete === true) return true
  if (service === 'ydx' && (result.windowReadComplete === true || result.sourceExhausted === true)) return true
  return false
}
// --- Повтор шага чата: ровно один раз на плавающий сбой ---
// Список фиксированный и закрытый: ретраятся только сбои, которые не
// доказывают состояние источника и не являются отказом личности, лимитом,
// отменой или записью. Прочие коды повтор не получают, даже если похожи.
const RETRYABLE_CHAT_CODES = new Set([
  'TG_PEER_NOT_READY',
  'TG_READ_FAILED',
  'MAX_IDENTITY_CHANGED',
  'TG_FEED_OWNER_MISMATCH'
])
// Осознанно НЕ ретраится:
//  - EMPTY_CONFIRMED — подтверждённый пустой чат, это не сбой;
//  - CHAT_MESSAGE_LIMIT — метка лимита сообщений, а не ошибка;
//  - TG_IDENTITY_MISMATCH — жёсткий отказ личности (чужой/несогласованный
//    peer): повтор обходил бы identity guard, поэтому запрещён;
//  - TG_CANCELLED / MAX_CANCELLED / EXPORT_CANCELLED — отмена пользователя;
//  - коды записи и диска (EXPORT_WRITE_FAILED, EXPORT_READBACK_FAILED,
//    EXPORT_DIR_*, ...) — повтор чтения источника их не исправит.
const RETRY_ONCE_NOTE = 'RETRIED_ONCE'
const RETRY_FAILED_TWICE_NOTE = 'RETRY_FAILED_TWICE'
const RETRY_SKIPPED_BUDGET_NOTE = 'RETRY_SKIPPED_BUDGET'
// Префетч TG/MAX собран вне моста: коллектора в мосте нет, повтор вернул бы
// ту же ошибку. Пометка честно называет причину, а не имитирует попытку.
const RETRY_SKIPPED_PREFETCHED_NOTE = 'RETRY_SKIPPED_PREFETCHED'
// Минимальный остаток бюджета, при котором повтор ещё имеет смысл.
const RETRY_MIN_REMAINING_MS = 5000
const localDateTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Novosibirsk',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23'
})

function makeError(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

// Имя резервной копии прошлой версии файла: одно правило и для планирования
// имени, и для учёта файлов, появившихся в каталоге в этом прогоне.
function prevFileName(name) {
  return name.slice(0, -3) + '.prev.md'
}

function codeOf(error, fallback) {
  try {
    if (error && typeof error.code === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(error.code)) return error.code
    const match = /^([A-Za-z][A-Za-z0-9_]*):/.exec(String(error && error.message || ''))
    return match ? match[1] : fallback
  } catch { return fallback }
}

function isoLocal(value, fallback) {
  let date
  if (value instanceof Date) {
    date = value
  } else if (typeof value === 'string' && value !== '' && Number.isFinite(Number(value))) {
    date = new Date(Number(value))
  } else {
    date = new Date(value)
  }
  if (Number.isNaN(date.getTime())) return fallback || null
  const parts = {}
  for (const part of localDateTime.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+07:00`
}

function formatExportedAt(date) {
  return isoLocal(date, new Date().toISOString())
}

function timestampValue(value) {
  // null/undefined/пустая строка не должны становиться эпохой 0: время неизвестно.
  if (value === null || value === undefined) return NaN
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string' && value.trim() === '') return NaN
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  return Date.parse(value)
}

// Самое раннее время среди датированных сообщений. Без дат — undefined:
// подменять его Date.now() нельзя, иначе классификация покрытия врёт.
function oldestTimestamp(messages) {
  let oldest
  for (const message of messages) {
    const value = timestampValue(message && message.timestamp)
    if (Number.isFinite(value) && (oldest === undefined || value < oldest)) oldest = value
  }
  return oldest
}

function assertManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw makeError('MANIFEST_INVALID', 'manifest должен быть объектом')
  }
  if (typeof manifest.exportDir !== 'string' || manifest.exportDir.trim() === '') {
    throw makeError('MANIFEST_INVALID', 'exportDir должен быть непустой строкой')
  }
  if (!Array.isArray(manifest.chats)) {
    throw makeError('MANIFEST_INVALID', 'chats должен быть массивом')
  }
  // Предел сообщений на чат: общий для всех сервисов, задаётся конфигом запуска.
  if (manifest.chatMessageLimit !== undefined && !isValidChatMessageLimit(manifest.chatMessageLimit)) {
    throw makeError('MANIFEST_INVALID', `chatMessageLimit должен быть целым числом от 1 до 10000`)
  }
  // depthDays — только целое 1..30; отсутствие допустимо (дефолт 7).
  // Проверка общая для legacy и v2: глубина — часть контракта обоих форматов.
  if (manifest.depthDays !== undefined) {
    const depthDays = manifest.depthDays
    if (typeof depthDays !== 'number' || !Number.isInteger(depthDays) || depthDays < 1 || depthDays > 30) {
      throw makeError('MANIFEST_INVALID', 'depthDays должен быть целым числом от 1 до 30')
    }
  }
  if (manifest.schemaVersion === 2) {
    if (manifest.scope !== 'all_history' || !Number.isSafeInteger(manifest.cutoffMs) || !Number.isFinite(new Date(manifest.cutoffMs).getTime()) || typeof manifest.runId !== 'string' || !manifest.runId || manifest.runId.length > 128) {
      throw makeError('MANIFEST_INVALID', 'некорректный запрос v2')
    }
    return
  }
}

function projectList(chat) {
  const seen = new Set()
  const projects = []
  for (const raw of Array.isArray(chat.projects) ? chat.projects : []) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue
    const project = String(raw).trim()
    if (!project || seen.has(project)) continue
    seen.add(project)
    projects.push(project)
  }
  return projects
}

// Поля пина для имени файла и шапки MD. Пустая строка/нестроковое значение —
// отсутствие поля: сегмент имени и строки MD тогда не появляются.
function pinText(value) {
  // Переводы строк схлопывает singleLine в шапке MD и санитизация имени;
  // здесь достаточно trim.
  return typeof value === 'string' ? value.trim() : ''
}

// P3-05: имя файла чата планируется тем же генератором, что и при записи, и
// проверяется до сбора. Отказ проверки пути после прочитанной истории — потеря
// работы, поэтому непригодное имя отсекает чат сразу.
function planChatFileName(chat, date, build) {
  const nameFromTitle = typeof build === 'function' ? build : fileNameFromTitle
  const name = nameFromTitle(chat && chat.title != null ? chat.title : '', date, {
    pinId: chat && chat.pinId,
    service: chat && chat.service,
    mcpProject: pinText(chat && chat.mcpProject),
    annotation: pinText(chat && chat.annotation)
  })
  return { name, safe: isSafeFileName(name) }
}

function pinMeta(chat) {
  const meta = {}
  const project = pinText(chat && chat.mcpProject)
  const annotation = pinText(chat && chat.annotation)
  if (project) meta.mcpProject = project
  if (annotation) meta.annotation = annotation
  return meta
}

// MAX из окна ChatHub приходит готовыми сообщениями: адаптер и коннектор такому
// чату не нужны. Проверяем именно массив сообщений — прочие поля не доверяем.
function isPrefetched(chat) {
  return !!(chat && typeof chat === 'object' && chat.prefetched && typeof chat.prefetched === 'object' &&
    Array.isArray(chat.prefetched.messages))
}

// P2-14: внешние сервисы, для которых манифесту действительно нужен коннектор.
// Готовый (prefetched) пакет TG/MAX несёт сообщения сам, а сервис без схемы
// коннектора (например tg) реестр не требует вовсе.
function requiredConnectorServices(manifest) {
  const services = new Set()
  const chats = manifest && Array.isArray(manifest.chats) ? manifest.chats : []
  for (const chat of chats) {
    if (!chat || typeof chat !== 'object' || isPrefetched(chat)) continue
    // Чат без проекта не доходит до адаптера: коннектор ему не нужен.
    if (!projectList(chat).length && chat.projectless !== true) continue
    const service = chat.service
    if (typeof service === 'string' && Object.prototype.hasOwnProperty.call(SERVICE_SCHEMAS, service)) {
      services.add(service)
    }
  }
  return services
}

// P2-14: секреты только запрошенных сервисов. Без списка читаются все записи
// (совместимость со старыми вызовами), со списком — ни одна чужая запись.
function secretEnvOf(registry, services) {
  const secretEnv = {}
  const connectors = registry && registry.connectors
  if (!connectors || typeof connectors !== 'object') return secretEnv
  let entries
  if (services instanceof Set) {
    entries = [...services].map(service => connectors[service])
  } else if (Array.isArray(services)) {
    entries = services.map(service => connectors[service])
  } else {
    entries = Object.values(connectors)
  }
  for (const entry of entries) {
    if (entry && entry.env && typeof entry.env === 'object') Object.assign(secretEnv, entry.env)
  }
  return secretEnv
}

// Токен Яндекса приходит из main через env моста (CHATHUB_YDX_TOKEN) и живёт
// только в памяти: в manifest, отчёт и журнал он не попадает, в реестре его нет.
const YDX_TOKEN_ENV = 'CHATHUB_YDX_TOKEN'
const YDX_CONNECTOR_TOKEN = 'YANDEX_TELEMOST_OAUTH_TOKEN'

// P2-05: секрет ограничен временем жизни прогона. TTL можно сузить через env
// (диагностика/тесты), верхняя граница — в token-store.
function ydxTokenTtlMs() {
  const requested = Number(process.env.CHATHUB_YDX_TOKEN_TTL_MS)
  return Number.isFinite(requested) && requested > 0 ? requested : undefined
}
const ydxTokenStore = createTokenStore({ ttlMs: ydxTokenTtlMs() })

// Забрать токен из своего env и сразу стереть его: другие коннекторы и их
// потомки не должны унаследовать секрет. Повторный вызов вернёт null.
function takeYdxToken() {
  const raw = typeof process.env[YDX_TOKEN_ENV] === 'string' ? process.env[YDX_TOKEN_ENV].trim() : ''
  try { delete process.env[YDX_TOKEN_ENV] } catch {}
  if (!raw) return null
  ydxTokenStore.load(raw)
  return raw || null
}

function clearYdxToken() {
  ydxTokenStore.clear()
}

// Токен Mattermost (MMCHAT_TOKEN) приходит из main через env моста
// CHATHUB_MM_TOKEN. Он не обязателен: без него коннектор читает своё хранилище
// ОС. Значение тоже живёт только в памяти прогона и в env конкретного клиента.
const MM_TOKEN_ENV = 'CHATHUB_MM_TOKEN'
const MM_CONNECTOR_TOKEN = 'MMCHAT_TOKEN'

function takeMmToken() {
  const raw = typeof process.env[MM_TOKEN_ENV] === 'string' ? process.env[MM_TOKEN_ENV].trim() : ''
  try { delete process.env[MM_TOKEN_ENV] } catch {}
  return raw || null
}

function clearMmToken() {
  // Значение не хранится вне options/локальной переменной: чистить нечего,
  // функция оставлена для симметрии с Яндекса и вызовов в probe.
}

// env конкретного коннектора. Для ydx нужен токен; без него (или после
// истечения TTL) клиент не создаём — чат получит явный код, а MM/MAX
// продолжают работу. Для mm токен необязателен: он подмешивается, только если
// пользователь ввёл его в настройках (или он лежит в secrets.json).
// Возвращает { ok, env } либо { ok: false, code }.
function connectorEnv(service, entry, ydxToken, mmToken) {
  const base = entry && entry.env && typeof entry.env === 'object' ? entry.env : {}
  if (service === 'mm') {
    const runtime = typeof mmToken === 'string' && mmToken !== '' ? mmToken : ''
    return { ok: true, env: runtime ? { ...base, [MM_CONNECTOR_TOKEN]: runtime } : { ...base } }
  }
  if (service !== 'ydx') return { ok: true, env: { ...base } }
  if (ydxTokenStore.expired()) {
    return { ok: false, code: 'TOKEN_EXPIRED', message: 'срок жизни токена Яндекса истёк' }
  }
  const runtimeToken = typeof ydxToken === 'string' && ydxToken !== ''
    ? ydxToken
    : ydxTokenStore.get()
  if (!runtimeToken) {
    return { ok: false, code: 'TOKEN_MISSING', message: 'токен Яндекса не передан' }
  }
  return { ok: true, env: { ...base, [YDX_CONNECTOR_TOKEN]: runtimeToken } }
}

function stderrLogger(service, log, safe) {
  return text => {
    for (const line of String(text).split(/\r?\n/)) {
      if (!line.trim()) continue
      log({ event: 'connector_stderr', service, line: safe(line.trim()) })
    }
  }
}

// F5: код ошибки — тоже текст. Вычищаем секреты и не отдаём пустую строку.
function codeText(value, fallback, env) {
  const raw = typeof value === 'string' && value.trim() !== '' ? value : (fallback || 'UNKNOWN')
  const text = redact(raw, env).trim()
  return text === '' ? 'UNKNOWN' : text
}

// A v2 user run is written one chat at a time. Project files are explicit
// per-chat parts, so a later failure cannot replace an earlier project's data.
async function runExportInner(manifest, options = {}) {
  assertManifest(manifest)
  if (manifest.schemaVersion !== 2) return runExportBatch(manifest, options)
  const files = [], chats = [], errors = [], fileOutcomes = [], warnings = []
  const notes = ['Проектные MD разбиты на части по чатам; номер части относится к общему запуску.']
  const chatLimit = resolveChatMessageLimit(options.chatMessageLimit, manifest.chatMessageLimit, process.env.CHATHUB_CHAT_MESSAGE_LIMIT)
  const ydxToken = typeof options.ydxToken === 'string' ? options.ydxToken : takeYdxToken()
  // Mattermost: токен забираем один раз на прогон, как и яндексовый, иначе
  // после первого батча env моста уже пуст.
  const mmToken = typeof options.mmToken === 'string' ? options.mmToken : takeMmToken()
  // Один бюджет на весь v2-прогон: повтор чата не должен выходить за deadline.
  const retryRunStartedAt = Number.isFinite(options.runStartedAt) && options.runStartedAt > 0
    ? options.runStartedAt
    : Date.now()
  let exportedAt = null
  for (let index = 0; index < manifest.chats.length; index++) {
    const chat = manifest.chats[index]
    try {
      const batchStart = Number.isSafeInteger(manifest.batchStart) && manifest.batchStart > 0 ? manifest.batchStart : 1
      const result = await runExportBatch({ ...manifest, chats: [chat], skipped: [], maxNotes: [], batchPart: batchStart + index }, { ...options, ydxToken, mmToken, chatMessageLimit: chatLimit, runStartedAt: retryRunStartedAt })
      exportedAt = exportedAt || result.exportedAt
      files.push(...(result.files || []))
      chats.push(...(result.chats || []))
      errors.push(...(result.errors || []))
      fileOutcomes.push(...(result.fileOutcomes || []))
      warnings.push(...(result.warnings || []))
      notes.push(...(result.notes || []))
    } catch {
      const code = 'EXPORT_BATCH_FAILED'
      chats.push({ pinId: chat && chat.pinId, service: chat && chat.service, title: chat && chat.title, status: 'error', code, count: 0, undated: 0, coverage: 'truncated', acquisition: 'error', complete: false })
      errors.push({ code, message: 'Не удалось обработать часть выгрузки' })
    } finally {
      // Release the batch's input, including any prefetched messages.
      if (chat && chat.prefetched) delete chat.prefetched
    }
  }
  for (const skipped of Array.isArray(manifest.skipped) ? manifest.skipped : []) {
    if (skipped && typeof skipped === 'object') chats.push({ ...skipped, status: 'skipped', count: 0, undated: 0 })
  }
  notes.push(...(Array.isArray(manifest.maxNotes) ? manifest.maxNotes : []))
  if (chats.some(chat => chat && chat.limited === true)) {
    notes.push(`CHAT_MESSAGE_LIMIT: в части чатов сохранены только самые новые ${chatLimit} сообщений; документ ограничен.`)
  }
  if (chats.some(chat => chat && chat.depth && chat.depth.clipped === true)) {
    notes.push(`DEPTH_WINDOW: сохранены сообщения за последние ${depthDaysOf(manifest)} дн.; документ ограничен глубиной выгрузки.`)
  }
  if (chats.some(chat => chat && Number(chat.depthUndated) > 0)) {
    notes.push('DEPTH_UNDATED: часть сообщений без доказуемой даты сохранена; попадание в окно глубины не подтверждено.')
  }
  const report = buildReport({ exportedAt, files, chats, errors, notes })
  const complete = chats.length > 0 && errors.length === 0 && chats.every(chat => chat.status === 'ok' && chat.complete === true) && files.length > 0 && fileOutcomes.length === files.length && fileOutcomes.every(file => file.readback === 'verified')
  Object.assign(report, { schemaVersion: 2, scope: 'all_history', cutoffMs: manifest.cutoffMs, runId: manifest.runId, depthDays: depthDaysOf(manifest), fileOutcomes, complete, truncated: !complete })
  if (warnings.length) report.warnings = warnings
  return report
}

async function runExportBatch(manifest, options = {}) {
  assertManifest(manifest)

  const isV2 = manifest.schemaVersion === 2
  const now = isV2 ? new Date(manifest.cutoffMs) : (options.now instanceof Date ? options.now : new Date())
  const depthDays = depthDaysOf(manifest)
  const limit = Number.isFinite(options.limit) ? options.limit : 200
  const chatLimit = resolveChatMessageLimit(options.chatMessageLimit, manifest.chatMessageLimit, process.env.CHATHUB_CHAT_MESSAGE_LIMIT)
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30000
  // Единая граница глубины: для v2 она отсчитывается от cutoff запуска, а не от
  // часов моста, чтобы сборщик MAX и фильтр сообщений не разъезжались.
  const windowStartMs = now.getTime() - depthDays * DAY_MS
  const exportedAt = typeof manifest.exportedAt === 'string' && manifest.exportedAt
    ? manifest.exportedAt
    : formatExportedAt(now)
  const adapters = options.adapters && typeof options.adapters === 'object' ? options.adapters : {}
  const registry = options.registry && options.registry.connectors && typeof options.registry.connectors === 'object'
    ? options.registry
    : { version: 1, connectors: {} }
  const writeFile = typeof options.writeFile === 'function' ? options.writeFile : writeFileAtomic
  // P3-05: генератор имени — та же точка для планирования до сбора и для записи;
  // подмена допустима только целиком, чтобы проверялось именно записанное имя.
  const nameFromTitle = typeof options.nameFromTitle === 'function' ? options.nameFromTitle : fileNameFromTitle
  const logSink = typeof options.log === 'function' ? options.log : () => {}
  // DEV progress must not place titles, identities or connector stderr in logs.
  const log = process.env.CHATHUB_DEV_DATA ? entry => {
    const safeEntry = {}
    if (entry && typeof entry === 'object') {
      if (typeof entry.event === 'string' && /^[a-z_]{1,64}$/.test(entry.event)) safeEntry.event = entry.event
      if (['mm', 'max', 'tg', 'ydx'].includes(entry.service)) safeEntry.service = entry.service
      if (typeof entry.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(entry.code)) safeEntry.code = entry.code
      for (const key of ['done', 'total', 'ok', 'skipped', 'errors', 'count']) {
        if (Number.isSafeInteger(entry[key]) && entry[key] >= 0) safeEntry[key] = entry[key]
      }
    }
    logSink(safeEntry)
  } : logSink
  const clientFactory = typeof options.createClient === 'function' ? options.createClient : createClient
  // Токены забираем один раз до первого клиента и стираем из env моста.
  const ydxToken = typeof options.ydxToken === 'string' ? options.ydxToken : takeYdxToken()
  const mmToken = typeof options.mmToken === 'string' ? options.mmToken : takeMmToken()
  // P2-14: для redact довольно env только тех сервисов, что есть в этом пакете.
  const secretEnv = secretEnvOf(registry, requiredConnectorServices(manifest))
  // Токен — секрет и для redact: код/сообщение коннектора не должны вернуть его
  // в отчёт, даже если коннектор эхом повторит значение.
  if (ydxToken) secretEnv[YDX_CONNECTOR_TOKEN] = ydxToken
  if (mmToken) secretEnv[MM_CONNECTOR_TOKEN] = mmToken
  const safe = text => redact(text, secretEnv)
  const safeCode = (value, fallback) => codeText(value, fallback, secretEnv)

  const clients = new Map()
  for (const [service, client] of Object.entries(options.clients || {})) {
    if (client) clients.set(service, client)
  }
  const owned = []
  // Bounds bridge-side materialization only; adapters may already have buffered input.
  let runProcessed = 0
  let runCharacters = 0
  const chats = []
  const errors = []
  const groups = new Map()
  // Исходы чатов по проектам: в шапку каждого файла попадают только его чаты,
  // включая ошибочные — у них нет секции с сообщениями, но файл неполон.
  const outcomes = new Map()
  function groupKey(service, project) { return JSON.stringify([service, project]) }
  function recordOutcome(projects, entry) {
    for (const project of projects) {
      const key = groupKey(entry.service, project)
      if (!outcomes.has(key)) outcomes.set(key, [])
      outcomes.get(key).push(entry)
    }
  }
  // Строки сборщика MAX едут из окна ChatHub через manifest: мост не собирает
  // их сам и кладёт в отчёт как есть, отдельно от ошибок. Копия, чтобы
  // служебная пометка о лимите не дописывалась в manifest.
  const notes = Array.isArray(manifest.maxNotes) ? manifest.maxNotes.slice() : []

  // Причины пропуска P2-05 в DEV-приёмке: их видно и в логе моста, и в
  // отчёте — успешная выгрузка не должна выглядеть проверенной.
  const devTrustSkips = []
  function noteDevTrustSkip(service, code) {
    if (devTrustSkips.some(item => item.service === service)) return
    const reason = typeof code === 'string' && code ? code : 'CONNECTOR_UNTRUSTED'
    devTrustSkips.push({ service, code: reason })
    log({ event: 'connector_trust_bypassed', service, code: reason })
  }

  function createConnectorClient(service) {
    const entry = registry.connectors[service]
    if (!entry) throw makeError('CONNECTOR_MISSING', `нет коннектора для сервиса ${service}`)
    // P2-05: production-клиент поднимается только у записи с проверенным
    // отпечатком. Исключение одно — явная DEV-приёмка (CHATHUB_DEV_EXPORT_OK=1):
    // она пропускает проверку, но причина попадает в лог и в отчёт.
    // Внедрённый createClient — тестовый шов, процесса не запускает.
    if (typeof options.createClient !== 'function') {
      const trust = verifyEntryTrust(entry, service)
      if (!trust.ok) {
        // Отсутствие trust — такая же недоверенная запись, как подменённый
        // отпечаток. Legacy-реестр запускается только после явной миграции
        // (переподключения), которая записывает trust; скрытого обхода нет.
        if (!devAcceptanceMode()) {
          throw makeError(trust.code, trust.message)
        } else {
          noteDevTrustSkip(service, trust.code)
        }
      }
    }
    const prepared = connectorEnv(service, entry, ydxToken, mmToken)
    if (!prepared.ok) throw makeError(prepared.code, prepared.message)
    // DEV-приёмка работает тем же коннектором, что и прод: отдельного
    // stdio-обёртчика (mm-dev-limited.py) больше нет.
    const client = clientFactory({
      command: entry.command,
      args: entry.args,
      env: prepared.env,
      timeoutMs,
      onStderr: stderrLogger(service, log, safe)
    })
    if (!client || typeof client.request !== 'function') {
      throw makeError('CONNECTOR_SPAWN', `клиент MCP не создан для ${service}`)
    }
    owned.push(client)
    return client
  }

  function getClient(service) {
    if (clients.has(service)) return clients.get(service)
    const client = createConnectorClient(service)
    clients.set(service, client)
    return client
  }

  let mattermostTimezonePromise = null

  function isValidTimezone(value) {
    if (typeof value !== 'string' || value.trim() === '') return false
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: value }).format(new Date(0))
      return true
    } catch {
      return false
    }
  }

  async function getMattermostTimezone(clientOverride, state) {
    if (!mattermostTimezonePromise) {
      mattermostTimezonePromise = (async () => {
        const probe = context({ service: 'mm' }, clientOverride, state)
        const identity = await probe.request('mmchat_whoami', {})
        const timezone = identity && typeof identity.timezone === 'string'
          ? identity.timezone.trim()
          : ''
        if (!isValidTimezone(timezone)) {
          throw makeError('TIMEZONE_UNCONFIRMED', 'коннектор Mattermost не подтвердил timezone пользователя')
        }
        return timezone
      })()
    }
    try {
      return await mattermostTimezonePromise
    } catch (error) {
      mattermostTimezonePromise = null
      throw error
    }
  }

  function context(chat, clientOverride, state) {
    const service = chat.service
    const entry = registry.connectors[service]
    // The per-chat client can be replaced after a transport-level failure
    // (8 MiB stdout overflow, request timeout, connector exit). Adapters that
    // never reconnect keep using the original reference.
    let activeClient = clientOverride || null
    let reconnectPromise = null
    // P2-13: бюджет Телемоста и Mattermost считается до первого чтения. Это не
    // пользовательский лимит и не доказательство полноты: окно лучших
    // кандидатов не может вырасти вместе с историей.
    const chatBudgetMs = Number.isFinite(options.chatTimeoutMs) && options.chatTimeoutMs > 0
      ? options.chatTimeoutMs
      : Math.max(timeoutMs * 4, 120000)
    const resourceLimits = (service === 'ydx' || service === 'mm')
      ? buildResourceLimits(chatLimit, {
          timeoutMs,
          deadlineMs: Math.max(1000, chatBudgetMs - 30000)
        })
      : null
    return {
      limit,
      chatMessageLimit: chatLimit,
      windowStartMs,
      now,
      ...(resourceLimits ? { resourceLimits } : {}),
      ...(isV2 ? { schemaVersion: 2, scope: 'all_history', cutoffMs: manifest.cutoffMs, runId: manifest.runId, signal: options.signal } : {}),
      tools: entry && Array.isArray(entry.tools) ? entry.tools.slice() : [],
      hasTool(toolName) {
        return !!(entry && Array.isArray(entry.tools) && entry.tools.includes(toolName))
      },
      getTimezone() {
        return getMattermostTimezone(clientOverride, state)
      },
      // Safe reconnect after a transport-level failure. Only a dedicated per-chat
      // client is replaced; a shared client serves sibling chats and is never
      // swapped from inside an adapter.
      async reconnect() {
        if (!activeClient) throw makeError('CONNECTOR_SPAWN', 'нет отдельного клиента для переподключения')
        if (reconnectPromise) return reconnectPromise
        const previous = activeClient
        reconnectPromise = (async () => {
          activeClient = null
          const shared = clients.get(service) === previous
          try { await previous.close() } catch {}
          if (shared) clients.delete(service)
          const fresh = createConnectorClient(service)
          activeClient = fresh
          if (shared) clients.set(service, fresh)
          // state.broken stays true: the pool must retire its closed reference
          // and open a fresh client for the next chat instead of reusing this one.
          return fresh
        })()
        try { return await reconnectPromise } finally { reconnectPromise = null }
      },
      async request(toolName, args) {
        if (isV2 && options.signal && options.signal.aborted) throw makeError('EXPORT_CANCELLED', 'выгрузка отменена')
        if (!entry) throw makeError('CONNECTOR_MISSING', `нет коннектора для сервиса ${service}`)
        if (!Array.isArray(entry.tools) || !entry.tools.includes(toolName)) {
          throw makeError('TOOL_NOT_ALLOWED', `инструмент не разрешён: ${toolName}`)
        }
        // Один MCP-клиент поддерживает несколько ожидающих JSON-RPC id. Для MM
        // worker pool передаёт отдельный stdio-клиент, чтобы timeout одного чата
        // не убивал соседние запросы.
        try {
          const result = await (activeClient || getClient(service)).request('tools/call', {
            name: toolName,
            arguments: args || {}
          })
          return unwrapToolResult(result)
        } catch (error) {
          if (state && ['REQUEST_TIMEOUT', 'CONNECTOR_EXIT', 'CONNECTOR_SPAWN', 'PROTOCOL_ERROR'].includes(codeOf(error, 'UNKNOWN'))) {
            state.broken = true
          }
          throw error
        }
      }
    }
  }

  const chatResults = new Array(manifest.chats.length)
  const chatTimeoutMs = Number.isFinite(options.chatTimeoutMs) && options.chatTimeoutMs > 0
    ? options.chatTimeoutMs
    : Math.max(timeoutMs * 4, 120000)

  function withChatTimeout(promise, state, timeoutOverrideMs) {
    const budgetMs = Number.isFinite(timeoutOverrideMs) && timeoutOverrideMs > 0 ? timeoutOverrideMs : chatTimeoutMs
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (callback, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        callback(value)
      }
      const timer = setTimeout(() => {
        state.broken = true
        state.timedOut = true
        finish(reject, makeError('CHAT_TIMEOUT', `чат не уложился в ${budgetMs} мс`))
      }, budgetMs)
      const pending = Promise.resolve(promise)
      // После timeout адаптер может ещё находиться в MCP request. Подавляем его
      // поздний reject: worker закроет только свой stdio-клиент, а не весь batch.
      pending.catch(() => {})
      pending.then(value => finish(resolve, value), error => finish(reject, error))
    })
  }

  function failedClient(error) {
    return { request: async () => { throw error } }
  }

  // Один запуск шага чата. Состояние вьюхи/клиента создаётся внутри и не
  // переиспользуется: повтор вызывает этот шаг заново, а не перечитывает
  // сломанный результат.
  async function processChatStep(index, clientOverride, attemptTimeoutMs, attemptNo) {
    const chat = manifest.chats[index]
    if (!chat || typeof chat !== 'object') {
      return { chat: { pinId: null, service: null, status: 'skipped', code: 'chat_invalid', coverage: null, count: 0, undated: 0 } }
    }

    if (isV2 && options.signal && options.signal.aborted) {
      const cancelled = { pinId: chat.pinId, title: chat.title || '', service: chat.service, status: 'error', code: 'EXPORT_CANCELLED', coverage: 'truncated', count: 0, undated: 0, acquisition: 'cancelled', complete: false }
      return { chat: cancelled, projects: projectList(chat), record: cancelled, error: { code: 'EXPORT_CANCELLED', message: 'Выгрузка отменена' } }
    }
    // Повтор не выдаёт себя за новый старт чата: у него своё событие.
    log({ event: attemptNo === 2 ? 'chat_retry_started' : 'chat_started', service: chat.service, pinId: chat.pinId })
    const selectedService = chat.service
    const selectedChatId = chat.chatId
    const selectedPinId = chat.pinId
    const projects = projectList(chat)
    if (!projects.length && chat.projectless !== true) {
      const result = { pinId: chat.pinId, service: chat.service, status: 'skipped', code: 'no_project', coverage: null, count: 0, undated: 0 }
      log({ event: 'chat_skipped', service: chat.service, pinId: chat.pinId, code: 'no_project' })
      return { chat: result, projects }
    }

    // MAX, собранный в окне ChatHub: сообщения готовы, адаптер и коннектор не
    // нужны. Ошибка сборки — только этот чат, остальные продолжают.
    const prefetched = isPrefetched(chat) ? chat.prefetched : null
    const prefetchedDiag = prefetched && prefetched.diag && typeof prefetched.diag === 'object'
      ? prefetched.diag
      : null
    if (prefetched && prefetched.status === 'error' && !isV2) {
      const code = safeCode(prefetched.code, 'MAX_COLLECT_FAILED')
      const detail = prefetched.detail && typeof prefetched.detail === 'object' ? prefetched.detail : null
      const expected = detail && typeof detail.expected === 'string' ? detail.expected : ''
      const actual = detail && typeof detail.actual === 'string' ? detail.actual : ''
      const message = expected || actual
        ? 'сбор в окне ChatHub не удался: ожидался чат «' + expected + '», открыт «' + actual + '»'
        : 'сбор в окне ChatHub не удался'
      const failed = { pinId: chat.pinId, service: chat.service, status: 'error', code, coverage: null, count: 0, undated: 0 }
      if (expected || actual) failed.detail = { expected, actual }
      if (prefetchedDiag) failed.diag = prefetchedDiag
      return {
        chat: failed,
        projects,
        error: { code, message },
        record: { service: chat.service, status: 'error', coverage: null }
      }
    }
    if (prefetched && prefetched.status === 'skipped' && !isV2) {
      const code = safeCode(prefetched.code, 'no_messages')
      const skipped = { pinId: chat.pinId, service: chat.service, status: 'skipped', code, coverage: 'window', count: 0, undated: 0 }
      if (prefetchedDiag) skipped.diag = prefetchedDiag
      log({ event: 'chat_skipped', service: chat.service, pinId: chat.pinId, code })
      return { chat: skipped, projects }
    }

    const adapter = adapters[chat.service]
    if (!prefetched && typeof adapter !== 'function') {
      const skipped = { pinId: chat.pinId, service: chat.service, status: 'skipped', code: 'adapter_missing', coverage: null, count: 0, undated: 0 }
      log({ event: 'chat_skipped', service: chat.service, pinId: chat.pinId, code: 'adapter_missing' })
      return { chat: skipped, projects }
    }

    const state = { broken: false, timedOut: false }
    try {
      const result = prefetched
        ? (isV2 ? prefetched : {
            messages: prefetched.messages,
            coverage: typeof prefetched.coverage === 'string' && prefetched.coverage ? prefetched.coverage : 'window'
          })
        : await withChatTimeout(adapter(isV2 ? { ...chat, projects: projects.slice() } : chat, context(chat, clientOverride, state)), state, attemptTimeoutMs)
      if (isV2 && options.signal && options.signal.aborted) throw makeError('EXPORT_CANCELLED', 'выгрузка отменена')
      if (result && result.status === 'unavailable' && !(isV2 && Array.isArray(result.messages) && result.messages.length)) {
        const unavailableCode = isV2 ? 'CONNECTOR_NOT_READY' : safeCode(result.code, 'CONNECTOR_NOT_READY')
        const skipped = {
          pinId: chat.pinId,
          service: chat.service,
          status: 'skipped',
          code: unavailableCode,
          coverage: null,
          count: 0,
          undated: 0
        }
        log({ event: 'chat_skipped', service: chat.service, pinId: chat.pinId, code: unavailableCode })
        return { chat: skipped, projects, broken: state.broken }
      }
      if (!result || !Array.isArray(result.messages)) {
        throw makeError('ADAPTER_INVALID', 'адаптер не вернул messages')
      }

      const runMismatch = isV2 && ((result.runId !== undefined && result.runId !== manifest.runId) || (result.cutoffMs !== undefined && result.cutoffMs !== manifest.cutoffMs))
      // Адаптер вызван этим же процессом с ctx.runId/ctx.cutoffMs: его результат
      // уже привязан к запуску, даже если он не эхо-повторяет поля. RUN_UNCONFIRMED
      // относится к prefetched-результату, пришедшему через wire из renderer.
      const runMissing = isV2 && !!prefetched && (result.runId === undefined || result.cutoffMs === undefined)
      // No proven overlap contract in legacy results: retaining multiplicity is
      // safer than collapsing unrelated messages with absent IDs.
      const deduped = isV2 ? result.messages : dedupeMessages(result.messages)
      // Окно собирается ровно как пришло от источника: порядок и дедуп
      // применяются ниже единой точкой, до записи MD и до проверки.
      const collected = []
      const seenIds = new Set()
      let identityValid = (typeof selectedChatId === 'string' || typeof selectedChatId === 'number') && String(selectedChatId).trim() !== ''
      let typesValid = true
      let unsupportedFields = false
      let displayFieldsNormalized = false
      let attestableShape = true
      const supportedFields = new Set(['service', 'source', 'chatId', 'chatKey', 'messageId', 'sourceMessageId', 'timestamp', 'timestampMs', 'kind', 'text', 'content', 'author', 'links', 'dayOnly'])
      let resourceLimited = false
      let characterCount = 0
      let processed = 0
      let excludedAfterCutoff = 0
      // Отсечённые сообщения старше окна. Сообщения без доказуемой даты не
      // отсекаются: их возраст неизвестен, поэтому они сохраняются и
      // помечаются DEPTH_UNDATED (см. ниже).
      let excludedByDepth = 0
      for (const rawMessage of deduped) {
        if (isV2 && rawMessage && Array.isArray(rawMessage.links) && rawMessage.links.length > 1024) { resourceLimited = true; break }
        const explicitMs = !!(isV2 && rawMessage && typeof rawMessage === 'object' && Object.prototype.hasOwnProperty.call(rawMessage, 'timestampMs'))
        const message = isV2 && rawMessage && typeof rawMessage === 'object' ? {
          ...rawMessage,
          service: rawMessage.service ?? rawMessage.source,
          chatId: rawMessage.chatId ?? rawMessage.chatKey,
          messageId: rawMessage.messageId ?? rawMessage.sourceMessageId,
          timestamp: explicitMs ? rawMessage.timestampMs : rawMessage.timestamp,
          text: rawMessage.text ?? rawMessage.content,
          links: Array.isArray(rawMessage.links) ? rawMessage.links.slice() : rawMessage.links
        } : rawMessage
        if (isV2) {
          if (++processed > 10000 || ++runProcessed > 10000 || (Array.isArray(message && message.links) && message.links.length > 1024)) { resourceLimited = true; break }
          const strings = message && typeof message === 'object' ? [message.service, message.chatId, message.kind, message.text, message.author, message.messageId, message.timestamp, ...(Array.isArray(message.links) ? message.links : [])] : []
          if (!message || typeof message !== 'object' || strings.some(v => v != null && !['string', 'number'].includes(typeof v)) || strings.some(v => typeof v === 'string' && v.length > 65536)) { resourceLimited = true; break }
          const size = strings.reduce((sum, v) => sum + (typeof v === 'string' ? v.length : 0), 0)
          characterCount += size
          runCharacters += size
          if (characterCount > 8 * 1024 * 1024 || runCharacters > 8 * 1024 * 1024) { resourceLimited = true; break }
          const id = message.messageId
          if ((typeof id !== 'string' && typeof id !== 'number') || String(id).trim() === '' || seenIds.has(String(id)) || message.service !== selectedService || String(message.chatId) !== String(selectedChatId)) identityValid = false
          else seenIds.add(String(id))
          // D's identifiers/digests are internal dedup metadata, not rendered
          // message fields or evidence. Malformed values remain unsupported.
          const isInternalMetadata = key => ['mm', 'ydx'].includes(selectedService) && (
            (key === 'sourceId' && (rawMessage[key] === null || (typeof rawMessage[key] === 'string' && rawMessage[key].length <= 1024))) ||
            (key === 'versionDigest' && (rawMessage[key] === null || (typeof rawMessage[key] === 'string' && /^[0-9a-f]{64}$/.test(rawMessage[key]))))
          )
          if (Object.keys(rawMessage).some(key => !supportedFields.has(key) && !isInternalMetadata(key))) unsupportedFields = true
          if (message.kind !== 'text' || unsupportedFields) typesValid = false
          const proto = Object.getPrototypeOf(rawMessage)
          if ((proto !== Object.prototype && proto !== null) || Object.getOwnPropertySymbols(rawMessage).length) attestableShape = false
          if (Object.values(Object.getOwnPropertyDescriptors(rawMessage)).some(desc => !Object.prototype.hasOwnProperty.call(desc, 'value'))) attestableShape = false
          if (Array.isArray(rawMessage.links) && (Object.getPrototypeOf(rawMessage.links) !== Array.prototype || Object.getOwnPropertySymbols(rawMessage.links).length || Object.values(Object.getOwnPropertyDescriptors(rawMessage.links)).some(desc => !Object.prototype.hasOwnProperty.call(desc, 'value')))) attestableShape = false
        }
        let value = timestampValue(message && message.timestamp)
        // День без времени — это отсутствие надёжной метки и в legacy-окне:
        // иначе dayOnly-сообщение сортировалось бы по полуночи и проверка
        // порядка в файле справедливо ругалась бы (хвост undated допустим).
        if (!isV2 && message && message.dayOnly === true) value = NaN
        if (isV2) {
          const raw = message && message.timestamp
          // Ten-digit epoch-like numbers may be seconds or milliseconds; do not
          // silently assign units at the cutoff boundary.
          const ambiguousUnits = !explicitMs && (typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)))) && Math.abs(value) >= 1e9 && Math.abs(value) < 1e11
          if ((message && message.dayOnly === true) || (explicitMs && !Number.isSafeInteger(raw)) || ambiguousUnits || (typeof raw === 'string' && !Number.isFinite(Number(raw)) && !/(?:Z|[+-]\d\d:?\d\d)$/i.test(raw.trim())) || !Number.isFinite(new Date(value).getTime())) value = NaN
        }
        if (isV2) {
          // The current Markdown table normalizes whitespace, merges links into
          // text and renders timestamps to minutes. Report such losses explicitly.
          // Это необратимая нормализация: секунды/миллисекунды и структура links
          // из MD не восстанавливаются. Покрытие окна при этом может быть full,
          // но «полный результат» (windowComplete/complete) без потерь рендера
          // не заявляется — иначе зелёный вердикт скрывал бы потерю точности.
          const normalizes = v => typeof v === 'string' && (v !== v.trim() || /[\r\n]|[ \t]{2,}/.test(v))
          // День без времени и недоказуемая метка: возраст сообщения неизвестен,
          // поэтому окно глубины для него не доказано. Сообщение сохраняем (не
          // теряем данные), но чат получает DEPTH_UNDATED и не может быть
          // «полным». Исключать его молча — значит выдать неизвестное за старое.
          if (!Number.isFinite(value)) {
            if (normalizes(message.text) || normalizes(message.author) || normalizes(message.messageId) ||
                (Array.isArray(message.links) && message.links.length > 0)) displayFieldsNormalized = true
            collected.push({ message: { ...message, cutoffUncertain: true }, time: NaN })
            continue
          }
          if (value > manifest.cutoffMs) { excludedAfterCutoff += 1; continue }
          // Строгая граница: ровно N дней назад включается, на миллисекунду
          // старше — уже вне окна.
          if (value < windowStartMs) { excludedByDepth += 1; continue }
          if (normalizes(message.text) || normalizes(message.author) || normalizes(message.messageId) ||
              (Array.isArray(message.links) && message.links.length > 0) ||
              (message.dayOnly !== true && value % 60000 !== 0)) displayFieldsNormalized = true
          collected.push({ message, time: value })
          continue
        }
        if (!Number.isFinite(value)) {
          collected.push({ message, time: NaN })
          continue
        }
        if (value < windowStartMs) continue
        collected.push({ message, time: value })
      }
      // Единый предел сообщений на чат (все сервисы): берём самые новые.
      // Адаптер мог сам остановиться на пределе (result.limited) — тогда
      // превышения в массиве нет, но факт ограничения всё равно честно метим.
      // readCount — прочитанное окно после cutoff до дедупа и лимита: счётчик
      // для отчёта, само сравнение идёт по окну после лимита.
      const readCount = collected.length
      // result.limited — сигнал адаптера, что он сам остановился на пределе.
      // YDX-адаптер уже применил лимит к окну кандидатов и сообщает число
      // отброшенных внутри окна сообщений полем omitted (при этом ресурсный
      // бюджет мог остановить чтение раньше конца ленты — это отдельная
      // причина, а не отмена пользовательского лимита).
      const reportedOmitted = result && Number.isSafeInteger(result.omitted) && result.omitted >= 0
        ? result.omitted : null
      const limitSignalled = !!(result && (result.limited === true || (reportedOmitted !== null && reportedOmitted > 0)))
      // Готовым (prefetched) сообщениям доверяем только явный сигнал лимита
      // host-сборщика: acquisition 'limited' и, если передан, omitted внутри
      // окна. Пустой omitted при непустом readCount означает, что лимит резал
      // только сообщения вне окна глубины — первичный код остаётся за глубиной.
      // Пользовательский лимит применён только если после фильтра глубины
      // действительно есть что отбрасывать: адаптер, остановившийся на объёме
      // сбора, не делает окно «ограниченным».
      const adapterLimited = !prefetched && limitSignalled && readCount >= chatLimit
      const prefetchedLimited = !!prefetched && !!(result && result.limited === true) &&
        readCount >= chatLimit && (reportedOmitted === null || reportedOmitted > 0)
      // Лимит остановил TG-скан, но все отсечённые сообщения оказались старше
      // окна глубины: запрошенное окно покрыто, хотя вся история не читалась.
      const limitOnlyOutsideWindow = !!prefetched && selectedService === 'tg' &&
        !!(result && result.limited === true) && reportedOmitted === 0 && readCount >= chatLimit
      // Единая точка порядка: дедуп по id, хронологическая сортировка
      // (undated — хвостом окна), затем «самые новые N». Один и тот же путь
      // для mm/max/tg/ydx и для prefetched.
      const chatWindow = buildChatWindow(collected, chatLimit)
      const messages = chatWindow.messages
      const finalDated = chatWindow.datedMessages
      const chatLimited = chatWindow.limited || adapterLimited || prefetchedLimited
      // omitted — число сообщений, отброшенных пользовательским лимитом. Если
      // адаптер/сборщик уже урезал окно до N, его счётчик точнее нулевого
      // chatWindow.omitted; если мост режет сам, работает chatWindow.omitted.
      const omittedCount = (limitSignalled && reportedOmitted !== null ? reportedOmitted : 0) + chatWindow.omitted
      const limitReason = `лимит: сохранены самые новые ${chatLimit} сообщений чата, документ ограничен`
      const undatedCount = chatWindow.undated
      // В отчёт идёт только сохранённое в документе: undated, отброшенные
      // лимитом, уже покрыты причиной CHAT_MESSAGE_LIMIT.
      const depthUndatedCount = isV2 ? undatedCount : 0
      const count = messages.length
      let fromTs = null
      let toTs = null
      for (const message of finalDated) {
        const value = timestampValue(message.timestamp)
        if (fromTs === null || value < fromTs) fromTs = value
        if (toTs === null || value > toTs) toTs = value
      }
      // Only a host-supplied source-specific verifier can attest provenance.
      // Adapter/page fields never install a verifier and are not evidence.
      let attestation = null
      const verifiers = options.trustedSourceVerifiers
      if (isV2 && !runMismatch && !runMissing && identityValid && typesValid && attestableShape && !resourceLimited &&
          ['mm', 'max', 'tg', 'ydx'].includes(selectedService) && verifiers && Object.prototype.hasOwnProperty.call(verifiers, selectedService) && typeof verifiers[selectedService] === 'function') {
        try {
          const resultProto = Object.getPrototypeOf(result)
          const resultDescriptors = Object.getOwnPropertyDescriptors(result)
          if ((resultProto !== Object.prototype && resultProto !== null) || Object.getOwnPropertySymbols(result).length || ['messages', 'runId', 'cutoffMs', 'status', 'acquisition', 'coverage', 'reasons'].some(key => resultDescriptors[key] && !Object.prototype.hasOwnProperty.call(resultDescriptors[key], 'value'))) throw new Error('unattestable')
          const descriptors = Object.getOwnPropertyDescriptors(deduped)
          if (Object.getPrototypeOf(deduped) !== Array.prototype || Object.getOwnPropertySymbols(deduped).length || Object.values(descriptors).some(desc => !Object.prototype.hasOwnProperty.call(desc, 'value'))) throw new Error('unattestable')
          const digest = crypto.createHash('sha256').update(JSON.stringify(deduped), 'utf8').digest('hex')
          const binding = Object.freeze({ service: selectedService, chatKey: String(selectedChatId), pinId: selectedPinId, runId: manifest.runId, cutoffMs: manifest.cutoffMs, contentSha256: digest })
          const proof = verifiers[selectedService](result, binding)
          if (proof && typeof proof === 'object' && proof.service === binding.service && proof.chatKey === binding.chatKey && proof.runId === binding.runId && proof.cutoffMs === binding.cutoffMs && proof.contentSha256 === digest && typeof proof.snapshotId === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(proof.snapshotId)) attestation = proof
        } catch {}
      }
      const sourceClaim = isV2 ? { ...(attestation || {}), acquisition: result.acquisition, reasons: result.reasons } : null
      const acquisition = isV2 ? classifyAcquisition(sourceClaim, undatedCount, identityValid) : null
      // Глубина: отсечение сообщений старше окна и сохранённые сообщения с
      // недоказуемой датой — обе причины запрещают «полный» результат, даже
      // если источник доказал EOF по всей истории. Пользователь просил окно,
      // значит выгружено ровно окно, а не вся история.
      const depthClipped = isV2 && excludedByDepth > 0
      const depthWindowLimited = depthClipped || depthUndatedCount > 0
      if (acquisition && depthClipped && !acquisition.reasons.includes('DEPTH_WINDOW')) acquisition.reasons.push('DEPTH_WINDOW')
      if (acquisition && isV2 && depthUndatedCount > 0 && !acquisition.reasons.includes('DEPTH_UNDATED')) acquisition.reasons.push('DEPTH_UNDATED')
      // TG: preserve the concrete failure cause instead of letting the report
      // code fall back to SOURCE_ERROR. Only the fixed set crosses; arbitrary
      // renderer text never becomes a code.
      let tgDiagnosticCode = null
      if (acquisition && selectedService === 'tg') {
        const reportedReasons = Array.isArray(result.reasons) ? result.reasons : []
        if (typeof result.code === 'string' && TG_ERROR_CAUSES.has(result.code)) tgDiagnosticCode = result.code
        if (!tgDiagnosticCode && (result.status === 'error' || result.acquisition === 'error')) {
          for (const reason of reportedReasons) {
            if (TG_ERROR_CAUSES.has(reason)) { tgDiagnosticCode = reason; break }
          }
        }
        for (const reason of reportedReasons) {
          if (TG_BRIDGE_CODES.has(reason) && !acquisition.reasons.includes(reason)) acquisition.reasons.push(reason)
        }
        // A concrete cause supersedes the generic fallback label, so the report
        // does not present SOURCE_ERROR as the reason for a known TG failure.
        if (tgDiagnosticCode) {
          acquisition.reasons = acquisition.reasons.filter(reason => reason !== 'SOURCE_ERROR')
          if (!acquisition.reasons.includes(tgDiagnosticCode)) acquisition.reasons.push(tgDiagnosticCode)
        }
      }
      if (acquisition && chatLimited && !acquisition.reasons.includes('CHAT_MESSAGE_LIMIT')) acquisition.reasons.push('CHAT_MESSAGE_LIMIT')
      if (acquisition && attestation) acquisition.provenance = {
        verified: true,
        service: selectedService,
        chatKeySha256: crypto.createHash('sha256').update(String(selectedChatId)).digest('hex'),
        runId: manifest.runId,
        cutoffMs: manifest.cutoffMs,
        snapshotIdSha256: crypto.createHash('sha256').update(attestation.snapshotId).digest('hex'),
        contentSha256: attestation.contentSha256
      }
      // Неизвестная диагностика имеет смысл только на границе wire: у
      // in-process адаптеров причины — фиксированные коды их же реализации.
      // Для TG/MAX сверяем с их allowlist; чужой текст кодом не становится.
      if (acquisition && prefetched && result.reasons !== undefined) {
        const allowed = selectedService === 'tg' ? TG_BRIDGE_CODES
          : (selectedService === 'max' ? MAX_BRIDGE_CODES : null)
        const invalid = !Array.isArray(result.reasons) ||
          (allowed && result.reasons.some(reason => !allowed.has(reason)))
        if (invalid) {
          if (acquisition.acquisition === 'complete') acquisition.acquisition = 'unknown'
          acquisition.reasons.push('SOURCE_DIAGNOSTIC_UNCONFIRMED')
        }
      }
      if (acquisition && !attestation) acquisition.reasons.push('TRUSTED_PROVENANCE_MISSING')
      // Permit only fixed prefetch diagnostic codes; a code is not proof of origin.
      if (acquisition && prefetched && ['TG_HOST_TIMEOUT', 'TG_HOST_FAILED', 'TG_CANCELLED', 'MAX_HOST_TIMEOUT', 'MAX_HOST_FAILED'].includes(prefetched.code)) {
        acquisition.reasons.push(prefetched.code)
      }
      // TG reasons are preserved above for every TG result, prefetched or not.
      // Fixed diagnostics describe uncertainty only; they do not prove EOF.
      let maxDiagnosticCode = null
      if (acquisition && prefetched && selectedService === 'max') {
        // Fixed diagnostics describe uncertainty only; they never attest EOF.
        const maxReasons = MAX_BRIDGE_CODES
        // Причина — метка, а не доказательство. Пропускаем коды из фиксированного
        // списка и безопасные MAX_* из [A-Z0-9_]: код от более нового renderer/host
        // переживает bridge со старым списком, а текст чата в отчёт не попадает.
        const maxCause = value => typeof value === 'string' &&
          (maxReasons.has(value) || /^MAX_[A-Z0-9_]{1,60}$/.test(value))
        // Общие причины полноты и служебные пометки не называют сбой и кодом
        // причины не становятся. Явный result.code по-прежнему главнее.
        const notACause = new Set(['MAX_SOURCE_COMPLETENESS_UNPROVEN', 'MAX_OVERLAP_UNPROVEN', 'MAX_OVERLAP_AMBIGUOUS', 'MAX_UNSUPPORTED_FIELDS', 'MAX_TIMESTAMP_UNCERTAIN', 'MAX_AFTER_CUTOFF_EXCLUDED', 'MAX_JOURNAL_NOT_PERSISTED', 'MAX_LIVE_VIEW_MERGED', 'MAX_LIVE_VIEW_FALLBACK'])
        const reportedReasons = Array.isArray(result.reasons) ? result.reasons : []
        const maxSourceIncomplete = result.status === 'error' || result.status === 'unavailable' ||
          result.status === 'partial' || result.acquisition === 'error' || result.acquisition === 'partial'
        if (maxCause(result.code)) maxDiagnosticCode = result.code
        if (!maxDiagnosticCode && maxSourceIncomplete) {
          for (const reason of reportedReasons) {
            if (maxCause(reason) && !notACause.has(reason)) { maxDiagnosticCode = reason; break }
          }
        }
        if (maxDiagnosticCode && !acquisition.reasons.includes(maxDiagnosticCode)) acquisition.reasons.push(maxDiagnosticCode)
        for (const reason of reportedReasons) if (maxReasons.has(reason) && !acquisition.reasons.includes(reason)) acquisition.reasons.push(reason)
      }
      // Preserve bounded, non-sensitive Mattermost failure codes through the
      // report and MD; never forward arbitrary connector-provided messages.
      if (acquisition && selectedService === 'mm' && Array.isArray(result.reasons)) {
        const mmReasons = new Set(['UPSTREAM_LAST_N_ONLY', 'UPSTREAM_RANGE_UNCONFIRMED', 'RANGE_INTERVAL_SPLIT', 'RESOURCE_RANGE_SIZE_LIMIT', 'RESOURCE_MESSAGE_LIMIT', 'RESOURCE_PAGE_LIMIT', 'RESOURCE_TIME_LIMIT', 'RESOURCE_BYTE_LIMIT', 'RESOURCE_LIMIT', 'PROTOCOL_ERROR', 'REQUEST_TIMEOUT', 'CONNECTOR_EXIT', 'CONNECTOR_SPAWN', 'TOOL_ERROR', 'TOOL_RESULT_INVALID', 'MALFORMED_RESPONSE', 'TIMEOUT'])
        for (const reason of result.reasons) if (mmReasons.has(reason) && !acquisition.reasons.includes(reason)) acquisition.reasons.push(reason)
      }
      if (acquisition && selectedService === 'ydx' && Array.isArray(result.reasons) && result.reasons.includes('YDX_TEXT_MISSING')) acquisition.reasons.push('YDX_TEXT_MISSING')
      if (acquisition && unsupportedFields) acquisition.reasons.push('UNSUPPORTED_FIELDS_OMITTED')
      if (acquisition && runMissing) acquisition.reasons.push('RUN_UNCONFIRMED')
      if (acquisition && runMismatch) { acquisition.acquisition = count ? 'partial' : 'error'; acquisition.reasons.push('RUN_MISMATCH') }
      if (acquisition && (result.status !== undefined && !['ok', 'complete', 'partial', 'cancelled', 'error', 'unavailable', 'skipped'].includes(result.status))) {
        if (acquisition.acquisition === 'complete') acquisition.acquisition = 'unknown'
        acquisition.reasons.push('SOURCE_CONTRADICTION')
      }
      // coverage='truncated' — нормальная честная метка адаптера, а не
      // противоречие. Противоречие: источник заявил complete при усечённом
      // coverage, вернул status=skipped с сообщениями или невалидные типы.
      const coverageContradictsComplete = result.acquisition === 'complete' &&
        (result.coverage === 'truncated' || result.coverage === 'window')
      if (acquisition && (!typesValid || coverageContradictsComplete || result.status === 'skipped')) {
        if (acquisition.acquisition === 'complete') acquisition.acquisition = 'unknown'
        const reason = !typesValid ? 'TYPES_UNCONFIRMED' : 'SOURCE_CONTRADICTION'
        if (!acquisition.reasons.includes(reason)) acquisition.reasons.push(reason)
        if (!typesValid) {
          acquisition.dimensions.unsupportedTypes = 'unknown'
          acquisition.evidence.types = { proven: false, method: null }
        }
      }
      if (acquisition && displayFieldsNormalized) {
        if (!['error', 'cancelled'].includes(acquisition.acquisition)) acquisition.acquisition = 'partial'
        acquisition.reasons.push('DISPLAY_FIELDS_NORMALIZED')
        acquisition.evidence.lossless = { proven: false, method: null }
      }
      if (acquisition && (resourceLimited || result.status === 'error' || result.status === 'unavailable' || result.acquisition === 'error')) {
        acquisition.acquisition = count ? 'partial' : 'error'
        acquisition.evidence.lossless = { proven: false, method: null }
        // A concrete TG cause stays visible; the generic SOURCE_ERROR is only
        // the fallback when no specific code exists.
        const errorReason = resourceLimited ? 'RESOURCE_LIMIT' : ((tgDiagnosticCode || null) || 'SOURCE_ERROR')
        if (!acquisition.reasons.includes(errorReason)) acquisition.reasons.push(errorReason)
      }
      if (acquisition && (result.status === 'partial' || result.acquisition === 'partial') && !['error', 'unavailable'].includes(result.status) && result.acquisition !== 'error') {
        acquisition.acquisition = 'partial'
        if (!acquisition.reasons.includes('SOURCE_PARTIAL')) acquisition.reasons.push('SOURCE_PARTIAL')
      }
      if (acquisition && (result.status === 'cancelled' || result.acquisition === 'cancelled')) {
        acquisition.acquisition = 'cancelled'
        if (!acquisition.reasons.includes('SOURCE_CANCELLED')) acquisition.reasons.push('SOURCE_CANCELLED')
      }
      const coverage = (chatLimited || depthWindowLimited) ? 'truncated' : (isV2 ? (acquisition.acquisition === 'complete' ? 'full' : 'truncated') : (typeof result.coverage === 'string' && result.coverage
        ? result.coverage
        : classifyCoverage({ kind: result.kind, limit, count, oldestTs: oldestTimestamp(finalDated), windowStartMs })))

      // Окно доказано покрытым (источник дочитал до границы/EOF): файл не
      // помечается partial, а общие proof-пометки не превращаются в длинный
      // список «не подтверждено». Вердикт отчёта при этом остаётся прежним:
      // ограничение глубиной — не «выгружено полностью».
      const windowCovered = isV2 && windowCoverageProven({
        service: selectedService, result, acquisition, resourceLimited, runMismatch,
        chatLimited, depthUndated: depthUndatedCount, limitOnlyOutsideWindow
      })
      // C-09: адаптер MM/YDX сам дочитал непустое окно до границы/конца.
      // Это доказательство покрытия окна, но не всей истории и не права
      // считать полным окно, обрезанное глубиной/лимитом.
      const sourceWindowRead = isV2 && (
        (selectedService === 'mm' && result.windowReadComplete === true) ||
        (selectedService === 'ydx' && (result.windowReadComplete === true || result.sourceExhausted === true))
      )
      // sourceCoverage описывает покрытие запрошенного окна, а не всей
      // истории. Доказанное покрытие окна — full даже при acquisition=limited
      // (лимит резал только историю вне окна) или при обрезке глубиной:
      // само окно прочитано, но итог complete отдельно запрещает называть
      // полной выгрузку, ограниченную глубиной.
      const sourceCoverage = isV2 ? (windowCovered ? 'full' : coverage) : coverage
      // Для лимита, отрезавшего только сообщения вне окна, и для адаптера,
      // дочитавшего окно, покрытие доказано. Если рендер ничего не потерял,
      // это полный результат в запрошенном окне — он не должен оставаться
      // partial в отчёте. Обрезка глубиной полного результата не даёт.
      // DISPLAY_FIELDS_NORMALIZED здесь намеренный блокер: секунды в MD
      // округляются до минут, links сливаются в текст, поэтому complete без
      // этой проверки означал бы «всё выгружено» при реальной потере точности.
      // sourceCoverage/windowCovered/fileVerification при этом остаются full/
      // verified: они описывают чтение окна и запись файла, а не lossless-рендер.
      const windowComplete = isV2 && windowCovered && !depthClipped && !depthUndatedCount &&
        !displayFieldsNormalized && !unsupportedFields && !runMissing && identityValid &&
        (limitOnlyOutsideWindow || sourceWindowRead)
      if (windowCovered && acquisition && Array.isArray(acquisition.reasons)) {
        acquisition.reasons = acquisition.reasons.filter(code => !GENERIC_PROOF_NOISE.has(code))
      }
      // Доказанно пустое окно глубины — подтверждённый исход, а не пропуск.
      // Проверка идёт после всех ограничений: лимит, ошибка, run mismatch или
      // недоказуемая дата запрещают пустоту.
      const emptyEvidence = !messages.length && isV2 ? emptyWindowEvidence({
        service: selectedService, result, acquisition, count,
        depthUndated: depthUndatedCount, chatLimited, resourceLimited, runMismatch
      }) : null
      if (emptyEvidence) {
        const emptyReason = emptyEvidence === 'mm_empty_confirmed' ? MM_EMPTY_NOTE
          : emptyEvidence === 'tg_empty_deactivated' ? TG_EMPTY_NOTE
            : EMPTY_WINDOW_NOTE
        const emptyAcquisition = {
          acquisition: 'empty',
          eof: acquisition.eof,
          snapshot: acquisition.snapshot,
          evidence: {},
          reasons: ['EMPTY_CONFIRMED'],
          dimensions: acquisition.dimensions
        }
        const empty = {
          pinId: chat.pinId, title: chat.title || '', service: chat.service, status: 'ok',
          code: 'EMPTY_CONFIRMED', coverage: 'empty', count: 0, undated: 0,
          ...emptyAcquisition,
          sourceCoverage: 'empty', excludedAfterCutoff, excludedByDepth, complete: false,
          depthDays, windowStartMs,
          depth: { days: depthDays, windowStartMs, clipped: false, excluded: excludedByDepth, undated: 0 },
          depthUndated: 0,
          reason: emptyReason,
          note: 'EMPTY_CONFIRMED: ' + emptyEvidence
        }
        const emptySection = {
          pinId: chat.pinId, service: chat.service, title: chat.title || '', url: chat.url || '',
          ...pinMeta(chat),
          from: null, to: null, sourceRead: readCount, timezone: null,
          coverage: 'empty',
          ...emptyAcquisition,
          sourceCoverage: 'empty', excludedAfterCutoff, excludedByDepth, complete: false,
          depthDays, windowStartMs,
          reason: emptyReason,
          messages: []
        }
        emptySection._chatEntry = empty
        log({ event: 'chat_empty_confirmed', service: chat.service, pinId: chat.pinId, code: 'EMPTY_CONFIRMED' })
        return { chat: empty, projects, section: emptySection, record: { service: chat.service, status: 'ok', coverage: 'empty' }, broken: state.broken }
      }

      // TG: деактивированная пустая группа и подтверждённо пустое окно уже
      // обработаны выше как EMPTY_CONFIRMED с файлом; отдельного «без файла»
      // исхода больше нет.

      // Mattermost «дважды ноль» теперь тоже идёт через EMPTY_CONFIRMED с
      // файлом; пустота без второго чтения остаётся HISTORY_UNCONFIRMED ниже.
      if (!messages.length) {
        if (isV2 && ['error', 'cancelled'].includes(acquisition.acquisition)) {
          const code = acquisition.acquisition === 'cancelled' ? 'EXPORT_CANCELLED' : (tgDiagnosticCode || maxDiagnosticCode || (resourceLimited ? 'RESOURCE_LIMIT' : 'SOURCE_ERROR'))
          const failed = { pinId: chat.pinId, title: chat.title || '', service: chat.service, status: 'error', code, coverage, count: 0, undated: 0, ...acquisition, complete: false }
          return { chat: failed, projects, record: failed, error: { code, message: 'Источник не подтвердил результат' }, broken: state.broken }
        }
        const skipped = { pinId: chat.pinId, title: chat.title || '', service: chat.service, status: 'skipped', code: isV2 ? 'HISTORY_UNCONFIRMED' : 'no_messages', coverage, count: 0, undated: 0, ...(isV2 ? { ...acquisition, excludedAfterCutoff, complete: false } : {}) }
        if (!isV2 && typeof result.reason === 'string' && result.reason.trim()) skipped.reason = safe(result.reason.trim())
        // v2: HISTORY_UNCONFIRMED без причины — молчаливая потеря. Причина
        // берётся из отчёта источника (уже отфильтрованные коды), чтобы в
        // панели было видно, почему истории нет, а не только «не подтверждено».
        if (isV2) {
          const causes = Array.isArray(acquisition.reasons) ? acquisition.reasons.filter(reason => typeof reason === 'string' && /^[A-Z0-9_]{2,64}$/.test(reason)) : []
          // В причину идут коды источника: общие EOF/SNAPSHOT-пометки не
          // объясняют, почему именно истории нет.
          const specific = causes.filter(reason => /^(MAX_|TG_|YDX_|SOURCE_|RESOURCE_|CHAT_|MULTIPLE_|SWITCH_|HISTORY_|MALFORMED_|PROTOCOL_|REQUEST_)/.test(reason))
          const listed = (specific.length ? specific : causes).slice(0, 8)
          skipped.reason = 'История не подтверждена' + (listed.length ? ': ' + listed.join(', ') : ': причина не названа источником')
        }
        log({ event: 'chat_skipped', service: chat.service, pinId: chat.pinId, code: skipped.code })
        const section = isV2 && selectedService === 'mm'
          ? { pinId: chat.pinId, service: chat.service, title: chat.title || '', url: chat.url || '', ...pinMeta(chat), coverage: 'truncated', acquisition: acquisition.acquisition, dimensions: acquisition.dimensions, reason: 'Source returned no messages; history completeness is unconfirmed', messages: [], from: null, to: null }
          : (!isV2 && ['truncated', 'window'].includes(coverage)
            ? { pinId: chat.pinId, service: chat.service, title: chat.title || '', url: chat.url || '', ...pinMeta(chat), coverage, reason: skipped.reason || '', messages: [], from: null, to: null }
            : undefined)
        return { chat: skipped, projects, record: skipped, section, broken: state.broken }
      }

      const section = {
        pinId: chat.pinId,
        service: chat.service,
        title: chat.title || '',
        url: chat.url || '',
        // Проект MCP и комментарий пина едут в секцию: из неё берутся имя файла,
        // заголовок и шапка MD. Пустые поля ключей не добавляют.
        ...pinMeta(chat),
        from: fromTs === null ? null : finalDated.find(message => timestampValue(message.timestamp) === fromTs).timestamp,
        to: toTs === null ? null : finalDated.find(message => timestampValue(message.timestamp) === toTs).timestamp,
        // Счётчик прочитанного до лимита: в MD не рендерится, в отчёт идёт
        // только числом. Нужен, чтобы отчёт показывал окно до/после лимита.
        sourceRead: readCount,
        timezone: typeof result.timezone === 'string' && isValidTimezone(result.timezone) ? result.timezone : null,
        coverage: isV2 ? (windowCovered ? 'full' : 'truncated') : coverage,
        ...(isV2 ? { ...acquisition, sourceCoverage, excludedAfterCutoff, complete: false } : {}),
        reason: isV2
          ? 'Проверка файла вне MD: FILE_VERIFICATION_PENDING' + (acquisition.reasons.length ? '; ' + acquisition.reasons.join(', ') : '') + (chatLimited ? '; ' + limitReason : '')
          : (typeof result.reason === 'string' && result.reason.trim() !== ''
              ? safe(result.reason.trim()) + (chatLimited ? '; ' + limitReason : '')
              : (chatLimited ? limitReason : '')),
        messages
      }
      const depthCode = depthClipped ? 'DEPTH_WINDOW' : (depthUndatedCount > 0 ? 'DEPTH_UNDATED' : null)
      // MAX: префикс при сбое/частичном чтении источника не должен выглядеть
      // успешно обработанным чатом. Статус partial сохраняет файл, но включает
      // чат в проблемные и в повтор (mcpProblemSeverity классифицирует MAX_*).
      const maxSourceIncomplete = selectedService === 'max' && (resourceLimited ||
        result.status === 'error' || result.status === 'unavailable' || result.status === 'partial' ||
        result.acquisition === 'error' || result.acquisition === 'partial')
      const entryStatus = maxSourceIncomplete ? 'partial' : 'ok'
      const okEntry = {
        pinId: chat.pinId,
        service: chat.service,
        status: entryStatus,
        code: chatLimited ? 'CHAT_MESSAGE_LIMIT' : (depthCode || (runMismatch ? 'RUN_MISMATCH' : (tgDiagnosticCode || maxDiagnosticCode || (resourceLimited ? 'RESOURCE_LIMIT' : null)))),
        coverage: isV2 ? (windowCovered ? 'full' : 'truncated') : coverage,
        count,
        undated: undatedCount,
        // Лимит — это всегда число отсечённых сообщений, независимо от того,
        // кто остановился: мост (окно больше N), адаптер (result.limited) или
        // host-сборщик TG (prefetched.limited). Раньше omitted прятался при
        // adapterLimited, и MM-выгрузка «382 в окне, лимит 50» не сообщала о
        // 332 отброшенных. Если адаптер/сборщик уже урезал окно до N, берём его
        // точный счётчик (YDX/TG), иначе — счёт окна моста после дедупа.
        ...(chatLimited ? { limited: true, messageLimit: chatLimit, omitted: omittedCount } : {}),
        ...(isV2 ? {
          ...acquisition,
          depthDays,
          windowStartMs,
          depth: { days: depthDays, windowStartMs, clipped: depthClipped, excluded: excludedByDepth, undated: depthUndatedCount },
          excludedByDepth,
          depthUndated: depthUndatedCount,
          sourceCoverage,
          excludedAfterCutoff,
          complete: false
        } : {}),
        ...((limitOnlyOutsideWindow || sourceWindowRead) && windowCovered ? { windowCovered: true } : {}),
        ...(windowComplete ? { windowComplete: true } : {})
      }
      if (!isV2 && typeof result.reason === 'string' && result.reason.trim() !== '') {
        okEntry.reason = safe(result.reason.trim()) + (chatLimited ? '; ' + limitReason : '')
      } else if (chatLimited) {
        okEntry.reason = limitReason
      }
      if (prefetchedDiag) okEntry.diag = prefetchedDiag
      if (isV2) section._chatEntry = okEntry
      log({ event: 'chat_done', service: chat.service, pinId: chat.pinId, count })
      return {
        chat: okEntry,
        projects,
        section,
        record: { service: chat.service, status: entryStatus, coverage: isV2 ? (windowCovered ? 'full' : 'truncated') : coverage },
        broken: state.broken
      }
    } catch (error) {
      // Код адаптера — метка, а не текст: codeOf оставляет только [A-Za-z0-9_],
      // safeCode вычищает секреты из env. Закрытый whitelist здесь терял бы
      // TOOL_ERROR/TOKEN_MISSING/CHAT_NOT_FOUND и превращал разные сбои в один
      // adapter_error; произвольный текст кодом стать не может.
      const code = safeCode(codeOf(error, 'adapter_error'), 'adapter_error')
      const failed = { pinId: chat.pinId, service: chat.service, status: 'error', code, coverage: null, count: 0, undated: 0, ...(isV2 ? { acquisition: code === 'EXPORT_CANCELLED' ? 'cancelled' : 'error', complete: false } : {}) }
      // P2-14: отсутствие настройки коннектора — не ошибка чтения источника:
      // код и сообщение называют именно коннектор сервиса.
      const errorEntry = code === 'CONNECTOR_MISSING'
        ? { code, message: 'коннектор не настроен: ' + safe(typeof chat.service === 'string' && chat.service ? chat.service : 'unknown') }
        : { code, message: safe(error && error.message ? error.message : 'Не удалось собрать данные чата') }
      return {
        chat: failed,
        projects,
        error: errorEntry,
        record: { service: chat.service, status: 'error', coverage: null },
        broken: state.broken || state.timedOut
      }
    }
  }

  // Бюджет прогона (необязательный): абсолютный deadline или длительность от
  // runStartedAt. Без бюджета повтор ограничен одним таймаутом шага чата,
  // поэтому общий таймаут прогона не может вырасти больше чем на шаг.
  const retryRunStartedAt = Number.isFinite(options.runStartedAt) && options.runStartedAt > 0
    ? options.runStartedAt
    : Date.now()
  const envBudgetMs = Number(process.env.CHATHUB_RUN_BUDGET_MS)
  const configuredBudgetMs = Number.isFinite(options.runBudgetMs) && options.runBudgetMs > 0
    ? options.runBudgetMs
    : (Number.isFinite(envBudgetMs) && envBudgetMs > 0 ? envBudgetMs : null)
  const runDeadlineMs = Number.isFinite(options.deadlineMs) && options.deadlineMs > 0
    ? options.deadlineMs
    : (configuredBudgetMs === null ? null : retryRunStartedAt + configuredBudgetMs)
  const retryMinRemainingMs = Number.isFinite(options.retryMinRemainingMs) && options.retryMinRemainingMs >= 0
    ? options.retryMinRemainingMs
    : RETRY_MIN_REMAINING_MS
  const retryRemainingMs = () => runDeadlineMs === null ? null : runDeadlineMs - Date.now()

  function markRetrySkipped(result, note, attempts) {
    const entry = result && result.chat
    if (entry && typeof entry === 'object') {
      entry.attempts = attempts
      entry.note = note
    }
    return result
  }

  // Свежий клиент нужен только после transport-сбоя: здоровый клиент
  // переиспользуется, закрытый — заменяется новым процессом коннектора.
  async function prepareRetryClient(chat, clientOverride, broken) {
    if (!broken) return clientOverride
    let retryClient = clientOverride
    if (retryClient) {
      try { await retryClient.close() } catch {}
      retryClient = null
    }
    const shared = clients.get(chat.service)
    if (shared) {
      clients.delete(chat.service)
      try { await shared.close() } catch {}
    }
    if (chat.service === 'mm' && !isPrefetched(chat)) {
      try { retryClient = createConnectorClient('mm') } catch (error) { retryClient = failedClient(error) }
    }
    return retryClient
  }

  // Ровно один повтор плавающего сбоя шага чата. Повтор — это свежий запуск
  // шага (новый state, новый контекст, после transport-сбоя новый клиент), а
  // не перечитывание сломанного результата. Файл пишется только по итогу.
  async function maybeRetryChat(index, chat, clientOverride, first) {
    if (!first || !first.chat || first.chat.status !== 'error') return first
    if (first.section) return first
    if (Number(first.chat.count) !== 0) return first
    const firstCode = first.chat.code
    if (!RETRYABLE_CHAT_CODES.has(firstCode)) return first
    // Префетч TG/MAX собран вне моста: коллектора здесь нет, повтор вернул бы
    // ту же ошибку. Это не попытка, а честная пометка причины.
    if (isPrefetched(chat)) return markRetrySkipped(first, RETRY_SKIPPED_PREFETCHED_NOTE, 1)
    if (typeof adapters[chat.service] !== 'function') return first
    if (isV2 && options.signal && options.signal.aborted) return first
    const remaining = retryRemainingMs()
    if (remaining !== null && remaining < retryMinRemainingMs) {
      return markRetrySkipped(first, RETRY_SKIPPED_BUDGET_NOTE, 1)
    }
    const retryClient = await prepareRetryClient(chat, clientOverride, first.broken === true)
    log({ event: 'chat_retry', service: chat.service, pinId: chat.pinId, code: firstCode })
    // Второй шаг не может выйти за остаток бюджета прогона.
    const attemptTimeoutMs = remaining === null ? chatTimeoutMs : Math.max(1000, Math.min(chatTimeoutMs, remaining))
    const second = await processChatStep(index, retryClient, attemptTimeoutMs, 2)
    if (!second || !second.chat || typeof second.chat !== 'object') return first
    second.chat.attempts = 2
    second.chat.retryWarnings = Array.isArray(second.chat.retryWarnings)
      ? [...second.chat.retryWarnings, firstCode]
      : [firstCode]
    if (second.chat.status === 'ok') {
      second.chat.note = `${RETRY_ONCE_NOTE}; RETRY_SOURCE_CODE=${firstCode}`
    } else if (second.chat.status === 'error') {
      second.chat.note = second.chat.code === firstCode
        ? RETRY_FAILED_TWICE_NOTE
        : `${RETRY_FAILED_TWICE_NOTE}; RETRY_SOURCE_CODE=${firstCode}`
    } else {
      second.chat.note = `${RETRY_ONCE_NOTE}; RETRY_OUTCOME=${second.chat.status}; RETRY_SOURCE_CODE=${firstCode}`
    }
    log({ event: 'chat_retry_done', service: chat.service, pinId: chat.pinId, code: second.chat.code || null })
    return second
  }

  async function processChat(index, clientOverride) {
    const chat = manifest.chats[index]
    const first = await processChatStep(index, clientOverride, chatTimeoutMs)
    const final = await maybeRetryChat(index, chat, clientOverride, first)
    if (final && final.chat && final.chat.status === 'error') {
      log({ event: 'chat_failed', service: final.chat.service, pinId: final.chat.pinId, code: final.chat.code })
    }
    return final
  }

  async function runMmPool(indices) {
    if (!indices.length) return
    const workerCount = Math.min(8, indices.length)
    const queues = Array.from({ length: workerCount }, () => [])
    const progress = { done: 0, total: indices.length, ok: 0, skipped: 0, errors: 0 }
    const noteProgress = (index, result) => {
      progress.done += 1
      if (result.chat.status === 'ok') progress.ok += 1
      else if (result.chat.status === 'error') progress.errors += 1
      else progress.skipped += 1
      const source = manifest.chats[index]
      const current = String(source && source.title != null ? source.title : '')
        .replace(/[\x00-\x1F\x7F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
      log({
        event: 'prefetch_progress',
        service: 'mm',
        pinId: String(source && source.pinId !== undefined ? source.pinId : ''),
        done: progress.done,
        total: progress.total,
        ok: progress.ok,
        skipped: progress.skipped,
        errors: progress.errors,
        current
      })
    }
    indices.forEach((index, position) => queues[position % workerCount].push(index))
    await Promise.all(queues.map(async (queue, workerIndex) => {
      let client = workerIndex === 0 ? clients.get('mm') || null : null
      for (const index of queue) {
        if (!client) {
          try {
            client = createConnectorClient('mm')
          } catch (error) {
            client = failedClient(error)
          }
        }
        const result = await processChat(index, client)
        chatResults[index] = result
        noteProgress(index, result)
        if (result.broken) {
          try { await client.close() } catch {}
          client = null
        }
      }
    }))
  }

  async function runOtherChats(indices) {
    for (const index of indices) chatResults[index] = await processChat(index)
  }

  // P3-05: имя файла v2 считается и проверяется до первого чтения источника.
  // Строгая проверка компонента пути на границе записи остаётся, но отказ по
  // обычной пунктуации («Итоги.. за неделю») не должен стоить собранной истории.
  const plannedChatNames = new Map()
  const rejectedByPlan = new Set()
  if (isV2) {
    manifest.chats.forEach((chat, index) => {
      if (!chat || typeof chat !== 'object') return
      let planned = null
      try {
        planned = planChatFileName(chat, now, nameFromTitle)
      } catch {
        planned = null
      }
      const pin = chat.pinId
      const identified = (typeof pin === 'string' || typeof pin === 'number') && String(pin).trim() !== '' && typeof chat.service === 'string' && !!chat.service
      if (planned && planned.safe) {
        // Имя запоминается по тому же ключу, по которому его возьмёт запись:
        // проверено ровно то имя, что попадёт в файл.
        if (identified) plannedChatNames.set('chat:' + JSON.stringify([chat.service, String(pin)]), planned.name)
        return
      }
      // Непригодное имя: адаптер не вызывается, чат попадает в отчёт ошибкой
      // с тем же кодом, что дала бы граница записи.
      const failed = {
        pinId: pin === undefined ? null : pin,
        title: chat.title || '',
        service: chat.service,
        status: 'error',
        code: 'EXPORT_NAME_INVALID',
        coverage: null,
        count: 0,
        undated: 0,
        acquisition: 'error',
        complete: false
      }
      chatResults[index] = {
        chat: failed,
        projects: projectList(chat),
        record: failed,
        error: { code: 'EXPORT_NAME_INVALID', message: 'Имя файла чата не прошло проверку пути; сбор не начинался' }
      }
      rejectedByPlan.add(index)
      log({ event: 'chat_failed', service: chat.service, pinId: chat.pinId, code: 'EXPORT_NAME_INVALID' })
    })
  }

  try {
    const mmIndices = []
    const otherIndices = []
    manifest.chats.forEach((chat, index) => {
      if (rejectedByPlan.has(index)) return
      if (chat && chat.service === 'mm' && !isPrefetched(chat)) mmIndices.push(index)
      else otherIndices.push(index)
    })
    await Promise.all([runMmPool(mmIndices), runOtherChats(otherIndices)])

    // Результаты worker-ов агрегируются только здесь, в порядке manifest.chats:
    // completion order больше не меняет порядок отчёта, MD-секций и файлов.
    const duplicateChatKeys = new Set()
    for (const result of chatResults) {
      if (!result) continue
      if (isV2 && !result.chat.acquisition) {
        result.chat.acquisition = result.chat.status === 'error' ? 'error' : 'unknown'
        result.chat.eof = { proven: false, method: null, contractVersion: null }
        result.chat.snapshot = { proven: false, method: null }
        result.chat.reasons = ['COMPLETENESS_UNCONFIRMED']
        result.chat.dimensions = { messages: result.chat.acquisition, threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' }
        result.chat.complete = false
      }
      chats.push(result.chat)
      if (result.error) errors.push(result.error)
      if (result.record) recordOutcome(result.projects, result.record)
      if (!result.section) continue
      const sections = [result.section]
      const projects = result.projects
      // v2 пишет файл на чат: имя несёт проекты и комментарий пина, поэтому
      // группировка по проекту сохраняется только в legacy-режиме.
      if (!isV2 && Array.isArray(projects) && projects.length) {
        for (const project of projects) {
          const key = groupKey(result.chat.service, project)
          if (!groups.has(key)) groups.set(key, [])
          groups.get(key).push(...sections)
        }
      } else {
        const pin = result.chat.pinId
        if ((typeof pin !== 'string' && typeof pin !== 'number') || String(pin).trim() === '' || typeof result.chat.service !== 'string' || !result.chat.service) {
          errors.push({ code: 'EXPORT_IDENTITY_MISSING', message: 'Невозможно безопасно определить владельца файла чата' })
          continue
        }
        const key = 'chat:' + JSON.stringify([result.chat.service, String(pin)])
        if (groups.has(key) || duplicateChatKeys.has(key)) {
          groups.delete(key)
          if (!duplicateChatKeys.has(key)) errors.push({ code: 'EXPORT_IDENTITY_DUPLICATE', message: 'Повторный идентификатор чата: экспорт неоднозначен' })
          duplicateChatKeys.add(key)
          continue
        }
        groups.set(key, sections)
      }
    }

    // Планировщик может отклонить пин до запуска адаптера (bad_url,
    // bad_project, unsupported_service). Добавляем исходы после обработанных
    // чатов, сохраняя порядок manifest.chats, а не теряя их из отчёта.
    for (const skipped of Array.isArray(manifest.skipped) ? manifest.skipped : []) {
      if (!skipped || typeof skipped !== 'object') continue
      chats.push({
        pinId: skipped.pinId,
        service: skipped.service,
        title: skipped.title || '',
        status: 'skipped',
        code: skipped.code || 'skipped',
        coverage: null,
        count: 0,
        undated: 0,
        ...(typeof skipped.reason === 'string' ? { reason: safe(skipped.reason) } : {})
      })
    }

    const files = []
    const fileOutcomes = []
    const titleByPin = new Map(
      [...(Array.isArray(manifest.chats) ? manifest.chats : []), ...(Array.isArray(manifest.skipped) ? manifest.skipped : [])]
        .filter(chat => chat && typeof chat === 'object')
        .map(chat => [String(chat.pinId), chat.title || ''])
    )
    for (const chat of chats) {
      if (!chat || Object.prototype.hasOwnProperty.call(chat, 'title')) continue
      chat.title = titleByPin.get(String(chat.pinId)) || ''
    }
    const usedNames = new Set()
    const warnings = []
    const requiredNotes = []
    const verifiedGroups = new Set()
    // --- Проверка «источник-окно = строки MD» ---
    // Сравнение идёт по фактически записанному файлу; если файл недоступен
    // (виртуальный writer), используется ровно тот контент, который передан
    // writer-у. ID в отчёт не попадают: только коды и счётчики.
    const INTEGRITY_MESSAGES = {
      COUNT_MISMATCH: 'Число сообщений в файле не совпало с окном источника',
      MISSING_IDS: 'В файле отсутствует часть прочитанных сообщений',
      EXTRA_IDS: 'В файле есть сообщения вне окна источника',
      DUPLICATE_IDS: 'В файле повторяются идентификаторы сообщений',
      ORDER_NOT_MONOTONIC: 'Порядок времени в файле не хронологический',
      NEWEST_MISSING: 'Самое новое сообщение окна отсутствует в файле'
    }
    const chatByKey = new Map()
    for (const chat of chats) {
      if (!chat || typeof chat.service !== 'string' || chat.pinId === undefined || chat.pinId === null) continue
      const key = JSON.stringify([chat.service, String(chat.pinId)])
      const existing = chatByKey.get(key)
      // Обработанный чат важнее служебной записи skipped с тем же пином.
      if (!existing || existing.status === 'skipped') chatByKey.set(key, chat)
    }
    const integrityReported = new WeakMap()
    function entryForSection(section) {
      if (!section) return null
      if (section._chatEntry) return section._chatEntry
      return chatByKey.get(JSON.stringify([section.service, String(section.pinId)])) || null
    }
    function sortIntegrityCodes(codes) {
      return [...new Set(codes)].sort((left, right) => {
        const a = INTEGRITY_CODES.indexOf(left)
        const b = INTEGRITY_CODES.indexOf(right)
        return (a < 0 ? INTEGRITY_CODES.length : a) - (b < 0 ? INTEGRITY_CODES.length : b)
      })
    }
    function mergeCounts(previous, next) {
      const total = { files: (previous && previous.files) || 0 }
      for (const key of ['read', 'window', 'file', 'missing', 'extra', 'duplicateIds', 'duplicateRows']) {
        total[key] = ((previous && Number.isFinite(previous[key])) ? previous[key] : 0) + ((next && Number.isFinite(next[key])) ? next[key] : 0)
      }
      total.files += 1
      return total
    }
    function noteIntegrityError(entry, code) {
      let reported = integrityReported.get(entry)
      if (!reported) {
        reported = new Set()
        integrityReported.set(entry, reported)
      }
      if (reported.has(code)) return
      reported.add(code)
      errors.push({ code, message: INTEGRITY_MESSAGES[code] || 'Нарушена целостность выгрузки чата' })
    }
    function applySectionIntegrity(result) {
      if (!result || !result.section) return false
      const entry = entryForSection(result.section)
      if (!entry) return false
      const previousCodes = entry.integrity && Array.isArray(entry.integrity.codes) ? entry.integrity.codes : []
      const codes = sortIntegrityCodes([...previousCodes, ...result.codes])
      entry.integrity = { ok: codes.length === 0, codes, counts: mergeCounts(entry.integrity && entry.integrity.counts, result.counts) }
      if (!codes.length) return true
      entry.status = 'error'
      entry.code = codes[0]
      entry.coverage = 'truncated'
      entry.complete = false
      for (const code of result.codes) noteIntegrityError(entry, code)
      return true
    }
    function verifyCommittedFile(target, fallbackText, sections, file) {
      let text = fallbackText
      try {
        if (typeof target === 'string' && fs.existsSync(target)) text = fs.readFileSync(target, 'utf8')
      } catch {}
      const verdict = verifyFileIntegrity({ text, sections })
      const orphanCodes = []
      for (const result of verdict.sections) {
        if (applySectionIntegrity(result)) continue
        if (result.ok) continue
        // Секция без найденного чата всё равно обязана уронить общий ok.
        for (const code of result.codes) if (!orphanCodes.includes(code)) orphanCodes.push(code)
      }
      for (const code of orphanCodes) {
        if (!errors.some(error => error && error.code === code)) {
          errors.push({ code, message: INTEGRITY_MESSAGES[code] || 'Нарушена целостность выгрузки чата' })
        }
      }
      if (file) {
        file.integrity = { ok: verdict.ok, codes: verdict.codes, counts: verdict.counts }
        // Тот же результат — в машинный аудит файлов, без ID.
        for (const outcome of fileOutcomes) {
          if (outcome && outcome.path === file.path) {
            outcome.integrity = file.integrity
            break
          }
        }
      }
      return verdict
    }
    // The data file is never rewritten after an ambiguous readback. A distinct,
    // exclusively-created marker warns on disk; failures remain visible.
    function attemptVerificationMarker(target, expectedPath) {
      let markerPath = ''
      let descriptor
      let created = false
      try {
        if (typeof target !== 'string' || path.resolve(target) !== path.resolve(expectedPath)) return { status: 'failed' }
        markerPath = expectedPath + '.unverified-' + crypto.randomBytes(6).toString('hex') + '.txt'
        descriptor = fs.openSync(markerPath, 'wx', 0o600)
        created = true
        fs.writeFileSync(descriptor, 'Экспорт записан, но проверка чтением не подтвердила его байты. См. отчёт выгрузки.\n', 'utf8')
        fs.fsyncSync(descriptor)
        fs.closeSync(descriptor)
        descriptor = undefined
        return { status: 'created', path: markerPath }
      } catch {
        if (descriptor !== undefined) { try { fs.closeSync(descriptor) } catch {} }
        if (created && process.env.CHATHUB_DEV_DATA) return { status: 'cleanup_failed', path: markerPath }
        if (created) {
          try { fs.rmSync(markerPath, { force: true }) } catch { return { status: 'cleanup_failed', path: markerPath } }
        }
        return { status: 'failed' }
      }
    }
    function recordCommitted(target, expectedPath, content, project, count, recoveryPath, group) {
      let verified = false
      let digest = null
      if (isV2 && typeof target === 'string' && path.resolve(target) === path.resolve(expectedPath)) {
        try {
          const expected = crypto.createHash('sha256').update(content, 'utf8').digest('hex')
          const actual = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex')
          verified = expected === actual
          if (verified) digest = actual
        } catch {}
      }
      const marker = isV2 && !verified ? attemptVerificationMarker(target, expectedPath) : null
      const status = isV2 && !verified ? 'committed_readback_failed' : (recoveryPath ? 'committed_with_recovery_warning' : 'committed')
      const file = { project, path: target, count, writeStatus: status, ...(isV2 ? { readback: verified ? 'verified' : 'failed', depthDays, ...(digest ? { sha256: digest } : {}), ...(marker ? { marker } : {}) } : {}) }
      files.push(file)
      fileOutcomes.push({ path: target, writeStatus: status, ...(isV2 ? { readback: file.readback, ...(marker ? { marker } : {}) } : {}), ...(recoveryPath ? { recoveryPath } : {}) })
      if (isV2 && verified) verifiedGroups.add(group)
      if (isV2 && !verified) {
        warnings.push({ code: 'EXPORT_READBACK_FAILED', path: target, marker })
        requiredNotes.push(`EXPORT_READBACK_FAILED: файл записан, проверка чтением не удалась: ${target}; подготовлена неполная маркировка, фактические байты не подтверждены; предупреждающий marker: ${marker.status}${marker.path ? ' — ' + marker.path : ''}`)
      }
      return file
    }
    // Каталог читается один раз на прогон. Имена, записанные в этом прогоне,
    // учитывает usedNames, поэтому повторный readdir на каждую группу не нужен
    // и не может «потерять» только что записанный файл.
    let dirEntries = []
    try { dirEntries = fs.readdirSync(manifest.exportDir) } catch (error) {
      // A custom writer can use a virtual destination; the real writer validates it.
      let missing = false
      try { missing = error?.code === 'ENOENT' } catch {}
      if (!missing) throw error
    }
    const preparedEntries = prepareEntries(dirEntries)
    const byKey = new Map()
    for (const item of preparedEntries) {
      if (!byKey.has(item.key)) byKey.set(item.key, [])
      byKey.get(item.key).push(item.name)
    }
    // Снимок каталога не знает про файлы этого прогона. Добавляем записанное
    // имя и созданный .prev: иначе следующая группа могла бы занять чужую
    // резервную копию, если имя чата само заканчивается на «.prev».
    const rememberWritten = name => {
      const add = value => {
        const key = normalizeEntryName(value)
        const list = byKey.get(key)
        if (!list) { byKey.set(key, [value]); return }
        if (!list.includes(value)) list.push(value)
      }
      add(name)
      const previous = prevFileName(name)
      try { if (fs.existsSync(path.join(manifest.exportDir, previous))) add(previous) } catch {}
    }
    for (const [key, sections] of groups) {
      try {
      const perChat = key.startsWith('chat:')
      const project = perChat ? key : JSON.parse(key)[1]
      const chatTitle = perChat && sections[0] ? String(sections[0].title || '') : ''
      const chatServices = [...new Set(sections.map(section => section && section.service).filter(Boolean))]
      const onlyService = chatServices.length === 1 ? chatServices[0] : null
      // Поля пина для имени и шапки MD: у файла чата они берутся из его секции,
      // у legacy-файла проекта метка проекта остаётся групповой.
      const pinInfo = perChat && sections[0] ? sections[0] : null
      const projectLabel = pinInfo ? pinText(pinInfo.mcpProject) : ''
      const annotation = pinInfo ? pinText(pinInfo.annotation) : ''
      const baseName = perChat
        ? (plannedChatNames.get(key) || nameFromTitle(chatTitle, now, {
            pinId: JSON.parse(project.slice(5))[1],
            service: onlyService,
            mcpProject: projectLabel,
            annotation
          }))
        : fileName(project, now, onlyService)
      // Номера части в имени больше нет: повтор разводится -2, -3, как в дедупе.
      const preferredName = baseName
      const part = Number.isSafeInteger(manifest.batchPart) && manifest.batchPart > 0 ? manifest.batchPart : null
      // Ownership marker is intentionally inside each MD, not a mutable sidecar.
      // Legacy files without a marker are never attributed from the filename.
      const owner = crypto.createHash('sha256').update(key).digest('hex')
      const marker = `<!-- chathub-export-owner-v1:${owner} -->`
      const yamlMarker = `# chathub-export-owner-v1:${owner}`
      // Маркер стоит в начале файла: читаем префикс, а не всю прежнюю выгрузку.
      const markerForms = [marker, '---\n' + yamlMarker]
      const nameKey = normalizeEntryName
      const prevName = prevFileName
      // Внутри группы одно и то же имя может проверяться несколько раз
      // (occupied и поиск владельца): результат чтения префикса кэшируем.
      const ownedCache = new Map()
      const isOwned = entry => {
        if (!entry) return false
        if (ownedCache.has(entry)) return ownedCache.get(entry)
        const owned = hasOwnerMarker(path.join(manifest.exportDir, entry), markerForms)
        ownedCache.set(entry, owned)
        return owned
      }
      const occupied = candidate => {
        const primaries = byKey.get(nameKey(candidate)) || []
        const backups = byKey.get(nameKey(prevName(candidate))) || []
        if (usedNames.has(nameKey(candidate)) || primaries.length > 1 || backups.length > 1) return true
        const primary = primaries[0]
        const previous = backups[0]
        if (!primary) return !!previous
        return !isOwned(primary) || (!!previous && !isOwned(previous))
      }
      // Search owner among the preferred base and numbered variants before
      // allocating a vacant base; this survives changed manifest composition.
      // Шаблон имени компилируется один раз на группу (findOwnedName).
      let name = findOwnedName(preparedEntries, preferredName, { isOwned, occupied })
      if (!name) {
        name = preferredName
        let index = 2
        while (occupied(name)) name = preferredName.slice(0, -3) + '-' + index++ + '.md'
      }
      usedNames.add(nameKey(name))
      if (isV2 && options.signal && options.signal.aborted) {
        fileOutcomes.push({ path: path.join(manifest.exportDir, name), writeStatus: 'not_written', code: 'EXPORT_CANCELLED' })
        errors.push({ code: 'EXPORT_CANCELLED', message: 'Выгрузка отменена до записи файла' })
        continue
      }
      const buildContent = () => {
        const rendered = renderProjectFile({
          project: perChat ? chatTitle : project,
          sourceKind: perChat ? 'chat' : null,
          pinProject: projectLabel,
          pinAnnotation: annotation,
          exportedAt,
          depthDays,
          ...(isV2 ? { scope: 'all_history', cutoffMs: manifest.cutoffMs, runId: manifest.runId } : {}),
          chatSections: sections,
          chatResults: outcomes.get(key) || []
        })
        const partHeader = part ? `export_part: ${part}\nexport_part_unit: chat\n` : ''
        return rendered.replace(/^---\n/, '---\n' + yamlMarker + '\n' + partHeader)
      }
      let content = buildContent()
      // Если рендер уже потерял/продублировал строки, MD всё равно сохраняется,
      // но получает явную пометку в reason. Основная проверка — по файлу ниже.
      const preflight = verifyFileIntegrity({ text: content, sections })
      if (!preflight.ok) {
        for (const result of preflight.sections) {
          if (result.ok) continue
          const section = result.section
          section.coverage = 'truncated'
          const note = 'integrity: ' + result.codes.join(', ')
          section.reason = section.reason ? `${section.reason}; ${note}` : note
        }
        content = buildContent()
      }
      try {
        const target = await writeFile(manifest.exportDir, name, content)
        const count = sections.reduce((sum, section) => sum + section.messages.length, 0)
        const file = recordCommitted(target, path.join(manifest.exportDir, name), content, perChat ? chatTitle : project, count, null, key)
        verifyCommittedFile(target, content, sections, file)
        rememberWritten(name)
        log({ event: 'file_written', project: perChat ? chatTitle : project, count })
      } catch (error) {
        const detail = describeWriteError(error)
        if (detail && detail.code === 'EXPORT_RECOVERY_CLEANUP_FAILED' && detail.committed === true && typeof detail.path === 'string' && typeof detail.recoveryPath === 'string') {
          const count = sections.reduce((sum, section) => sum + section.messages.length, 0)
          const file = recordCommitted(detail.path, path.join(manifest.exportDir, name), content, perChat ? chatTitle : project, count, detail.recoveryPath, key)
          verifyCommittedFile(detail.path, content, sections, file)
          rememberWritten(name)
          warnings.push({ code: detail.code, path: detail.path, recoveryPath: detail.recoveryPath })
          requiredNotes.push(`EXPORT_RECOVERY_CLEANUP_FAILED: записан ${detail.path}; возможно остался recovery ${detail.recoveryPath}`)
          log({ event: 'file_written_recovery_warning', project: perChat ? chatTitle : project, count, code: detail.code })
          continue
        }
        // Точный код отказа важнее общего: describeWriteError знает отказы
        // ядра записи, а внедрённый/альтернативный writer может бросить Error
        // с собственным EXPORT_*-кодом. Общий EXPORT_WRITE_FAILED остаётся
        // только для ошибок без опознанного кода.
        const explicit = codeOf(error, '')
        const code = detail ? detail.code : (explicit.startsWith('EXPORT_') ? explicit : 'EXPORT_WRITE_FAILED')
        fileOutcomes.push({ path: path.join(manifest.exportDir, name), writeStatus: 'failed', code })
        errors.push({ code, message: detail ? detail.message : 'Не удалось записать файл экспорта' })
        log({ event: 'file_failed', project, code })
      }
      } catch (error) {
        const candidateCode = codeOf(error, 'UNKNOWN')
        const cause = ['ENOENT', 'EACCES', 'EPERM', 'EIO', 'ENOTDIR'].includes(candidateCode) ? candidateCode : 'UNKNOWN'
        errors.push({ code: 'EXPORT_PLAN_FAILED', message: `Не удалось безопасно спланировать файл; причина: ${cause}` })
        log({ event: 'file_plan_failed', code: 'EXPORT_PLAN_FAILED', cause })
        break
      }
    }

    if (isV2) {
      for (const chat of chats) {
        if (!chat || !chat.sourceCoverage || chat.code === TG_EMPTY_DEACTIVATED_CODE) continue
        const required = [...groups.entries()].filter(([, sections]) => sections.some(section => section._chatEntry === chat)).map(([key]) => key)
        const verified = required.length > 0 && required.every(key => verifiedGroups.has(key))
        const integrityOk = !chat.integrity || chat.integrity.ok === true
        chat.fileVerification = verified ? 'verified' : 'unverified'
        // Байтовый readback не отменяет провал сверки ID: чат с расхождением
        // не может считаться complete даже при совпавшем хеше. Подтверждённо
        // пустое окно — законченный исход: файл с шапкой/диапазоном проверен,
        // терять в окне нечего. Полнота всей истории за окном не заявляется.
        // Обрезка глубиной (и недоказуемые даты) полного результата не даёт,
        // даже если само окно источник дочитал целиком.
        const depthIncomplete = (chat.depth && chat.depth.clipped === true) || Number(chat.depthUndated) > 0
        chat.complete = chat.code === 'EMPTY_CONFIRMED'
          ? verified && integrityOk && chat.status === 'ok'
          : verified && integrityOk && chat.status === 'ok' && !depthIncomplete &&
            (chat.acquisition === 'complete' || chat.windowComplete === true) && chat.sourceCoverage === 'full'
        chat.coverage = chat.code === 'EMPTY_CONFIRMED' ? 'empty' : (chat.complete ? 'full' : 'truncated')
        if (!verified && Array.isArray(chat.reasons) && !chat.reasons.includes('FILE_UNVERIFIED')) chat.reasons.push('FILE_UNVERIFIED')
      }
    }
    // v2-запуск собирает чаты по одному и добавит одну общую пометку выше;
    // legacy-пакет отмечает ограничение здесь.
    if (!isV2 && chats.some(chat => chat && chat.limited === true)) {
      notes.push(`CHAT_MESSAGE_LIMIT: в части чатов сохранены только самые новые ${chatLimit} сообщений; документ ограничен.`)
    }
    if (chats.some(chat => chat && chat.code === 'EMPTY_CONFIRMED')) {
      notes.push('EMPTY_CONFIRMED: подтверждённо пустые окна записаны пустыми файлами с шапкой и диапазоном.')
    }
    if (chats.some(chat => chat && chat.code === TG_EMPTY_DEACTIVATED_CODE)) {
      notes.push(TG_EMPTY_DEACTIVATED_CODE + ': ' + TG_EMPTY_NOTE)
    }
    for (const skip of devTrustSkips) {
      notes.push(`P2-05_DEV_TRUST_BYPASS: проверка подписи и отпечатка коннектора ${skip.service} пропущена явной DEV-приёмкой (CHATHUB_DEV_EXPORT_OK=1); исходная проверка: ${skip.code}.`)
    }
    const report = buildReport({ exportedAt, files, chats, errors, notes, requiredNotes })
    if (isV2) {
      const complete = chats.length > 0 && errors.length === 0 && chats.every(chat => chat.status === 'ok' && chat.complete === true) && groups.size > 0 && fileOutcomes.length === groups.size && fileOutcomes.every(file => file.readback === 'verified')
      Object.assign(report, { schemaVersion: 2, scope: 'all_history', cutoffMs: manifest.cutoffMs, runId: manifest.runId, depthDays, fileOutcomes, complete, truncated: !complete })
    }
    if (warnings.length) report.warnings = warnings
    return report
  } finally {
    for (const client of owned) {
      try { await client.close() } catch {}
    }
  }
}

// P2-05: секрет живёт ровно один вызов выгрузки — и при ошибке тоже.
async function runExport(manifest, options = {}) {
  try {
    return await runExportInner(manifest, options)
  } finally {
    clearYdxToken()
  }
}

// --- режим --probe: проверка соединения без выгрузки ---
// Печатает ровно один JSON в stdout: { ok, service, tools, user?, code?, message? }.
// Секреты из env коннектора редактируются клиентом (client.redact).
async function probeMode(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout
  const write = payload => {
    try { stdout.write(JSON.stringify(payload) + '\n') } catch {}
  }
  const service = typeof argv[0] === 'string' && argv[0].trim() ? argv[0].trim() : null
  if (!service || argv.length > 1) {
    const payload = {
      ok: false,
      service,
      tools: [],
      code: 'CLI_INVALID_ARGS',
      message: 'использование: --probe <service>'
    }
    write(payload)
    return payload
  }

  let registry = deps.registry && typeof deps.registry === 'object' ? deps.registry : null
  if (!registry) {
    try {
      registry = loadRegistry(deps.registryPath, deps.registryRoots, { services: [service] })
    } catch (error) {
      const payload = {
        ok: false,
        service,
        tools: [],
        code: codeOf(error, 'REGISTRY_INVALID'),
        message: redact(error && error.message ? error.message : String(error), {})
      }
      write(payload)
      return payload
    }
  }

  const entry = registry && registry.connectors ? registry.connectors[service] : null
  if (!entry) {
    const payload = { ok: false, service, tools: [], code: 'NOT_INSTALLED', message: 'коннектор не установлен' }
    write(payload)
    return payload
  }

  // P2-05: сначала отпечаток установки, потом токен и запуск. Недоверенная
  // запись не получает ни сервисных полномочий, ни процесса. Явная
  // DEV-приёмка (CHATHUB_DEV_EXPORT_OK=1) — единственное исключение, и её
  // причина печатается в ответе проверки.
  let devTrustBypass = null
  const trust = verifyEntryTrust(entry, service)
  if (!trust.ok) {
    if (!devAcceptanceMode()) {
      const payload = {
        ok: false,
        service,
        tools: [],
        code: trust.code,
        message: redact(trust.message, {})
      }
      write(payload)
      return payload
    }
    devTrustBypass = trust.code
  }

  // Яндекс проверяется только с токеном: без него коннектор не запускаем.
  // Mattermost проверяется и без токена — коннектор возьмёт своё хранилище.
  let probeEntry = entry
  if (service === 'ydx' || service === 'mm') {
    const prepared = connectorEnv(service, entry, takeYdxToken(), takeMmToken())
    if (!prepared.ok) {
      const payload = { ok: false, service, tools: [], code: prepared.code, message: prepared.message }
      write(payload)
      return payload
    }
    probeEntry = { ...entry, env: prepared.env }
  }

  // P2-2: печатаемые code/message проходят redact. Клиентский redact ловим
  // у созданного клиента, env-секреты вычищает redact из mcp-client.
  let clientSafe = null
  const createClient = typeof deps.createClient === 'function'
    ? options => {
        const client = deps.createClient(options)
        if (client && typeof client.redact === 'function') {
          clientSafe = text => String(client.redact(String(text)))
        }
        return client
      }
    : undefined
  const safe = text => {
    const raw = String(text === undefined || text === null ? '' : text)
    let out
    try { out = redact(raw, secretEnvOf(registry, [service])) } catch { out = raw }
    if (clientSafe) {
      try { out = clientSafe(out) } catch {}
    }
    return out
  }

  let verdict
  try {
    const { probeConnector } = require('../registry/install')
    verdict = await probeConnector(service, probeEntry, {
      timeoutMs: deps.timeoutMs,
      createClient,
      // Отпечаток уже проверен выше, до выдачи токена: второй раз не читаем
      // весь пакет на том же запуске.
      trustChecked: true
    })
  } catch (error) {
    verdict = { ok: false, code: codeOf(error, 'PROBE_FAILED'), message: error && error.message }
  }
  // P2-05: секрет не переживает проверку.
  clearYdxToken()

  const payload = {
    ok: verdict.ok === true,
    service,
    tools: Array.isArray(verdict.tools) ? verdict.tools : []
  }
  if (verdict.user !== undefined) payload.user = verdict.user
  if (devTrustBypass) payload.trustSkipped = 'CHATHUB_DEV_EXPORT_OK'
  if (!payload.ok) {
    payload.code = safe(typeof verdict.code === 'string' && verdict.code ? verdict.code : 'PROBE_FAILED')
    if (typeof verdict.message === 'string' && verdict.message) payload.message = safe(verdict.message)
  }
  write(payload)
  return payload
}

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--manifest') {
      options.manifest = argv[index + 1]
      index += 1
      if (typeof options.manifest !== 'string') throw makeError('CLI_INVALID_ARGS', '--manifest требует путь')
    } else if (token === '--out') {
      options.out = argv[index + 1]
      index += 1
      if (typeof options.out !== 'string') throw makeError('CLI_INVALID_ARGS', '--out требует путь')
    } else if (token === '--registry') {
      options.registry = argv[index + 1]
      index += 1
      if (typeof options.registry !== 'string') throw makeError('CLI_INVALID_ARGS', '--registry требует путь')
    } else if (token === '--limit') {
      options.limit = Number(argv[index + 1])
      index += 1
      if (!Number.isFinite(options.limit) || options.limit <= 0) throw makeError('CLI_INVALID_ARGS', '--limit должен быть положительным числом')
    } else if (token === '--chat-limit') {
      const chatLimit = parseChatMessageLimit(argv[index + 1])
      index += 1
      if (chatLimit === null) throw makeError('CLI_INVALID_ARGS', '--chat-limit должен быть целым числом от 1 до 10000')
      options.chatLimit = chatLimit
    } else if (token === '--timeout') {
      options.timeout = Number(argv[index + 1])
      index += 1
      if (!Number.isFinite(options.timeout) || options.timeout <= 0) throw makeError('CLI_INVALID_ARGS', '--timeout должен быть положительным числом')
    } else {
      throw makeError('CLI_INVALID_ARGS', `неизвестный аргумент: ${token}`)
    }
  }
  if (!options.manifest || typeof options.manifest !== 'string') {
    throw makeError('CLI_INVALID_ARGS', 'не указан --manifest')
  }
  return options
}

function loadAdapters() {
  try {
    return require('../adapters')
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND' && /adapters/i.test(String(error.message))) return {}
    throw error
  }
}

// P2-12: manifest читается потоково и с пределом. Предел сужается через
// CHATHUB_MANIFEST_MAX_BYTES (диагностика/тесты), по умолчанию — 64 МиБ.
const MAX_MANIFEST_BYTES = limitFromEnv('CHATHUB_MANIFEST_MAX_BYTES', DEFAULT_MAX_MANIFEST_BYTES)

// Чтение manifest: файл — с проверкой размера, stdin — потоково. Возвращает
// текст; превышение предела — MANIFEST_TOO_LARGE, а не «пустой» manifest.
async function readManifestText(source, deps = {}) {
  const maxBytes = Number.isSafeInteger(deps.maxManifestBytes) && deps.maxManifestBytes > 0
    ? deps.maxManifestBytes
    : MAX_MANIFEST_BYTES
  if (source !== '-') {
    let size = null
    try { size = fs.statSync(source).size } catch { size = null }
    if (size !== null && size > maxBytes) {
      throw makeError('MANIFEST_TOO_LARGE', `manifest больше предела ${maxBytes} байт`)
    }
    const text = fs.readFileSync(source, 'utf8')
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw makeError('MANIFEST_TOO_LARGE', `manifest больше предела ${maxBytes} байт`)
    }
    return text
  }
  const stream = deps.stdin || process.stdin
  const read = await readUtf8Stream(stream, { maxBytes, code: 'MANIFEST_TOO_LARGE' })
  if (!read.ok) throw makeError('MANIFEST_TOO_LARGE', `manifest превысил предел ${maxBytes} байт`)
  return read.text
}

async function main(argv = [], deps = {}) {
  if (Array.isArray(argv) && argv[0] === '--probe') return probeMode(argv.slice(1), deps)
  const now = deps.now instanceof Date ? deps.now : new Date()
  const exportedAt = formatExportedAt(now)
  const log = typeof deps.log === 'function'
    ? deps.log
    : line => process.stderr.write(JSON.stringify(line) + '\n')
  let activeRegistry = deps.registry || null
  // Manifest читается внутри try: строки сборщика держим снаружи, чтобы они
  // пережили фатальную ошибку и попали в аварийный отчёт.
  let manifestNotes = []

  try {
    const args = parseArgs(argv)
    let manifest
    try {
      manifest = JSON.parse(await readManifestText(args.manifest, deps))
    } catch (error) {
      // Предел — отдельный код: пустой manifest выглядел бы как битый JSON.
      if (codeOf(error, '') === 'MANIFEST_TOO_LARGE') throw error
      throw makeError('MANIFEST_INVALID', `не удалось прочитать manifest: ${args.manifest}`)
    }
    if (args.out) {
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw makeError('MANIFEST_INVALID', 'manifest должен быть объектом')
      }
      manifest.exportDir = args.out
    }
    // Строки читаем до проверки схемы: при фатальной ошибке они остаются в отчёте.
    manifestNotes = manifest && typeof manifest === 'object' && Array.isArray(manifest.maxNotes)
      ? manifest.maxNotes
      : []
    assertManifest(manifest)

    // P2-14: после проверки схемы сначала определяем нужные внешние сервисы.
    // Полностью подготовленный пакет (TG/MAX из окна ChatHub) несёт сообщения
    // сам — реестр для него не читается; для остальных проверяем только те
    // записи, без которых манифест не обойдётся.
    const services = requiredConnectorServices(manifest)
    let registry
    if (deps.registry) {
      registry = deps.registry
    } else if (services.size === 0) {
      registry = { version: 1, connectors: {} }
      log({ event: 'registry_skipped' })
    } else {
      registry = loadRegistry(args.registry, deps.registryRoots, { services: [...services] })
    }
    activeRegistry = registry
    const adapters = deps.adapters || loadAdapters()
    const safe = text => redact(text, secretEnvOf(registry, services))

    // Клиенты поднимаем только для сервисов, которые реально нужны манифесту.
    const clients = {}
    const makeClient = typeof deps.createClient === 'function' ? deps.createClient : createClient
    // P2-05: токен не изымается, пока не подтверждено доверие к ydx-записи.
    // Явная DEV-приёмка — единственное исключение из этого правила.
    const ydxTrusted = !services.has('ydx') || typeof deps.createClient === 'function' || devAcceptanceMode() ||
      (() => {
        const entry = registry.connectors.ydx
        return !!entry && verifyEntryTrust(entry, 'ydx').ok
      })()
    const ydxToken = services.has('ydx') && ydxTrusted ? takeYdxToken() : null
    // Mattermost: токен необязателен, но если main его передал — подмешиваем.
    const mmToken = services.has('mm') ? takeMmToken() : null
    for (const service of services) {
      const entry = registry.connectors[service]
      if (!entry || typeof adapters[service] !== 'function') continue
      // P2-05: недоверенной записи не передаём ни env, ни процесс.
      if (typeof deps.createClient !== 'function') {
        const trust = verifyEntryTrust(entry, service)
        if (!trust.ok) {
          if (!devAcceptanceMode()) {
            log({ event: 'connector_untrusted', service, code: trust.code })
            continue
          } else {
            log({ event: 'connector_trust_bypassed', service, code: trust.code })
          }
        }
      }
      // MM-токен уже изъят из env моста: передаём его явно, иначе
      // connectorEnv получит только три аргумента и клиент останется без
      // MMCHAT_TOKEN. Тот же токен уходит в runExport для ленивых клиентов.
      const prepared = connectorEnv(service, entry, ydxToken, mmToken)
      // ydx без токена: клиента нет, чат получит TOKEN_MISSING от runExport.
      if (!prepared.ok) continue
      clients[service] = makeClient({
        command: entry.command,
        args: entry.args,
        env: prepared.env,
        timeoutMs: Number.isFinite(args.timeout) ? args.timeout : 30000,
        onStderr: stderrLogger(service, log, safe)
      })
    }

    let report
    try {
      report = await runExport(manifest, {
        registry,
        adapters,
        now,
        limit: args.limit,
        chatMessageLimit: args.chatLimit,
        timeoutMs: args.timeout,
        clients,
        ydxToken,
        mmToken,
        log,
        createClient: deps.createClient,
        writeFile: deps.writeFile
      })
    } finally {
      // P2-05: даже при фатальной ошибке секрет не остаётся в памяти моста.
      clearYdxToken()
      for (const client of Object.values(clients)) {
        try { await client.close() } catch {}
      }
    }
    writeStdout(report, deps.stdout || process.stdout)
    return report
  } catch (error) {
    const candidateCode = codeOf(error, 'EXPORT_FAILED')
    const code = ['MANIFEST_INVALID', 'MANIFEST_TOO_LARGE', 'REGISTRY_MISSING', 'REGISTRY_INVALID', 'EXPORT_FAILED'].includes(candidateCode) ? candidateCode : 'EXPORT_FAILED'
    const message = code === 'MANIFEST_TOO_LARGE'
      ? 'manifest превысил допустимый размер'
      : code === 'REGISTRY_MISSING'
        ? 'реестр коннекторов не найден: нужный коннектор не настроен'
        : code === 'REGISTRY_INVALID'
          ? 'файл реестра коннекторов повреждён'
          : 'Не удалось выполнить выгрузку'
    const report = buildReport({
      exportedAt,
      files: [],
      chats: [],
      errors: [{ code, message }],
      notes: manifestNotes
    })
    writeStdout(report, deps.stdout || process.stdout)
    return report
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(report => {
    process.exitCode = report && report.ok ? 0 : 1
  }).catch(error => {
    process.stderr.write(JSON.stringify({ event: 'fatal', code: 'EXPORT_FAILED' }) + '\n')
    process.exitCode = 1
  })
}

module.exports = { main, runExport, probeMode }
