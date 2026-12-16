// P3-05: имя файла выгрузки не должно проходить генератор и падать на записи.
// Проверяем: серия внутренних точек сжимается (обычная пунктуация не даёт
// позднего EXPORT_NAME_INVALID), пустые сегменты не оставляют пустых частей,
// суффиксы коллизий и длинные имена остаются в бюджете, прежние имена не
// меняются, а строгая проверка компонента пути на границе записи сохранена.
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
const naming = require(path.join(root, 'mcp-export', 'core', 'naming.js'))
const { writeFileAtomic } = require(path.join(root, 'mcp-export', 'core', 'write.js'))
const bridgeMain = require(path.join(root, 'mcp-export', 'bridge', 'main.js'))

const DATE = new Date('2026-11-24T12:00:00+07:00')
const NOW_MS = Date.parse('2026-11-23T12:00:00+07:00')
const NOW = new Date(NOW_MS)
const STAMP = '_24112026.md'

function tempDir(t, prefix = 'p305-naming-') {
  const dir = fs.mkdtempSync(path.join(scratchRoot, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function manifestV2(exportDir, chats) {
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: NOW_MS,
    runId: 'p305-run',
    exportedAt: '2026-11-23T12:00:00+07:00',
    exportDir,
    chatMessageLimit: 200,
    chats
  }
}

function messageFor(service, chatId, pinId, text) {
  return {
    service,
    chatId,
    messageId: service + ':' + pinId,
    timestamp: '2026-11-22T10:00:00+07:00',
    author: 'Иван',
    text,
    links: []
  }
}

/* ---------- генератор имени ---------- */

test('P3-05 имя: внутренние «..» сжимаются и запись не отказывает', t => {
  const { fileNameFromTitle, isSafeFileName } = naming
  const dir = tempDir(t)
  const cases = [
    ['Итоги.. за неделю', {}, 'Итоги. за неделю' + STAMP],
    ['a...b', {}, 'a.b' + STAMP],
    ['a..b..c', {}, 'a.b.c' + STAMP],
    ['Чат', { annotation: 'созвон.. итог' }, 'Чат_созвон. итог' + STAMP],
    ['Чат', { mcpProject: 'НЭСК.. Портал' }, 'НЭСК. Портал_Чат' + STAMP],
    ['  ..  ', { pinId: 'p9' }, 'chat-p9' + STAMP]
  ]
  for (const [title, options, expected] of cases) {
    const name = fileNameFromTitle(title, DATE, options)
    assert.equal(name, expected, JSON.stringify([title, options]))
    assert.equal(name.includes('..'), false, 'в имени нет серии точек: ' + name)
    assert.equal(isSafeFileName(name), true, 'имя пригодно до записи: ' + name)
    // Та же проверка, что отвергла бы имя после сбора данных, теперь проходит.
    const written = writeFileAtomic(dir, name, 'текст')
    assert.equal(fs.readFileSync(written, 'utf8'), 'текст')
  }
})

test('P3-05 имя: пустые сегменты не оставляют пустых частей имени', () => {
  const { fileNameFromTitle } = naming
  assert.equal(fileNameFromTitle('Чат', DATE, { mcpProject: ' , , ', annotation: '   ' }), 'Чат' + STAMP)
  assert.equal(fileNameFromTitle('Чат', DATE, { service: 'mm', mcpProject: '', annotation: null }), 'Mattermost_Чат' + STAMP)
  assert.equal(fileNameFromTitle('   ', DATE, { pinId: 'p9' }), 'chat-p9' + STAMP)
  assert.equal(fileNameFromTitle('', DATE, {}), 'chat-unknown' + STAMP)
  // Хвостовые запятые не создают «пустых» проектов и лишних подчёркиваний.
  assert.equal(fileNameFromTitle('Чат', DATE, { mcpProject: '14544, ,' }), '14544_Чат' + STAMP)
})

test('P3-05 имя: суффиксы коллизий продолжаются и остаются безопасными', () => {
  const { fileNameFromTitle, isSafeFileName } = naming
  const used = new Set(['Дубль' + STAMP])
  assert.equal(fileNameFromTitle('Дубль', DATE, { used }), 'Дубль_24112026-2.md')
  assert.equal(fileNameFromTitle('Дубль', DATE, { used }), 'Дубль_24112026-3.md')
  assert.equal(fileNameFromTitle('Дубль', DATE, { used }), 'Дубль_24112026-4.md')
  // Заполненная история не ломает нумерацию и не выходит за бюджет.
  const busy = new Set(['Дубль' + STAMP, 'Дубль_24112026-2.md', 'Дубль_24112026-3.md', 'Дубль_24112026-4.md', 'Дубль_24112026-5.md'])
  const next = fileNameFromTitle('Дубль', DATE, { used: busy })
  assert.equal(next, 'Дубль_24112026-6.md')
  assert.equal(isSafeFileName(next), true)
  assert.equal(busy.has(next), true, 'имя занято в наборе этого прогона')
  // Без набора имя не получает суффикс.
  assert.equal(fileNameFromTitle('Дубль', DATE, {}), 'Дубль' + STAMP)
})

test('P3-05 имя: длинные имена укладываются в предел и остаются записываемыми', t => {
  const { fileNameFromTitle, isSafeFileName, MAX_BASE } = naming
  const dir = tempDir(t)
  const projects = Array.from({ length: 20 }, (_, index) => String(15000 + index)).join(',')
  const long = fileNameFromTitle('я'.repeat(400), DATE, { annotation: 'к'.repeat(400), mcpProject: projects })
  assert.ok(long.length <= MAX_BASE + 3, 'имя без .md не длиннее предела: ' + long.length)
  assert.ok(long.endsWith(STAMP), long)
  assert.equal(long.includes('..'), false)
  assert.equal(isSafeFileName(long), true)
  assert.doesNotThrow(() => writeFileAtomic(dir, long, 'текст'))
  // Комментарий уходит первым, название чата остаётся, хвост из точек не висит.
  const cut = fileNameFromTitle('a'.repeat(79) + '..bbbb', DATE, {})
  assert.equal(cut, 'a'.repeat(79) + STAMP)
  // Экстремально длинный список проектов режется по целым элементам, первый цел.
  const extreme = fileNameFromTitle('Чат', DATE, { mcpProject: Array.from({ length: 40 }, (_, index) => String(100000 + index)).join(',') })
  assert.ok(extreme.length <= MAX_BASE + 3, extreme)
  assert.ok(extreme.startsWith('100000_'), 'первый проект сохранён: ' + extreme)
  assert.ok(extreme.includes('…'), 'сокращение списка помечено: ' + extreme)
  assert.equal(isSafeFileName(extreme), true)
  assert.doesNotThrow(() => writeFileAtomic(dir, extreme, 'текст'))
})

test('P3-05 имя: существующие имена не меняются', () => {
  const { fileNameFromTitle, MAX_BASE } = naming
  assert.equal(fileNameFromTitle('Саша Любимый сын', DATE, {}), 'Саша Любимый сын' + STAMP)
  assert.equal(fileNameFromTitle('a/b:c*d?', DATE, {}), 'a-b-c-d' + STAMP)
  assert.equal(fileNameFromTitle('Саша', DATE, { service: 'tg' }), 'Telegram_Саша' + STAMP)
  assert.equal(fileNameFromTitle('Общий', DATE, { service: 'mm' }), 'Mattermost_Общий' + STAMP)
  assert.equal(fileNameFromTitle('Яндекс', DATE, { service: 'ydx' }), 'Yandex_Яндекс' + STAMP)
  assert.equal(fileNameFromTitle('Чат', DATE, {}), 'Чат' + STAMP)
  // Одиночные точки — обычная пунктуация: они сохраняются.
  assert.equal(fileNameFromTitle('1.2.3', DATE, {}), '1.2.3' + STAMP)
  assert.equal(fileNameFromTitle('Проект…', DATE, {}), 'Проект…' + STAMP)
  assert.equal(fileNameFromTitle('14544', DATE, { mcpProject: '14544', annotation: 'итоги' }), '14544_14544_итоги' + STAMP)
  assert.equal(MAX_BASE, 120)
})

/* ---------- проверка до сбора и строгая граница записи ---------- */

test('P3-05 проверка имени совпадает с границей записи', t => {
  const { fileNameFromTitle, isSafeFileName } = naming
  const dir = tempDir(t)
  const unsafe = ['', '../x.md', 'folder/x.md', 'folder\\x.md', 'bad..md', path.resolve(dir, 'x.md')]
  for (const name of unsafe) {
    assert.equal(isSafeFileName(name), false, 'проверка до сбора отвергает: ' + JSON.stringify(name))
    assert.throws(() => writeFileAtomic(dir, name, 'текст'), /EXPORT_NAME_INVALID/, 'граница записи отвергает: ' + JSON.stringify(name))
  }
  // Всё, что генератор отдаёт, проходит обе проверки.
  for (const title of ['a..b', '..x', 'x..', 'a/b/../c', 'C:\\temp\\x', 'a\u0000b']) {
    const name = fileNameFromTitle(title, DATE, {})
    assert.equal(isSafeFileName(name), true, JSON.stringify([title, name]))
    assert.doesNotThrow(() => writeFileAtomic(dir, name, 'текст'), JSON.stringify(name))
  }
  assert.deepEqual(fs.readdirSync(dir).filter(entry => entry.includes('.tmp-')), [])
})

/* ---------- мост: имя проверяется до сбора ---------- */

test('P3-05 мост: «..» в названии чата не даёт отказа после сбора', async t => {
  const dir = tempDir(t, 'p305-out-')
  let collected = 0
  const chat = {
    pinId: 'mm-1',
    service: 'mm',
    chatId: 'team/general',
    title: 'Итоги.. за неделю',
    url: 'mattermost://team/general',
    mcpProject: '14544',
    annotation: 'сводка.. за месяц',
    projects: ['14544']
  }
  const report = await bridgeMain.runExport(manifestV2(dir, [chat]), {
    adapters: {
      mm: async () => {
        collected += 1
        return {
          messages: [messageFor('mm', 'team/general', 'mm-1', 'привет')],
          coverage: 'full',
          reason: null
        }
      }
    },
    createClient: () => ({ async request() { return { structuredContent: { timezone: 'UTC' } } }, async close() {} }),
    log: () => {},
    now: NOW
  })
  assert.deepEqual(report.errors, [], JSON.stringify(report.errors))
  assert.equal(collected, 1, 'источник прочитан один раз')
  assert.equal(report.chats.length, 1)
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.files.length, 1)
  const name = path.basename(report.files[0].path)
  assert.equal(name, 'Mattermost_14544_Итоги. за неделю_сводка. за месяц_23112026.md')
  assert.equal(name.includes('..'), false)
  assert.equal(fs.existsSync(report.files[0].path), true, 'файл записан')
  // Имя нормализовано, а текст документа сохраняет исходное название чата.
  assert.ok(fs.readFileSync(report.files[0].path, 'utf8').includes('Итоги.. за неделю'))
})

test('P3-05 мост: непригодное имя отсекает чат до чтения источника', async t => {
  const dir = tempDir(t, 'p305-out-')
  let collected = 0
  const chat = {
    pinId: 'mm-2',
    service: 'mm',
    chatId: 'team/general',
    title: 'Годовой отчёт',
    url: 'mattermost://team/general',
    projects: ['14544']
  }
  const report = await bridgeMain.runExport(manifestV2(dir, [chat]), {
    // Имя, которое прошло бы генератор, но не проходит проверку пути: проверка
    // до сбора обязана отсечь чат, не дожидаясь отказа на записи.
    nameFromTitle: () => '../внешний' + STAMP,
    adapters: {
      mm: async () => {
        collected += 1
        return { messages: [messageFor('mm', 'team/general', 'mm-2', 'привет')], coverage: 'full', reason: null }
      }
    },
    createClient: () => ({ async request() { return { structuredContent: { timezone: 'UTC' } } }, async close() {} }),
    log: () => {},
    now: NOW
  })
  assert.equal(collected, 0, 'сбор не начинался')
  assert.equal(report.files.length, 0)
  assert.equal(report.chats.length, 1)
  assert.equal(report.chats[0].status, 'error')
  assert.equal(report.chats[0].code, 'EXPORT_NAME_INVALID')
  assert.deepEqual(report.errors.map(error => error.code), ['EXPORT_NAME_INVALID'])
  assert.deepEqual(fs.readdirSync(dir), [], 'в каталог ничего не записано')
})

test('P3-05 мост: записано ровно то имя, что проверено до сбора', async t => {
  const dir = tempDir(t, 'p305-out-')
  const chat = {
    pinId: 'max-1',
    service: 'max',
    chatId: '777',
    title: 'План.. 2027',
    url: 'https://web.max.ru/777',
    mcpProject: '14544',
    projects: ['14544'],
    prefetched: {
      messages: [messageFor('max', '777', 'max-1', 'сообщение')],
      coverage: 'full',
      status: 'ok',
      code: null
    }
  }
  const report = await bridgeMain.runExport(manifestV2(dir, [chat]), { log: () => {}, now: NOW })
  assert.deepEqual(report.errors, [])
  const planned = naming.fileNameFromTitle(chat.title, NOW, {
    pinId: chat.pinId,
    service: chat.service,
    mcpProject: chat.mcpProject,
    annotation: ''
  })
  assert.equal(path.basename(report.files[0].path), planned)
  assert.equal(planned, 'MAX_14544_План. 2027_23112026.md')
  assert.equal(fs.existsSync(path.join(dir, planned)), true)
})
