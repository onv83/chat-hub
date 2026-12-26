// app-export-plan.mjs — план выгрузки: режимы all / pins / one-tg, фильтры
// проектов, manifest и выбор пинов. Проверяется реальный код mcp-export/core/plan.js,
// чистые функции renderer.js (извлекаются из исходника) и IPC-ветка main.js в
// изолированном vm-контексте с подменённым electron. Сеть и мессенджеры не участвуют.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scratch = path.join(process.env.LOCALAPPDATA || path.dirname(root), 'hermes/cache/scratch')
fs.mkdirSync(scratch, { recursive: true })

function core(name) {
  return require(path.join(root, 'mcp-export', 'core', name + '.js'))
}

function bridge(name) {
  return require(path.join(root, 'mcp-export', 'bridge', name + '.js'))
}

function tempDir(t, prefix = 'app-export-plan-') {
  const dir = fs.mkdtempSync(path.join(scratch, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const NOW = new Date('2026-11-23T04:45:36Z')

function manifestOptions(overrides = {}) {
  return { exportDir: 'C:/exports', depthDays: 7, now: NOW, ...overrides }
}

function pin(overrides = {}) {
  return {
    id: 'p1',
    serviceId: 'mm',
    url: 'https://mm.example.test/team/channels/general',
    title: 'Общий канал',
    mcpProject: '14544',
    ...overrides
  }
}

// --- renderer.js: чистые функции запроса выгрузки -------------------------

const RENDERER = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8')

function extractFunction(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const match = re.exec(RENDERER)
  if (!match) throw new Error('функция не найдена в renderer.js: ' + name)
  let depth = 0
  let index = match.index + match[0].length - 1
  let end = index
  for (; end < RENDERER.length; end += 1) {
    if (RENDERER[end] === '{') depth += 1
    else if (RENDERER[end] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  return RENDERER.slice(match.index, end + 1)
}

function rendererSandbox(names, extra = {}) {
  // P2-16/лимит: renderer больше не держит арифметику лимита — она вынесена в
  // renderer-core/message-limit.js, а renderer остаётся тонкой обёрткой.
  const messageLimit = require(path.join(root, 'renderer-core', 'message-limit.js'))
  const ctx = {
    Date, Math, JSON, String, Number, Set, Map, Array, Object, parseInt, parseFloat, RegExp, console,
    ChatHubMessageLimit: messageLimit,
    MCP_CHAT_MESSAGE_LIMIT_MIN: messageLimit.MCP_CHAT_MESSAGE_LIMIT_MIN,
    MCP_CHAT_MESSAGE_LIMIT_MAX: messageLimit.MCP_CHAT_MESSAGE_LIMIT_MAX,
    MCP_CHAT_MESSAGE_LIMIT_STEP: messageLimit.MCP_CHAT_MESSAGE_LIMIT_STEP,
    MCP_CHAT_MESSAGE_LIMIT_DEFAULT: messageLimit.MCP_CHAT_MESSAGE_LIMIT_DEFAULT,
    ...extra
  }
  if (!ctx.window) ctx.window = {}
  vm.createContext(ctx)
  // Функции зависят друг от друга (mcpChatExportRequest → mcpChatExportLimit →
  // normalizeMcpChatMessageLimit), поэтому грузим весь набор в порядке объявления.
  // 0.6.1: в renderer больше нет ни mcpExportScopePinIds, ни mergeRetryReport.
  // Состав выгрузки считает main (P1-02), и каждый запуск отчитывается сам за
  // себя — тоталы предыдущего не мержатся (P1-03/отчёты 0.6.1).
  const all = ['normalizeMcpChatMessageLimit', 'normalizeMcpPinIds', 'mcpChatExportLimit', 'mcpChatExportRequest', 'isMcpRetryRequest', 'mcpProblemSeverity', 'mcpReportProblemChats', 'mcpChatIsOk']
  for (const name of all) vm.runInContext(extractFunction(name), ctx)
  return ctx
}

test('renderer: запрос ALL не содержит mode, лимит берётся из конфига', () => {
  const ctx = rendererSandbox(['mcpChatExportRequest'])
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({}))), { chatMessageLimit: 200 })
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({ mcpExportChatMessageLimit: 50 }))), { chatMessageLimit: 50 })
  // Вне диапазона UI 10..1000 — прежнее значение 200, а не 0/5000.
  for (const value of [0, 5, 5000, 'garbage', null, 1.5]) {
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({ mcpExportChatMessageLimit: value }))), { chatMessageLimit: 200 }, JSON.stringify(value))
  }
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({ mcpExportChatMessageLimit: '120' }))), { chatMessageLimit: 120 })
})

test('renderer: режим one-tg требует pinId и не подменяет лимит', () => {
  const ctx = rendererSandbox(['mcpChatExportRequest'])
  const request = JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({ mcpExportChatMessageLimit: 300 }, { mode: 'one-tg', pinId: '42' })))
  assert.deepEqual(request, { chatMessageLimit: 300, mode: 'one-tg', pinId: '42' })
  // Без pinId режим не включается: обычный ALL не должен стать пустым запуском.
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({}, { mode: 'one-tg' }))), { chatMessageLimit: 200 })
})

test('renderer: режим pins нормализует список и сохраняется даже пустым', () => {
  const ctx = rendererSandbox(['mcpChatExportRequest'])
  const request = JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({}, { mode: 'pins', pinIds: [' p1 ', 'p1', 7, '', 'p2'] })))
  assert.deepEqual(request, { chatMessageLimit: 200, mode: 'pins', pinIds: ['p1', 'p2'] })
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({}, { mode: 'pins', pinIds: [] }))), { chatMessageLimit: 200, mode: 'pins', pinIds: [] })
})

test('renderer: scope пинов — all/pins/one-tg различаются', () => {
  // P1-02: список пинов для запуска строит main (plan.js), а renderer только
  // передаёт режим. Проверяем обе половины контракта.
  const ctx = rendererSandbox(['mcpChatExportRequest'])
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({}))), { chatMessageLimit: 200 }, 'ALL не несёт списка пинов')
  assert.deepEqual(
    JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({}, { mode: 'pins', pinIds: ['a', 'a', ' b '] }))),
    { chatMessageLimit: 200, mode: 'pins', pinIds: ['a', 'b'] },
    'pins несёт нормализованный список'
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(ctx.mcpChatExportRequest({}, { mode: 'one-tg', pinId: ' z ' }))),
    { chatMessageLimit: 200, mode: 'one-tg', pinId: ' z ' },
    'one-tg несёт один pinId как есть — нормализует main'
  )

  const { buildManifest, selectPins } = core('plan')
  const manifest = buildManifest([pin({ id: 'a' }), pin({ id: 'b' })], manifestOptions({ schemaVersion: 2, cutoffMs: 1, runId: 'r' }))
  assert.equal(selectPins(manifest, ['a', 'a']).manifest.chats.map(chat => chat.pinId).join(), 'a', 'main дедуплицирует и сужает')
  assert.equal(selectPins(manifest, ['']).ok, false, 'пустой выбор — безопасный отказ, а не ALL')
})

test('renderer: повтор определяется только mode=pins с массивом pinIds', () => {
  const ctx = rendererSandbox(['isMcpRetryRequest'])
  assert.equal(ctx.isMcpRetryRequest({ mode: 'pins', pinIds: ['a'] }), true)
  assert.equal(ctx.isMcpRetryRequest({ mode: 'pins', pinIds: [] }), true)
  assert.equal(ctx.isMcpRetryRequest({ mode: 'pins' }), false)
  for (const value of [{ mode: 'one-tg', pinId: 'a' }, {}, null, undefined, { mode: 'all', pinIds: ['a'] }]) {
    assert.equal(ctx.isMcpRetryRequest(value), false, JSON.stringify(value))
  }
})

test('renderer: отчёт повтора не мержится — каждый запуск самостоятелен', () => {
  // 0.6.1: отчёты выгрузки больше не сливаются с предыдущим запуском
  // (mergeRetryReport из renderer удалён). Повтор — отдельный запуск со своим
  // отчётом: тоталы, файлы и ошибки базы в него не попадают.
  assert.equal(/function\s+mergeRetryReport\s*\(/.test(RENDERER), false, 'мержа отчёта в renderer нет')
  const { buildReport } = bridge('report')
  const base = buildReport({
    exportedAt: 'base',
    files: [{ path: 'C:/x/a.md', count: 1 }],
    chats: [
      { pinId: 'p1', service: 'mm', status: 'error', code: 'REQUEST_TIMEOUT', complete: false },
      { pinId: 'p2', service: 'max', status: 'ok', code: null, complete: true }
    ],
    errors: [{ code: 'REQUEST_TIMEOUT', message: 'таймаут' }]
  })
  const retry = buildReport({
    exportedAt: 'retry',
    files: [{ path: 'C:/x/a.md', count: 3 }],
    chats: [{ pinId: 'p1', service: 'mm', status: 'ok', code: null, coverage: 'full', complete: true, count: 3 }],
    errors: []
  })
  assert.equal(base.ok, false)
  assert.deepEqual(base.chats.map(chat => [chat.pinId, chat.status]), [['p1', 'error'], ['p2', 'ok']])
  assert.equal(retry.ok, true, 'вердикт повтора считается только по его чатам')
  assert.deepEqual(retry.chats.map(chat => [chat.pinId, chat.status]), [['p1', 'ok']], 'чаты базы в отчёт повтора не попадают')
  assert.deepEqual(retry.files.map(file => [file.path, file.count]), [['C:/x/a.md', 3]], 'файлы базы не мержатся')
  assert.deepEqual(retry.errors, [])
})

test('renderer: отказ повтора не меняет базовый отчёт — повтор отдельный запуск', () => {
  // 0.6.1: верхнеуровневый отказ повтора остаётся отказом ЭТОГО запуска и не
  // переписывает уже сданный отчёт базы (слияния нет).
  const { buildReport } = bridge('report')
  const base = buildReport({
    exportedAt: 'base',
    files: [{ path: 'C:/x/a.md', count: 1 }],
    chats: [{ pinId: 'p1', service: 'mm', status: 'ok', code: null, coverage: 'full', complete: true, count: 1 }],
    errors: []
  })
  const failedRetry = buildReport({ exportedAt: 'retry', files: [], chats: [], errors: [{ code: 'EXPORT_FAILED', message: 'нет моста' }] })
  assert.equal(base.ok, true)
  assert.deepEqual(base.chats.map(chat => chat.pinId), ['p1'])
  assert.deepEqual(base.errors, [])
  assert.equal(failedRetry.ok, false, 'отказ повтора виден в его собственном отчёте')
  assert.deepEqual(failedRetry.errors, [{ code: 'EXPORT_FAILED', message: 'нет моста' }])
  assert.deepEqual(failedRetry.chats, [], 'чаты базы не подмешиваются')
})

// --- manifest: режимы all / projects --------------------------------------

test('manifest: без exportAll выгружаются только пины с проектом', () => {
  const { buildManifest } = core('plan')
  const result = buildManifest([
    pin({ id: 'p1' }),
    pin({ id: 'p2', mcpProject: '' }),
    pin({ id: 'p3', mcpProject: '   ' })
  ], manifestOptions())
  assert.deepEqual(result.chats.map(chat => chat.pinId), ['p1'])
  assert.deepEqual(result.skipped, [])
  assert.equal(result.exportedAt, '2026-11-23T11:45:36+07:00')
  assert.equal(result.depthDays, 7)
  assert.equal(result.exportDir, 'C:/exports')
})

test('manifest: exportAll=true добавляет чаты без проекта с projectless', () => {
  const { buildManifest } = core('plan')
  const result = buildManifest([
    pin({ id: 'p1' }),
    pin({ id: 'p2', mcpProject: '', title: 'Личный чат' })
  ], manifestOptions({ exportAll: true }))
  assert.deepEqual(result.chats.map(chat => chat.pinId), ['p1', 'p2'])
  assert.equal(result.chats[1].projectless, true)
  assert.deepEqual(result.chats[1].projects, [])
  assert.equal('projectless' in result.chats[0], false)
})

test('manifest: фильтр проектов сохраняет валидные метки и объясняет отклонённые', () => {
  const { buildManifest } = core('plan')
  const result = buildManifest([
    pin({ id: 'p1', mcpProject: '14544, <bad>, 15955, a/b' })
  ], manifestOptions())
  assert.equal(result.chats.length, 1)
  assert.deepEqual(result.chats[0].projects, ['14544', '15955'])
  assert.equal(result.chats[0].mcpProject, '14544, <bad>, 15955, a/b')
  assert.deepEqual(result.skipped.map(item => item.code), ['bad_project', 'bad_project'])
  assert.match(result.skipped[0].reason, /1 из 2/)
  assert.match(result.skipped[1].reason, /2 из 2/)
  // Опасные метки не печатаются в отчёте целиком: длинные/небезопасные хешируются.
  const unsafe = buildManifest([
    pin({ id: 'p2', mcpProject: 'x'.repeat(200) })
  ], manifestOptions())
  assert.equal(unsafe.skipped.length, 1)
  assert.match(unsafe.skipped[0].reason, /sha256:[0-9a-f]{64}/)
  assert.equal(unsafe.skipped[0].reason.includes('x'.repeat(40)), false)
})

test('manifest: проект из одних разделителей — bad_project без reason-хеша', () => {
  const { buildManifest } = core('plan')
  const result = buildManifest([pin({ id: 'p1', mcpProject: ' , , ' })], manifestOptions())
  assert.deepEqual(result.chats, [])
  assert.deepEqual(result.skipped.map(item => [item.pinId, item.code, item.reason]), [
    ['p1', 'bad_project', 'Не задана допустимая метка проекта']
  ])
})

test('manifest: несколько проектов сохраняют порядок, дубли и текст метки', () => {
  const { buildManifest } = core('plan')
  const result = buildManifest([pin({ id: 'p1', mcpProject: ' 15955,14544,15955 , НЭСК Портал-ЮГ ' })], manifestOptions())
  assert.deepEqual(result.chats[0].projects, ['15955', '14544', 'НЭСК Портал-ЮГ'])
  assert.equal(result.chats[0].mcpProject, '15955,14544,15955 , НЭСК Портал-ЮГ')
})

test('manifest: комментарий пина переносится только непустой строкой', () => {
  const { buildManifest } = core('plan')
  const result = buildManifest([
    pin({ id: 'p1', annotation: '  важно  ' }),
    pin({ id: 'p2', annotation: '   ' }),
    pin({ id: 'p3', annotation: 42 })
  ], manifestOptions())
  assert.equal(result.chats[0].annotation, 'важно')
  assert.equal('annotation' in result.chats[1], false)
  assert.equal('annotation' in result.chats[2], false)
})

test('manifest: сервисы mm/max/tg/ydx и их адресация', () => {
  const { buildManifest } = core('plan')
  const result = buildManifest([
    pin({ id: 'mm1', serviceId: 'mm', url: 'https://mm.example.test/team/channels/town-square' }),
    pin({ id: 'mm2', serviceId: 'mm', url: 'https://mm.example.test/team/messages/@ivan' }),
    pin({ id: 'max1', serviceId: 'max', url: 'https://web.max.ru/-123456' }),
    pin({ id: 'tg1', serviceId: 'tg', url: 'https://web.telegram.org/k/#@alex', title: 'Алекс' }),
    pin({ id: 'tg2', serviceId: 'tg', url: 'https://web.telegram.org/k/#-1001234567890', title: 'Группа' }),
    pin({ id: 'ydx1', serviceId: 'ydx', url: 'https://telemost.yandex.ru/chats/1/2/uuid', title: 'Телемост' })
  ], manifestOptions())
  assert.deepEqual(result.chats.map(chat => [chat.pinId, chat.chatId]), [
    ['mm1', 'team/town-square'],
    ['mm2', 'team/@ivan'],
    ['max1', '-123456'],
    ['tg1', '@alex'],
    ['tg2', '-1001234567890'],
    ['ydx1', null]
  ])
  assert.deepEqual(result.skipped, [])
})

test('manifest: неподдерживаемый сервис и плохой URL попадают в skipped', () => {
  const { buildManifest } = core('plan')
  const result = buildManifest([
    pin({ id: 'bad1', serviceId: 'fb', url: 'https://facebook.example/1' }),
    pin({ id: 'bad2', serviceId: 'mm', url: 'https://mm.example.test/' }),
    pin({ id: 'bad3', serviceId: 'mm', url: 'https://mm.example.test/team/messages/ivan' }),
    pin({ id: 'bad4', serviceId: 'max', url: 'https://web.max.ru/chats/abc' }),
    pin({ id: 'bad5', serviceId: 'max', url: 'not a url' }),
    pin({ id: 'ok', serviceId: 'ydx', url: 'not a url', title: 'Ищется по названию' })
  ], manifestOptions())
  assert.deepEqual(result.chats.map(chat => chat.pinId), ['ok'])
  assert.deepEqual(result.skipped.map(item => [item.pinId, item.code]), [
    ['bad1', 'unsupported_service'],
    ['bad2', 'bad_url'],
    ['bad3', 'bad_url'],
    ['bad4', 'bad_url'],
    ['bad5', 'bad_url']
  ])
})

test('manifest: schemaVersion 2 добавляет scope/cutoff/runId и selectedChats', () => {
  const { buildManifest } = core('plan')
  const cutoffMs = Date.parse('2026-11-23T04:45:00Z')
  const result = buildManifest([pin()], manifestOptions({ schemaVersion: 2, scope: 'all_history', cutoffMs, runId: 'run-abc' }))
  assert.equal(result.schemaVersion, 2)
  assert.equal(result.scope, 'all_history')
  assert.equal(result.cutoffMs, cutoffMs)
  assert.equal(result.runId, 'run-abc')
  // 0.6.1: глубина входит в ревизию запуска — plan несёт depthDays и границу
  // окна от cutoff, а не «глубину из настроек уже потом».
  assert.equal(result.depthDays, 7)
  assert.equal(result.windowStartMs, cutoffMs - 7 * 24 * 60 * 60 * 1000)
  assert.deepEqual(result.selectedChats, [{ pinId: 'p1', service: 'mm' }], 'selectedChats — ссылки pinId/service, без URL и проектов')
  assert.deepEqual(result.chats.map(chat => chat.pinId), ['p1'], 'полные данные чата остаются в chats')
  assert.equal(JSON.stringify(result).includes('undefined'), false)
})

test('manifest: глубина v2 ограничена 1..30, вне диапазона — 7', () => {
  // 0.6.1 (два ползунка): допустимая глубина 1..30 дней, иначе дефолт 7.
  const { buildManifest } = core('plan')
  const cutoffMs = Date.parse('2026-11-23T04:45:00Z')
  const depth = value => buildManifest([pin()], manifestOptions({ schemaVersion: 2, cutoffMs, runId: 'r', depthDays: value })).depthDays
  assert.equal(depth(1), 1)
  assert.equal(depth(30), 30)
  for (const bad of [0, -1, 31, 7.5, '7', null, undefined, Number.NaN]) {
    assert.equal(depth(bad), 7, JSON.stringify(bad))
  }
})

test('normalizePinIds: только строки, trim, дедуп, потолок 500', () => {
  const { normalizePinIds } = core('plan')
  assert.deepEqual(normalizePinIds([' a ', 'a', '', 'b', 42, null]), ['a', 'b'])
  assert.deepEqual(normalizePinIds('a'), [])
  assert.deepEqual(normalizePinIds(null), [])
  const many = Array.from({ length: 600 }, (_, index) => `p${index}`)
  const ids = normalizePinIds(many)
  assert.equal(ids.length, 500)
  assert.equal(ids[499], 'p499')
})

test('selectPins: пустой и неизвестный выбор — безопасный отказ', () => {
  const { buildManifest, selectPins } = core('plan')
  const manifest = buildManifest([pin({ id: 'p1' })], manifestOptions({ schemaVersion: 2, scope: 'all_history', cutoffMs: 1, runId: 'r' }))
  assert.deepEqual(selectPins(manifest, []), { ok: false, code: 'PINS_EMPTY' })
  assert.deepEqual(selectPins(manifest, ['  ', 42]), { ok: false, code: 'PINS_EMPTY' })
  assert.deepEqual(selectPins(manifest, ['nope']), { ok: false, code: 'PINS_NOT_FOUND' })
  assert.deepEqual(selectPins(null, ['p1']), { ok: false, code: 'PINS_EMPTY' })
})

test('selectPins: сужает chats, selectedChats и skipped до запрошенных пинов', () => {
  const { buildManifest, selectPins } = core('plan')
  const manifest = buildManifest([
    pin({ id: 'p1' }),
    pin({ id: 'p2', serviceId: 'max', url: 'https://web.max.ru/2' }),
    pin({ id: 'p3', mcpProject: '<bad>' })
  ], manifestOptions({ schemaVersion: 2, scope: 'all_history', cutoffMs: 1, runId: 'r' }))
  assert.deepEqual(manifest.skipped.map(item => item.pinId), ['p3'])
  const selected = selectPins(manifest, ['p1', 'p3'])
  assert.equal(selected.ok, true)
  assert.deepEqual(selected.manifest.chats.map(chat => chat.pinId), ['p1'])
  assert.deepEqual(selected.manifest.selectedChats.map(chat => chat.pinId), ['p1'])
  assert.deepEqual(selected.manifest.skipped.map(item => item.pinId), ['p3'])
  // Остальные поля плана не меняются.
  assert.equal(selected.manifest.runId, 'r')
  assert.equal(selected.manifest.exportDir, 'C:/exports')
})

test('groupByProject: чат в двух проектах входит в обе группы, projectless не входит', () => {
  const { groupByProject } = core('plan')
  const chatA = { pinId: 'a', projects: ['14544', '15955'] }
  const chatB = { pinId: 'b', projects: [], projectless: true }
  const groups = groupByProject([chatA, chatB])
  assert.deepEqual([...groups.keys()], ['14544', '15955'])
  assert.deepEqual(groups.get('14544'), [chatA])
  assert.deepEqual(groups.get('15955'), [chatA])
})

// --- main.js IPC: режимы all / pins / one-tg ------------------------------

function fakeChild(pid) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  const stdin = new EventEmitter()
  stdin.data = ''
  stdin.end = data => { stdin.data = String(data === undefined ? '' : data); return true }
  child.stdin = stdin
  child.pid = pid
  child.exitCode = null
  child.killed = false
  child.kill = () => { child.killed = true; child.exitCode = 0; return true }
  return child
}

function mainFixture(t, options = {}) {
  const dir = tempDir(t, 'app-export-ipc-')
  const profileDir = path.join(dir, 'profile')
  const outputDir = path.join(dir, 'output')
  fs.mkdirSync(profileDir, { recursive: true })
  fs.mkdirSync(outputDir, { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'config.json'), JSON.stringify(options.config || { services: [], pinned: [] }))

  const handlers = new Map()
  const spawns = []
  const children = []
  let ready = null
  const windows = []
  class FakeWindow {
    constructor() {
      this.webContents = { send() {}, setWindowOpenHandler() {} }
      windows.push(this)
    }
    on() {}
    loadFile() {}
    setBounds() {}
    maximize() {}
    setOverlayIcon() {}
    isMaximized() { return false }
    isDestroyed() { return false }
    isFocused() { return true }
    getBounds() { return { x: 0, y: 0, width: 1000, height: 800 } }
  }
  const electron = {
    app: {
      commandLine: { appendSwitch() {} },
      getPath: () => profileDir,
      getVersion: () => '0.5.6',
      getAppMetrics: () => [],
      on() {},
      requestSingleInstanceLock: () => true,
      setAppUserModelId() {},
      whenReady: () => ({ then(fn) { ready = fn; return { catch() {} } } })
    },
    BrowserWindow: FakeWindow,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    dialog: { showErrorBox() {}, showMessageBox: async () => ({ response: 1 }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePath: '' }) },
    nativeTheme: {},
    Menu: { setApplicationMenu() {} },
    shell: { openExternal() {}, openPath: async () => '' },
    session: { fromPartition: () => ({ setProxy() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) },
    webContents: { getAllWebContents: () => [] }
  }
  const childProcess = {
    spawn: (command, args) => {
      spawns.push({ command, args: Array.from(args || []) })
      const child = fakeChild(4321 + children.length)
      children.push(child)
      return child
    },
    execFile: (file, args, execOptions, callback) => {
      const cb = typeof execOptions === 'function' ? execOptions : callback
      setImmediate(() => { if (typeof cb === 'function') cb(Object.assign(new Error('secret not found'), { code: 1 }), '', '') })
      return { on() {} }
    }
  }
  const registryState = { path: path.join(dir, 'connectors.json'), value: options.registry || { version: 1, connectors: {} }, error: null }
  const registryStub = {
    defaultRegistryPath: () => registryState.path,
    loadRegistry: () => { if (registryState.error) throw registryState.error; return registryState.value },
    ALLOWED_ROOTS: []
  }
  // Локальные модули main.js ('./guest-notification-policy', './mcp-export/…')
  // резолвим от корня приложения, а не от каталога тестов.
  const appRequire = createRequire(path.join(root, 'main.js'))
  const context = vm.createContext({
    require(name) {
      if (name === 'electron') return electron
      if (name === 'child_process' || name === 'node:child_process') return childProcess
      if (name === './mcp-export/bridge/registry') return registryStub
      return appRequire(name)
    },
    process: { env: {}, pid: process.pid, platform: 'win32', execPath: process.execPath },
    __dirname: root,
    __filename: path.join(root, 'main.js'),
    console: { error() {}, warn() {}, log() {} },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setImmediate,
    URL
  })
  // P3-01: IPC принимает только webContents окна-оболочки (shellContents).
  // Стенд регистрирует свой sender тем же признаком членства; поведение
  // main.js не меняется — эпилог лишь отдаёт ссылку на WeakSet.
  vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8') + '\n;globalThis.__mainInternals = { shellContents };', context, { filename: path.join(root, 'main.js') })
  ready()
  const shellUrl = pathToFileURL(path.join(root, 'index.html')).href
  const shellFrame = { url: shellUrl }
  const shellSender = { getType: () => 'window', getURL: () => shellUrl, mainFrame: shellFrame, send() {} }
  context.__mainInternals.shellContents.add(shellSender)
  const shellEvent = { sender: shellSender, senderFrame: shellFrame }
  const invoke = (channel, ...args) => {
    const handler = handlers.get(channel)
    assert.ok(handler, 'канал ' + channel + ' не зарегистрирован')
    return handler(shellEvent, ...args)
  }
  return { dir, outputDir, profileDir, spawns, children, handlers, registryState, invoke }
}

const MM_A = { id: 'p1', serviceId: 'mm', url: 'https://mattermost.example.com/team/channels/general', title: 'Общий', mcpProject: '14544' }
const MM_B = { id: 'p2', serviceId: 'mm', url: 'https://mattermost.example.com/team/channels/other', title: 'Другой', mcpProject: '15955' }

function readManifest(fixture, spawnIndex = 0) {
  const spawn = fixture.spawns[spawnIndex]
  assert.ok(spawn, 'мост не запущен')
  const index = spawn.args.indexOf('--manifest')
  assert.ok(index >= 0, '--manifest отсутствует')
  assert.equal(spawn.args[index + 1], '-')
  const child = fixture.children[spawnIndex]
  assert.ok(child && child.stdin && child.stdin.data, 'manifest не передан в stdin моста')
  return JSON.parse(child.stdin.data)
}

function reportStub() {
  return { ok: true, exportedAt: '2026-11-23T12:00:00+07:00', files: [{ project: '14544', path: 'C:/out/a.md', count: 1 }], chats: [{ pinId: 'p1', service: 'mm', status: 'ok', code: null, coverage: 'full', count: 1 }], truncated: false, errors: [] }
}

function finishExport(fixture, spawnIndex = 0) {
  const child = fixture.children[spawnIndex]
  child.stdout.emit('data', JSON.stringify(reportStub()) + '\n')
  child.exitCode = 0
  child.emit('close', 0)
}

// main.js запускает мост отдельно на каждый чат (видимая часть v2): чтобы
// дождаться следующего spawn, закрываем текущий ребёнок и отдаём очередь.
async function finishAll(fixture, count) {
  for (let index = 0; index < count; index += 1) {
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(fixture.children[index], 'нет дочернего процесса ' + index)
    finishExport(fixture, index)
  }
}

test('A-03: план проверяет каталог через resolveExportDir и не требует лист заранее', async t => {
  const parent = fs.mkdtempSync(path.join(scratch, 'app-export-plan-dir-'))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const file = path.join(parent, 'not-a-dir.txt')
  fs.writeFileSync(file, 'x')
  const real = fs.mkdtempSync(path.join(parent, 'real-'))
  const link = path.join(parent, 'link')
  fs.symlinkSync(real, link, 'junction')
  t.after(() => { try { fs.unlinkSync(link) } catch {} })

  const fileFixture = mainFixture(t, { config: { mcpExportDir: file, services: [], pinned: [MM_A] } })
  const filePlan = await fileFixture.invoke('mcp:export-plan')
  assert.equal(filePlan.ok, true)
  assert.equal(filePlan.blocked, 'EXPORT_DIR_NOT_DIR')

  const linkFixture = mainFixture(t, { config: { mcpExportDir: link, services: [], pinned: [MM_A] } })
  const linkPlan = await linkFixture.invoke('mcp:export-plan')
  assert.equal(linkPlan.ok, true)
  assert.equal(linkPlan.blocked, 'EXPORT_DIR_NOT_CANONICAL')

  const missing = path.join(parent, 'missing', 'leaf')
  const missingFixture = mainFixture(t, { config: { mcpExportDir: missing, services: [], pinned: [MM_A] } })
  const missingPlan = await missingFixture.invoke('mcp:export-plan')
  assert.equal(missingPlan.ok, true)
  assert.equal(missingPlan.blocked, null, 'несуществующий лист создаст экспорт после проверок')
})

test('A-03: настройки каталога отклоняют файл и symlink, но принимают будущий каталог', async t => {
  const parent = fs.mkdtempSync(path.join(scratch, 'app-export-settings-dir-'))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const file = path.join(parent, 'not-a-dir.txt')
  fs.writeFileSync(file, 'x')
  const real = fs.mkdtempSync(path.join(parent, 'real-'))
  const link = path.join(parent, 'link')
  fs.symlinkSync(real, link, 'junction')
  t.after(() => { try { fs.unlinkSync(link) } catch {} })
  const fixture = mainFixture(t, { config: { mcpExportDir: '', services: [], pinned: [MM_A] } })

  const fileResult = await fixture.invoke('mcp:export-settings', { mcpExportDir: file })
  assert.equal(fileResult.ok, false)
  assert.equal(fileResult.code, 'EXPORT_DIR_NOT_DIR')
  const linkResult = await fixture.invoke('mcp:export-settings', { mcpExportDir: link })
  assert.equal(linkResult.ok, false)
  assert.equal(linkResult.code, 'EXPORT_DIR_NOT_CANONICAL')

  const missing = path.join(parent, 'new', 'leaf')
  const ok = await fixture.invoke('mcp:export-settings', { mcpExportDir: missing })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.plan.blocked, null)
  assert.equal(fixture.invoke && (await fixture.invoke('config:get')).mcpExportDir, missing)
})

test('A-03: запуск создаёт отсутствующий каталог после проверок', async t => {
  const parent = fs.mkdtempSync(path.join(scratch, 'app-export-create-dir-'))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const target = path.join(parent, 'nested', 'leaf')
  const fixture = mainFixture(t, { config: { mcpExportDir: target, services: [], pinned: [MM_A] } })
  const pending = fixture.invoke('mcp:export')
  const manifest = readManifest(fixture)
  assert.equal(manifest.exportDir, target)
  assert.equal(fs.existsSync(target), true, 'лист создан до запуска моста')
  assert.equal(fs.statSync(target).isDirectory(), true)
  finishExport(fixture)
  const result = await pending
  assert.equal(result.ok, true)

  const file = path.join(parent, 'file.txt')
  fs.writeFileSync(file, 'x')
  const fileFixture = mainFixture(t, { config: { mcpExportDir: file, services: [], pinned: [MM_A] } })
  const refused = await fileFixture.invoke('mcp:export')
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'EXPORT_DIR_NOT_DIR')
  assert.equal(fileFixture.spawns.length, 0)
})

test('IPC all: manifest из конфига, без mode, фильтр проектов работает', async t => {
  const fixture = mainFixture(t, { config: { mcpExportDir: path.join(scratch, 'app-export-ipc-out'), services: [], pinned: [MM_A, MM_B] } })
  const pending = fixture.invoke('mcp:export')
  // Видимая выгрузка идёт по одному чату за запуск моста; план содержит оба.
  const manifests = []
  for (let index = 0; index < 2; index += 1) {
    await new Promise(resolve => setImmediate(resolve))
    manifests.push(readManifest(fixture, index))
    finishExport(fixture, index)
  }
  await pending
  for (const manifest of manifests) {
    assert.equal(manifest.schemaVersion, 2)
    assert.equal(manifest.scope, 'all_history')
    assert.equal(manifest.chats.length, 1)
    // 0.6.1: selectedChats — минимальные ссылки pinId/service, а не копия чата.
    assert.deepEqual(manifest.selectedChats, manifest.chats.map(chat => ({ pinId: chat.pinId, service: chat.service })))
  }
  assert.deepEqual(manifests.map(manifest => manifest.chats[0].pinId), ['p1', 'p2'])
  assert.deepEqual(manifests[0].chats[0].projects, ['14544'])
  assert.deepEqual(manifests[1].chats[0].projects, ['15955'])
})

test('IPC pins: повтор сужает план до перечисленных pinIds', async t => {
  const fixture = mainFixture(t, { config: { mcpExportDir: path.join(scratch, 'app-export-ipc-pins-out'), services: [], pinned: [MM_A, MM_B] } })
  const pending = fixture.invoke('mcp:export', { mode: 'pins', pinIds: ['p2', 'p2', 'нет-такого'] })
  const manifest = readManifest(fixture)
  assert.deepEqual(manifest.chats.map(chat => chat.pinId), ['p2'])
  assert.deepEqual(manifest.selectedChats.map(chat => chat.pinId), ['p2'])
  assert.deepEqual(manifest.skipped, [])
  assert.equal(manifest.chats[0].projects[0], '15955')
  finishExport(fixture)
  await pending
})

test('IPC pins: пустой и неизвестный список не запускают мост', async t => {
  const fixture = mainFixture(t, { config: { mcpExportDir: path.join(scratch, 'app-export-ipc-pins-empty'), services: [], pinned: [MM_A] } })
  let result = await fixture.invoke('mcp:export', { mode: 'pins', pinIds: [] })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'PINS_EMPTY')
  result = await fixture.invoke('mcp:export', { mode: 'pins', pinIds: ['nope'] })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'PINS_NOT_FOUND')
  // P1-02: main проверяет форму запроса до плана — нестроковые pinIds дают
  // точный EXPORT_REQUEST_INVALID, пустой массив по-прежнему PINS_EMPTY.
  result = await fixture.invoke('mcp:export', { mode: 'pins', pinIds: [42, null] })
  assert.equal(result.code, 'EXPORT_REQUEST_INVALID')
  assert.equal(fixture.spawns.length, 0)
})

test('IPC one-tg: вне QA-снимка режим безопасно отклоняется, мост не запускается', async t => {
  const fixture = mainFixture(t, { config: { mcpExportDir: path.join(scratch, 'app-export-ipc-one-tg'), services: [], pinned: [MM_A] } })
  const result = await fixture.invoke('mcp:export', { mode: 'one-tg', pinId: 'p1' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'QA_SCOPE_BLOCKED')
  assert.equal(fixture.spawns.length, 0)
})

test('IPC all: экспорт без единого проекта отказывает NO_PROJECTS и сохраняет skipped', async t => {
  const fixture = mainFixture(t, {
    config: {
      mcpExportDir: path.join(scratch, 'app-export-ipc-no-projects'),
      services: [],
      pinned: [
        { id: 'p2', serviceId: 'mm', url: 'https://mattermost.example.com/team/channels/other', title: 'Без проекта', mcpProject: '' },
        { id: 'p3', serviceId: 'max', url: 'https://web.max.ru/3', title: 'MAX', mcpProject: '<bad>' }
      ]
    }
  })
  const result = await fixture.invoke('mcp:export')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NO_PROJECTS')
  assert.deepEqual(JSON.parse(JSON.stringify(result.skipped)).map(item => [item.pinId, item.code]), [['p3', 'bad_project']])
  assert.equal(fixture.spawns.length, 0)
})

test('IPC: аргументы renderer не подменяют exportDir, глубину и список чатов', async t => {
  const fixture = mainFixture(t, { config: { mcpExportDir: path.join(scratch, 'app-export-ipc-args'), mcpExportDepthDays: 30, services: [], pinned: [MM_A] } })
  const pending = fixture.invoke('mcp:export', { exportDir: 'C:/evil', depthDays: 1, chats: [{ pinId: 'evil' }] })
  const manifest = readManifest(fixture)
  assert.equal(manifest.exportDir, path.join(scratch, 'app-export-ipc-args'))
  assert.equal(manifest.schemaVersion, 2)
  // 0.6.1 (два ползунка): глубина из настроек входит в ревизию запуска.
  assert.equal(manifest.depthDays, 30)
  assert.deepEqual(manifest.chats.map(chat => chat.pinId), ['p1'])
  finishExport(fixture)
  await pending
})

test('IPC: каталог внутри профиля и относительный путь отклоняются EXPORT_DIR_FORBIDDEN', async t => {
  const fixture = mainFixture(t, { config: { mcpExportDir: '', services: [], pinned: [MM_A] } })
  for (const bad of [path.join(fixture.profileDir, 'exports'), 'relative/exports', fixture.profileDir]) {
    assert.equal(await fixture.invoke('config:save', { ...JSON.parse(JSON.stringify(await fixture.invoke('config:get'))), mcpExportDir: bad }), true)
    const result = await fixture.invoke('mcp:export')
    assert.equal(result.code, 'EXPORT_DIR_FORBIDDEN', bad)
  }
  assert.equal(fixture.spawns.length, 0)
})
