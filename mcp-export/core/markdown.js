'use strict'

const SERVICE_NAMES = { mm: 'Mattermost', max: 'MAX', tg: 'Telegram', ydx: 'Яндекс' }
// Зона файла: шапка (exported_at_timezone), имя файла и местное время строк.
const FILE_TIME_ZONE = 'Asia/Novosibirsk'
const localDateTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: FILE_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit',
  hourCycle: 'h23'
})

function dateParts(value) {
  const date = value instanceof Date ? value : new Date(value)
  const parts = {}
  for (const part of localDateTime.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return parts
}

// Стенные часы произвольной зоны для конкретного момента. Нужны, чтобы
// посчитать смещение самой зоны, а не машины пользователя. Форматтер кешируется:
// в файле тысячи строк, и создавать Intl.DateTimeFormat на каждую незачем.
const zoneFormatters = new Map()
function zoneFormat(timeZone) {
  let formatter = zoneFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    })
    zoneFormatters.set(timeZone, formatter)
  }
  return formatter
}

function zoneParts(date, timeZone) {
  const parts = {}
  for (const part of zoneFormat(timeZone).formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return parts
}

// Смещение зоны в минутах для этого момента: стенные часы зоны переводим
// обратно в UTC — разница и есть ISO-смещение (включая исторические сдвиги).
function zoneOffsetMinutes(date, timeZone) {
  const parts = zoneParts(date, timeZone)
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second))
  return Math.round((wall - Math.floor(date.getTime() / 1000) * 1000) / 60000)
}

function offsetStamp(minutes) {
  const sign = minutes < 0 ? '-' : '+'
  const absolute = Math.abs(minutes)
  return `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`
}

// Телемост присылает created_at в UTC. Файл живёт в зоне FILE_TIME_ZONE,
// поэтому печатаем те же местные часы и явное смещение, что у MM/MAX
// (`2026-11-23 11:05 +07:00`), а не другой вид с суффиксом Z.
function localStamp(date, timeZone) {
  const parts = zoneParts(date, timeZone)
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${offsetStamp(zoneOffsetMinutes(date, timeZone))}`
}

// Сервисы, у которых источник отдаёт абсолютный момент (UTC/epoch), а файл
// живёт в зоне FILE_TIME_ZONE: местные часы и явное смещение, как у MM/MAX.
// Telegram раньше попадал в ветку «исходная зона неизвестна» и печатал UTC,
// хотя смещение известно точно.
const FILE_ZONE_SERVICES = new Set(['ydx', 'tg'])

function localDateStamp(date) {
  const parts = dateParts(date)
  return `${parts.day}${parts.month}${parts.year}`
}

function fileName(project, date, service) {
  const services = { mm: 'Mattermost', tg: 'Telegram', max: 'MAX', ydx: 'Yandex' }
  const prefix = service && services[service] ? services[service] + '_' : ''
  return `${prefix}${project}_${localDateStamp(date)}.md`
}

// Единая точка разбора: null/мусор — это отсутствие даты, а не 1970 год.
function toDate(value) {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'number') {
    const date = Number.isFinite(value) ? new Date(value) : null
    return date && !Number.isNaN(date.getTime()) ? date : null
  }
  if (typeof value === 'string') {
    if (value.trim() === '') return null
    const numeric = Number(value)
    if (Number.isFinite(numeric)) {
      const date = new Date(numeric)
      return Number.isNaN(date.getTime()) ? null : date
    }
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function formatTimestamp(value, timeZone, service) {
  const date = toDate(value)
  if (!date) return '—'
  // Яндекс/Telegram: источник отдаёт абсолютный момент — местное время файла
  // и явное смещение, единый вид с MM/MAX.
  if (FILE_ZONE_SERVICES.has(service)) return localStamp(date, FILE_TIME_ZONE)
  if (typeof timeZone === 'string' && timeZone) {
    try {
      const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      })
      const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]))
      return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${timeZone}`
    } catch { return '—' }
  }
  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(value.trim())
    return match ? `${match[1]} ${match[2]} ${match[3].toUpperCase()}` : '—'
  }
  // ISO расширенного года длиннее обычного; срез по 16 символам теряет минуты.
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC (исходная зона неизвестна)`
}

// Дата без времени (dayOnly): день известен, час — нет. Печатаем только
// YYYY-MM-DD, чтобы не выдавать полночь за фактическое время сообщения.
function formatDateOnly(value) {
  const date = toDate(value)
  if (!date) return '—'
  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(value)
    if (match) return match[1]
  }
  return `${date.toISOString().slice(0, 10)} UTC (исходная зона неизвестна)`
}

function yamlQuote(value) {
  const text = String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n|\n|\r/g, '\\n')
  return `"${text}"`
}

function escapeCell(value) {
  return String(value ?? '')
    .trim()
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\n|\r/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
}

// Заголовок и URL должны остаться одной строкой
function singleLine(value) {
  return String(value ?? '')
    .replace(/\r\n|\n|\r/g, ' ')
    .trim()
}

// Исходы чатов файла: секции несут coverage, ошибочные чаты приходят отдельным
// списком chatResults (у них нет секции с сообщениями). Сервис — один раз.
function incompleteServices(sections, chatResults) {
  const services = []
  for (const chat of [...sections, ...(Array.isArray(chatResults) ? chatResults : [])]) {
    if (!chat || typeof chat !== 'object') continue
    const bad = chat.status === 'error' || chat.coverage === 'truncated' || chat.coverage === 'window'
    if (!bad) continue
    const service = typeof chat.service === 'string' && chat.service ? chat.service : 'unknown'
    if (!services.includes(service)) services.push(service)
  }
  return services
}

// Значения пина для файла: проект MCP (строка как в пине) и комментарий.
// Пустое/нестроковое — отсутствие поля: сегмент в имени и строки в MD тогда
// не появляются вовсе.
function pinText(value) {
  return typeof value === 'string' ? singleLine(value) : ''
}

function renderProjectFile({ project, exportedAt, depthDays, chatSections, chatResults, sourceKind, scope, cutoffMs, runId, pinProject, pinAnnotation }) {
  const sections = Array.isArray(chatSections) ? chatSections : []
  const projectLabel = pinText(pinProject)
  const comment = pinText(pinAnnotation)
  const lines = [
    '---',
    // У файла чата с проектом в шапке — метка пина как есть; без проекта
    // остаётся прежнее значение, поэтому путь без полей не меняется.
    `project: ${yamlQuote(projectLabel || project)}`,
    ...(comment ? [`comment: ${yamlQuote(comment)}`] : []),
    `exported_at: ${yamlQuote(exportedAt)}`,
    `exported_at_timezone: ${yamlQuote('Asia/Novosibirsk')}`,
    `depth_days: ${depthDays}`
  ]
  if (scope === 'all_history' && Number.isSafeInteger(cutoffMs)) {
    lines.push('schema_version: 2', 'scope: all_history', `cutoff_ms: ${cutoffMs}`, `run_id: ${yamlQuote(runId)}`, 'file_verification: external_report')
  }
  // Файл чата без проекта помечается в шапке: это не проект, а один чат.
  if (sourceKind === 'chat') lines.push('source_kind: chat')
  // Неполный состав файла честно помечается в шапке: partial и список сервисов,
  // у которых чат усечён или завершился ошибкой. При полном успехе полей нет.
  const incomplete = incompleteServices(sections, chatResults)
  if (incomplete.length) {
    lines.push('partial: true')
    lines.push(`incomplete: [${incomplete.join(', ')}]`)
  }
  if (!sections.length) {
    lines.push('sources: []')
  } else {
    lines.push('sources:')
    for (const chat of sections) {
      lines.push(`  - service: ${chat.service}`)
      lines.push(`    title: ${yamlQuote(chat.title)}`)
      lines.push(`    url: ${yamlQuote(chat.url)}`)
    }
  }
  lines.push('---', '')

  for (const chat of sections) {
    const serviceName = SERVICE_NAMES[chat.service] || chat.service
    const heading = `## ${serviceName} · ${singleLine(chat.title)}`
    // Заголовок несёт проекты пина, если они есть; строки комментария и проекта
    // идут сразу за ним и только при наличии поля пина.
    lines.push(projectLabel ? `${heading} · ${projectLabel}` : heading)
    if (comment) lines.push(`Комментарий: ${comment}`)
    if (projectLabel) lines.push(`Проект: ${projectLabel}`)
    lines.push(`URL: ${singleLine(chat.url)}`)
    if (['full', 'truncated', 'window'].includes(chat.coverage)) lines.push(`coverage: ${chat.coverage}`)
    if (scope === 'all_history' && ['complete', 'unknown', 'partial', 'error', 'cancelled'].includes(chat.acquisition)) lines.push(`source_acquisition: ${chat.acquisition}`)
    if (chat.coverage === 'truncated' || chat.coverage === 'window') lines.push(`reason: ${singleLine(chat.reason || 'причина не указана')}`)
    if (chat.dimensions && typeof chat.dimensions === 'object') {
      const dimension = key => ['complete', 'unknown', 'partial', 'error', 'cancelled'].includes(chat.dimensions[key]) ? chat.dimensions[key] : 'unknown'
      lines.push(`dimensions: messages=${dimension('messages')}, threads=${dimension('threads')}, attachments=${dimension('attachments')}, unsupported_types=${dimension('unsupportedTypes')}`)
    }
    const messages = Array.isArray(chat.messages) ? chat.messages : []
    // Диапазон по фактическим значениям: если все датированные сообщения —
    // «только день», его границы тоже печатаются датой без времени.
    const dated = messages.filter(message => message && toDate(message.timestamp))
    const dayOnlyRange = dated.length > 0 && dated.every(message => message.dayOnly === true)
    const edgeText = value => dayOnlyRange ? formatDateOnly(value) : formatTimestamp(value, chat.timezone, chat.service)
    const fromText = edgeText(chat.from)
    const toText = edgeText(chat.to)
    // Обе границы неизвестны — одно тире, без ложного диапазона.
    lines.push(`Диапазон: ${fromText === '—' && toText === '—' ? '—' : `${fromText} — ${toText}`}`)
    lines.push('')
    lines.push('| Время | Автор | Текст и ссылки | Message ID |')
    lines.push('|---|---|---|---|')
    for (const message of messages) {
      const links = Array.isArray(message.links) ? message.links : []
      const rawText = String(message.text ?? '').trim()
      // renderer кладёт в links URL, который часто уже остаётся в тексте, поэтому
      // перед склейкой ссылки фильтруются: не добавляем ту, что уже встречается в
      // тексте как подстрока (case-sensitive, регистр URL не нормализуем), и не
      // повторяем ссылку, уже добавленную из links. Порядок первых вхождений сохранён.
      const extraLinks = links
        .map(link => String(link))
        .filter(link => link && !rawText.includes(link))
        .filter((link, index, all) => all.indexOf(link) === index)
      const textParts = [rawText, ...extraLinks].filter(Boolean)
      const textWithLinks = textParts.join(' ')
      const stamp = message && message.dayOnly === true
        ? formatDateOnly(message.timestamp)
        : formatTimestamp(message && message.timestamp, chat.timezone, chat.service)
      // Пустая ячейка автора — потеря данных. Строки Telegram без имени
      // (имя отправителя не рендерится вовсе) помечаются явным прочерком,
      // остальные сервисы сохраняют прежний вид.
      const authorText = escapeCell(message && message.author) || (chat.service === 'tg' ? '—' : '')
      lines.push(`| ${stamp}${message && message.cutoffUncertain === true ? ' (принадлежность до cutoff не подтверждена)' : ''} | ${authorText} | ${escapeCell(textWithLinks)} | ${escapeCell(message && message.messageId)} |`)
    }
    lines.push('')
  }
  for (const chat of Array.isArray(chatResults) ? chatResults : []) {
    if (!chat || (chat.status !== 'error' && !(['truncated', 'window'].includes(chat.coverage) && chat.status !== 'ok'))) continue
    if (chat.pinId != null && sections.some(section => section.pinId === chat.pinId && section.service === chat.service)) continue
    lines.push(`## ${singleLine(SERVICE_NAMES[chat.service] || chat.service || 'unknown')} · ${singleLine(chat.title || `пин ${chat.pinId || 'unknown'}`)}`)
    if (['truncated', 'window'].includes(chat.coverage)) lines.push(`coverage: ${chat.coverage}`)
    lines.push(`reason: ${singleLine(chat.reason || chat.code || 'причина не указана')}`, '')
  }
  return lines.join('\n')
}

module.exports = { fileName, localDateStamp, formatTimestamp, formatDateOnly, renderProjectFile }
