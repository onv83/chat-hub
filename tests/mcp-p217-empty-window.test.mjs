// P2-17: доказанно пустое окно глубины — это не пропуск. Источник, дочитанный
// до границы окна/EOF, пишет пустой файл с шапкой и диапазоном; реальный обрыв
// остаётся честным HISTORY_UNCONFIRMED. Глубина карточки берётся из depth_days
// фактического файла, а не из настроек.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scratchRoot = process.env.TMPDIR || os.tmpdir()
const bridgeMain = require(path.join(root, 'mcp-export', 'bridge', 'main.js'))
const mmAdapter = require(path.join(root, 'mcp-export', 'adapters', 'mm.js'))
const verdict = require(path.join(root, 'renderer-core', 'report-verdict.js'))

const CUTOFF_MS = Date.parse('2026-11-23T12:00:00+07:00')
const DAY_MS = 24 * 60 * 60 * 1000
const CHAT_ID = 'team/empty'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'p217-empty-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function chat(overrides = {}) {
  return {
    pinId: 'p217',
    service: 'mm',
    chatId: CHAT_ID,
    title: 'Пустое окно',
    url: 'https://mm.example.test/team/channels/empty',
    projects: ['14544'],
    ...overrides
  }
}

function manifestFor(dir, entry, options = {}) {
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: options.runId || 'p217-run',
    exportedAt: '2026-11-23T12:00:00+07:00',
    exportDir: dir,
    depthDays: options.depthDays === undefined ? 30 : options.depthDays,
    chatMessageLimit: options.chatMessageLimit === undefined ? 500 : options.chatMessageLimit,
    chats: [entry]
  }
}

function messageFor(service, id, ms, text, chatId = CHAT_ID) {
  return {
    service,
    chatId,
    messageId: id,
    timestamp: new Date(ms).toISOString(),
    kind: 'text',
    author: 'Иван',
    text,
    links: []
  }
}

// Доверенный verifier: единственный способ доказать EOF/snapshot в v2.
function completeVerifier(result, binding) {
  return {
    service: binding.service,
    chatKey: binding.chatKey,
    pinId: binding.pinId,
    runId: binding.runId,
    cutoffMs: binding.cutoffMs,
    contentSha256: binding.contentSha256,
    snapshotId: 'p217-snapshot',
    eof: { proven: true, method: 'p217_eof', contractVersion: '1' },
    snapshot: { proven: true, method: 'p217_snapshot' },
    identity: { proven: true, method: 'p217_identity' },
    timestamps: { proven: true, method: 'p217_timestamps' },
    types: { proven: true, method: 'p217_types' },
    lossless: { proven: true, method: 'p217_lossless' },
    dimensions: { messages: 'complete', threads: 'complete', attachments: 'complete', unsupportedTypes: 'complete' }
  }
}

function assertEmptyFile(report) {
  assert.equal(report.files.length, 1, 'пустое окно записано файлом')
  const file = report.files[0]
  const text = fs.readFileSync(file.path, 'utf8')
  assert.match(text, /^project: /m, 'шапка файла на месте')
  assert.match(text, /^depth_days: 30$/m, 'глубина файла из запуска')
  assert.doesNotMatch(text, /^partial: true$/m, 'подтверждённо пустой файл не partial')
  assert.doesNotMatch(text, /_UNCONFIRMED|_UNPROVEN/, 'нет длинного списка proof-пометок')
  assert.match(text, /Диапазон: —/, 'диапазон пустого окна')
  assert.equal(file.count, 0)
  assert.equal(file.depthDays, 30)
  assert.equal(file.readback, 'verified')
  return text
}

test('P2-17: доказанно пустое окно — файл + EMPTY_CONFIRMED, не skip и не partial', async t => {
  const dir = tempDir(t)
  const entry = chat()
  const manifest = manifestFor(dir, entry, { depthDays: 30, chatMessageLimit: 500 })
  const old = [messageFor('mm', 'old-1', CUTOFF_MS - 40 * DAY_MS, 'старое сообщение')]
  const report = await bridgeMain.runExport(manifest, {
    adapters: {
      mm: async () => ({
        runId: manifest.runId,
        cutoffMs: manifest.cutoffMs,
        status: 'ok',
        acquisition: 'complete',
        coverage: 'full',
        messages: old
      })
    },
    trustedSourceVerifiers: { mm: completeVerifier },
    createClient: () => ({ async request() { return { structuredContent: { timezone: 'UTC' } } }, async close() {} }),
    log: () => {},
    now: new Date(CUTOFF_MS)
  })

  const chatEntry = report.chats[0]
  assert.equal(chatEntry.status, 'ok', 'подтверждённо пустое окно — не пропуск')
  assert.equal(chatEntry.code, 'EMPTY_CONFIRMED')
  assert.equal(chatEntry.coverage, 'empty')
  assert.equal(chatEntry.count, 0)
  assert.equal(chatEntry.complete, true, 'окно покрыто и файл проверен')
  assert.equal(chatEntry.fileVerification, 'verified')
  assert.deepEqual(chatEntry.reasons, ['EMPTY_CONFIRMED'], 'без *_UNCONFIRMED')
  assert.equal(chatEntry.depthDays, 30)
  assert.equal(chatEntry.depth.days, 30)
  assert.equal(chatEntry.depth.clipped, false)

  assertEmptyFile(report)
  assert.equal(report.files[0].depthDays, 30, 'карточка берёт depth_days файла')
  assert.equal(report.requested[0].depthDays, 30)
  assert.equal(report.ok, true)
  assert.equal(report.complete, true)
  assert.equal(report.truncated, false)
  const outcome = verdict.mcpReportVerdict(report)
  assert.equal(outcome.state, 'verified')
  assert.equal(outcome.text.includes('полнота истории не подтверждена'), false)
})

test('P2-17: реальный обрыв источника остаётся HISTORY_UNCONFIRMED', async t => {
  const dir = tempDir(t)
  const entry = chat()
  const manifest = manifestFor(dir, entry, { depthDays: 7 })
  const report = await bridgeMain.runExport(manifest, {
    adapters: {
      mm: async () => ({
        runId: manifest.runId,
        cutoffMs: manifest.cutoffMs,
        status: 'partial',
        acquisition: 'partial',
        coverage: 'truncated',
        reasons: ['SOURCE_PARTIAL'],
        messages: []
      })
    },
    createClient: () => ({ async request() { return { structuredContent: { timezone: 'UTC' } } }, async close() {} }),
    log: () => {},
    now: new Date(CUTOFF_MS)
  })
  const chatEntry = report.chats[0]
  assert.equal(chatEntry.status, 'skipped', 'неподтверждённое окно — пропуск')
  assert.equal(chatEntry.code, 'HISTORY_UNCONFIRMED')
  assert.notEqual(chatEntry.code, 'EMPTY_CONFIRMED')
  assert.equal(chatEntry.complete, false)
  assert.ok(chatEntry.reasons.includes('SOURCE_PARTIAL'), 'причина обрыва названа')
  // Реальный обрыв честно помечает диагностический файл partial.
  const text = fs.readFileSync(report.files[0].path, 'utf8')
  assert.match(text, /partial: true/)
})

test('P2-17: MM дважды вернул ноль — EMPTY_CONFIRMED с файлом', async t => {
  const dir = tempDir(t)
  const entry = chat()
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  const report = await bridgeMain.runExport(manifest, {
    adapters: {
      mm: async () => ({
        runId: manifest.runId,
        cutoffMs: manifest.cutoffMs,
        status: 'ok',
        acquisition: 'unknown',
        coverage: 'empty',
        emptyConfirmed: true,
        messages: [],
        reasons: ['EOF_UNPROVEN', 'SNAPSHOT_UNPROVEN', 'IDENTITY_UNPROVEN']
      })
    },
    createClient: () => ({ async request() { return { structuredContent: { timezone: 'UTC' } } }, async close() {} }),
    log: () => {},
    now: new Date(CUTOFF_MS)
  })
  assert.equal(report.chats[0].code, 'EMPTY_CONFIRMED')
  assert.equal(report.chats[0].complete, true)
  assertEmptyFile(report)
})

test('P2-17: MM-адаптер: вся история прочитана, в окне пусто — EMPTY_CONFIRMED', async t => {
  const dir = tempDir(t)
  const entry = chat()
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  const oldPost = {
    post_id: 'old-post',
    author: 'Иван',
    time: new Date(CUTOFF_MS - 40 * DAY_MS).toISOString(),
    text: 'история старше окна',
    threads: []
  }
  const client = {
    async request(_method, params) {
      if (params.name === 'mmchat_whoami') return { structuredContent: { timezone: 'UTC' } }
      if (params.name === 'mmchat_read_channel') return { structuredContent: { posts: [oldPost], count: 1, coverage: 'full' } }
      if (params.name === 'mmchat_history_range') return { structuredContent: { posts: [], count: 0, coverage: 'full', reason: null, threads: [] } }
      throw new Error('unexpected tool: ' + params.name)
    },
    async close() {}
  }
  const registry = { connectors: { mm: { tools: ['mmchat_whoami', 'mmchat_history_range', 'mmchat_read_channel'] } } }
  const report = await bridgeMain.runExport(manifest, {
    registry,
    clients: { mm: client },
    adapters: { mm: mmAdapter },
    log: () => {},
    now: new Date(CUTOFF_MS)
  })
  const chatEntry = report.chats[0]
  assert.equal(chatEntry.status, 'ok')
  assert.equal(chatEntry.code, 'EMPTY_CONFIRMED')
  assert.equal(chatEntry.complete, true)
  assertEmptyFile(report)
})

test('P2-17: TG дочитан до верха, в окне пусто — EMPTY_CONFIRMED с файлом', async t => {
  const dir = tempDir(t)
  const entry = chat({ service: 'tg', chatId: '@empty', url: 'https://web.telegram.org/#@empty' })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  entry.prefetched = {
    status: 'ok',
    code: 'TG_TOP_REACHED',
    acquisition: 'complete',
    coverage: 'full',
    reasons: ['TG_TOP_REACHED'],
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' },
    runId: manifest.runId,
    cutoffMs: manifest.cutoffMs,
    messages: [messageFor('tg', 'tg-old', CUTOFF_MS - 40 * DAY_MS, 'старое', '@empty')]
  }
  const report = await bridgeMain.runExport(manifest, { adapters: {}, log: () => {}, now: new Date(CUTOFF_MS) })
  assert.equal(report.chats[0].code, 'EMPTY_CONFIRMED')
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].complete, true)
  assertEmptyFile(report)
})

test('P2-17: TG лимит на старых сообщениях подтверждает пустое окно', async t => {
  const dir = tempDir(t)
  const entry = chat({ service: 'tg', chatId: '@old', url: 'https://web.telegram.org/#@old' })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  entry.prefetched = {
    status: 'ok',
    code: 'TG_MESSAGE_LIMIT',
    acquisition: 'limited',
    coverage: 'truncated',
    reasons: ['TG_MESSAGE_LIMIT'],
    emptyWindowConfirmed: true,
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' },
    runId: manifest.runId,
    cutoffMs: manifest.cutoffMs,
    messages: [messageFor('tg', 'tg-old', CUTOFF_MS - 40 * DAY_MS, 'старое', '@old')]
  }
  const report = await bridgeMain.runExport(manifest, { adapters: {}, log: () => {}, now: new Date(CUTOFF_MS) })
  assert.equal(report.chats[0].code, 'EMPTY_CONFIRMED')
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].complete, true)
  assertEmptyFile(report)
})

test('P2-17: TG лимит без подтверждения пустого окна остаётся HISTORY_UNCONFIRMED', async t => {
  const dir = tempDir(t)
  const entry = chat({ service: 'tg', chatId: '@old2', url: 'https://web.telegram.org/#@old2' })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  entry.prefetched = {
    status: 'ok',
    code: 'TG_MESSAGE_LIMIT',
    acquisition: 'limited',
    coverage: 'truncated',
    reasons: ['TG_MESSAGE_LIMIT'],
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' },
    runId: manifest.runId,
    cutoffMs: manifest.cutoffMs,
    messages: [messageFor('tg', 'tg-old', CUTOFF_MS - 40 * DAY_MS, 'старое', '@old2')]
  }
  const report = await bridgeMain.runExport(manifest, { adapters: {}, log: () => {}, now: new Date(CUTOFF_MS) })
  assert.equal(report.chats[0].status, 'skipped')
  assert.equal(report.chats[0].code, 'HISTORY_UNCONFIRMED')
})

test('P2-17: YDX дочитал все страницы, в окне пусто — EMPTY_CONFIRMED', async t => {
  const dir = tempDir(t)
  const chatId = '0/11/aaaaaaaa-1111-4111-8111-111111111111'
  const entry = chat({ service: 'ydx', chatId, url: 'https://telemost.yandex.ru/chats/' + chatId })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  const report = await bridgeMain.runExport(manifest, {
    adapters: {
      ydx: async () => ({
        // In-process адаптер не эхо-повторяет runId/cutoffMs: результат уже
        // привязан к запуску вызовом с ctx.
        acquisition: 'unknown',
        coverage: 'truncated',
        sourceExhausted: true,
        reasons: ['EOF_UNPROVEN', 'SNAPSHOT_UNPROVEN', 'IDENTITY_UNPROVEN'],
        messages: [messageFor('ydx', 'ydx-old', CUTOFF_MS - 40 * DAY_MS, 'старое', chatId)]
      })
    },
    log: () => {},
    now: new Date(CUTOFF_MS)
  })
  const chatEntry = report.chats[0]
  assert.equal(chatEntry.code, 'EMPTY_CONFIRMED')
  assert.equal(chatEntry.status, 'ok')
  assert.equal(chatEntry.complete, true)
  assert.deepEqual(chatEntry.reasons, ['EMPTY_CONFIRMED'])
  assertEmptyFile(report)
})

test('P2-17: in-process адаптер без эха runId не получает ложных RUN/SOURCE-пометок', async t => {
  const dir = tempDir(t)
  const chatId = '0/11/bbbbbbbb-2222-4222-8222-222222222222'
  const entry = chat({ service: 'ydx', chatId, url: 'https://telemost.yandex.ru/chats/' + chatId })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  const report = await bridgeMain.runExport(manifest, {
    adapters: {
      ydx: async () => ({
        acquisition: 'unknown',
        coverage: 'truncated',
        sourceExhausted: true,
        reasons: ['EOF_UNPROVEN', 'SNAPSHOT_UNPROVEN', 'IDENTITY_UNPROVEN'],
        messages: [messageFor('ydx', 'ydx-new', CUTOFF_MS - DAY_MS, 'свежее', chatId)]
      })
    },
    log: () => {},
    now: new Date(CUTOFF_MS)
  })
  const chatEntry = report.chats[0]
  assert.equal(chatEntry.status, 'ok')
  assert.equal(chatEntry.reasons.includes('RUN_UNCONFIRMED'), false, 'in-process результат привязан к запуску')
  assert.equal(chatEntry.reasons.includes('SOURCE_DIAGNOSTIC_UNCONFIRMED'), false, 'фиксированные причины адаптера — не чужая диагностика')
  assert.equal(chatEntry.reasons.includes('SOURCE_CONTRADICTION'), false, 'truncated coverage — не противоречие')
})

test('P2-17: MAX coverage=full и пустое окно — EMPTY_CONFIRMED с файлом', async t => {
  const dir = tempDir(t)
  const entry = chat({ service: 'max', chatId: '777', url: 'https://web.max.ru/777' })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  entry.prefetched = {
    status: 'ok',
    acquisition: 'unknown',
    coverage: 'full',
    reasons: ['MAX_OVERLAP_UNPROVEN'],
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' },
    runId: manifest.runId,
    cutoffMs: manifest.cutoffMs,
    messages: [messageFor('max', 'max-old', CUTOFF_MS - 40 * DAY_MS, 'старое', '777')]
  }
  const report = await bridgeMain.runExport(manifest, { adapters: {}, log: () => {}, now: new Date(CUTOFF_MS) })
  assert.equal(report.chats[0].code, 'EMPTY_CONFIRMED')
  assert.equal(report.chats[0].complete, true)
  assertEmptyFile(report)
})

test('P2-17: MAX emptyWindowConfirmed подтверждает пустое окно даже при truncated coverage', async t => {
  const dir = tempDir(t)
  const entry = chat({ service: 'max', chatId: '778', url: 'https://web.max.ru/778' })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  entry.prefetched = {
    status: 'ok',
    // Сборщик дошёл от нижнего края до границы глубины: окно доказанно пусто,
    // хотя общий обход мог быть прерван (coverage truncated).
    acquisition: 'complete',
    coverage: 'truncated',
    emptyWindowConfirmed: true,
    reasons: ['MAX_OVERLAP_UNPROVEN', 'MAX_SCROLL_STALLED'],
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' },
    runId: manifest.runId,
    cutoffMs: manifest.cutoffMs,
    messages: [messageFor('max', 'max-old', CUTOFF_MS - 40 * DAY_MS, 'старое', '778')]
  }
  const report = await bridgeMain.runExport(manifest, { adapters: {}, log: () => {}, now: new Date(CUTOFF_MS) })
  const chatEntry = report.chats[0]
  assert.equal(chatEntry.status, 'ok')
  assert.equal(chatEntry.code, 'EMPTY_CONFIRMED')
  assert.equal(chatEntry.complete, true)
  assert.equal(chatEntry.note, 'EMPTY_CONFIRMED: max_window_empty')
  assertEmptyFile(report)
})

test('P2-17: MAX coverage=full и непустое окно — покрытие доходит до complete с verifier', async t => {
  const dir = tempDir(t)
  const entry = chat({ service: 'max', chatId: '777', url: 'https://web.max.ru/777' })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  entry.prefetched = {
    status: 'ok',
    acquisition: 'complete',
    coverage: 'full',
    reasons: ['MAX_OVERLAP_UNPROVEN'],
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' },
    runId: manifest.runId,
    cutoffMs: manifest.cutoffMs,
    messages: [messageFor('max', 'max-new', CUTOFF_MS - DAY_MS, 'свежее', '777')]
  }
  const report = await bridgeMain.runExport(manifest, {
    adapters: {}, log: () => {}, now: new Date(CUTOFF_MS),
    trustedSourceVerifiers: { max: completeVerifier }
  })
  const chatEntry = report.chats[0]
  assert.equal(chatEntry.status, 'ok')
  assert.equal(chatEntry.code, null)
  assert.equal(chatEntry.coverage, 'full')
  assert.equal(chatEntry.sourceCoverage, 'full')
  assert.equal(chatEntry.acquisition, 'complete')
  assert.equal(chatEntry.complete, true, 'покрытое окно с независимым verifier доходит до complete')
  assert.equal(report.complete, true)
  const text = fs.readFileSync(report.files[0].path, 'utf8')
  assert.doesNotMatch(text, /^partial: true$/m)
  assert.match(text, /^coverage: full$/m)
})

test('P2-17: доказанно покрытое окно — файл не partial и без длинного списка', async t => {
  const dir = tempDir(t)
  const entry = chat({ service: 'tg', chatId: '@covered', url: 'https://web.telegram.org/#@covered' })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  entry.prefetched = {
    status: 'ok',
    acquisition: 'complete',
    coverage: 'full',
    reasons: ['TG_TOP_REACHED'],
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' },
    runId: manifest.runId,
    cutoffMs: manifest.cutoffMs,
    messages: [messageFor('tg', 'tg-new', CUTOFF_MS - DAY_MS, 'свежее', '@covered')]
  }
  const report = await bridgeMain.runExport(manifest, { adapters: {}, log: () => {}, now: new Date(CUTOFF_MS) })
  const chatEntry = report.chats[0]
  assert.equal(chatEntry.status, 'ok')
  assert.equal(chatEntry.code, null)
  assert.deepEqual(chatEntry.reasons, ['TG_TOP_REACHED'], 'нет общих *_UNCONFIRMED')
  const text = fs.readFileSync(report.files[0].path, 'utf8')
  assert.doesNotMatch(text, /^partial: true$/m, 'покрытое окно не partial')
  assert.match(text, /^coverage: full$/m)
})

test('P2-17: деактивированный пустой TG-чат пишется файлом, а не пропуском', async t => {
  const dir = tempDir(t)
  const entry = chat({ service: 'tg', chatId: '@gone', url: 'https://web.telegram.org/#@gone' })
  const manifest = manifestFor(dir, entry, { depthDays: 30 })
  entry.prefetched = {
    status: 'ok', code: 'TG_CHAT_EMPTY_DEACTIVATED', empty: true,
    acquisition: 'unknown', coverage: 'empty', messages: [],
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' },
    runId: manifest.runId, cutoffMs: manifest.cutoffMs
  }
  const report = await bridgeMain.runExport(manifest, { adapters: {}, log: () => {}, now: new Date(CUTOFF_MS) })
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].code, 'EMPTY_CONFIRMED')
  assert.equal(report.chats[0].complete, true)
  assertEmptyFile(report)
})

test('P2-17: глубина 30 и лимит 500 — карточка чата показывает 30', async t => {
  const dir = tempDir(t)
  const entry = chat()
  const manifest = manifestFor(dir, entry, { depthDays: 30, chatMessageLimit: 500 })
  const recent = [messageFor('mm', 'recent-1', CUTOFF_MS - DAY_MS, 'свежее сообщение')]
  const report = await bridgeMain.runExport(manifest, {
    adapters: {
      mm: async () => ({
        runId: manifest.runId,
        cutoffMs: manifest.cutoffMs,
        status: 'ok',
        acquisition: 'complete',
        coverage: 'full',
        messages: recent
      })
    },
    trustedSourceVerifiers: { mm: completeVerifier },
    createClient: () => ({ async request() { return { structuredContent: { timezone: 'UTC' } } }, async close() {} }),
    log: () => {},
    now: new Date(CUTOFF_MS)
  })
  assert.equal(report.chats[0].depthDays, 30)
  assert.equal(report.chats[0].depth.days, 30)
  assert.equal(report.requested[0].depthDays, 30, 'карточка pinned-чата несёт 30')
  assert.equal(report.files[0].depthDays, 30, 'файл несёт depth_days: 30')
  assert.match(fs.readFileSync(report.files[0].path, 'utf8'), /^depth_days: 30$/m)
})
