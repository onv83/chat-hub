// P2-16: два пользовательских бюджета — глубина окна в днях и лимит сообщений
// на чат. Глубина отсекает сообщения старше окна ДО применения лимита; при
// любом обрезании по глубине вердикт не имеет права говорить «Выгружено
// полностью». undated/dayOnly сохраняются (не теряем данные), но помечаются
// DEPTH_UNDATED: их попадание в окно недоказуемо.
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
const plan = require(path.join(root, 'mcp-export', 'core', 'plan.js'))
const verdict = require(path.join(root, 'renderer-core', 'report-verdict.js'))

const CUTOFF_MS = Date.parse('2026-11-23T12:00:00+07:00')
const DAY_MS = 24 * 60 * 60 * 1000
const CHAT_ID = 'team/depth'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'p216-depth-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function messageFor(id, ms, text, extra = {}) {
  return {
    service: 'mm',
    chatId: CHAT_ID,
    messageId: 'm:' + id,
    timestamp: typeof ms === 'number' ? new Date(ms).toISOString() : ms,
    kind: 'text',
    author: 'Иван',
    text,
    links: [],
    ...extra
  }
}

function manifestFor(dir, options = {}) {
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'p216-run',
    exportedAt: '2026-11-23T12:00:00+07:00',
    exportDir: dir,
    depthDays: options.depthDays === undefined ? 3 : options.depthDays,
    chatMessageLimit: options.chatMessageLimit === undefined ? 200 : options.chatMessageLimit,
    chats: [{
      pinId: 'p216',
      service: 'mm',
      chatId: CHAT_ID,
      title: 'Окно глубины',
      url: 'mattermost://' + CHAT_ID,
      projects: ['14544']
    }]
  }
}

// Доверенный source-verifier — единственный способ доказать полноту в v2.
// Возвращаем ровно ту привязку, которую проверит мост, плюс измерения полноты.
function completeVerifier(result, binding) {
  return {
    service: binding.service,
    chatKey: binding.chatKey,
    pinId: binding.pinId,
    runId: binding.runId,
    cutoffMs: binding.cutoffMs,
    contentSha256: binding.contentSha256,
    snapshotId: 'p216-snapshot',
    eof: { proven: true, method: 'p216_eof', contractVersion: '1' },
    snapshot: { proven: true, method: 'p216_snapshot' },
    identity: { proven: true, method: 'p216_identity' },
    timestamps: { proven: true, method: 'p216_timestamps' },
    types: { proven: true, method: 'p216_types' },
    lossless: { proven: true, method: 'p216_lossless' },
    dimensions: { messages: 'complete', threads: 'complete', attachments: 'complete', unsupportedTypes: 'complete' }
  }
}

function runBridge(dir, messages, options = {}) {
  const manifest = manifestFor(dir, options.manifest)
  return bridgeMain.runExport(manifest, {
    adapters: {
      mm: async () => ({
        runId: manifest.runId,
        cutoffMs: manifest.cutoffMs,
        status: 'ok',
        messages,
        acquisition: 'complete',
        coverage: 'full',
        // Настоящий MM-адаптер сам останавливается, как только в окне больше
        // пользовательского лимита, и ставит limited. Тест может включить этот
        // флаг, чтобы проверить omitted при adapterLimited.
        ...(options.adapterLimited ? { limited: true } : {})
      })
    },
    trustedSourceVerifiers: { mm: completeVerifier },
    createClient: () => ({
      async request() { return { structuredContent: { timezone: 'UTC' } } },
      async close() {}
    }),
    log: () => {},
    now: new Date(CUTOFF_MS)
  })
}

test('P2-16 план: v2 несёт depthDays и windowStartMs, scope остаётся all_history', () => {
  const pins = [{ id: 'p216', serviceId: 'mm', title: 'Чат', url: 'https://mm.example.test/team/channels/general', mcpProject: '14544' }]
  const options = { exportDir: 'C:/out', now: new Date(CUTOFF_MS), schemaVersion: 2, scope: 'all_history', cutoffMs: CUTOFF_MS, runId: 'p216-plan', depthDays: 12 }
  const manifest = plan.buildManifest(pins, options)
  assert.equal(manifest.schemaVersion, 2)
  assert.equal(manifest.scope, 'all_history', 'контракт v2 не меняется')
  assert.equal(manifest.depthDays, 12)
  assert.equal(manifest.windowStartMs, CUTOFF_MS - 12 * DAY_MS)
  // Отсутствие глубины — безопасный дефолт 7, а не бесконечное окно.
  const fallback = plan.buildManifest(pins, { ...options, depthDays: undefined })
  assert.equal(fallback.depthDays, 7)
  assert.equal(fallback.windowStartMs, CUTOFF_MS - 7 * DAY_MS)
})

test('P2-16 мост: ровно N дней включается, старше отсекается, новее остаётся', async t => {
  const dir = tempDir(t)
  const boundary = CUTOFF_MS - 3 * DAY_MS
  const report = await runBridge(dir, [
    messageFor('older', boundary - 1, 'чуть старше окна'),
    messageFor('edge', boundary, 'ровно на границе'),
    messageFor('newer', boundary + 60000, 'новее границы')
  ])
  const chat = report.chats[0]
  assert.equal(chat.status, 'ok')
  assert.equal(chat.count, 2, 'сообщение на самой границе входит в окно')
  assert.equal(chat.excludedByDepth, 1, 'на миллисекунду старше — уже вне окна')
  assert.equal(chat.depthDays, 3)
  assert.equal(chat.depth.windowStartMs, boundary)
  assert.equal(chat.depth.clipped, true)
  assert.deepEqual(chat.reasons.filter(code => code.startsWith('DEPTH_')), ['DEPTH_WINDOW'])
  assert.equal(chat.undated, 0)
  assert.equal(chat.coverage, 'truncated')
  assert.equal(chat.complete, false, 'обрезанное окно не может быть полным')
  assert.equal(report.complete, false)
  const content = fs.readFileSync(report.files[0].path, 'utf8')
  assert.equal(content.includes('чуть старше окна'), false)
  assert.equal(content.includes('ровно на границе'), true)
  assert.equal(content.includes('новее границы'), true)
  // Вердикт — отдельное состояние глубины, без «Выгружено полностью».
  const result = verdict.mcpReportVerdict(report)
  assert.equal(result.state, 'depth')
  assert.equal(result.text.includes('Выгружено полностью'), false)
  assert.match(result.text, /за 3 дн/)
})

test('P2-16 мост: без обрезания окно остаётся полным (verified)', async t => {
  const dir = tempDir(t)
  const boundary = CUTOFF_MS - 3 * DAY_MS
  const report = await runBridge(dir, [
    messageFor('edge', boundary, 'на границе'),
    messageFor('newer', boundary + 60000, 'новее')
  ])
  const chat = report.chats[0]
  assert.equal(chat.count, 2)
  assert.equal(chat.depth.clipped, false)
  assert.equal('omitted' in chat, false, 'без ограничения лимитом поля omitted нет')
  assert.equal(chat.complete, true, 'всё, что есть, внутри окна — полнота подтверждена')
  assert.equal(report.complete, true)
  assert.equal(verdict.mcpReportVerdict(report).state, 'verified')
})

test('P2-16 мост: undated/dayOnly сохраняются, но помечаются DEPTH_UNDATED', async t => {
  const dir = tempDir(t)
  const report = await runBridge(dir, [
    messageFor('dated', CUTOFF_MS - 60000, 'датированное'),
    messageFor('undated', null, 'без времени'),
    messageFor('dayonly', '2026-11-22T00:00:00+07:00', 'только день', { dayOnly: true })
  ])
  const chat = report.chats[0]
  assert.equal(chat.count, 3, 'undated/dayOnly не теряются молча')
  assert.equal(chat.undated, 2)
  assert.equal(chat.depth.clipped, false)
  assert.equal(chat.depth.undated, 2)
  assert.equal(chat.excludedByDepth, 0)
  assert.ok(chat.reasons.includes('DEPTH_UNDATED'), 'попадание в окно недоказуемо — причина названа')
  assert.equal(chat.code, 'DEPTH_UNDATED')
  assert.equal(chat.complete, false)
  assert.equal(report.complete, false)
  const content = fs.readFileSync(report.files[0].path, 'utf8')
  assert.equal(content.includes('без времени'), true)
  assert.equal(content.includes('только день'), true)
  const result = verdict.mcpReportVerdict(report)
  // Недоказуемая дата — это неизвестность, а не пользовательское окно:
  // вердикт остаётся «полнота не подтверждена», но без «Выгружено полностью».
  assert.equal(result.state, 'unproven')
  assert.equal(result.level, 'warn')
  assert.equal(result.text.includes('Выгружено полностью'), false)
  assert.match(result.text, /полнота истории не подтверждена/)
})

test('P2-16 мост: лимит режет уже отфильтрованное окно, а не исходный список', async t => {
  const dir = tempDir(t)
  const boundary = CUTOFF_MS - 3 * DAY_MS
  const report = await runBridge(dir, [
    messageFor('old', boundary - 60000, 'старше окна'),
    messageFor('one', boundary + 60000, 'первое в окне'),
    messageFor('two', boundary + 120000, 'второе в окне'),
    messageFor('three', boundary + 180000, 'третье в окне')
  ], { manifest: { chatMessageLimit: 2 } })
  const chat = report.chats[0]
  assert.equal(chat.count, 2)
  assert.equal(chat.excludedByDepth, 1, 'сначала отсекается глубина')
  assert.equal(chat.limited, true)
  assert.equal(chat.messageLimit, 2)
  assert.equal(chat.omitted, 1, 'лимит 2 режет три уже отфильтрованных сообщения, а не четыре исходных')
  assert.equal(chat.code, 'CHAT_MESSAGE_LIMIT')
  assert.ok(chat.reasons.includes('DEPTH_WINDOW'))
  assert.ok(chat.reasons.includes('CHAT_MESSAGE_LIMIT'))
  assert.equal(chat.complete, false)
  const content = fs.readFileSync(report.files[0].path, 'utf8')
  assert.equal(content.includes('старше окна'), false)
  assert.equal(content.includes('первое в окне'), false, 'самое старое из отфильтрованных отброшено лимитом')
  assert.equal(content.includes('второе в окне'), true)
  assert.equal(content.includes('третье в окне'), true)
  const result = verdict.mcpReportVerdict(report)
  assert.equal(result.state, 'depth')
  assert.equal(result.text.includes('Выгружено полностью'), false)
  assert.match(result.text, /лимит 2/)
})

// Живая приёмка MM: 382 сообщения в окне глубины, лимит 50. Адаптер сам
// останавливается на превышении лимита и ставит limited — раньше из-за этого
// omitted пропадал, и отчёт молчал о 332 отсечённых сообщениях.
test('P2-16 мост: omitted есть и при adapterLimited (MM 382 в окне, лимит 50)', async t => {
  const dir = tempDir(t)
  const boundary = CUTOFF_MS - 3 * DAY_MS
  const messages = []
  for (let index = 0; index < 382; index += 1) {
    messages.push(messageFor('m' + index, boundary + 60000 * (index + 1), 'сообщение №' + String(index).padStart(3, '0')))
  }
  const report = await runBridge(dir, messages, { manifest: { chatMessageLimit: 50 }, adapterLimited: true })
  const chat = report.chats[0]
  assert.equal(chat.status, 'ok')
  assert.equal(chat.count, 50, 'в файле ровно лимит')
  assert.equal(chat.limited, true)
  assert.equal(chat.messageLimit, 50)
  assert.equal(chat.omitted, 332, '382 в окне − 50 сохранённых: отсечено лимитом')
  assert.equal(chat.code, 'CHAT_MESSAGE_LIMIT')
  const content = fs.readFileSync(report.files[0].path, 'utf8')
  assert.equal(content.includes('сообщение №000'), false, 'самые старые отброшены лимитом')
  assert.equal(content.includes('сообщение №331'), false)
  assert.equal(content.includes('сообщение №332'), true, 'сохранены самые новые 50')
  assert.equal(content.includes('сообщение №381'), true)
})

test('P2-16 мост: adapterLimited без превышения окна даёт omitted 0, а не пропуск поля', async t => {
  const dir = tempDir(t)
  const boundary = CUTOFF_MS - 3 * DAY_MS
  // Адаптер вернул ровно 50 сообщений и сам сообщил об ограничении: мосту
  // отбрасывать нечего, но контракт отчёта обязан нести число.
  const messages = []
  for (let index = 0; index < 50; index += 1) {
    messages.push(messageFor('e' + index, boundary + 60000 * (index + 1), 'сообщение №' + String(index).padStart(3, '0')))
  }
  const report = await runBridge(dir, messages, { manifest: { chatMessageLimit: 50 }, adapterLimited: true })
  const chat = report.chats[0]
  assert.equal(chat.count, 50)
  assert.equal(chat.limited, true)
  assert.equal(chat.omitted, 0, 'мост ничего не отбрасывал — честный ноль, а не отсутствие поля')
})
