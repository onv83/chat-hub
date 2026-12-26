'use strict'

// renderer-core/report-verdict.js — чистые правила вердикта выгрузки.
//
// Модуль не читает DOM, сеть, state и config: на вход приходят только объекты
// отчёта моста. Те же функции выставляются глобальными именами, поэтому
// renderer.js вызывает их как раньше, а node-тесты и мост могут требовать
// модуль напрямую. Тонкие обёртки в renderer.js оставлены для старых стендов,
// которые извлекают функции по имени из текста renderer.js.

;(function (root) {
// ---------------------------------------------------------------------------
// Вердикт выгрузки: короткий ответ на вопрос «выгрузилось или нет» до того, как
// пользователь начнёт читать длинный отчёт. Классификация кодов:
//   error   — статус error или частичное чтение источника (TG_READ_FAILED,
//             YDX_TEXT_MISSING, жёсткие MAX_*): красный вердикт, чат попадает
//             в повтор;
//   warning — чтение прервано без сбоя (TG_NO_PROGRESS, TG_CHAT_DEADLINE,
//             TG_ID_VERSION_CONFLICT, SOURCE_PARTIAL, MAX_CHAT_TIMEOUT и
//             другие сбои/обрывы MAX): жёлтый вердикт, чат тоже в повторе;
//   info    — лимит сообщений пользователя и proof-пометки (CHAT_MESSAGE_LIMIT,
//             TG_MESSAGE_LIMIT, MAX_*_UNPROVEN, EOF_UNCONFIRMED и подобные):
//             цвет вердикта не меняют и в повтор не попадают.
// ---------------------------------------------------------------------------
// MAX: служебные пометки о способе чтения/слияния не делают чат проблемным.
const MAX_INFO_CODES = new Set([
  'MAX_SOURCE_COMPLETENESS_UNPROVEN', 'MAX_OVERLAP_UNPROVEN',
  'MAX_LIVE_VIEW_MERGED', 'MAX_LIVE_VIEW_FALLBACK',
  'MAX_JOURNAL_NOT_PERSISTED', 'MAX_AFTER_CUTOFF_EXCLUDED',
  'MAX_CANCELLED'
])
// Жёсткие отказы MAX: повтор имеет смысл, но префикс при них — не успех.
const MAX_ERROR_CODES = new Set([
  'MAX_HOST_FAILED', 'MAX_COLLECT_FAILED', 'MAX_VIEW_MISSING', 'MAX_SESSION_LOST',
  'MAX_REQUEST_INVALID', 'MAX_WIRE_INVALID', 'MAX_WIRE_SEQUENCE', 'MAX_RUN_MISMATCH',
  'MAX_IDENTITY_CHANGED', 'MAX_CUTOFF_REQUIRED', 'MAX_PREVIOUS_GUEST_PENDING',
  'CHAT_NOT_FOUND', 'MULTIPLE_CHATS', 'SWITCH_TIMEOUT', 'HISTORY_ROOT_MISSING', 'MALFORMED_DOM'
])
function mcpProblemSeverity(code) {
  const value = code === null || code === undefined ? '' : String(code)
  if (value === 'TG_READ_FAILED' || value === 'YDX_TEXT_MISSING') return 'error'
  if (value === 'TG_NO_PROGRESS' || value === 'TG_CHAT_DEADLINE' || value === 'TG_ID_VERSION_CONFLICT' || value === 'SOURCE_PARTIAL') return 'warning'
  if (MAX_ERROR_CODES.has(value)) return 'error'
  if (value.startsWith('MAX_')) return MAX_INFO_CODES.has(value) ? 'info' : 'warning'
  return 'info'
}

// Проблемные чаты отчёта: ошибка статуса или частичное чтение. Порядок исходный,
// причины не перечисляем — только сервис, название и код.
function mcpReportProblemChats(report) {
  const chats = report && Array.isArray(report.chats) ? report.chats : []
  const entries = []
  for (const chat of chats) {
    if (!chat || typeof chat !== 'object') continue
    const code = chat.code === null || chat.code === undefined ? '' : String(chat.code)
    let severity = mcpProblemSeverity(code)
    if (chat.status === 'error') severity = 'error'
    else if (chat.status === 'partial' && severity === 'info') severity = 'warning'
    if (severity === 'info') continue
    entries.push({
      pinId: chat.pinId === null || chat.pinId === undefined ? '' : String(chat.pinId),
      service: chat.service ? String(chat.service) : '',
      title: typeof chat.title === 'string' ? chat.title.trim() : '',
      code,
      severity
    })
  }
  return entries
}

// Чат считается успешным, только если он прочитан целиком: status=ok и код не
// относится к частичным/ошибочным. Одна функция для сводки и для мёржа повтора.
function mcpChatIsOk(chat) {
  return !!chat && chat.status === 'ok' && mcpProblemSeverity(chat.code) === 'info'
}

// Ошибки отчёта без своего чата (например, запись файла). Ошибка, уже показанная
// строкой проблемного чата, второй раз не считается.
function mcpReportExtraErrors(report) {
  const errors = report && Array.isArray(report.errors) ? report.errors : []
  const seen = new Map()
  for (const item of mcpReportProblemChats(report)) {
    seen.set(item.code, (seen.get(item.code) || 0) + 1)
  }
  const extra = []
  for (const error of errors) {
    const code = error && error.code ? String(error.code) : ''
    const left = seen.get(code) || 0
    if (left > 0) { seen.set(code, left - 1); continue }
    const message = error && error.message ? String(error.message) : ''
    if (code || message) extra.push({ code, message })
  }
  return extra
}

// «CODE × N» одной строкой: короткое пояснение к вердикту и к блоку проблем.
function mcpCodeTally(entries) {
  const counts = new Map()
  for (const entry of entries) {
    const code = entry && entry.code ? String(entry.code) : 'ошибка'
    counts.set(code, (counts.get(code) || 0) + 1)
  }
  const parts = []
  for (const [code, count] of counts) parts.push(code + ' × ' + count)
  return parts.join(' · ')
}

// Лимит сообщений на чат, если он известен из отчёта (все ограниченные чаты
// делят одно значение; разные значения в одном прогоне не схлопываем).
function mcpReportLimitValue(report) {
  const chats = report && Array.isArray(report.chats) ? report.chats : []
  const limits = []
  for (const chat of chats) {
    if (!chat || chat.limited !== true) continue
    if (Number.isFinite(chat.messageLimit) && chat.messageLimit > 0) limits.push(chat.messageLimit)
  }
  if (!limits.length) {
    return Number.isFinite(report && report.messageLimit) && report.messageLimit > 0 ? report.messageLimit : 0
  }
  const unique = [...new Set(limits)]
  return unique.length === 1 ? unique[0] : 0
}

// DEPTH_WINDOW — пользовательское окно: история за пределами окна не
// выгружалась, это не ошибка. DEPTH_UNDATED — сохранённое сообщение с
// недоказуемой датой: полнота окна не подтверждена, вердикт остаётся
// «не подтверждено», а не зелёным «ограничено глубиной».
function mcpIsDepthCode(code) {
  const value = code === null || code === undefined ? '' : String(code)
  return value === 'DEPTH_WINDOW' || value === 'DEPTH_UNDATED'
}

function mcpChatIsDepthWindow(chat) {
  if (!chat || typeof chat !== 'object') return false
  if (chat.depth && typeof chat.depth === 'object' && chat.depth.clipped === true) return true
  if (String(chat.code || '') === 'DEPTH_WINDOW') return true
  return Array.isArray(chat.reasons) && chat.reasons.includes('DEPTH_WINDOW')
}

function mcpChatHasDepthUndated(chat) {
  if (!chat || typeof chat !== 'object') return false
  if (String(chat.code || '') === 'DEPTH_UNDATED') return true
  return Array.isArray(chat.reasons) && chat.reasons.includes('DEPTH_UNDATED')
}

// Дни глубины: карточка чата обязана показывать depth_days фактически
// записанного файла, а не текущие настройки (они могли измениться после
// запуска или прийти из предыдущего отчёта). Старые/синтетические отчёты без
// depthDays у файлов падают обратно на report.depthDays и depth.days чатов.
function mcpReportDepthDays(report) {
  const files = report && Array.isArray(report.files) ? report.files : []
  const fileValues = []
  for (const file of files) {
    const value = file && Number.isInteger(file.depthDays) ? file.depthDays : null
    if (value && value >= 1 && value <= 30 && !fileValues.includes(value)) fileValues.push(value)
  }
  // Один прогон пишет файлы с одной глубиной; разные значения не схлопываем.
  if (fileValues.length === 1) return fileValues[0]
  if (Number.isInteger(report && report.depthDays) && report.depthDays >= 1 && report.depthDays <= 30) return report.depthDays
  const chats = report && Array.isArray(report.chats) ? report.chats : []
  const values = []
  for (const chat of chats) {
    if (!mcpChatIsDepthWindow(chat)) continue
    const value = chat && chat.depth && Number.isInteger(chat.depth.days)
      ? chat.depth.days
      : (Number.isInteger(chat && chat.depthDays) ? chat.depthDays : null)
    if (value && !values.includes(value)) values.push(value)
  }
  return values.length === 1 ? values[0] : 0
}

function mcpReportMessages(report) {
  const chats = report && Array.isArray(report.chats) ? report.chats : []
  let fromChats = 0
  for (const chat of chats) if (Number.isFinite(chat && chat.count)) fromChats += chat.count
  // Счёт по чатам — основной: мост штампует count каждому чату. Но отчёт может
  // прийти от старой версии или из проверки, где счёт есть только у файлов:
  // тогда «0 сообщений» при записанных файлах — ложь, берём счёт файлов.
  if (fromChats > 0) return fromChats
  const files = report && Array.isArray(report.files) ? report.files : []
  let fromFiles = 0
  for (const file of files) if (Number.isFinite(file && file.count)) fromFiles += file.count
  return fromFiles > 0 ? fromFiles : fromChats
}

// Proof-пометки: не влияют на цвет вердикта, но честно перечисляются одной
// строкой (полнота истории, непроверенные поля и т.п.).
function mcpIsProofCode(code) {
  const value = code === null || code === undefined ? '' : String(code)
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(value)) return false
  if (value === 'CHAT_MESSAGE_LIMIT' || value === 'TG_MESSAGE_LIMIT') return false
  if (/_UNPROVEN$/.test(value) || /_UNVERIFIED$/.test(value) || /_UNCONFIRMED$/.test(value)) return true
  return value === 'MAX_UNSUPPORTED_FIELDS' || value === 'MAX_TIMESTAMP_UNCERTAIN' || value === 'TRUSTED_PROVENANCE_MISSING'
}

function mcpReportProofNote(report) {
  const chats = report && Array.isArray(report.chats) ? report.chats : []
  const entries = []
  for (const chat of chats) {
    if (!chat || typeof chat !== 'object') continue
    if (mcpIsProofCode(chat.code)) entries.push({ code: String(chat.code) })
    for (const code of Array.isArray(chat.reasons) ? chat.reasons : []) {
      if (mcpIsProofCode(code)) entries.push({ code: String(code) })
    }
  }
  for (const warning of Array.isArray(report && report.warnings) ? report.warnings : []) {
    if (warning && mcpIsProofCode(warning.code)) entries.push({ code: String(warning.code) })
  }
  if (!entries.length) return ''
  return 'Пометки (не ошибки): ' + mcpCodeTally(entries)
}

// Проверка записи файлов по отчёту: «полностью» можно говорить только тогда,
// когда на каждый файл есть исход fileOutcomes с readback=verified. Отчёт без
// fileOutcomes (старый мост или синтетика) доказательством записи не считается.
function mcpReportFileCheck(report) {
  const files = report && Array.isArray(report.files) ? report.files : []
  const outcomes = report && Array.isArray(report.fileOutcomes) ? report.fileOutcomes : []
  const byPath = new Map()
  for (const outcome of outcomes) {
    const path = outcome && typeof outcome.path === 'string' ? outcome.path : ''
    if (path) byPath.set(path, outcome)
  }
  let verified = 0
  let failed = 0
  let missing = 0
  for (const file of files) {
    const path = file && typeof file.path === 'string' ? file.path : ''
    const outcome = path ? byPath.get(path) : null
    if (!outcome) { missing += 1; continue }
    if (outcome.readback === 'verified') verified += 1
    else failed += 1
  }
  return {
    total: files.length,
    outcomes: outcomes.length,
    verified,
    failed,
    missing,
    complete: files.length > 0 && outcomes.length === files.length && verified === files.length
  }
}

// Объединённые исходы записи для повтора: запись по тому же пути заменяется
// новой, остальные файлы сохраняют свой прежний readback. Итог повтора нельзя
// считать по одному retry-отчёту: в нём нет исходов файлов базового прогона.
function mcpMergeFileOutcomes(base, retry) {
  const merged = []
  const index = new Map()
  const add = outcome => {
    const path = outcome && typeof outcome.path === 'string' ? outcome.path : ''
    if (!path) { merged.push(outcome); return }
    if (index.has(path)) merged[index.get(path)] = outcome
    else { index.set(path, merged.length); merged.push(outcome) }
  }
  for (const outcome of Array.isArray(base) ? base : []) add(outcome)
  for (const outcome of Array.isArray(retry) ? retry : []) add(outcome)
  return merged
}

// Единый вердикт выгрузки. Заголовок панели, первая строка подробного отчёта и
// диагностика берут state/label/text/detail/note отсюда, а не считают исход
// заново. Явные состояния: verified («файлы записаны и проверены»), limit
// («достигнут лимит» — штатный лимит пользователя, не ошибка), unproven
// («полнота истории не подтверждена»), skipped («пропущено»), cancelled
// («отменено»), error («ошибка»). report.ok сам по себе не доказательство:
// мост ставит ok:true и при complete=false/truncated=true.
function mcpReportVerdict(report) {
  if (!report || typeof report !== 'object') {
    return {
      state: 'nodata', label: 'нет данных', level: 'error',
      text: 'Отчёт не получен.', detail: 'Отчёт не получен.', note: '',
      diagnostics: 'Диагностика вердикта: нет данных отчёта.'
    }
  }
  const files = Array.isArray(report.files) ? report.files : []
  const chats = Array.isArray(report.chats) ? report.chats : []
  const problems = mcpReportProblemChats(report)
  const severe = problems.filter(item => item.severity === 'error')
  const warnings = problems.filter(item => item.severity === 'warning')
  const extra = mcpReportExtraErrors(report)
  const topCode = typeof report.code === 'string' ? report.code : ''
  const total = chats.length || (problems.length + extra.length)
  const messages = mcpReportMessages(report)
  const limit = mcpReportLimitValue(report)
  const fileCheck = mcpReportFileCheck(report)
  const skipped = chats.filter(chat => chat && chat.status === 'skipped')
  const limitCode = chat => {
    const code = chat && chat.code ? String(chat.code) : ''
    return code === 'CHAT_MESSAGE_LIMIT' || code === 'TG_MESSAGE_LIMIT'
  }
  const limited = chats.filter(chat => chat && (chat.limited === true || limitCode(chat)))
  const depthChats = chats.filter(mcpChatIsDepthWindow)
  const nonComplete = chats.filter(chat => !(chat && chat.status === 'ok' && chat.complete === true))
  // Неполнота, которую нельзя объяснить штатным лимитом пользователя или
  // выбранным окном глубины: только она делает вердикт «не подтверждено».
  // DEPTH_UNDATED сюда не входит: недоказуемая дата — это неизвестность.
  const nonCompleteUnlimited = nonComplete.filter(chat =>
    !(chat && chat.limited === true) && !limitCode(chat) && !mcpChatIsDepthWindow(chat))
  const cancelled = report.cancelled === true || topCode === 'EXPORT_CANCELLED'
  const proof = mcpReportProofNote(report)
  // Длительность известна после завершения прогона (report.durationMs): суффикс
  // добавляется в конец заголовка, detail остаётся короткой строкой отчёта.
  const spent = Number.isFinite(report.durationMs) && report.durationMs >= 0
    ? ' · заняло ' + mcpFormatDuration(report.durationMs)
    : ''
  const reasons = []
  if (report.ok === false) reasons.push('отчёт помечен неполным (ok=false)')
  if (report.complete !== true) reasons.push('complete не подтверждён')
  if (report.truncated === true) reasons.push('отчёт помечен как усечённый')
  if (!fileCheck.complete) reasons.push('файлов подтверждено ' + fileCheck.verified + ' из ' + fileCheck.total)
  if (skipped.length) reasons.push('пропущено чатов ' + skipped.length)
  if (nonCompleteUnlimited.length) reasons.push('чатов с неподтверждённой полнотой ' + nonCompleteUnlimited.length)
  const notes = []
  if (reasons.length) notes.push('Причина: ' + reasons.join('; '))
  if (proof) notes.push(proof)
  const note = notes.join('; ')
  const diagnostics = 'Диагностика вердикта: ' + (cancelled ? 'отменено' : 'завершено') +
    '; ok=' + (report.ok === true ? 'да' : 'нет') +
    ', complete=' + (report.complete === true ? 'да' : 'нет') +
    ', truncated=' + (report.truncated === true ? 'да' : 'нет') +
    '; файлов подтверждено ' + fileCheck.verified + ' из ' + fileCheck.total +
    '; чатов неполных ' + nonComplete.length +
    '; пропущено ' + skipped.length + '.'
  const result = (state, label, level, text, detail, resultNote) => ({
    state, label, level, text, detail, note: resultNote === undefined ? note : resultNote, diagnostics
  })

  // Мост или renderer упал до отчёта: данных нет вовсе.
  if (report.ok === false && !files.length && !chats.length && !problems.length && !extra.length) {
    const message = typeof report.message === 'string' && report.message.trim() ? report.message.trim() : ''
    if (cancelled) {
      return result('cancelled', 'отменено', 'warn',
        'Выгрузка отменена до записи файлов' + spent,
        'Выгрузка отменена до записи файлов.', '')
    }
    const reasonCode = topCode
    const reason = reasonCode ? mcpErrorExplanation(reasonCode) : (message || 'нет данных отчёта.')
    return result('error', 'ошибка', 'error',
      'Выгрузка не выполнена: ' + (message || topCode || 'нет данных отчёта.') + spent,
      'Выгрузка не выполнена: ' + (reasonCode ? reasonCode + ' — ' : '') + reason, '')
  }

  // Отмена — не ошибка источника: сохранённый префикс честно помечается как
  // неполный, но красным не красится.
  if (cancelled) {
    const detail = files.length
      ? 'Выгрузка отменена: файлов ' + files.length + ', сообщений ' + messages + '; сохранённые файлы проверены: ' +
        fileCheck.verified + ' из ' + fileCheck.total + '.'
      : 'Выгрузка отменена до записи файлов.'
    return result('cancelled', 'отменено', 'warn',
      files.length
        ? 'Выгрузка отменена: ' + files.length + ' файлов, ' + messages + ' сообщений; полнота истории не подтверждена' + spent
        : 'Выгрузка отменена до записи файлов' + spent,
      detail, '')
  }

  if (severe.length || extra.length) {
    return result('error', 'ошибка', 'error',
      'Выгрузка с ошибками/частичными: ' + (severe.length + extra.length) + ' из ' + total + spent,
      files.length
        ? 'Выгружено частично: файлов ' + files.length + ', сообщений ' + messages + '; проблемных чатов ' + severe.length
        : 'Выгрузка не выполнена: ' + (severe[0] && severe[0].code ? severe[0].code : (extra[0] && extra[0].code) || topCode || 'нет данных отчёта.'),
      mcpCodeTally(problems) ? 'Коды: ' + mcpCodeTally(problems) : '')
  }

  // Файл записан без подтверждения чтением — нарушение целостности, не «полностью».
  if (files.length && fileCheck.failed > 0) {
    return result('error', 'файлы не подтверждены', 'error',
      'Выгрузка с ошибкой записи: ' + fileCheck.failed + ' из ' + files.length + ' файлов не подтверждены' + spent,
      'Выгрузка с ошибкой записи: файлов ' + files.length + ', подтверждено ' + fileCheck.verified + '.', '')
  }

  if (!files.length) {
    if (skipped.length || (!chats.length && !problems.length && !extra.length)) {
      const label = skipped.length ? 'чаты пропущены (' + skipped.length + ')' : 'чатов в отчёте нет'
      return result('skipped', 'пропущено', 'warn',
        'Ничего не выгружено: ' + label + spent,
        'Выгрузка не выполнена: ' + label + '.', '')
    }
    return result('unproven', 'полнота истории не подтверждена', 'warn',
      'Выгружено 0 файлов: ' + (chats.length ? 'файлы не созданы' : 'чатов в отчёте нет') + spent,
      'Выгрузка не выполнена: файлов 0, сообщений ' + messages + '.', note)
  }

  // Частичный пропуск: файлы есть, но не все запрошенные чаты обработаны.
  if (skipped.length) {
    return result('skipped', 'пропущено', 'warn',
      'Выгружено ' + files.length + ' файлов, ' + messages + ' сообщений; пропущено чатов ' + skipped.length +
        ' — полнота истории не подтверждена' + spent,
      'Выгружено частично: файлов ' + files.length + ', сообщений ' + messages + '; пропущено чатов ' + skipped.length +
        ' — полнота истории не подтверждена.', note)
  }

  if (warnings.length) {
    return result('unproven', 'полнота истории не подтверждена', 'warn',
      'Выгружено с замечаниями: ' + files.length + ' файлов; ' + warnings.length + ' чатов частично' + spent,
      'Выгружено частично: файлов ' + files.length + ', сообщений ' + messages + '; полнота истории не подтверждена.',
      'Коды: ' + mcpCodeTally(warnings))
  }

  // Глубина выгрузки — штатное окно пользователя, а не ошибка. Но «Выгружено
  // полностью» здесь запрещено: за границей окна история не читалась/отсечена.
  // Ветка стоит до verified: даже если источник доказал EOF, выгружено окно.
  if (depthChats.length && !nonCompleteUnlimited.length && fileCheck.complete && report.ok !== false) {
    const depthDays = mcpReportDepthDays(report)
    const depthText = depthDays ? ' за ' + depthDays + ' дн.' : ' с ограничением глубины'
    const limitText = limited.length
      ? '; лимит' + (limit ? ' ' + limit + ' сообщений на чат' : ' пользователя')
      : ''
    // Причина DEPTH_WINDOW/DEPTH_UNDATED должна быть видна и в вердикте, а не
    // только в полном отчёте по чатам.
    const depthCodes = []
    for (const chat of depthChats) {
      for (const code of Array.isArray(chat.reasons) ? chat.reasons : []) {
        if (mcpIsDepthCode(code) && !depthCodes.includes(code)) depthCodes.push(code)
      }
      if (mcpIsDepthCode(chat.code) && !depthCodes.includes(String(chat.code))) depthCodes.push(String(chat.code))
    }
    const noteLead = depthCodes.length ? depthCodes.join(', ') + ': ' : ''
    return result('depth', 'ограничено глубиной', 'ok',
      'Выгружено' + depthText + ': ' + files.length + ' файлов, ' + messages +
        ' сообщений — файлы записаны и проверены' + limitText + '; ограничение глубины — не ошибка' + spent,
      'Выгружено' + depthText + ': файлов ' + files.length + ', сообщений ' + messages +
        ' — файлы записаны и проверены; полнота истории ограничена глубиной выгрузки.' + limitText + '.',
      (noteLead + 'Глубина' + (depthDays ? ' ' + depthDays + ' дн.' : '') + ' задана пользователем — это не ошибка. ' + proof).trim())
  }

  // Полный успех: файлы записаны и проверены, все чаты complete, не усечено.
  if (report.ok !== false && report.complete === true && report.truncated !== true &&
      fileCheck.complete && !nonComplete.length) {
    return result('verified', 'файлы записаны и проверены', 'ok',
      'Выгружено полностью: ' + files.length + ' файлов, ' + messages + ' сообщений — файлы записаны и проверены' + spent,
      'Готово: файлов ' + files.length + ', сообщений ' + messages + ' — файлы записаны и проверены.', proof)
  }

  // Лимит пользователя — штатное отсечение, а не ошибка: зелёный вердикт и
  // отдельная INFO-строка. «Полностью» здесь не говорим: история неполная.
  if (limited.length && !nonCompleteUnlimited.length && fileCheck.complete && report.ok !== false) {
    const limitText = limit ? ' ' + limit + ' сообщений на чат' : ' пользователя'
    return result('limit', 'достигнут лимит', 'ok',
      'Выгружено до лимита' + limitText + ': ' + files.length + ' файлов, ' + messages +
        ' сообщений — файлы записаны и проверены; лимит — не ошибка' + spent,
      'Выгружено до лимита' + limitText + ': файлов ' + files.length + ', сообщений ' + messages +
        ' — файлы записаны и проверены; лимит пользователя — не ошибка.',
      ('Лимит' + limitText + ' задан пользователем — это не ошибка. ' + proof).trim())
  }

  return result('unproven', 'полнота истории не подтверждена', 'warn',
    'Выгружено с замечаниями: ' + files.length + ' файлов, ' + messages + ' сообщений; полнота истории не подтверждена' + spent,
    'Выгружено частично: файлов ' + files.length + ', сообщений ' + messages +
      '; полнота истории не подтверждена (файлов подтверждено ' + fileCheck.verified + ' из ' + fileCheck.total +
      ', чатов неполных ' + nonComplete.length + ').', note)
}

// Длительность прогона одной функцией: «MM:SS» для живого счётчика и
// «X мин Y с»/«Y с» для итогового вердикта, чтобы форматы не расходились.
function mcpFormatDuration(ms, mode) {
  const value = Number.isFinite(ms) && ms > 0 ? ms : 0
  const whole = mode === 'clock' ? Math.floor(value / 1000) : Math.round(value / 1000)
  if (mode === 'clock') {
    const minutes = Math.floor(whole / 60)
    return String(minutes).padStart(2, '0') + ':' + String(whole % 60).padStart(2, '0')
  }
  if (whole < 60) return whole + ' с'
  return Math.floor(whole / 60) + ' мин ' + String(whole % 60).padStart(2, '0') + ' с'
}

function mcpErrorExplanation(code) {
  switch (code) {
    case 'EXPORT_DIR_MISSING': return 'Сначала выберите папку выгрузки.'
    case 'EXPORT_DIR_FORBIDDEN': return 'Эта папка внутри профиля ChatHub или путь не абсолютный. Выберите другую папку.'
    case 'EXPORT_DIR_NOT_CANONICAL': return 'Путь папки изменился: он ведёт через ссылку. Выберите папку заново.'
    case 'EXPORT_DIR_UNVERIFIED': return 'Не удалось проверить папку выгрузки. Выберите другую папку.'
    case 'EXPORT_DIR_NOT_DIR': return 'Путь выгрузки не является папкой. Выберите другую папку.'
    case 'EXPORT_DIR_NOT_WRITABLE': return 'Нет доступа на запись в папку выгрузки. Выберите другую папку.'
    case 'NO_PROJECTS': return 'В избранном нет чатов с заполненным проектом.'
    case 'EXPORT_BUSY': return 'Выгрузка уже идёт. Дождитесь окончания или отмените её.'
    case 'PINS_EMPTY': return 'Не выбрано ни одного чата для повторной выгрузки.'
    case 'PINS_NOT_FOUND': return 'Выбранные чаты больше не входят в план выгрузки — обновите избранное или запустите полную выгрузку.'
    case 'EXPORT_CANCELLED': return 'Выгрузка отменена.'
    case 'EXPORT_TIMEOUT': return 'Выгрузка не уложилась в 10 минут и была остановлена.'
    case 'BRIDGE_MISSING': return 'В этой сборке нет моста выгрузки. Нужна полная сборка ChatHub.'
    case 'EXPORT_FAILED': return 'Мост завершился с ошибкой. Подробности — в журнале приложения.'
    default: return 'Повторите выгрузку. Если ошибка повторится, проверьте папку и коннекторы.'
  }
}

// Человеческая причина по коду чата. Общая для подробного отчёта и вердикта:
// один и тот же код не должен объясняться в двух местах по-разному.
// SWITCH_TIMEOUT несёт detail от моста: «ожидался … открыт …» отвечает на
// вопрос, почему чат не переключился.
function mcpChatReasonText(chat) {
  const code = chat && chat.code ? String(chat.code) : ''
  if (code === 'SWITCH_TIMEOUT') {
    const detail = chat && chat.detail && typeof chat.detail === 'object' ? chat.detail : null
    const expected = detail && detail.expected ? String(detail.expected) : ''
    const actual = detail && detail.actual ? String(detail.actual) : ''
    if (expected && actual) return 'ожидался «' + expected + '», открыт «' + actual + '»'
    return 'чат не открылся за отведённое время'
  }
  if (code === 'CHAT_NOT_FOUND') return 'не найден среди избранных чатов'
  if (code === 'TG_VIEW_NOT_READY') return 'вкладка Telegram не загрузилась — откройте её и повторите выгрузку'
  if (code === 'TG_ACTIVE_VIEW_BLOCKED') return 'чат открыт на экране — выгрузка не прокручивает открытое представление; переключитесь на другой чат и повторите'
  if (code === 'TG_VIEW_MISSING') return 'нет вкладки Telegram — добавьте сервис в настройках'
  if (code === 'TG_VIEW_FROZEN') return 'вкладка Telegram не отвечает — перезагрузите её и повторите выгрузку'
  if (code === 'TG_CLICK_UNSUPPORTED') return 'эта сборка ChatHub не умеет нажимать строку Telegram — нужна полная сборка'
  if (code === 'TG_CLICK_FAILED') return 'не удалось нажать строку Telegram — откройте вкладку и повторите'
  if (code === 'ROW_NOT_VISIBLE') return 'строка чата есть, но не отрисована — прокрутите список Telegram'
  if (code === 'MULTIPLE_CHATS') return 'несколько избранных чатов с таким названием'
  if (code === 'TOKEN_MISSING') return 'нет токена Яндекса в Windows SecretStore'
  if (code === 'no_messages') return 'нет сообщений за период'
  // Пропущенный чат без причины читается как «нечего выгружать». Причина из
  // отчёта источника (коды уже отфильтрованы мостом) называет, почему истории
  // нет: MAX_WINDOW_UNAVAILABLE, MAX_CHAT_TIMEOUT и т.п.
  if (code === 'HISTORY_UNCONFIRMED') {
    const reasons = Array.isArray(chat && chat.reasons)
      ? chat.reasons.filter(item => typeof item === 'string' && /^[A-Z0-9_]{2,64}$/.test(item))
      : []
    return 'полнота истории не подтверждена' + (reasons.length ? ': ' + reasons.join(', ') : '')
  }
  if (code === 'bad_project') return 'не задан проект'
  if (code === 'adapter_missing') return 'нет адаптера сервиса'
  return ''
}
  const api = {
    mcpProblemSeverity,
    mcpReportProblemChats,
    mcpChatIsOk,
    mcpReportExtraErrors,
    mcpCodeTally,
    mcpReportLimitValue,
    mcpReportDepthDays,
    mcpIsDepthCode,
    mcpChatIsDepthWindow,
    mcpChatHasDepthUndated,
    mcpReportMessages,
    mcpIsProofCode,
    mcpReportProofNote,
    mcpReportFileCheck,
    mcpMergeFileOutcomes,
    mcpReportVerdict,
    mcpFormatDuration,
    mcpErrorExplanation,
    mcpChatReasonText
  }
  if (typeof module === 'object' && module.exports) module.exports = api
  else {
    Object.assign(root, api)
    root.ChatHubReportVerdict = api
  }
})(typeof globalThis !== 'undefined' ? globalThis : this)
