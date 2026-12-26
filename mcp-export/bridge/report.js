'use strict'

// DOM-диагностика чтения MAX: берём только известные поля и короткие списки,
// чтобы отчёт не разрастался от посторонних данных.
function normalizeDiag(value) {
  if (!value || typeof value !== 'object') return null
  const count = item => Number.isFinite(item) ? item : 0
  const list = (items, limit) => (Array.isArray(items) ? items : [])
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, limit)
  const diag = {
    roots: count(value.roots),
    capsuleCount: count(value.capsuleCount),
    capsuleSamples: list(value.capsuleSamples, 5),
    wrapperCount: count(value.wrapperCount),
    metaCount: count(value.metaCount),
    metaSamples: list(value.metaSamples, 3),
    historyClasses: list(value.historyClasses, 20)
  }
  // Второй замер: поля добавляются только если их прислал renderer, — старый
  // отчёт не обрастает пустыми ключами. Списки ограничены, как в renderer.
  if (value.docCapsules && typeof value.docCapsules === 'object') {
    diag.docCapsules = { total: count(value.docCapsules.total), texts: list(value.docCapsules.texts, 5) }
  }
  const nodes = (items, limit) => (Array.isArray(items) ? items : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      tag: String(item.tag == null ? '' : item.tag).trim(),
      cls: String(item.cls == null ? '' : item.cls).trim(),
      text: String(item.text == null ? '' : item.text).trim()
    }))
    .slice(0, limit)
  if (Array.isArray(value.dateLikeNodes)) diag.dateLikeNodes = nodes(value.dateLikeNodes, 8)
  if (Array.isArray(value.firstChildren)) diag.firstChildren = nodes(value.firstChildren, 25)
  if (Array.isArray(value.metaWithDate)) diag.metaWithDate = list(value.metaWithDate, 5)
  return diag
}

// Строки сборщика MAX (сессия, рабочий webview, «собрано …», трасса скроллера)
// идут отдельным полем отчёта: ошибка чата не должна их вытеснять.
function normalizeNotes(value) {
  const lines = []
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string') continue
    const line = item.trim()
    if (line) lines.push(line)
  }
  return lines.slice(0, 100)
}

// Целостность выгрузки: наружу только коды и счётчики, без Message ID.
// Проекция отбрасывает любые посторонние поля, чтобы ID не могли просочиться
// в отчёт даже при ошибке вызывающего кода.
function normalizeIntegrity(value) {
  if (!value || typeof value !== 'object') return null
  const codes = (Array.isArray(value.codes) ? value.codes : [])
    .filter(code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code))
    .slice(0, 16)
  const source = value.counts && typeof value.counts === 'object' ? value.counts : null
  const counts = {}
  for (const key of ['files', 'read', 'window', 'file', 'missing', 'extra', 'duplicateIds', 'duplicateRows']) {
    if (source && Number.isSafeInteger(source[key]) && source[key] >= 0) counts[key] = source[key]
  }
  return {
    ok: value.ok === true && codes.length === 0,
    codes,
    counts
  }
}

function buildReport({ exportedAt, files, chats, errors, notes, requiredNotes } = {}) {
  const fileList = (Array.isArray(files) ? files : []).map(file => ({
    project: String(file && file.project !== undefined ? file.project : ''),
    path: String(file && file.path !== undefined ? file.path : ''),
    count: Number.isFinite(file && file.count) ? file.count : 0,
    ...(file && file.writeStatus ? { writeStatus: file.writeStatus } : {}),
    ...(file && file.readback ? { readback: file.readback } : {}),
    ...(file && file.marker ? { marker: file.marker } : {}),
    ...(file && file.integrity && normalizeIntegrity(file.integrity) ? { integrity: normalizeIntegrity(file.integrity) } : {}),
    // depth_days шапки фактически записанного файла: карточка чата берёт
    // глубину отсюда, а не из текущих настроек.
    ...(file && Number.isInteger(file.depthDays) && file.depthDays >= 1 && file.depthDays <= 30 ? { depthDays: file.depthDays } : {}),
    ...(file && file.sha256 ? { sha256: file.sha256 } : {})
  }))

  const chatList = (Array.isArray(chats) ? chats : []).map(chat => {
    const entry = {
      pinId: chat && chat.pinId !== undefined ? chat.pinId : null,
      service: chat && chat.service !== undefined ? chat.service : null,
      status: chat && chat.status ? chat.status : 'skipped',
      code: chat && chat.code ? chat.code : null,
      coverage: chat && chat.coverage ? chat.coverage : null,
      count: Number.isFinite(chat && chat.count) ? chat.count : 0,
      undated: Number.isFinite(chat && chat.undated) ? chat.undated : 0,
      ...(chat && chat.integrity && normalizeIntegrity(chat.integrity) ? { integrity: normalizeIntegrity(chat.integrity) } : {})
    }
    if (chat && chat.acquisition) {
      entry.acquisition = chat.acquisition
      entry.eof = chat.eof
      entry.snapshot = chat.snapshot
      entry.evidence = chat.evidence
      if (chat.provenance) entry.provenance = chat.provenance
      entry.sourceCoverage = chat.sourceCoverage || null
      entry.fileVerification = chat.fileVerification || 'unverified'
      entry.reasons = chat.reasons
      entry.dimensions = chat.dimensions
      entry.excludedAfterCutoff = chat.excludedAfterCutoff || 0
      // Окно глубины: дни, граница, отсечённые старые сообщения и сохранённые
      // сообщения без доказуемой даты. Без этой проекции вердикт не смог бы
      // отличить «полную историю» от честно ограниченного окна.
      if (Number.isInteger(chat.depthDays)) entry.depthDays = chat.depthDays
      if (Number.isSafeInteger(chat.windowStartMs)) entry.windowStartMs = chat.windowStartMs
      if (Number.isFinite(chat.excludedByDepth)) entry.excludedByDepth = chat.excludedByDepth
      if (Number.isFinite(chat.depthUndated)) entry.depthUndated = chat.depthUndated
      if (chat.depth && typeof chat.depth === 'object' && !Array.isArray(chat.depth)) {
        entry.depth = {
          days: Number.isInteger(chat.depth.days) ? chat.depth.days : null,
          windowStartMs: Number.isSafeInteger(chat.depth.windowStartMs) ? chat.depth.windowStartMs : null,
          clipped: chat.depth.clipped === true,
          excluded: Number.isFinite(chat.depth.excluded) ? chat.depth.excluded : 0,
          undated: Number.isFinite(chat.depth.undated) ? chat.depth.undated : 0
        }
      }
      entry.complete = chat.complete === true
      // Покрытие запрошенного окна может быть доказано даже при
      // acquisition=limited: лимит отрезал только сообщения вне окна.
      if (chat.windowCovered === true) entry.windowCovered = true
      if (chat.windowComplete === true) entry.windowComplete = true
    }
    if (chat && chat.title !== undefined) {
      entry.title = String(chat.title).replace(/[\x00-\x1F\x7F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
    }
    // Ограничение чата пределом сообщений: это не ошибка источника, но отчёт
    // обязан показывать его явно, вместе с числом отброшенных сообщений.
    if (chat && chat.limited === true) {
      entry.limited = true
      if (Number.isFinite(chat.messageLimit)) entry.messageLimit = chat.messageLimit
      if (Number.isFinite(chat.omitted)) entry.omitted = chat.omitted
    }
    // Диагностика переключения MAX (expected/actual) — часть отчёта чата:
    // по ней разбирают SWITCH_TIMEOUT, не открывая окно заново.
    if (chat && chat.detail && typeof chat.detail === 'object') {
      entry.detail = {
        expected: String(chat.detail.expected == null ? '' : chat.detail.expected),
        actual: String(chat.detail.actual == null ? '' : chat.detail.actual)
      }
    }
    // DOM-диагностика чтения MAX (капсулы дат и мета) — только у первого чата.
    const diag = normalizeDiag(chat && chat.diag)
    if (diag) entry.diag = diag
    // Причина усечения (например, «страница 6: TOOL_ERROR») — часть отчёта чата:
    // по ней видно, почему файл помечен partial, не открывая MD.
    if (chat && typeof chat.reason === 'string' && chat.reason.trim() !== '') {
      entry.reason = chat.reason.trim()
    }
    // Повтор шага чата: сколько попыток было и чем он закончился. Метка —
    // фиксированный код, исходный код сбоя — отдельным списком предупреждений.
    if (Number.isSafeInteger(chat && chat.attempts) && chat.attempts >= 1) entry.attempts = chat.attempts
    if (chat && typeof chat.note === 'string' && chat.note.trim() !== '') {
      entry.note = chat.note.trim().replace(/[\x00-\x1F\x7F]/g, ' ').replace(/\s+/g, ' ').slice(0, 200)
    }
    if (chat && Array.isArray(chat.retryWarnings)) {
      const codes = [...new Set(chat.retryWarnings)]
        .filter(code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code))
        .slice(0, 8)
      if (codes.length) entry.retryWarnings = codes
    }
    return entry
  })

  const errorList = (Array.isArray(errors) ? errors : []).map(error => ({
    code: String(error && error.code ? error.code : 'UNKNOWN'),
    message: String(error && error.message ? error.message : '')
  }))

  // Machine-readable audit projection: one entry per requested pin, with no
  // message bodies, URLs, tokens or connector payloads. The human-facing
  // `chats` list retains its existing diagnostics; this projection is stable
  // enough for a parent process to compare every requested outcome.
  const requestedList = chatList.map(chat => ({
    pinId: chat.pinId,
    service: chat.service,
    title: String(chat && chat.title !== undefined ? chat.title : ''),
    status: chat.status,
    code: chat.code,
    coverage: chat.coverage,
    count: chat.count,
    undated: chat.undated,
    ...(chat.attempts !== undefined ? { attempts: chat.attempts } : {}),
    ...(chat.note !== undefined ? { note: chat.note } : {}),
    ...(Number.isInteger(chat.depthDays) ? { depthDays: chat.depthDays } : {}),
    ...(chat.integrity ? { integrity: chat.integrity } : {})
  }))

  return {
    ok: errorList.length === 0 && fileList.length > 0,
    exportedAt: typeof exportedAt === 'string' ? exportedAt : null,
    files: fileList,
    chats: chatList,
    requested: requestedList,
    // Строки сборщика — отдельно от ошибок и чатов: частичный успех их не теряет.
    notes: [...normalizeNotes(notes), ...(Array.isArray(requiredNotes) ? requiredNotes.filter(line => typeof line === 'string' && line.trim()).map(line => line.trim()) : [])],
    // A legacy coverage label is not evidence of EOF, snapshot or content dimensions.
    truncated: errorList.length > 0 || chatList.length === 0 || chatList.some(chat => chat.complete !== true),
    complete: false,
    errors: errorList
  }
}

function writeStdout(report, stream = process.stdout) {
  stream.write(JSON.stringify(report) + '\n')
}

module.exports = { buildReport, writeStdout }
