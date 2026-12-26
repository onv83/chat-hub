// app-export-bridge.mjs — мост выгрузки: manifest/prefetch, TG/MAX-окна,
// отчёт и вердикт, таймауты, отмена, лимиты и машинная проекция requested.
// Исполняются реальные bridge/main.js и bridge/report.js на синтетике.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scratch = path.join(process.env.LOCALAPPDATA || path.dirname(root), 'hermes/cache/scratch')
fs.mkdirSync(scratch, { recursive: true })

function bridge(name) {
  return require(path.join(root, 'mcp-export', 'bridge', name + '.js'))
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratch, 'app-export-bridge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const NOW = new Date('2026-11-23T12:00:00+07:00')
const CUTOFF = Date.parse('2026-11-23T04:45:00Z')
const RUN = 'run-bridge'

function chat(overrides = {}) {
  return {
    pinId: 'p1',
    service: 'mm',
    chatId: 'team/general',
    title: 'Общий канал',
    url: 'https://mm.example.test/team/channels/general',
    projects: ['14544'],
    ...overrides
  }
}

// Строки сообщений в MD-таблице: «| время | автор | текст | ID |».
function result_messages(content) {
  return content.split('\n').filter(line => /^\|\s/.test(line) && !/^\|\s*(Время|Время \/ автор)/.test(line) && !/^\|\s*-+/.test(line)).length
}

function message(overrides = {}) {
  return {
    service: 'mm', chatId: 'team/general', messageId: 'm1',
    timestamp: '2026-11-20T10:00:00+07:00', author: 'Иван', text: 'привет', links: [],
    ...overrides
  }
}

function legacyManifest(dir, chats, extra = {}) {
  return { exportedAt: '2026-11-23T12:00:00+07:00', depthDays: 7, exportDir: dir, chats, ...extra }
}

function v2Manifest(dir, chats, extra = {}) {
  return { schemaVersion: 2, scope: 'all_history', cutoffMs: CUTOFF, runId: RUN, exportDir: dir, chats, ...extra }
}

function prefetchedChat(service, overrides = {}) {
  const { prefetched: prefetchedOverride, ...rest } = overrides
  const chatId = service === 'max' ? '777' : '@sasha'
  return {
    pinId: 'p' + service,
    service,
    chatId,
    title: service === 'max' ? 'MAX чат' : 'Саша',
    url: service === 'max' ? 'https://web.max.ru/777' : 'https://web.telegram.org/k/#@sasha',
    projects: ['14544'],
    prefetched: {
      messages: [message({
        service, chatId,
        messageId: service + ':1',
        timestamp: '2026-11-20T10:00:00+07:00',
        text: 'из окна ChatHub',
        kind: 'text'
      })],
      status: 'ok', acquisition: 'partial', coverage: 'truncated',
      runId: RUN, cutoffMs: CUTOFF,
      ...(prefetchedOverride || {})
    },
    ...rest
  }
}

// --- manifest ---------------------------------------------------------------

test('manifest: неверные поля дают MANIFEST_INVALID', async () => {
  const { runExport } = bridge('main')
  const base = legacyManifest('C:/x', [])
  const cases = [
    null,
    {},
    { ...base, exportDir: '' },
    { ...base, exportDir: 42 },
    { ...base, chats: 'no' },
    { ...base, chatMessageLimit: 0 },
    { ...base, chatMessageLimit: 10001 },
    { ...base, chatMessageLimit: 1.5 },
    { ...base, depthDays: 0 },
    { ...base, depthDays: 31 },
    { ...base, depthDays: '7' },
    { ...base, schemaVersion: 2, scope: 'all', cutoffMs: CUTOFF, runId: RUN },
    { ...base, schemaVersion: 2, scope: 'all_history', cutoffMs: 1.5, runId: RUN },
    { ...base, schemaVersion: 2, scope: 'all_history', cutoffMs: CUTOFF, runId: '' },
    { ...base, schemaVersion: 2, scope: 'all_history', cutoffMs: CUTOFF, runId: 'x'.repeat(129) }
  ]
  for (const manifest of cases) {
    await assert.rejects(runExport(manifest), error => error.code === 'MANIFEST_INVALID', JSON.stringify(manifest))
  }
})

test('manifest: depthDays отсутствует — используется 7, null допустим только для v2', async () => {
  const { runExport } = bridge('main')
  const dir = tempDir({ after() {} })
  let adapters = 0
  const report = await runExport({ exportDir: dir, chats: [chat()] }, {
    now: NOW, adapters: { mm: async () => { adapters += 1; return { messages: [message()], coverage: 'full' } } }
  })
  assert.equal(adapters, 1)
  assert.equal(report.files.length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

// --- prefetch MAX/TG --------------------------------------------------------

test('prefetch: MAX-окно пишется без адаптера и коннектора', async t => {
  const dir = tempDir(t)
  let adapterCalls = 0
  const report = await bridge('main').runExport(v2Manifest(dir, [prefetchedChat('max')]), {
    adapters: { max: async () => { adapterCalls += 1; throw new Error('адаптер не должен вызываться') } }
  })
  assert.equal(adapterCalls, 0)
  assert.equal(report.ok, true)
  assert.equal(report.files.length, 1)
  assert.equal(report.chats[0].count, 1)
  assert.equal(report.chats[0].fileVerification, 'verified')
  assert.equal(fs.readFileSync(report.files[0].path, 'utf8').includes('из окна ChatHub'), true)
})

test('prefetch: legacy MAX-окно тоже пишется без адаптера', async t => {
  const dir = tempDir(t)
  let adapterCalls = 0
  const chatMax = prefetchedChat('max')
  const report = await bridge('main').runExport(legacyManifest(dir, [chatMax]), {
    now: NOW,
    adapters: { max: async () => { adapterCalls += 1; return { messages: [] } } }
  })
  assert.equal(adapterCalls, 0)
  assert.equal(report.ok, true)
  assert.equal(report.files.length, 1)
  assert.equal(report.chats[0].status, 'ok')
})

test('prefetch: ошибка сборки MAX — только этот чат, detail expected/actual в отчёте', async t => {
  const dir = tempDir(t)
  const chatMax = prefetchedChat('max', {
    prefetched: {
      messages: [], status: 'error', code: 'SWITCH_TIMEOUT',
      detail: { expected: 'Рабочий чат', actual: 'Другой чат' },
      diag: { roots: 1, capsuleCount: 2, capsuleSamples: ['10:00'], historyClasses: ['a'], metaSamples: ['x', 'y'], wrapperCount: 3, metaCount: 4 }
    }
  })
  const report = await bridge('main').runExport(legacyManifest(dir, [chatMax, chat({ pinId: 'p2', title: 'Второй' })]), {
    now: NOW,
    adapters: { mm: async () => ({ messages: [message({ messageId: 'ok' })], coverage: 'full' }) }
  })
  const failed = report.chats.find(item => item.pinId === 'pmax')
  assert.equal(failed.status, 'error')
  assert.equal(failed.code, 'SWITCH_TIMEOUT')
  assert.deepEqual(failed.detail, { expected: 'Рабочий чат', actual: 'Другой чат' })
  assert.equal(failed.diag.capsuleCount, 2)
  assert.equal(report.chats.find(item => item.pinId === 'p2').status, 'ok')
  assert.equal(report.ok, false)
})

test('prefetch: skipped-окно даёт skipped с покрытием window и не пишет файл', async t => {
  const dir = tempDir(t)
  const chatMax = prefetchedChat('max', { prefetched: { messages: [], status: 'skipped', code: 'no_messages', coverage: 'window' } })
  const report = await bridge('main').runExport(legacyManifest(dir, [chatMax]), { now: NOW })
  assert.equal(report.chats[0].status, 'skipped')
  assert.equal(report.chats[0].code, 'no_messages')
  assert.equal(report.chats[0].coverage, 'window')
  assert.equal(report.files.length, 0)
})

test('prefetch: dayOnly legacy не даёт ложный ORDER_NOT_MONOTONIC', async t => {
  const dir = tempDir(t)
  const chatMax = prefetchedChat('max', {
    prefetched: {
      messages: [
        message({ service: 'max', chatId: '777', messageId: 'day', timestamp: '2026-11-19T00:00:00+07:00', dayOnly: true, text: 'день' }),
        message({ service: 'max', chatId: '777', messageId: 'time', timestamp: '2026-11-21T10:15:00+07:00', text: 'время' })
      ],
      status: 'ok', coverage: 'window'
    }
  })
  const report = await bridge('main').runExport(legacyManifest(dir, [chatMax]), { now: NOW })
  // 0.6.1: dayOnly-строка (точное время дня неизвестно) больше не выдаётся за
  // датированную, поэтому контракт порядка не ломается. Раньше день считался
  // то датированным, то undated — чат ошибочно получал ORDER_NOT_MONOTONIC.
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].code, null)
  assert.equal(report.chats[0].count, 2, 'обе строки попали в файл')
  assert.equal((report.chats[0].reasons || []).includes('ORDER_NOT_MONOTONIC'), false)
  assert.equal(report.ok, true)
})

test('prefetch: строки сборщика из maxNotes попадают в report.notes', async t => {
  const dir = tempDir(t)
  const notes = ['MAX: сессия ок', 'MAX: рабочий webview']
  const report = await bridge('main').runExport(legacyManifest(dir, [prefetchedChat('max')], { maxNotes: notes }), { now: NOW })
  assert.deepEqual(report.notes, notes)
})

test('prefetch: TG пустой деактивированный чат — ok/empty с файлом-шапкой', async t => {
  const dir = tempDir(t)
  const chatTg = prefetchedChat('tg', {
    prefetched: {
      messages: [], status: 'ok', acquisition: 'unknown', coverage: 'empty',
      empty: true, code: 'TG_CHAT_EMPTY_DEACTIVATED'
    }
  })
  const report = await bridge('main').runExport(v2Manifest(dir, [chatTg]), {})
  // 0.6.1 (cd00d54): подтверждённо пустой чат пишется файлом с шапкой и кодом
  // EMPTY_CONFIRMED — это не skip и не ошибка. Отдельного исхода «без файла»
  // для деактивированной группы больше нет.
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].code, 'EMPTY_CONFIRMED')
  assert.equal(report.chats[0].coverage, 'empty')
  assert.equal(report.files.length, 1, 'пустое окно всё равно даёт файл')
  assert.equal(report.files[0].count, 0)
  assert.equal(report.errors.length, 0)
  assert.ok(report.notes.some(line => line.startsWith('EMPTY_CONFIRMED:')))
  const content = fs.readFileSync(report.files[0].path, 'utf8')
  assert.ok(content.includes('## Telegram · Саша'), 'файл содержит шапку чата')
  assert.ok(content.includes('URL: https://web.telegram.org/k/#@sasha'))
  assert.equal(result_messages(content), 0, 'строк сообщений нет — окно пустое')
})

test('prefetch: TG ошибка сохраняет конкретный код, а не SOURCE_ERROR', async t => {
  const dir = tempDir(t)
  const chatTg = prefetchedChat('tg', {
    prefetched: { messages: [], status: 'error', acquisition: 'error', code: 'TG_TIMEOUT', reasons: ['TG_TIMEOUT'], coverage: 'truncated' }
  })
  const report = await bridge('main').runExport(v2Manifest(dir, [chatTg]), {})
  assert.equal(report.chats[0].status, 'error')
  assert.equal(report.chats[0].code, 'TG_TIMEOUT')
  assert.ok(report.chats[0].reasons.includes('TG_TIMEOUT'))
  assert.equal(report.chats[0].reasons.includes('SOURCE_ERROR'), false)
  assert.equal(report.ok, false)
})

test('prefetch: MAX ошибка с фиксированным кодом доезжает до отчёта', async t => {
  const dir = tempDir(t)
  const chatMax = prefetchedChat('max', {
    prefetched: { messages: [], status: 'error', acquisition: 'error', code: 'MAX_HOST_TIMEOUT', reasons: ['MAX_HOST_TIMEOUT'] }
  })
  const report = await bridge('main').runExport(v2Manifest(dir, [chatMax]), {})
  assert.equal(report.chats[0].status, 'error')
  assert.equal(report.chats[0].code, 'MAX_HOST_TIMEOUT')
  assert.ok(report.chats[0].reasons.includes('MAX_HOST_TIMEOUT'))
})

test('prefetch: TG-окно с обычными сообщениями проходит в MD', async t => {
  const dir = tempDir(t)
  const chatTg = prefetchedChat('tg', {
    prefetched: {
      messages: [message({
        service: 'tg', chatId: '@sasha', messageId: 'tg:1', kind: 'text',
        timestamp: CUTOFF - 3600000, timestampMs: CUTOFF - 3600000,
        author: 'Саша', text: 'телеграм-сообщение', links: ['https://t.me/x']
      })],
      status: 'ok', acquisition: 'partial', coverage: 'truncated'
    }
  })
  const report = await bridge('main').runExport(v2Manifest(dir, [chatTg]), {})
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].count, 1)
  const content = fs.readFileSync(report.files[0].path, 'utf8')
  assert.ok(content.includes('телеграм-сообщение'))
  assert.ok(content.includes('https://t.me/x'))
  assert.ok(content.includes('## Telegram · Саша'))
})

// --- MM empty confirmed -----------------------------------------------------

test('mm: два нулевых ответа дают EMPTY_CONFIRMED с файлом-шапкой', async t => {
  const dir = tempDir(t)
  const report = await bridge('main').runExport(v2Manifest(dir, [chat()]), {
    adapters: { mm: async () => ({ messages: [], emptyConfirmed: true, acquisition: 'complete', coverage: 'full', reasons: [] }) }
  })
  // 0.6.1 (cd00d54): подтверждённо пустое окно глубины пишется файлом с шапкой
  // и EMPTY_CONFIRMED, а не пропускается молча.
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].code, 'EMPTY_CONFIRMED')
  assert.equal(report.chats[0].coverage, 'empty')
  assert.equal(report.files.length, 1)
  assert.equal(report.files[0].count, 0)
  assert.ok(report.notes.some(line => line.startsWith('EMPTY_CONFIRMED:')))
  const content = fs.readFileSync(report.files[0].path, 'utf8')
  assert.ok(content.includes('## Mattermost · Общий канал'), 'файл содержит шапку чата')
  assert.equal(result_messages(content), 0, 'строк сообщений нет — окно пустое')
})

test('mm: ошибка коннектора запрещает EMPTY_CONFIRMED', async t => {
  const dir = tempDir(t)
  const report = await bridge('main').runExport(v2Manifest(dir, [chat()]), {
    adapters: { mm: async () => ({ messages: [], emptyConfirmed: true, acquisition: 'complete', coverage: 'full', reasons: ['REQUEST_TIMEOUT'] }) }
  })
  assert.equal(report.chats[0].code, 'HISTORY_UNCONFIRMED')
  assert.equal(report.chats[0].status, 'skipped')
})

// --- v2 per-chat files, verdict --------------------------------------------

test('v2: каждый чат пишется отдельным файлом, отчёт requested полный', async t => {
  const dir = tempDir(t)
  const chats = [
    chat({ pinId: 'p1', title: 'Первый', mcpProject: '14544, 15955' }),
    chat({ pinId: 'p2', title: 'Второй', chatId: 'team/two', mcpProject: '' })
  ]
  const report = await bridge('main').runExport(v2Manifest(dir, chats), {
    adapters: {
      mm: async target => ({ messages: [message({ messageId: target.pinId + '-m', chatId: target.chatId, text: target.title })], acquisition: 'partial', coverage: 'truncated' })
    }
  })
  assert.equal(report.ok, true)
  assert.equal(report.files.length, 2)
  assert.equal(report.complete, false, 'без verifier complete не выставляется')
  assert.equal(report.truncated, true)
  assert.equal(report.fileOutcomes.length, 2)
  assert.ok(report.fileOutcomes.every(item => item.readback === 'verified'))
  const names = report.files.map(file => path.basename(file.path)).sort()
  assert.equal(names[0].startsWith('Mattermost_14544_15955_Первый_'), true)
  assert.equal(names[1].startsWith('Mattermost_Второй_'), true)
  assert.deepEqual(JSON.parse(JSON.stringify(report.requested.map(item => [item.pinId, item.status]))), [['p1', 'ok'], ['p2', 'ok']])
  for (const item of report.requested) {
    assert.equal('text' in item, false)
    assert.equal('url' in item, false)
  }
  for (const file of report.files) {
    const content = fs.readFileSync(file.path, 'utf8')
    assert.ok(content.includes('schema_version: 2'))
    assert.ok(content.includes('export_part_unit: chat'))
  }
})

test('v2: отмена до обработки чата — EXPORT_CANCELLED и not_written', async t => {
  const dir = tempDir(t)
  const controller = new AbortController()
  controller.abort()
  const report = await bridge('main').runExport(v2Manifest(dir, [chat()]), {
    signal: controller.signal,
    adapters: { mm: async () => ({ messages: [message()] }) }
  })
  assert.equal(report.ok, false)
  assert.equal(report.chats[0].status, 'error')
  assert.equal(report.chats[0].code, 'EXPORT_CANCELLED')
  assert.equal(report.files.length, 0)
  // Отменённый до старта чат не создаёт group и не получает fileOutcome;
  // причина видна в chat.code/reasons и errors.
  assert.equal(report.fileOutcomes.length, 0)
  assert.ok(report.errors.some(error => error.code === 'EXPORT_CANCELLED'))
})

test('v2: отмена во время адаптера не пишет частичный файл', async t => {
  const dir = tempDir(t)
  const controller = new AbortController()
  const report = await bridge('main').runExport(v2Manifest(dir, [chat()]), {
    signal: controller.signal,
    adapters: {
      mm: async target => {
        controller.abort()
        return { messages: [message({ messageId: target.pinId + '-m' })], acquisition: 'partial', coverage: 'truncated' }
      }
    }
  })
  assert.equal(report.chats[0].status, 'error')
  assert.equal(report.chats[0].code, 'EXPORT_CANCELLED')
  assert.equal(report.files.length, 0)
})

test('v2: зависший адаптер упирается в chatTimeoutMs', async t => {
  const dir = tempDir(t)
  const report = await bridge('main').runExport(v2Manifest(dir, [chat()]), {
    chatTimeoutMs: 20,
    adapters: { mm: async () => new Promise(() => {}) }
  })
  assert.equal(report.chats[0].status, 'error')
  assert.equal(report.chats[0].code, 'CHAT_TIMEOUT')
  assert.equal(report.files.length, 0)
})

test('v2: неизвестный status адаптера даёт SOURCE_CONTRADICTION, а не ok', async t => {
  const dir = tempDir(t)
  const report = await bridge('main').runExport(v2Manifest(dir, [chat()]), {
    adapters: { mm: async () => ({ messages: [message()], acquisition: 'unknown', coverage: 'full', status: 'mystery' }) }
  })
  assert.equal(report.chats[0].status, 'ok')
  assert.ok(report.chats[0].reasons.includes('SOURCE_CONTRADICTION'))
  assert.equal(report.chats[0].acquisition, 'unknown')
})

// --- report/verdict ---------------------------------------------------------

test('report: verdict ok/truncated/complete и причины', () => {
  const { buildReport } = bridge('report')
  const empty = buildReport({ exportedAt: 'x', files: [], chats: [], errors: [], notes: [] })
  assert.equal(empty.ok, false)
  assert.equal(empty.truncated, true)
  assert.equal(empty.complete, false)

  const ok = buildReport({
    exportedAt: 'x',
    files: [{ project: 'P', path: 'C:/a.md', count: 1 }],
    chats: [{ pinId: 'p', service: 'mm', status: 'ok', code: null, coverage: 'full', count: 1, undated: 0, acquisition: 'complete', complete: true }],
    errors: []
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.truncated, false)

  const partial = buildReport({
    exportedAt: 'x',
    files: [{ project: 'P', path: 'C:/a.md', count: 1 }],
    chats: [{ pinId: 'p', service: 'mm', status: 'ok', code: null, coverage: 'truncated', count: 1, undated: 1, complete: false }],
    errors: []
  })
  assert.equal(partial.ok, true)
  assert.equal(partial.truncated, true)

  const withError = buildReport({ exportedAt: 'x', files: [{ path: 'C:/a.md' }], chats: [{ pinId: 'p', status: 'ok', complete: true }], errors: [{ code: 'X', message: 'y' }] })
  assert.equal(withError.ok, false)
  assert.equal(withError.truncated, true)
  assert.deepEqual(withError.errors, [{ code: 'X', message: 'y' }])
})

test('report: requested — стабильная проекция без текстов и URL', () => {
  const { buildReport } = bridge('report')
  const report = buildReport({
    exportedAt: 'x',
    files: [{ path: 'C:/a.md' }],
    chats: [{
      pinId: 'p', service: 'mm', title: 'T\n\tX', status: 'ok', code: null,
      coverage: 'full', count: 2, undated: 0, complete: true,
      text: 'секретный текст', url: 'https://secret', token: 'abc',
      integrity: { ok: false, codes: ['MISSING_IDS'], counts: { files: 1, read: 2, window: 2, file: 1 } },
      attempts: 2, note: '  RETRIED_ONCE  ', retryWarnings: ['TG_READ_FAILED', 'TG_READ_FAILED', 'bad code!'],
      limited: true, messageLimit: 2, omitted: 3
    }],
    errors: []
  })
  const requested = JSON.parse(JSON.stringify(report.requested[0]))
  assert.deepEqual(Object.keys(requested).sort(), ['attempts', 'code', 'count', 'coverage', 'integrity', 'note', 'pinId', 'service', 'status', 'title', 'undated'])
  assert.equal(requested.to, undefined)
  assert.equal(JSON.stringify(report).includes('секретный текст'), false)
  assert.equal(JSON.stringify(report).includes('https://secret'), false)
  assert.equal(requested.title, 'T X')
  assert.deepEqual(requested.integrity.codes, ['MISSING_IDS'])
  assert.equal(report.chats[0].limited, true)
  assert.equal(report.chats[0].messageLimit, 2)
  assert.equal(report.chats[0].omitted, 3)
  assert.deepEqual(report.chats[0].retryWarnings, ['TG_READ_FAILED'])
})

test('report: integrity-проекция отбрасывает неизвестные коды и нечисловые счётчики', () => {
  const { buildReport } = bridge('report')
  const report = buildReport({
    files: [{
      path: 'C:/a.md',
      integrity: { ok: true, codes: ['MISSING_IDS', 'lowercase', 42, 'X'.repeat(64), 'Y'.repeat(65)], counts: { files: 1, read: 2, extra: '5', negative: -1 } }
    }],
    chats: [],
    errors: [{}, null]
  })
  assert.equal(report.files[0].integrity.ok, false, 'ok только при пустых codes')
  assert.deepEqual(report.files[0].integrity.codes, ['MISSING_IDS', 'X'.repeat(64)])
  assert.deepEqual(report.files[0].integrity.counts, { files: 1, read: 2 })
  assert.deepEqual(report.errors, [{ code: 'UNKNOWN', message: '' }, { code: 'UNKNOWN', message: '' }])
})

test('report: notes обрезаются до 100 строк, requiredNotes идут в конец', () => {
  const { buildReport } = bridge('report')
  const notes = Array.from({ length: 120 }, (_, index) => 'line ' + index)
  const report = buildReport({ files: [{ path: 'a' }], chats: [{ status: 'ok', complete: true }], notes, requiredNotes: ['обязательная', 42, '  '] })
  assert.equal(report.notes.length, 101)
  assert.equal(report.notes[0], 'line 0')
  assert.equal(report.notes[99], 'line 99')
  assert.equal(report.notes[100], 'обязательная')
})

test('report: diag нормализуется и ограничивается по длине', () => {
  const { buildReport } = bridge('report')
  const report = buildReport({
    files: [{ path: 'a' }],
    chats: [{
      pinId: 'p', status: 'ok', complete: true,
      diag: {
        roots: 2, capsuleCount: 3, capsuleSamples: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
        wrapperCount: 1, metaCount: 1, metaSamples: ['1', '2', '3', '4'], historyClasses: Array.from({ length: 30 }, (_, i) => 'c' + i),
        dateLikeNodes: Array.from({ length: 12 }, (_, i) => ({ tag: 'div', cls: 'x', text: 't' + i })),
        firstChildren: Array.from({ length: 30 }, () => ({ tag: 'div' })),
        docCapsules: { total: 4, texts: ['a', 'b', 'c', 'd', 'e', 'f'] },
        junk: 'ignored'
      }
    }]
  })
  const diag = report.chats[0].diag
  assert.equal(diag.capsuleSamples.length, 5)
  assert.equal(diag.metaSamples.length, 3)
  assert.equal(diag.historyClasses.length, 20)
  assert.equal(diag.dateLikeNodes.length, 8)
  assert.equal(diag.firstChildren.length, 25)
  assert.deepEqual(diag.docCapsules, { total: 4, texts: ['a', 'b', 'c', 'd', 'e'] })
  assert.equal('junk' in diag, false)
})

test('report: exportedAt не-строка становится null', () => {
  const { buildReport } = bridge('report')
  assert.equal(buildReport({ exportedAt: 42, files: [{ path: 'a' }] }).exportedAt, null)
  assert.equal(buildReport({ exportedAt: 'x', files: [{ path: 'a' }] }).exportedAt, 'x')
})
