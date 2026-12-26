// E-05: матричные тесты чистых правил вердикта выгрузки.
// Каждый тест исполняет реальный renderer-core/report-verdict.js без DOM/сети.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const verdict = require('../renderer-core/report-verdict.js')
const {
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
} = verdict

const file = (path = 'C:/out/a.md', extra = {}) => ({ path, count: 1, readback: 'verified', ...extra })
const outcome = (path = 'C:/out/a.md', readback = 'verified') => ({ path, readback })
const okChat = (extra = {}) => ({
  pinId: 'p1', service: 'mm', title: 'Чат', status: 'ok', complete: true,
  count: 1, code: null, reasons: [], ...extra
})
const verifiedReport = (extra = {}) => ({
  ok: true,
  complete: true,
  truncated: false,
  files: [file()],
  fileOutcomes: [outcome()],
  chats: [okChat()],
  ...extra
})

test('mcpProblemSeverity: error/warning/info и неизвестные коды', () => {
  const cases = [
    [null, 'info'], [undefined, 'info'], ['', 'info'],
    ['TG_READ_FAILED', 'error'], ['YDX_TEXT_MISSING', 'error'],
    ['TG_NO_PROGRESS', 'warning'], ['TG_CHAT_DEADLINE', 'warning'],
    ['TG_ID_VERSION_CONFLICT', 'warning'], ['SOURCE_PARTIAL', 'warning'],
    ['MAX_HOST_FAILED', 'error'], ['CHAT_NOT_FOUND', 'error'],
    ['MAX_SOURCE_COMPLETENESS_UNPROVEN', 'info'], ['MAX_CANCELLED', 'info'],
    ['MAX_CHAT_TIMEOUT', 'warning'], ['MAX_NEW_UNKNOWN', 'warning'],
    ['SOMETHING_ELSE', 'info'], [42, 'info']
  ]
  for (const [code, expected] of cases) assert.equal(mcpProblemSeverity(code), expected, String(code))
})

test('mcpReportProblemChats: статусы, severity, поля и мусор', () => {
  assert.deepEqual(mcpReportProblemChats(null), [])
  const report = {
    chats: [
      null,
      { pinId: 1, service: 'tg', title: '  Ошибка  ', status: 'error', code: 'TG_READ_FAILED' },
      { pinId: 'p2', status: 'partial', code: 'CHAT_MESSAGE_LIMIT' },
      { pinId: 'p3', status: 'ok', code: 'MAX_SOURCE_COMPLETENESS_UNPROVEN' },
      { pinId: 'p4', status: 'partial', code: 'SOURCE_PARTIAL' }
    ]
  }
  assert.deepEqual(mcpReportProblemChats(report), [
    { pinId: '1', service: 'tg', title: 'Ошибка', code: 'TG_READ_FAILED', severity: 'error' },
    { pinId: 'p2', service: '', title: '', code: 'CHAT_MESSAGE_LIMIT', severity: 'warning' },
    { pinId: 'p4', service: '', title: '', code: 'SOURCE_PARTIAL', severity: 'warning' }
  ])
})

test('mcpChatIsOk и mcpReportExtraErrors: успех только status=ok без проблемы', () => {
  assert.equal(mcpChatIsOk(okChat()), true)
  assert.equal(mcpChatIsOk(okChat({ code: 'CHAT_MESSAGE_LIMIT' })), true)
  assert.equal(mcpChatIsOk(okChat({ code: 'DEPTH_UNDATED' })), true)
  assert.equal(mcpChatIsOk(okChat({ code: 'SOURCE_PARTIAL' })), false)
  assert.equal(mcpChatIsOk(okChat({ status: 'partial' })), false)
  assert.equal(mcpChatIsOk(null), false)
  const report = {
    chats: [{ status: 'error', code: 'A' }, { status: 'error', code: 'A' }],
    errors: [
      { code: 'A', message: 'уже показана' },
      { code: 'A', message: 'уже показана' },
      { code: 'A', message: 'третья: extra' },
      { code: '', message: 'запись файла' },
      { message: '' },
      null
    ]
  }
  assert.deepEqual(mcpReportExtraErrors(report), [
    { code: 'A', message: 'третья: extra' },
    { code: '', message: 'запись файла' }
  ])
  assert.deepEqual(mcpReportExtraErrors({}), [])
})

test('mcpCodeTally: пустые коды, повторы и пустой вход', () => {
  assert.equal(mcpCodeTally([]), '')
  assert.equal(mcpCodeTally([{ code: 'A' }, { code: 'A' }, {}, { code: '' }]), 'A × 2 · ошибка × 2')
})

test('mcpReportLimitValue: общий лимит, разные лимиты и report fallback', () => {
  assert.equal(mcpReportLimitValue(null), 0)
  assert.equal(mcpReportLimitValue({ messageLimit: 200 }), 200)
  assert.equal(mcpReportLimitValue({ messageLimit: -1 }), 0)
  assert.equal(mcpReportLimitValue({ chats: [{ limited: true, messageLimit: 50 }] }), 50)
  assert.equal(mcpReportLimitValue({ chats: [
    { limited: true, messageLimit: 50 }, { limited: true, messageLimit: 50 }
  ] }), 50)
  assert.equal(mcpReportLimitValue({ chats: [
    { limited: true, messageLimit: 50 }, { limited: true, messageLimit: 60 }
  ] }), 0)
  assert.equal(mcpReportLimitValue({ chats: [
    { limited: true, messageLimit: 0 }, { limited: false, messageLimit: 70 }
  ], messageLimit: 300 }), 300)
})

test('mcpReportDepthDays: файл важнее отчёта, затем depth.days/depthDays чата', () => {
  assert.equal(mcpReportDepthDays(null), 0)
  assert.equal(mcpReportDepthDays({ files: [{ depthDays: 7 }] }), 7)
  assert.equal(mcpReportDepthDays({ files: [{ depthDays: 7 }, { depthDays: 7 }] }), 7)
  assert.equal(mcpReportDepthDays({ files: [{ depthDays: 7 }, { depthDays: 14 }], depthDays: 3 }), 3)
  assert.equal(mcpReportDepthDays({ files: [{ depthDays: 0 }, { depthDays: 31 }], depthDays: 30 }), 30)
  assert.equal(mcpReportDepthDays({ depthDays: 31 }), 0)
  assert.equal(mcpReportDepthDays({ chats: [{ code: 'DEPTH_WINDOW', depth: { days: 5 } }] }), 5)
  assert.equal(mcpReportDepthDays({ chats: [{ reasons: ['DEPTH_WINDOW'], depthDays: 9 }] }), 9)
  assert.equal(mcpReportDepthDays({ chats: [
    { code: 'DEPTH_WINDOW', depth: { days: 5 } },
    { code: 'DEPTH_WINDOW', depth: { days: 7 } }
  ] }), 0)
  assert.equal(mcpReportDepthDays({ chats: [{ status: 'ok', depth: { days: 5 } }] }), 0)
})

test('mcpIsDepthCode / mcpChatIsDepthWindow / mcpChatHasDepthUndated', () => {
  assert.equal(mcpIsDepthCode('DEPTH_WINDOW'), true)
  assert.equal(mcpIsDepthCode('DEPTH_UNDATED'), true)
  assert.equal(mcpIsDepthCode('CHAT_MESSAGE_LIMIT'), false)
  assert.equal(mcpIsDepthCode(null), false)
  assert.equal(mcpChatIsDepthWindow(null), false)
  assert.equal(mcpChatIsDepthWindow({ depth: { clipped: true } }), true)
  assert.equal(mcpChatIsDepthWindow({ code: 'DEPTH_WINDOW' }), true)
  assert.equal(mcpChatIsDepthWindow({ reasons: ['DEPTH_WINDOW'] }), true)
  assert.equal(mcpChatIsDepthWindow({ reasons: ['OTHER'] }), false)
  assert.equal(mcpChatHasDepthUndated(null), false)
  assert.equal(mcpChatHasDepthUndated({ code: 'DEPTH_UNDATED' }), true)
  assert.equal(mcpChatHasDepthUndated({ reasons: ['DEPTH_UNDATED'] }), true)
  assert.equal(mcpChatHasDepthUndated({ reasons: ['DEPTH_WINDOW'] }), false)
})

test('mcpReportMessages: сумма чатов, fallback на файлы и нули', () => {
  assert.equal(mcpReportMessages(null), 0)
  assert.equal(mcpReportMessages({ chats: [{ count: 2 }, { count: 3 }] }), 5)
  assert.equal(mcpReportMessages({ chats: [{ count: 0 }], files: [{ count: 4 }, { count: 5 }] }), 9)
  assert.equal(mcpReportMessages({ chats: [{ count: 0 }], files: [{ count: 0 }] }), 0)
  assert.equal(mcpReportMessages({ chats: [{ count: '2' }], files: [{ count: '3' }] }), 0)
})

test('mcpIsProofCode: суффиксы, явные коды и исключения лимитов', () => {
  for (const code of ['EOF_UNPROVEN', 'SNAPSHOT_UNVERIFIED', 'HISTORY_UNCONFIRMED',
    'MAX_UNSUPPORTED_FIELDS', 'MAX_TIMESTAMP_UNCERTAIN', 'TRUSTED_PROVENANCE_MISSING']) {
    assert.equal(mcpIsProofCode(code), true, code)
  }
  for (const code of ['CHAT_MESSAGE_LIMIT', 'TG_MESSAGE_LIMIT', 'DEPTH_WINDOW', '', 'bad-code', null, 'X'.repeat(65)]) {
    assert.equal(mcpIsProofCode(code), false, String(code))
  }
})

test('mcpReportProofNote: code, reasons, warnings и dedupe tally', () => {
  assert.equal(mcpReportProofNote(null), '')
  const report = {
    chats: [
      { code: 'EOF_UNPROVEN', reasons: ['SNAPSHOT_UNVERIFIED', 'CHAT_MESSAGE_LIMIT'] },
      { code: null, reasons: ['TRUSTED_PROVENANCE_MISSING', 'мусор'] },
      null
    ],
    warnings: [{ code: 'EOF_UNPROVEN' }, { code: 'OTHER' }, null]
  }
  assert.equal(mcpReportProofNote(report),
    'Пометки (не ошибки): EOF_UNPROVEN × 2 · SNAPSHOT_UNVERIFIED × 1 · TRUSTED_PROVENANCE_MISSING × 1')
})

test('mcpReportFileCheck: verified, failed, missing и полное доказательство', () => {
  assert.deepEqual(mcpReportFileCheck(null), { total: 0, outcomes: 0, verified: 0, failed: 0, missing: 0, complete: false })
  assert.deepEqual(mcpReportFileCheck({
    files: [file('a'), file('b'), file('c')],
    fileOutcomes: [outcome('a'), outcome('b', 'failed'), { readback: 'verified' }]
  }), { total: 3, outcomes: 3, verified: 1, failed: 1, missing: 1, complete: false })
  assert.deepEqual(mcpReportFileCheck({
    files: [file('a')], fileOutcomes: [outcome('a'), outcome('b')]
  }), { total: 1, outcomes: 2, verified: 1, failed: 0, missing: 0, complete: false })
  assert.deepEqual(mcpReportFileCheck({
    files: [file('a'), file('b')], fileOutcomes: [outcome('a'), outcome('b')]
  }), { total: 2, outcomes: 2, verified: 2, failed: 0, missing: 0, complete: true })
})

test('mcpMergeFileOutcomes: замена по пути, порядок и pathless/не-массивы', () => {
  assert.deepEqual(mcpMergeFileOutcomes(null, undefined), [])
  const a = { path: 'a', readback: 'failed' }
  const b = { path: 'b', readback: 'verified' }
  const a2 = { path: 'a', readback: 'verified' }
  const pathless = { readback: 'failed' }
  assert.deepEqual(mcpMergeFileOutcomes([a, b], [a2]), [a2, b])
  assert.deepEqual(mcpMergeFileOutcomes([pathless], [pathless]), [pathless, pathless])
})

test('mcpFormatDuration: clock, секунды, минуты, границы', () => {
  assert.equal(mcpFormatDuration(0, 'clock'), '00:00')
  assert.equal(mcpFormatDuration(61999, 'clock'), '01:01')
  assert.equal(mcpFormatDuration(125000, 'clock'), '02:05')
  assert.equal(mcpFormatDuration(0), '0 с')
  assert.equal(mcpFormatDuration(-1), '0 с')
  assert.equal(mcpFormatDuration(NaN), '0 с')
  assert.equal(mcpFormatDuration(999), '1 с')
  assert.equal(mcpFormatDuration(59499), '59 с')
  assert.equal(mcpFormatDuration(60000), '1 мин 00 с')
  assert.equal(mcpFormatDuration(61000), '1 мин 01 с')
})

test('mcpErrorExplanation: все известные коды и default', () => {
  const expected = {
    EXPORT_DIR_MISSING: 'Сначала выберите папку выгрузки.',
    EXPORT_DIR_FORBIDDEN: 'Эта папка внутри профиля ChatHub или путь не абсолютный. Выберите другую папку.',
    EXPORT_DIR_NOT_CANONICAL: 'Путь папки изменился: он ведёт через ссылку. Выберите папку заново.',
    EXPORT_DIR_UNVERIFIED: 'Не удалось проверить папку выгрузки. Выберите другую папку.',
    EXPORT_DIR_NOT_DIR: 'Путь выгрузки не является папкой. Выберите другую папку.',
    EXPORT_DIR_NOT_WRITABLE: 'Нет доступа на запись в папку выгрузки. Выберите другую папку.',
    NO_PROJECTS: 'В избранном нет чатов с заполненным проектом.',
    EXPORT_BUSY: 'Выгрузка уже идёт. Дождитесь окончания или отмените её.',
    PINS_EMPTY: 'Не выбрано ни одного чата для повторной выгрузки.',
    PINS_NOT_FOUND: 'Выбранные чаты больше не входят в план выгрузки — обновите избранное или запустите полную выгрузку.',
    EXPORT_CANCELLED: 'Выгрузка отменена.',
    EXPORT_TIMEOUT: 'Выгрузка не уложилась в 10 минут и была остановлена.',
    BRIDGE_MISSING: 'В этой сборке нет моста выгрузки. Нужна полная сборка ChatHub.',
    EXPORT_FAILED: 'Мост завершился с ошибкой. Подробности — в журнале приложения.'
  }
  for (const [code, text] of Object.entries(expected)) assert.equal(mcpErrorExplanation(code), text, code)
  assert.equal(mcpErrorExplanation('UNKNOWN'), 'Повторите выгрузку. Если ошибка повторится, проверьте папку и коннекторы.')
  assert.equal(mcpErrorExplanation(null), 'Повторите выгрузку. Если ошибка повторится, проверьте папку и коннекторы.')
})

test('mcpChatReasonText: чатовые причины, SWITCH_TIMEOUT detail, HISTORY_UNCONFIRMED', () => {
  const cases = {
    CHAT_NOT_FOUND: 'не найден среди избранных чатов',
    TG_VIEW_NOT_READY: 'вкладка Telegram не загрузилась — откройте её и повторите выгрузку',
    TG_ACTIVE_VIEW_BLOCKED: 'чат открыт на экране — выгрузка не прокручивает открытое представление; переключитесь на другой чат и повторите',
    TG_VIEW_MISSING: 'нет вкладки Telegram — добавьте сервис в настройках',
    TG_VIEW_FROZEN: 'вкладка Telegram не отвечает — перезагрузите её и повторите выгрузку',
    TG_CLICK_UNSUPPORTED: 'эта сборка ChatHub не умеет нажимать строку Telegram — нужна полная сборка',
    TG_CLICK_FAILED: 'не удалось нажать строку Telegram — откройте вкладку и повторите',
    ROW_NOT_VISIBLE: 'строка чата есть, но не отрисована — прокрутите список Telegram',
    MULTIPLE_CHATS: 'несколько избранных чатов с таким названием',
    TOKEN_MISSING: 'нет токена Яндекса в Windows SecretStore',
    no_messages: 'нет сообщений за период',
    bad_project: 'не задан проект',
    adapter_missing: 'нет адаптера сервиса'
  }
  for (const [code, text] of Object.entries(cases)) assert.equal(mcpChatReasonText({ code }), text, code)
  assert.equal(mcpChatReasonText({ code: 'SWITCH_TIMEOUT', detail: { expected: 'A', actual: 'B' } }), 'ожидался «A», открыт «B»')
  assert.equal(mcpChatReasonText({ code: 'SWITCH_TIMEOUT', detail: { expected: 'A' } }), 'чат не открылся за отведённое время')
  assert.equal(mcpChatReasonText({ code: 'SWITCH_TIMEOUT', detail: 'A' }), 'чат не открылся за отведённое время')
  assert.equal(mcpChatReasonText({ code: 'HISTORY_UNCONFIRMED', reasons: ['MAX_CHAT_TIMEOUT', 'SOURCE_PARTIAL', 'bad', 42] }),
    'полнота истории не подтверждена: MAX_CHAT_TIMEOUT, SOURCE_PARTIAL')
  assert.equal(mcpChatReasonText({ code: 'HISTORY_UNCONFIRMED', reasons: 'нет' }), 'полнота истории не подтверждена')
  assert.equal(mcpChatReasonText({ code: 'UNKNOWN' }), '')
  assert.equal(mcpChatReasonText(null), '')
})

test('mcpReportVerdict: нет отчёта и отмена до данных', () => {
  assert.deepEqual(mcpReportVerdict(null), {
    state: 'nodata', label: 'нет данных', level: 'error',
    text: 'Отчёт не получен.', detail: 'Отчёт не получен.', note: '',
    diagnostics: 'Диагностика вердикта: нет данных отчёта.'
  })
  const cancelled = mcpReportVerdict({ ok: false, cancelled: true, message: 'стоп' })
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.text, 'Выгрузка отменена до записи файлов')
  assert.equal(cancelled.note, '')
  const byCode = mcpReportVerdict({ ok: false, code: 'EXPORT_CANCELLED' })
  assert.equal(byCode.state, 'cancelled')
})

test('mcpReportVerdict: фатальный отчёт без файлов и чатов', () => {
  const byMessage = mcpReportVerdict({ ok: false, message: '  диск недоступен  ', durationMs: 1500 })
  assert.equal(byMessage.state, 'error')
  assert.equal(byMessage.text, 'Выгрузка не выполнена: диск недоступен · заняло 2 с')
  assert.equal(byMessage.detail, 'Выгрузка не выполнена: диск недоступен')
  const byCode = mcpReportVerdict({ ok: false, code: 'EXPORT_DIR_MISSING' })
  assert.equal(byCode.text, 'Выгрузка не выполнена: EXPORT_DIR_MISSING')
  assert.equal(byCode.detail, 'Выгрузка не выполнена: EXPORT_DIR_MISSING — Сначала выберите папку выгрузки.')
  const empty = mcpReportVerdict({ ok: false })
  assert.equal(empty.text, 'Выгрузка не выполнена: нет данных отчёта.')
})

test('mcpReportVerdict: отмена с сохранёнными файлами не красная', () => {
  const none = mcpReportVerdict({ ok: false, cancelled: true, files: [], chats: [] })
  assert.equal(none.text, 'Выгрузка отменена до записи файлов')
  const saved = mcpReportVerdict({
    ok: false, cancelled: true, durationMs: 60000,
    files: [file('a'), file('b', { count: 2 })],
    fileOutcomes: [outcome('a')],
    chats: [okChat({ status: 'partial', complete: false })]
  })
  assert.equal(saved.state, 'cancelled')
  assert.equal(saved.level, 'warn')
  assert.equal(saved.text, 'Выгрузка отменена: 2 файлов, 1 сообщений; полнота истории не подтверждена · заняло 1 мин 00 с')
  assert.match(saved.detail, /файлов 2, сообщений 1; сохранённые файлы проверены: 1 из 2/)
})

test('mcpReportVerdict: ошибки чатов и ошибки вне чатов', () => {
  const severe = mcpReportVerdict({
    ok: true, complete: false,
    files: [file()], fileOutcomes: [outcome()],
    chats: [okChat({ status: 'error', code: 'TG_READ_FAILED', complete: false })],
    errors: [{ code: 'WRITE_FAILED', message: 'диск' }]
  })
  assert.equal(severe.state, 'error')
  assert.equal(severe.text, 'Выгрузка с ошибками/частичными: 2 из 1')
  assert.match(severe.detail, /Выгружено частично/)
  assert.equal(severe.note, 'Коды: TG_READ_FAILED × 1')
  const noFiles = mcpReportVerdict({
    ok: true, complete: false, files: [], chats: [], errors: [{ code: 'WRITE_FAILED' }]
  })
  assert.equal(noFiles.state, 'error')
  assert.equal(noFiles.detail, 'Выгрузка не выполнена: WRITE_FAILED')
  const noCodes = mcpReportVerdict({
    ok: true, complete: false, files: [],
    chats: [{ status: 'error', title: 'без кода' }]
  })
  assert.equal(noCodes.detail, 'Выгрузка не выполнена: нет данных отчёта.')
})

test('mcpReportVerdict: failed readback важнее отсутствия warnings', () => {
  const result = mcpReportVerdict({
    ok: true, complete: true, files: [file()], fileOutcomes: [outcome('C:/out/a.md', 'failed')],
    chats: [okChat()]
  })
  assert.equal(result.state, 'error')
  assert.equal(result.label, 'файлы не подтверждены')
  assert.equal(result.text, 'Выгрузка с ошибкой записи: 1 из 1 файлов не подтверждены')
  assert.equal(result.detail, 'Выгрузка с ошибкой записи: файлов 1, подтверждено 0.')
})

test('mcpReportVerdict: ноль файлов: skipped, пустой отчёт и unproven', () => {
  const skipped = mcpReportVerdict({
    ok: false, complete: false, files: [],
    chats: [{ pinId: 'p', status: 'skipped', code: 'HISTORY_UNCONFIRMED' }]
  })
  assert.equal(skipped.state, 'skipped')
  assert.equal(skipped.text, 'Ничего не выгружено: чаты пропущены (1)')
  const empty = mcpReportVerdict({ ok: true, complete: true, files: [], chats: [] })
  assert.equal(empty.state, 'skipped')
  assert.equal(empty.text, 'Ничего не выгружено: чатов в отчёте нет')
  const unproven = mcpReportVerdict({
    ok: true, complete: true, files: [], chats: [okChat()]
  })
  assert.equal(unproven.state, 'unproven')
  assert.equal(unproven.text, 'Выгружено 0 файлов: файлы не созданы')
})

test('mcpReportVerdict: файлы есть, но часть чатов пропущена', () => {
  const result = mcpReportVerdict({
    ok: true, complete: false,
    files: [file()], fileOutcomes: [outcome()],
    chats: [okChat(), okChat({ pinId: 'p2', status: 'skipped', code: 'HISTORY_UNCONFIRMED' })]
  })
  assert.equal(result.state, 'skipped')
  assert.match(result.text, /пропущено чатов 1/)
  assert.match(result.detail, /Выгружено частично/)
  assert.match(result.note, /Причина: .*пропущено чатов 1/)
})

test('mcpReportVerdict: warnings: жёлтый вердикт и только warning-коды в note', () => {
  const result = mcpReportVerdict({
    ok: true, complete: false,
    files: [file()], fileOutcomes: [outcome()],
    chats: [okChat({ status: 'partial', code: 'SOURCE_PARTIAL', complete: false })]
  })
  assert.equal(result.state, 'unproven')
  assert.equal(result.text, 'Выгружено с замечаниями: 1 файлов; 1 чатов частично')
  assert.equal(result.note, 'Коды: SOURCE_PARTIAL × 1')
})

test('mcpReportVerdict: глубина с лимитом и кодами причин', () => {
  const result = mcpReportVerdict({
    ok: true, complete: false, truncated: false, durationMs: 5000,
    depthDays: 7,
    files: [file('a', { depthDays: 7 }), file('b', { depthDays: 7, count: 2 })],
    fileOutcomes: [outcome('a'), outcome('b')],
    chats: [
      okChat({ complete: false, limited: true, messageLimit: 50, code: 'CHAT_MESSAGE_LIMIT', reasons: ['DEPTH_WINDOW', 'CHAT_MESSAGE_LIMIT'], depth: { clipped: true, days: 7 } }),
      okChat({ pinId: 'p2', complete: false, code: 'DEPTH_WINDOW', reasons: ['DEPTH_WINDOW'], depth: { clipped: true, days: 7 } })
    ]
  })
  assert.equal(result.state, 'depth')
  assert.equal(result.label, 'ограничено глубиной')
  assert.equal(result.level, 'ok')
  assert.match(result.text, /^Выгружено за 7 дн\.: 2 файлов, 2 сообщений/)
  assert.match(result.text, /лимит 50 сообщений на чат/)
  assert.match(result.note, /DEPTH_WINDOW: Глубина 7 дн\./)
  const noDays = mcpReportVerdict({
    ok: true, complete: false,
    files: [file()], fileOutcomes: [outcome()],
    chats: [okChat({ complete: false, reasons: ['DEPTH_WINDOW'] })]
  })
  assert.equal(noDays.state, 'depth')
  assert.match(noDays.text, /с ограничением глубины/)
})

test('mcpReportVerdict: verified и proof-пометка не меняет цвет', () => {
  const result = mcpReportVerdict(verifiedReport({
    durationMs: 2000,
    chats: [okChat({ reasons: ['EOF_UNPROVEN'] })]
  }))
  assert.equal(result.state, 'verified')
  assert.equal(result.label, 'файлы записаны и проверены')
  assert.equal(result.text, 'Выгружено полностью: 1 файлов, 1 сообщений — файлы записаны и проверены · заняло 2 с')
  assert.equal(result.note, 'Пометки (не ошибки): EOF_UNPROVEN × 1')
})

test('mcpReportVerdict: лимит пользователя: зелёный, но не «полностью»', () => {
  const result = mcpReportVerdict({
    ok: true, complete: false,
    files: [file()], fileOutcomes: [outcome()],
    chats: [okChat({ complete: false, limited: true, messageLimit: 200, code: 'CHAT_MESSAGE_LIMIT' })]
  })
  assert.equal(result.state, 'limit')
  assert.equal(result.level, 'ok')
  assert.match(result.text, /до лимита 200 сообщений на чат/)
  assert.equal(result.text.includes('Выгружено полностью'), false)
  assert.match(result.note, /Лимит 200 сообщений на чат задан пользователем/)
  const noValue = mcpReportVerdict({
    ok: true, complete: false,
    files: [file()], fileOutcomes: [outcome()],
    chats: [okChat({ complete: false, code: 'TG_MESSAGE_LIMIT' })]
  })
  assert.equal(noValue.state, 'limit')
  assert.match(noValue.text, /до лимита пользователя/)
})

test('mcpReportVerdict: конечный fallback: полнота не подтверждена', () => {
  const result = mcpReportVerdict({
    ok: false, complete: false, truncated: true,
    files: [file()], fileOutcomes: [outcome()],
    chats: [okChat({ complete: false, code: 'MAX_CHAT_TIMEOUT', status: 'partial' })]
  })
  // MAX_CHAT_TIMEOUT: warning, поэтому срабатывает отдельная warning-ветка.
  assert.equal(result.state, 'unproven')
  assert.match(result.detail, /полнота истории не подтверждена/)
  const fallback = mcpReportVerdict({
    ok: true, complete: false,
    files: [file()], fileOutcomes: [outcome()],
    chats: [okChat({ complete: false, code: 'SOMETHING_ELSE' })]
  })
  assert.equal(fallback.state, 'unproven')
  assert.match(fallback.text, /Выгружено с замечаниями/)
  assert.match(fallback.note, /Причина: complete не подтверждён/)
  assert.match(fallback.note, /чатов с неподтверждённой полнотой 1/)
})
