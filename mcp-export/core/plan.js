'use strict'

const { URL } = require('node:url')
const { createHash } = require('node:crypto')
const { parseProjects } = require('./projects')

// Сервисы, которые экспорт умеет выгружать. ydx адресуется точным названием из
// пина (адаптер ищет чат в избранном коннектора), поэтому chatId из URL не нужен.
const EXPORT_SERVICES = new Set(['mm', 'max', 'ydx', 'tg'])
const DAY_MS = 24 * 60 * 60 * 1000

// Глубина окна v2: та же граница в днях, что у MAX/Телемоста и моста.
// Недопустимое значение не попадает в manifest: безопасный дефолт 7.
function normalizeV2DepthDays(value) {
  return Number.isInteger(value) && value >= 1 && value <= 30 ? value : 7
}

const localDateTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Novosibirsk',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23'
})

function formatExportedAt(date) {
  const parts = {}
  for (const part of localDateTime.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+07:00`
}

// Единственная авторитетная коллекция записей — chats. selectedChats несёт
// только ссылки на них: иначе тот же объект (с prefetched-сообщениями)
// сериализуется в manifest дважды.
function chatRef(chat) {
  if (!chat || typeof chat !== 'object') return null
  const ref = { pinId: chat.pinId }
  if (typeof chat.service === 'string' && chat.service) ref.service = chat.service
  return ref
}

function selectedChatRefs(chats) {
  const refs = []
  for (const chat of Array.isArray(chats) ? chats : []) {
    const ref = chatRef(chat)
    if (ref) refs.push(ref)
  }
  return refs
}

// Manifest ровно на одну запись: сама запись передаётся ссылкой, а не копией.
function singleChatManifest(manifest, chat, batchStart) {
  const batch = Number.isSafeInteger(batchStart) && batchStart > 0 ? { batchStart } : {}
  return {
    ...manifest,
    chats: [chat],
    selectedChats: selectedChatRefs([chat]),
    skipped: [],
    maxNotes: [],
    ...batch
  }
}

function deriveChatId(service, url) {
  if (service === 'tg') {
    // Telegram адресуется якорем: #@username или #-100… (peer id).
    const hash = (String(url || '').match(/#([-@A-Za-z0-9_]+)/) || [])[1] || ''
    return hash || null
  }
  if (service !== 'max' && service !== 'mm') return null
  let parsed
  try {
    parsed = new URL(String(url))
  } catch {
    return null
  }
  const segments = parsed.pathname.split('/').filter(Boolean)
  if (service === 'max') {
    if (!segments.length) return null
    const last = segments[segments.length - 1]
    // MAX адресуется только числовым id, отрицательный тоже допустим
    return /^-?\d+$/.test(last) ? last : null
  }
  if (segments.length !== 3) return null
  if (segments[1] === 'channels') return `${segments[0]}/${segments[2]}`
  if (segments[1] === 'messages' && /^@.+/.test(segments[2])) return `${segments[0]}/${segments[2]}`
  return null
}

function buildManifest(pins, options) {
  const chats = []
  const skipped = []
  const exportAll = options && options.exportAll === true
  for (const pin of Array.isArray(pins) ? pins : []) {
    const rawProject = pin && pin.mcpProject
    const hasProject = rawProject !== null && rawProject !== undefined && String(rawProject).trim() !== ''
    if (!pin) continue
    // Без режима «все чаты» выгружаются только пины с заполненным проектом.
    if (!hasProject && !exportAll) continue
    const chatId = deriveChatId(pin.serviceId, pin.url)
    const base = {
      pinId: pin.id,
      service: pin.serviceId,
      chatId,
      title: pin.title || '',
      url: pin.url
    }
    const { projects, rejected } = parseProjects(hasProject ? rawProject : '')
    // Поля пина для имени файла и шапки MD: проект MCP целиком (сегмент имени)
    // и локальный комментарий. Ключа нет — поля нет: путь без них не меняется.
    const pinMeta = {
      ...(hasProject ? { mcpProject: String(rawProject).trim() } : {}),
      ...(typeof pin.annotation === 'string' && pin.annotation.trim() !== '' ? { annotation: pin.annotation.trim() } : {})
    }
    if (!EXPORT_SERVICES.has(pin.serviceId)) {
      skipped.push({ ...base, code: 'unsupported_service' })
      continue
    }
    // Для MM и MAX адрес обязателен; у Яндекса чат ищется по title.
    if (pin.serviceId !== 'ydx' && chatId === null) {
      skipped.push({ ...base, code: 'bad_url' })
      continue
    }
    rejected.forEach((value, index) => {
      const label = String(value)
      const identity = label.length <= 120 && /^[\p{L}\p{N} /._-]+$/u.test(label)
        ? JSON.stringify(label)
        : `sha256:${createHash('sha256').update(label).digest('hex')}`
      skipped.push({ ...base, code: 'bad_project', reason: `Недопустимая метка проекта ${identity} (${index + 1} из ${rejected.length})` })
    })
    if (hasProject && !projects.length) {
      if (!rejected.length) skipped.push({ ...base, code: 'bad_project', reason: 'Не задана допустимая метка проекта' })
      continue
    }
    chats.push(hasProject ? { ...base, projects, ...pinMeta } : { ...base, projects, projectless: true, ...pinMeta })
  }
  const depthDays = normalizeV2DepthDays(options.depthDays)
  return {
    exportedAt: formatExportedAt(options.now),
    ...(options.schemaVersion === 2 ? {
      schemaVersion: 2,
      scope: 'all_history',
      cutoffMs: options.cutoffMs,
      runId: options.runId,
      depthDays,
      // Граница окна считается от cutoff запуска: мост и сборщик MAX обязаны
      // видеть одну и ту же миллисекундную границу.
      windowStartMs: Number.isSafeInteger(options.cutoffMs) ? options.cutoffMs - depthDays * DAY_MS : null
    } : { depthDays: options.depthDays }),
    exportDir: options.exportDir,
    ...(options.schemaVersion === 2 ? { selectedChats: selectedChatRefs(chats) } : {}),
    chats,
    skipped
  }
}

function groupByProject(chats) {
  const groups = new Map()
  for (const chat of chats) {
    for (const project of chat.projects || []) {
      if (!groups.has(project)) groups.set(project, [])
      groups.get(project).push(chat)
    }
  }
  return groups
}

// Список pinId из запроса повтора: только непустые строки, без дублей, не
// больше 500. Числа и прочий мусор отбрасываются, а не приводятся к строке.
function normalizePinIds(value) {
  const ids = []
  const seen = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= 500) break
  }
  return ids
}

// Повтор только выбранных чатов: готовый план (со всеми проверками проектов,
// URL и сервисов) сужается до pinIds. Неизвестные pinId игнорируются; пустой
// или полностью неизвестный выбор — безопасный отказ без запуска выгрузки.
// Обычный запуск и ALL этот путь не используют и остаются прежними.
function selectPins(manifest, pinIds) {
  const ids = normalizePinIds(pinIds)
  if (!ids.length) return { ok: false, code: 'PINS_EMPTY' }
  if (!manifest || typeof manifest !== 'object') return { ok: false, code: 'PINS_EMPTY' }
  const allowed = new Set(ids)
  const chats = (Array.isArray(manifest.chats) ? manifest.chats : [])
    .filter(chat => chat && allowed.has(String(chat.pinId)))
  if (!chats.length) return { ok: false, code: 'PINS_NOT_FOUND' }
  // selectedChats — производная от chats: те же пины, но ссылками.
  const selectedChats = selectedChatRefs(chats)
  const skipped = Array.isArray(manifest.skipped)
    ? manifest.skipped.filter(chat => chat && allowed.has(String(chat.pinId)))
    : []
  return { ok: true, manifest: { ...manifest, chats, selectedChats, skipped } }
}

module.exports = { buildManifest, deriveChatId, groupByProject, normalizePinIds, selectPins, chatRef, selectedChatRefs, singleChatManifest }
