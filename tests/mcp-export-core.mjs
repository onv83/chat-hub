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

function core(name) {
  return require(path.join(root, 'mcp-export', 'core', name + '.js'))
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratch, 'mcp-export-core-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('A-12: limitFromEnv сужает предел, но не расширяет его', () => {
  const { limitFromEnv } = core('byte-stream')
  const key = 'CHATHUB_TEST_A12_LIMIT'
  const previous = process.env[key]
  try {
    process.env[key] = '32'
    assert.equal(limitFromEnv(key, 64), 32)
    process.env[key] = '128'
    assert.equal(limitFromEnv(key, 64), 64, 'значение выше fallback ограничено')
    process.env[key] = '0'
    assert.equal(limitFromEnv(key, 64), 64)
    process.env[key] = 'мусор'
    assert.equal(limitFromEnv(key, 64), 64)
    delete process.env[key]
    assert.equal(limitFromEnv(key, 64), 64)
  } finally {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
})

// Код отказа записи ровно так, как его увидит отчёт моста: describeWriteError
// для своих отказов и общий EXPORT_WRITE_FAILED для всего остального. Пока
// каталожные отказы бросались обычным new Error, сюда попадал общий код.
function errorCode(run) {
  try {
    run()
  } catch (error) {
    const detail = core('write').describeWriteError(error)
    return detail ? detail.code : 'EXPORT_WRITE_FAILED'
  }
  return null
}

function section(overrides = {}) {
  return {
    service: 'mm',
    title: 'Общий',
    url: 'https://mm.example.test/team/channels/general',
    from: '2026-11-16T04:45:00Z',
    to: '2026-11-23T04:45:00Z',
    messages: [],
    ...overrides
  }
}

test('Пустое и отсутствующее mcpProject даёт пустые списки', () => {
  const { parseProjects } = core('projects')
  for (const raw of ['', ' , , ', null, undefined]) {
    assert.deepEqual(parseProjects(raw), { projects: [], rejected: [] })
  }
})

test('Проекты нормализуются с сохранением порядка и без дубликатов', () => {
  const { parseProjects } = core('projects')
  assert.deepEqual(parseProjects(' 14544,   15955 ,14544,  16000   '), {
    projects: ['14544', '15955', '16000'],
    rejected: []
  })
  assert.deepEqual(parseProjects('14544, 15955').projects, ['14544', '15955'])
})

test('Буквенные и смешанные проекты нормализуются вместе с числовыми', () => {
  const { parseProjects } = core('projects')
  assert.deepEqual(parseProjects(' проект а , НЭСК   Портал-ЮГ , 9421,9422,9423 '), {
    projects: ['проект а', 'НЭСК Портал-ЮГ', '9421', '9422', '9423'],
    rejected: []
  })
  assert.deepEqual(parseProjects('12345678901,14 544, 0'), {
    projects: ['14 544', '0'],
    rejected: ['12345678901']
  })
  assert.deepEqual(parseProjects('1234567890').projects, ['1234567890'])
})

test('Опасные для имени файла метки попадают в rejected', () => {
  const { parseProjects } = core('projects')
  assert.deepEqual(parseProjects('проект а,<bad>,a/b,a\\\\b,..,CON,https://example.test/x,\u0000project'), {
    projects: ['проект а'],
    rejected: ['<bad>', 'a/b', 'a\\\\b', '..', 'CON', 'https://example.test/x', '\u0000project']
  })
})

test('Числовое mcpProject преобразуется в строку', () => {
  const { parseProjects } = core('projects')
  assert.deepEqual(parseProjects(14544), { projects: ['14544'], rejected: [] })
})

test('Идентификатор MAX берётся из последнего непустого сегмента URL', () => {
  const { deriveChatId } = core('plan')
  assert.equal(deriveChatId('max', 'https://web.max.ru/123456'), '123456')
  assert.equal(deriveChatId('max', 'https://web.max.ru/chats/123456/?from=pin'), '123456')
})

test('Идентификаторы Mattermost сохраняют команду, канал и собеседника', () => {
  const { deriveChatId } = core('plan')
  assert.equal(deriveChatId('mm', 'https://mm.example.test/astra/channels/town-square'), 'astra/town-square')
  assert.equal(deriveChatId('mm', 'https://mm.example.test/astra/messages/@ivan'), 'astra/@ivan')
})

test('Неподдерживаемый URL или сервис не даёт идентификатора чата', () => {
  const { deriveChatId } = core('plan')
  assert.equal(deriveChatId('max', 'https://web.max.ru/'), null)
  assert.equal(deriveChatId('mm', 'https://mm.example.test/astra/channels/general/extra'), null)
  assert.equal(deriveChatId('mm', 'не URL'), null)
  assert.equal(deriveChatId('zoom', 'https://zoom.example.test/j/123'), null)
})

test('Имя файла для чата без проекта: санитизация, обрезка и коллизии', () => {
  const { fileNameFromTitle } = core('naming')
  const date = new Date('2026-11-24T12:00:00+07:00')
  const used = new Set()
  assert.equal(fileNameFromTitle('Алекс (сын)', date, { used }), 'Алекс (сын)_24112026.md')
  assert.equal(fileNameFromTitle('a/b:c*d?', date), 'a-b-c-d_24112026.md')
  assert.equal(fileNameFromTitle('   ', date, { pinId: 'p9' }), 'chat-p9_24112026.md')
  const first = fileNameFromTitle('Дубль', date, { used })
  const second = fileNameFromTitle('Дубль', date, { used })
  assert.equal(first, 'Дубль_24112026.md')
  assert.equal(second, 'Дубль_24112026-2.md')
})

test('Имя файла включает мессенджер: Telegram/Mattermost/MAX/Yandex', () => {
  const { fileNameFromTitle } = core('naming')
  const { fileName } = core('markdown')
  const date = new Date('2026-11-24T12:00:00+07:00')
  assert.equal(fileNameFromTitle('Алекс', date, { service: 'tg' }), 'Telegram_Алекс_24112026.md')
  assert.equal(fileNameFromTitle('Общий', date, { service: 'mm' }), 'Mattermost_Общий_24112026.md')
  assert.equal(fileNameFromTitle('Яндекс', date, { service: 'ydx' }), 'Yandex_Яндекс_24112026.md')
  assert.equal(fileNameFromTitle('Чат', date), 'Чат_24112026.md', 'без сервиса — прежнее имя')
  assert.equal(fileName('14544', new Date('2026-12-31T16:59:59.999Z'), 'mm'), 'Mattermost_14544_31122026.md')
  assert.equal(fileName('14544', new Date('2026-12-31T17:00:00Z'), 'tg'), 'Telegram_14544_01012027.md')
})

test('exportAll: манифест берёт чаты без проекта и помечает projectless', () => {
  const { buildManifest } = core('plan')
  const pins = [
    { id: 'a', serviceId: 'max', title: 'С проектом', url: 'https://web.max.ru/1', mcpProject: '14544' },
    { id: 'b', serviceId: 'max', title: 'Без проекта', url: 'https://web.max.ru/2' }
  ]
  const now = new Date('2026-11-24T12:00:00+07:00')
  const off = buildManifest(pins, { exportDir: 'C:/x', depthDays: 7, now })
  assert.equal(off.chats.length, 1)
  const on = buildManifest(pins, { exportDir: 'C:/x', depthDays: 7, now, exportAll: true })
  assert.equal(on.chats.length, 2)
  const projectless = on.chats.find(chat => chat.pinId === 'b')
  assert.equal(projectless.projectless, true)
  assert.deepEqual(projectless.projects, [])
})

test('Telegram: якорь пина даёт идентификатор чата', () => {
  const { deriveChatId } = core('plan')
  assert.equal(deriveChatId('tg', 'https://web.telegram.org/k/#@ivan_petrov'), '@ivan_petrov')
  assert.equal(deriveChatId('tg', 'https://web.telegram.org/k/#-1001234567890'), '-1001234567890')
  assert.equal(deriveChatId('tg', 'https://web.telegram.org/k/'), null)
})

test('Манифест содержит только привязанные чаты и пропускает невалидный проект', () => {
  const { buildManifest } = core('plan')
  const pins = [
    { id: 'p1', serviceId: 'mm', title: 'Общий', url: 'https://mm.example.test/team/channels/general', mcpProject: '14544, 15955' },
    { id: 'empty', serviceId: 'max', url: 'https://web.max.ru/2', mcpProject: '  ' },
    { id: 'absent', serviceId: 'max', url: 'https://web.max.ru/3' },
    { id: 'bad', serviceId: 'max', title: 'Личный', url: 'https://web.max.ru/4', mcpProject: '<bad>' }
  ]
  const result = buildManifest(pins, {
    exportDir: 'C:/exports',
    depthDays: 7,
    now: new Date('2026-11-23T04:45:36Z')
  })
  assert.equal(result.exportedAt, '2026-11-23T11:45:36+07:00')
  assert.equal(result.depthDays, 7)
  assert.equal(result.exportDir, 'C:/exports')
  assert.deepEqual(result.chats, [{
    pinId: 'p1',
    service: 'mm',
    chatId: 'team/general',
    title: 'Общий',
    url: 'https://mm.example.test/team/channels/general',
    projects: ['14544', '15955'],
    mcpProject: '14544, 15955'
  }])
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].pinId, 'bad')
  assert.equal(result.skipped[0].code, 'bad_project')
})

test('Текстовая метка MAX проходит манифест, группировку и имя файла', () => {
  const { buildManifest, groupByProject } = core('plan')
  const { fileName } = core('markdown')
  const result = buildManifest([
    { id: 'text', serviceId: 'max', title: 'Проект А', url: 'https://web.max.ru/-81388753948039', mcpProject: '  проект а  ' }
  ], {
    exportDir: 'C:/exports',
    depthDays: 7,
    now: new Date('2026-12-03T12:00:00+07:00')
  })
  assert.deepEqual(result.chats[0].projects, ['проект а'])
  assert.deepEqual(result.skipped, [])
  const groups = groupByProject(result.chats)
  assert.deepEqual([...groups.keys()], ['проект а'])
  assert.equal(fileName('проект а', new Date('2026-12-03T12:00:00+07:00')), 'проект а_03122026.md')
  assert.equal(fileName('проект а', new Date('2026-12-03T12:00:00+07:00'), 'max'), 'MAX_проект а_03122026.md')
})

test('Группировка сохраняет числовую и текстовую метки одного чата', () => {
  const { groupByProject } = core('plan')
  const groups = groupByProject([{ chatId: 'c', projects: ['9421', 'проект а', '9422'] }])
  assert.deepEqual([...groups.keys()], ['9421', 'проект а', '9422'])
})
test('Группировка по проектам сохраняет порядок первого появления', () => {
  const { groupByProject } = core('plan')
  const chats = [
    { chatId: 'a', projects: ['15955', '14544'] },
    { chatId: 'b', projects: ['14544'] },
    { chatId: 'c', projects: ['100', '15955'] }
  ]
  const groups = groupByProject(chats)
  assert.deepEqual([...groups.keys()], ['15955', '14544', '100'])
  assert.deepEqual(groups.get('14544').map(chat => chat.chatId), ['a', 'b'])
  assert.deepEqual(groups.get('15955').map(chat => chat.chatId), ['a', 'c'])
})

test('Отрендеренное окно MAX всегда имеет покрытие window', () => {
  const { classifyCoverage } = core('coverage')
  assert.equal(classifyCoverage({ kind: 'window', limit: 0, count: 0, oldestTs: 0, windowStartMs: 1 }), 'window')
  assert.equal(classifyCoverage({ kind: 'window', limit: 100, count: 100, oldestTs: 200, windowStartMs: 100 }), 'window')
})

test('Незаполненная страница Mattermost означает полное покрытие', () => {
  const { classifyCoverage } = core('coverage')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 99, oldestTs: 50, windowStartMs: 100 }), 'full')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 100, oldestTs: 100, windowStartMs: 100 }), 'full')
})

test('Заполненная страница с сообщениями новее окна обрезана', () => {
  const { classifyCoverage } = core('coverage')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 101, oldestTs: 101, windowStartMs: 100 }), 'truncated')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 100, oldestTs: 99, windowStartMs: 100 }), 'full')
})

test('Границы глубины 1, 3, 7 и 30 дней участвуют в классификации окна', () => {
  const { classifyCoverage } = core('coverage')
  const now = Date.parse('2026-11-23T04:45:00Z')
  for (const depthDays of [1, 3, 7, 30]) {
    const windowStartMs = now - depthDays * 24 * 60 * 60 * 1000
    const base = { kind: 'paged', limit: 100, count: 100, windowStartMs }
    assert.equal(classifyCoverage({ ...base, oldestTs: windowStartMs }), 'full')
    assert.equal(classifyCoverage({ ...base, oldestTs: windowStartMs - 1 }), 'full')
    assert.equal(classifyCoverage({ ...base, oldestTs: windowStartMs + 1 }), 'truncated')
  }
})

test('Дедупликация использует service, chatId и messageId и хранит первое вхождение', () => {
  const { dedupeMessages } = core('dedupe')
  const messages = [
    { service: 'mm', chatId: 'team/general', messageId: '1', timestamp: 300, text: 'первый' },
    { service: 'mm', chatId: 'team/general', messageId: '1', timestamp: 100, text: 'дубликат' },
    { service: 'max', chatId: 'team/general', messageId: '1', timestamp: 200, text: 'другой сервис' },
    { service: 'mm', chatId: 'team/other', messageId: '1', timestamp: 100, text: 'другой чат' },
    { service: 'mm', chatId: 'team/general', messageId: '2', timestamp: 250, text: 'другое сообщение' }
  ]
  const result = dedupeMessages(messages)
  assert.equal(result.length, 4)
  assert.equal(result.find(message => message.service === 'mm' && message.chatId === 'team/general' && message.messageId === '1').text, 'первый')
  assert.ok(result.some(message => message.text === 'другой сервис'))
  assert.ok(result.some(message => message.text === 'другой чат'))
})

test('После дедупликации сообщения сортируются по времени стабильно', () => {
  const { dedupeMessages } = core('dedupe')
  const messages = [
    { service: 'mm', chatId: 'c', messageId: '3', timestamp: 300 },
    { service: 'mm', chatId: 'c', messageId: '1', timestamp: 100 },
    { service: 'mm', chatId: 'c', messageId: '2a', timestamp: 200 },
    { service: 'mm', chatId: 'c', messageId: '2b', timestamp: 200 }
  ]
  assert.deepEqual(dedupeMessages(messages).map(message => message.messageId), ['1', '2a', '2b', '3'])
})

test('manifest reports each rejected project binding while retaining safe projects', () => {
  const { buildManifest } = core('plan')
  const pin = { id: 'p', serviceId: 'tg', url: 'https://web.telegram.org/k/#@test', title: 'test' }
  const options = { now: new Date('2026-01-01T00:00:00Z'), depthDays: 7, exportDir: 'C:/x' }
  const mixed = buildManifest([{ ...pin, mcpProject: 'Valid, BAD/label' }], options)
  assert.deepEqual(mixed.chats[0].projects, ['Valid'])
  assert.equal(mixed.skipped.length, 1)
  assert.equal(mixed.skipped[0].code, 'bad_project')
  assert.ok(mixed.skipped[0].reason)
  const invalid = buildManifest([{ ...pin, mcpProject: 'BAD/label' }], options)
  assert.equal(invalid.chats.length, 0)
  assert.equal(invalid.skipped[0].code, 'bad_project')
})

test('delta rejected bindings identify each label without exposing controls', () => {
  const { buildManifest } = core('plan')
  const options = { now: new Date('2026-01-01T00:00:00Z'), depthDays: 7, exportDir: 'C:/x' }
  const pin = { id: 'p', serviceId: 'tg', url: 'https://web.telegram.org/k/#@test', title: 'test', mcpProject: 'Valid, BAD/label, /other, bad\u0001value' }
  const result = buildManifest([pin], options)
  assert.deepEqual(result.chats[0].projects, ['Valid'])
  assert.equal(result.skipped.length, 3)
  assert.match(result.skipped[0].reason, /BAD\/label/)
  assert.match(result.skipped[1].reason, /\/other/)
  assert.doesNotMatch(result.skipped[2].reason, /\u0001/)
  assert.notEqual(result.skipped[1].reason, result.skipped[2].reason)
})

test('delta coverage identifies full truncated window and empty partial', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({ project: 'P', exportedAt: '2026-01-01T00:00:00Z', depthDays: 7,
    chatSections: [section({ title: 'Full', coverage: 'full' }), section({ title: 'Trunc', coverage: 'truncated', reason: 'page 2' }), section({ title: 'Window', coverage: 'window', reason: 'visible only' })],
    chatResults: [{ pinId: 'empty-pin', title: 'Empty', service: 'mm', status: 'skipped', coverage: 'truncated', reason: 'page 4' }]
  })
  for (const value of ['coverage: full', 'coverage: truncated', 'coverage: window', 'page 2', 'visible only', 'Empty', 'page 4']) assert.ok(output.includes(value), value)
  assert.ok(output.includes('partial: true'))
})

test('Имя файла использует дату Новосибирска, включая 31 декабря и полночь', () => {
  const { fileName, localDateStamp } = core('markdown')
  assert.equal(localDateStamp(new Date('2026-12-31T10:15:00Z')), '31122026')
  assert.equal(fileName('14544', new Date('2026-12-31T16:59:59.999Z')), '14544_31122026.md')
  assert.equal(fileName('14544', new Date('2026-12-31T17:00:00Z')), '14544_01012027.md')
})

test('message timestamps use confirmed timezone or preserve explicit offset', () => {
  const { formatTimestamp } = core('markdown')
  const iso = '2026-11-23T04:05:09.123Z'
  assert.equal(formatTimestamp(iso, 'UTC'), '2026-11-23 04:05 UTC')
  assert.equal(formatTimestamp(iso, 'Europe/Moscow'), '2026-11-23 07:05 Europe/Moscow')
  assert.equal(formatTimestamp('2026-11-23T09:35:09+05:30'), '2026-11-23 09:35 +05:30')
  assert.equal(formatTimestamp('2026-11-23T04:05:09'), '—')
})

test('Метка времени сохраняет смещение ISO и явно отмечает неизвестную зону эпохи', () => {
  const { formatTimestamp } = core('markdown')
  const iso = '2026-11-23T04:05:09Z'
  assert.equal(formatTimestamp(iso), '2026-11-23 04:05 Z')
  assert.equal(formatTimestamp(Date.parse(iso)), '2026-11-23 04:05 UTC (исходная зона неизвестна)')
})

test('Telegram печатает местное время файла со смещением и заполненного автора', () => {
  const { formatTimestamp, renderProjectFile } = core('markdown')
  // Живая приёмка: строки TG уходили как «2026-12-16 07:43 UTC (исходная зона
  // неизвестна)». Источник отдаёт epoch, поэтому печатается зона файла.
  assert.equal(formatTimestamp('2026-12-16T07:43:00Z', null, 'tg'), '2026-12-16 14:43 +07:00')
  assert.equal(formatTimestamp(Date.parse('2026-12-16T07:43:00Z'), null, 'tg'), '2026-12-16 14:43 +07:00')
  assert.equal(formatTimestamp('2026-12-16T07:43:59.999Z', null, 'tg'), '2026-12-16 14:43 +07:00')
  // Явное чужое смещение приводится к зоне файла, а не печатается как есть.
  assert.equal(formatTimestamp('2026-12-16T09:43:00+05:00', null, 'tg'), '2026-12-16 11:43 +07:00')

  const output = renderProjectFile({
    project: '14542', exportedAt: '2026-12-16T20:27:33+07:00', depthDays: 7,
    chatSections: [section({
      service: 'tg', title: 'Рабочий чат', url: 'https://web.telegram.org/k/#-1001',
      from: '2026-12-16T07:43:00Z', to: '2026-12-16T08:41:00Z',
      messages: [
        { service: 'tg', chatId: '-1001', messageId: 'tg:id:1', author: 'Иванов Иван', timestamp: '2026-12-16T07:43:00Z', text: 'добрый день', links: [] },
        // Автор не пришёл из данных сообщения — ячейка не должна быть пустой.
        { service: 'tg', chatId: '-1001', messageId: 'tg:id:2', author: '', timestamp: '2026-12-16T08:41:00Z', text: 'без автора', links: [] }
      ]
    })]
  })
  assert.ok(output.includes('| 2026-12-16 14:43 +07:00 | Иванов Иван | добрый день | tg:id:1 |'), output)
  assert.ok(output.includes('| 2026-12-16 15:41 +07:00 | — | без автора | tg:id:2 |'), output)
  assert.ok(output.includes('Диапазон: 2026-12-16 14:43 +07:00 — 2026-12-16 15:41 +07:00'))
  assert.equal(output.includes('исходная зона неизвестна'), false)
  for (const row of output.split('\n').filter(line => line.startsWith('| 20'))) {
    const cells = row.split('|').map(cell => cell.trim())
    assert.notEqual(cells[2], '', 'автор не должен быть пустым: ' + row)
  }
})

test('Телемост печатает местное время файла с явным смещением, как MM/MAX', () => {
  const { formatTimestamp, renderProjectFile } = core('markdown')
  // created_at коннектора — UTC; в файле он должен стать местным +07:00.
  assert.equal(formatTimestamp('2026-11-23T04:05:09Z', null, 'ydx'), '2026-11-23 11:05 +07:00')
  assert.equal(formatTimestamp('2026-11-23T04:05:09.123Z', null, 'ydx'), '2026-11-23 11:05 +07:00')
  assert.equal(formatTimestamp(Date.parse('2026-11-23T04:05:09Z'), null, 'ydx'), '2026-11-23 11:05 +07:00')
  // Чужое смещение тоже приводится к зоне файла, а не печатается как есть.
  assert.equal(formatTimestamp('2026-11-23T09:35:09+05:30', null, 'ydx'), '2026-11-23 11:05 +07:00')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 1,
    chatSections: [section({
      service: 'ydx', title: 'Команда',
      from: '2026-11-23T04:05:09Z', to: '2026-11-23T04:06:00Z',
      messages: [
        { service: 'ydx', chatId: 'c', messageId: '1', kind: 'text', author: 'Иван', timestamp: '2026-11-23T04:05:09Z', text: 'привет', links: [] },
        { service: 'ydx', chatId: 'c', messageId: '2', kind: 'attachment', author: 'Иван', timestamp: '2026-11-23T04:06:00Z', text: '[вложение: photo.png]', links: [] }
      ]
    })]
  })
  assert.ok(output.includes('| 2026-11-23 11:05 +07:00 | Иван | привет | 1 |'), output)
  assert.ok(output.includes('| 2026-11-23 11:06 +07:00 | Иван | [вложение: photo.png] | 2 |'), output)
  assert.ok(output.includes('Диапазон: 2026-11-23 11:05 +07:00 — 2026-11-23 11:06 +07:00'))
  assert.equal(output.includes('[Source did not return text]'), false)
})

test('Диапазоны глубины 1, 3, 7 и 30 дней форматируются на границе включительно', () => {
  const { formatTimestamp, renderProjectFile } = core('markdown')
  const now = Date.parse('2026-11-23T04:45:00Z')
  const expected = new Map([[1, '2026-11-22 04:45'], [3, '2026-11-20 04:45'], [7, '2026-11-16 04:45'], [30, '2026-10-24 04:45']])
  for (const [depthDays, fromText] of expected) {
    const from = now - depthDays * 24 * 60 * 60 * 1000
    assert.equal(formatTimestamp(from, 'UTC'), `${fromText} UTC`)
    const output = renderProjectFile({
      project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays,
      chatSections: [section({ from, to: now, timezone: 'UTC' })]
    })
    assert.ok(output.includes(`Диапазон: ${fromText} UTC — 2026-11-23 04:45 UTC`))
  }
})

test('metadata IANA timezone is distinct from message source timezone', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({ project: 'P', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 1,
    chatSections: [section({ timezone: 'UTC', from: '2026-11-23T04:00:00Z', to: '2026-11-23T04:00:00Z' })] })
  assert.match(output, /exported_at_timezone: "Asia\/Novosibirsk"/)
  assert.match(output, /2026-11-23 04:00 UTC/)
})

test('YAML-шапка содержит проект, время со смещением, глубину и источники', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544',
    exportedAt: '2026-11-23T11:45:00+07:00',
    depthDays: 7,
    chatSections: [section()]
  })
  const header = `---\nproject: "14544"\nexported_at: "2026-11-23T11:45:00+07:00"\nexported_at_timezone: "Asia/Novosibirsk"\ndepth_days: 7\nsources:\n  - service: mm\n    title: "Общий"\n    url: "https://mm.example.test/team/channels/general"\n---\n`
  assert.ok(output.startsWith(header))
  // Полный успех: служебных полей частичности нет.
  assert.equal(output.includes('partial:'), false)
  assert.equal(output.includes('incomplete:'), false)
})

test('day-only preserves calendar date from explicit offset', () => {
  const { formatDateOnly } = core('markdown')
  assert.equal(formatDateOnly('2026-01-01T23:00:00-05:00'), '2026-01-01')
})

test('window coverage is explicit for single and mixed sections', () => {
  const { renderProjectFile } = core('markdown')
  for (const sections of [[section({ service: 'max', coverage: 'window' })], [section({ coverage: 'full' }), section({ service: 'max', coverage: 'window' })]]) {
    const output = renderProjectFile({ project: 'P', exportedAt: '2026-01-01T00:00:00Z', depthDays: 7, chatSections: sections })
    assert.match(output, /partial: true\nincomplete: \[max\]/)
    assert.match(output, /coverage: window/)
  }
})

test('Шапка помечает partial и incomplete, если чат в файле усечён', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [
      section(),
      section({ service: 'ydx', title: 'Портал-Юг', url: 'https://telemost.yandex.ru/chats/abc', coverage: 'truncated' })
    ]
  })
  assert.ok(output.startsWith('---\nproject: "14544"\nexported_at: "2026-11-23T11:45:00+07:00"\nexported_at_timezone: "Asia/Novosibirsk"\ndepth_days: 7\npartial: true\nincomplete: [ydx]\nsources:\n'))
})

test('Шапка помечает partial и incomplete, если чат файла завершился ошибкой', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [section()],
    chatResults: [
      { service: 'mm', status: 'ok', coverage: 'full' },
      { service: 'max', status: 'error', coverage: null }
    ]
  })
  assert.ok(output.includes('partial: true'))
  assert.ok(output.includes('incomplete: [max]'))
})

test('Шапка без partial, если все чаты файла полные', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [section({ coverage: 'full' }), section({ service: 'ydx', title: 'Команда', url: 'https://telemost.yandex.ru/chats/abc', coverage: 'full' })],
    chatResults: [
      { service: 'mm', status: 'ok', coverage: 'full' },
      { service: 'ydx', status: 'ok', coverage: 'full' }
    ]
  })
  assert.equal(output.includes('partial:'), false)
  assert.equal(output.includes('incomplete:'), false)
})

test('Заголовки секций показывают русские имена сервисов, URL и диапазон', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [
      section(),
      section({ service: 'max', title: 'Рабочий чат', url: 'https://web.max.ru/123' }),
      section({ service: 'ydx', title: 'Команда', url: 'https://telemost.yandex.ru/chats/abc' })
    ]
  })
  assert.ok(output.includes('## Mattermost · Общий'))
  assert.ok(output.includes('## MAX · Рабочий чат'))
  assert.ok(output.includes('## Яндекс · Команда'))
  assert.ok(output.includes('URL: https://web.max.ru/123'))
  assert.ok(output.includes('Диапазон: 2026-11-16 04:45 Z — 2026-11-23 04:45 Z'))
})

test('Таблица экранирует разделители и переносы, добавляет URL без markdown-ссылок', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [section({ messages: [{
      service: 'mm', chatId: 'team/general', messageId: 'm|1', author: ' Иван | Петров ',
      timestamp: Date.parse('2026-11-23T04:05:09Z'),
      text: '  Первая строка | значение\r\nВторая строка\nТретья\rЧетвёртая  ',
      links: ['https://example.test/a?x=1&y=2', 'https://example.test/b'],
      attachment: 'secret-file', reaction: 'fire', sticker: 'secret-sticker', avatar: 'secret-avatar', html: '<b>secret</b>'
    }] })]
  })
  const row = '| 2026-11-23 04:05 UTC (исходная зона неизвестна) | Иван \\| Петров | Первая строка \\| значение Вторая строка Третья Четвёртая https://example.test/a?x=1&y=2 https://example.test/b | m\\|1 |'
  assert.ok(output.includes(row))
  assert.ok(!output.includes('[https://'))
  assert.ok(!/attachment|reaction|sticker|avatar/i.test(output))
  assert.ok(!output.includes('<b>secret</b>'))
})

// --- LINK-DEDUP: URL, уже присутствующий в тексте, не печатается второй раз ---

function messageRow(output, marker) {
  return output.split('\n').find(line => line.includes(marker)) || ''
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1
}

function singleMessage(messages) {
  return [section({ messages })]
}

test('LINK-DEDUP: URL, который уже есть в тексте, не добавляется из links повторно', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: singleMessage([{
      service: 'mm', chatId: 'team/general', messageId: 'm1', author: 'Иван',
      timestamp: Date.parse('2026-11-23T04:05:09Z'),
      text: 'смотри https://example.test/doc и всё',
      links: ['https://example.test/doc']
    }])
  })
  const row = messageRow(output, 'm1')
  assert.ok(row, 'строка сообщения не найдена:\n' + output)
  assert.equal(countOccurrences(row, 'https://example.test/doc'), 1, 'URL напечатан дважды: ' + row)
  // Сам текст не переписывается: ссылка остаётся на своём месте.
  assert.ok(row.includes('| смотри https://example.test/doc и всё |'), 'текст сообщения изменился: ' + row)
})

test('LINK-DEDUP: ссылки, которых нет в тексте, добавляются каждая по одному разу', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: singleMessage([{
      service: 'mm', chatId: 'team/general', messageId: 'm2', author: 'Пётр',
      timestamp: Date.parse('2026-11-23T04:05:09Z'),
      text: 'файлы во вложении',
      links: ['https://example.test/a', 'https://example.test/b']
    }])
  })
  const row = messageRow(output, 'm2')
  assert.ok(row.includes('| файлы во вложении https://example.test/a https://example.test/b |'), 'порядок и состав ссылок изменились: ' + row)
  assert.equal(countOccurrences(row, 'https://example.test/a'), 1, 'ссылка a напечатана не один раз: ' + row)
  assert.equal(countOccurrences(row, 'https://example.test/b'), 1, 'ссылка b напечатана не один раз: ' + row)
})

test('LINK-DEDUP: повторяющиеся ссылки внутри links печатаются один раз', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: singleMessage([{
      service: 'mm', chatId: 'team/general', messageId: 'm3', author: 'Автор А',
      timestamp: Date.parse('2026-11-23T04:05:09Z'),
      text: 'обычный текст',
      links: ['https://example.test/a', 'https://example.test/a', 'https://example.test/b']
    }])
  })
  const row = messageRow(output, 'm3')
  assert.equal(countOccurrences(row, 'https://example.test/a'), 1, 'дубль внутри links не убран: ' + row)
  assert.equal(countOccurrences(row, 'https://example.test/b'), 1, 'ссылка b напечатана не один раз: ' + row)
  assert.ok(row.includes('| обычный текст https://example.test/a https://example.test/b |'), 'ячейка собрана неверно: ' + row)
})

test('LINK-DEDUP: сравнение с текстом case-sensitive, регистр ссылки не нормализуется', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: singleMessage([{
      service: 'mm', chatId: 'team/general', messageId: 'm4', author: 'Иван',
      timestamp: Date.parse('2026-11-23T04:05:09Z'),
      text: 'видел https://example.test/Doc',
      links: ['https://example.test/doc']
    }])
  })
  const row = messageRow(output, 'm4')
  // Разный регистр — это разные URL: ссылка из links добавляется.
  assert.equal(countOccurrences(row, 'https://example.test/doc'), 1, 'ссылка из links потерялась: ' + row)
  assert.ok(row.includes('https://example.test/Doc'), 'текст сообщения изменился: ' + row)
})

test('LINK-DEDUP: сообщение без ссылок печатается как раньше', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: singleMessage([{
      service: 'mm', chatId: 'team/general', messageId: 'm5', author: 'Иван',
      timestamp: Date.parse('2026-11-23T04:05:09Z'),
      text: 'просто текст без ссылок',
      links: []
    }])
  })
  assert.ok(
    output.includes('| 2026-11-23 04:05 UTC (исходная зона неизвестна) | Иван | просто текст без ссылок | m5 |'),
    'сообщение без ссылок изменилось:\n' + output
  )
})

test('Пустая секция не создаёт строку сообщения в таблице', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [section({ messages: [] })]
  })
  const tableLines = output.split('\n').filter(line => line.startsWith('|'))
  assert.deepEqual(tableLines, [
    '| Время | Автор | Текст и ссылки | Message ID |',
    '|---|---|---|---|'
  ])
})

test('dayOnly печатает только дату, обычное сообщение — дату и время', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [section({
      service: 'max',
      from: '2026-11-19T00:00:00+07:00',
      to: '2026-11-23T04:05:09Z',
      messages: [
        {
          service: 'max', chatId: '777', messageId: 'max:/777:0', author: 'Иван',
          timestamp: '2026-11-19T00:00:00+07:00', dayOnly: true, text: 'день', links: []
        },
        {
          service: 'max', chatId: '777', messageId: 'max:/777:1', author: 'Пётр',
          timestamp: '2026-11-23T04:05:09Z', dayOnly: false, text: 'минута', links: []
        }
      ]
    })]
  })
  assert.ok(output.includes('| 2026-11-19 | Иван | день | max:/777:0 |'))
  assert.ok(output.includes('| 2026-11-23 04:05 Z | Пётр | минута | max:/777:1 |'))
  // Смешанная секция: границы сохраняют исходные смещения.
  assert.ok(output.includes('Диапазон: 2026-11-19 00:00 +07:00 — 2026-11-23 04:05 Z'))
})

test('Диапазон из dayOnly-сообщений печатается только датами', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [section({
      service: 'max',
      from: '2026-11-16T00:00:00+07:00',
      to: '2026-11-23T00:00:00+07:00',
      messages: [
        { service: 'max', chatId: '777', messageId: 'max:/777:0', author: 'Иван', timestamp: '2026-11-16T00:00:00+07:00', dayOnly: true, text: 'старое', links: [] },
        { service: 'max', chatId: '777', messageId: 'max:/777:1', author: 'Пётр', timestamp: '2026-11-23T00:00:00+07:00', dayOnly: true, text: 'новое', links: [] }
      ]
    })]
  })
  assert.ok(output.includes('Диапазон: 2026-11-16 — 2026-11-23'))
  assert.ok(!output.includes('Диапазон: 2026-11-16 00:00'), 'у dayOnly-секции времени в диапазоне нет')
})

test('Дата без времени форматируется как YYYY-MM-DD', () => {
  const { formatDateOnly } = core('markdown')
  assert.equal(formatDateOnly('2026-11-23T04:05:09Z'), '2026-11-23')
  assert.equal(formatDateOnly('2026-05-31T00:00:00+07:00'), '2026-05-31')
  assert.equal(formatDateOnly(null), '—')
})

test('Чат в двух проектах рендерится в два файла с одинаковыми сообщениями', () => {
  const { groupByProject } = core('plan')
  const { renderProjectFile } = core('markdown')
  const chat = { service: 'mm', chatId: 'team/general', title: 'Общий', url: 'https://mm.example.test/team/channels/general', projects: ['14544', '15955'] }
  const message = { service: 'mm', chatId: 'team/general', messageId: 'm1', author: 'Иван', timestamp: Date.parse('2026-11-23T04:05:09Z'), text: 'Одно сообщение', links: [] }
  const outputs = []
  for (const [project, chats] of groupByProject([chat])) {
    outputs.push(renderProjectFile({
      project, exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
      chatSections: chats.map(item => ({ ...item, from: 0, to: message.timestamp, messages: [message] }))
    }))
  }
  assert.equal(outputs.length, 2)
  assert.ok(outputs[0].includes('project: "14544"'))
  assert.ok(outputs[1].includes('project: "15955"'))
  const rows = outputs.map(output => output.split('\n').find(line => line.includes('Одно сообщение')))
  assert.ok(rows[0])
  assert.equal(rows[0], rows[1])
})

test('Атомарная запись заменяет только сегодняшний файл и не оставляет tmp', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const today = path.join(dir, '14544_23112026.md')
  const other = path.join(dir, '14544_22112026.md')
  fs.writeFileSync(today, 'старое', 'utf8')
  fs.writeFileSync(other, 'вчерашнее', 'utf8')
  const result = writeFileAtomic(dir, '14544_23112026.md', 'новое')
  assert.equal(result, path.resolve(today))
  assert.equal(fs.readFileSync(today, 'utf8'), 'новое')
  assert.equal(fs.readFileSync(other, 'utf8'), 'вчерашнее')
  assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp-')), false)
})

test('Перезапись сохраняет предыдущую версию как .prev.md, одно поколение', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const name = '14544_23112026.md'
  const prev = path.join(dir, '14544_23112026.prev.md')
  // Первая запись: перезаписывать нечего, .prev не создаётся.
  writeFileAtomic(dir, name, 'версия 1')
  assert.equal(fs.existsSync(prev), false)
  // Вторая запись: новая версия на месте, .prev хранит первую.
  writeFileAtomic(dir, name, 'версия 2')
  assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'версия 2')
  assert.equal(fs.readFileSync(prev, 'utf8'), 'версия 1')
  // Третья: .prev перезаписывается, а не копится поколениями.
  writeFileAtomic(dir, name, 'версия 3')
  assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'версия 3')
  assert.equal(fs.readFileSync(prev, 'utf8'), 'версия 2')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['14544_23112026.md', '14544_23112026.prev.md'])
  assert.equal(fs.readdirSync(dir).some(entry => entry.includes('.tmp-')), false, 'временных файлов нет')
})

test('DEV-приёмка: CHATHUB_DEV_DATA не переключает запись на wx — повтор пишет .prev', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const name = '14544_23112026.md'
  const prev = path.join(dir, '14544_23112026.prev.md')
  const hadDev = Object.prototype.hasOwnProperty.call(process.env, 'CHATHUB_DEV_DATA')
  const savedDev = process.env.CHATHUB_DEV_DATA
  // Раньше любой DEV-режим включал исключительную запись: второй запуск падал
  // без .prev и без -2. Теперь DEV идёт обычным путём, флаг не влияет.
  process.env.CHATHUB_DEV_DATA = dir
  try {
    assert.equal(writeFileAtomic(dir, name, 'версия 1'), path.resolve(path.join(dir, name)))
    assert.equal(writeFileAtomic(dir, name, 'версия 2'), path.resolve(path.join(dir, name)))
  } finally {
    if (hadDev) process.env.CHATHUB_DEV_DATA = savedDev
    else delete process.env.CHATHUB_DEV_DATA
  }
  assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'версия 2')
  assert.equal(fs.readFileSync(prev, 'utf8'), 'версия 1')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['14544_23112026.md', '14544_23112026.prev.md'])
})

test('Запись в отсутствующий каталог сообщает EXPORT_DIR_MISSING', t => {
  const { writeFileAtomic } = core('write')
  const dir = path.join(tempDir(t), 'missing')
  assert.throws(() => writeFileAtomic(dir, '14544_23112026.md', 'текст'), /EXPORT_DIR_MISSING/)
  // Точный код нужен мосту и отчёту: по нему UI выбирает подсказку, поэтому
  // проверяем не только текст сообщения.
  assert.equal(errorCode(() => writeFileAtomic(dir, '14544_23112026.md', 'текст')), 'EXPORT_DIR_MISSING')
})

test('Запись с файлом вместо каталога сообщает EXPORT_DIR_NOT_DIR', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const file = path.join(dir, 'not-a-directory')
  fs.writeFileSync(file, 'x')
  assert.throws(() => writeFileAtomic(file, '14544_23112026.md', 'текст'), /EXPORT_DIR_NOT_DIR/)
  assert.equal(errorCode(() => writeFileAtomic(file, '14544_23112026.md', 'текст')), 'EXPORT_DIR_NOT_DIR')
})

test('Небезопасные имена файлов отклоняются с EXPORT_NAME_INVALID', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  for (const name of ['', '../x.md', 'folder/x.md', 'folder\\x.md', 'bad..md', path.resolve(dir, 'x.md')]) {
    assert.throws(() => writeFileAtomic(dir, name, 'текст'), /EXPORT_NAME_INVALID/, JSON.stringify(name))
    assert.equal(errorCode(() => writeFileAtomic(dir, name, 'текст')), 'EXPORT_NAME_INVALID', JSON.stringify(name))
  }
  assert.deepEqual(fs.readdirSync(dir), [])
})

/* ---------- P1-04: чужой одноимённый файл, конечный объект и каталог ---------- */

// Предикат принадлежности в тестах — тот же контракт, что у «Избранного»:
// нашей считается только выгрузка с шапкой.
const ownFavorite = text => text.startsWith('---\nfavorites_test: true\n')
const favoriteContent = marker => `---\nfavorites_test: true\n---\n\n# Избранное\n\n${marker}\n`

test('Чужой одноимённый файл и его .prev не меняются, новая версия — свободным суффиксом', t => {
  const { writeFileAtomic, previousName } = core('write')
  const dir = tempDir(t)
  const name = 'favorites_15122026.md'
  const prev = previousName(name)
  const foreignBytes = Buffer.from('чужойMarkdown', 'utf8')
  const foreignPrevBytes = Buffer.from('чужаяПредыдущая', 'utf8')
  fs.writeFileSync(path.join(dir, name), foreignBytes)
  fs.writeFileSync(path.join(dir, prev), foreignPrevBytes)
  const result = writeFileAtomic(dir, name, favoriteContent('версия 1'), { isOwn: ownFavorite, onConflict: 'suffix' })
  assert.equal(path.basename(result), 'favorites_15122026-2.md')
  assert.deepEqual(fs.readFileSync(path.join(dir, name)), foreignBytes, 'чужой файл байт-в-байт')
  assert.deepEqual(fs.readFileSync(path.join(dir, prev)), foreignPrevBytes, 'чужая предыдущая копия байт-в-байт')
  assert.equal(fs.readFileSync(result, 'utf8'), favoriteContent('версия 1'))
  assert.equal(fs.readdirSync(dir).some(entry => entry.includes('.tmp-')), false, 'временных файлов нет')
  // Повторная выгрузка: чужое имя по-прежнему занято, суффикс следующий свободный.
  const second = writeFileAtomic(dir, name, favoriteContent('версия 2'), { isOwn: ownFavorite, onConflict: 'suffix' })
  assert.equal(path.basename(second), 'favorites_15122026-3.md')
  assert.deepEqual(fs.readFileSync(path.join(dir, name)), foreignBytes)
  assert.deepEqual(fs.readFileSync(path.join(dir, prev)), foreignPrevBytes)
})

test('Без onConflict чужой файл даёт EXPORT_TARGET_FOREIGN и не меняется', t => {
  const { writeFileAtomic, describeWriteError } = core('write')
  const dir = tempDir(t)
  const name = 'favorites_15122026.md'
  fs.writeFileSync(path.join(dir, name), 'чужой')
  let error = null
  try { writeFileAtomic(dir, name, favoriteContent('наша'), { isOwn: ownFavorite }) } catch (caught) { error = caught }
  assert.ok(error)
  assert.equal(describeWriteError(error).code, 'EXPORT_TARGET_FOREIGN')
  assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'чужой')
  assert.deepEqual(fs.readdirSync(dir), [name])
})

test('Каталог на месте конечного файла отклоняется EXPORT_TARGET_NOT_FILE до чтения .prev', t => {
  const { writeFileAtomic, describeWriteError } = core('write')
  const dir = tempDir(t)
  const name = 'favorites_15122026.md'
  fs.mkdirSync(path.join(dir, name))
  let error = null
  try { writeFileAtomic(dir, name, favoriteContent('наша'), { isOwn: ownFavorite, onConflict: 'suffix' }) } catch (caught) { error = caught }
  assert.ok(error)
  assert.equal(describeWriteError(error).code, 'EXPORT_TARGET_NOT_FILE')
  assert.equal(fs.statSync(path.join(dir, name)).isDirectory(), true, 'объект не заменён файлом')
  assert.deepEqual(fs.readdirSync(dir), [name])
})

test('Чужой .prev не затирается и не читается как наша версия: выгрузка уходит суффиксом', t => {
  const { writeFileAtomic, previousName } = core('write')
  const dir = tempDir(t)
  const name = 'favorites_15122026.md'
  const prev = path.join(dir, previousName(name))
  fs.writeFileSync(path.join(dir, name), favoriteContent('наша старая'))
  fs.writeFileSync(prev, 'чужая предыдущая копия')
  const result = writeFileAtomic(dir, name, favoriteContent('наша новая'), { isOwn: ownFavorite, onConflict: 'suffix' })
  assert.equal(path.basename(result), 'favorites_15122026-2.md')
  assert.equal(fs.readFileSync(prev, 'utf8'), 'чужая предыдущая копия')
  assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), favoriteContent('наша старая'))
  assert.equal(fs.readFileSync(result, 'utf8'), favoriteContent('наша новая'))
})

test('Каталог, заменённый ссылкой, отклоняется EXPORT_DIR_NOT_CANONICAL', t => {
  const { writeFileAtomic } = core('write')
  const real = tempDir(t)
  const link = path.join(path.dirname(real), 'mcp-export-core-link-' + process.pid + '-' + Date.now())
  t.after(() => { try { fs.unlinkSync(link) } catch {} })
  try {
    fs.symlinkSync(real, link, 'junction')
  } catch (error) {
    t.skip('ссылки недоступны: ' + (error && error.code))
    return
  }
  assert.throws(() => writeFileAtomic(link, '14544_23112026.md', 'текст'), /EXPORT_DIR_NOT_CANONICAL/)
  assert.equal(errorCode(() => writeFileAtomic(link, '14544_23112026.md', 'текст')), 'EXPORT_DIR_NOT_CANONICAL')
  assert.deepEqual(fs.readdirSync(real), [], 'через ссылку ничего не записано')
})

test('Невозможность проверить каталог (realpath) — отказ EXPORT_DIR_UNVERIFIED, без записи', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const original = fs.realpathSync
  fs.realpathSync = () => {
    const error = new Error('access denied')
    error.code = 'EACCES'
    throw error
  }
  try {
    assert.throws(() => writeFileAtomic(dir, '14544_23112026.md', 'текст'), /EXPORT_DIR_UNVERIFIED/)
    assert.equal(errorCode(() => writeFileAtomic(dir, '14544_23112026.md', 'текст')), 'EXPORT_DIR_UNVERIFIED')
  } finally {
    fs.realpathSync = original
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'при отказе проверить запись не начинается')
})

test('Каталог без права записи отклоняется EXPORT_DIR_NOT_WRITABLE с точным кодом', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const original = fs.accessSync
  fs.accessSync = () => {
    const error = new Error('access denied')
    error.code = 'EACCES'
    throw error
  }
  try {
    assert.throws(() => writeFileAtomic(dir, '14544_23112026.md', 'текст'), /EXPORT_DIR_NOT_WRITABLE/)
    assert.equal(errorCode(() => writeFileAtomic(dir, '14544_23112026.md', 'текст')), 'EXPORT_DIR_NOT_WRITABLE')
  } finally {
    fs.accessSync = original
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'при отказе доступа запись не начинается')
})

function manifestOf(pins) {
  const { buildManifest } = core('plan')
  return buildManifest(pins, {
    exportDir: 'C:/exports',
    depthDays: 7,
    now: new Date('2026-11-23T04:45:36Z')
  })
}

test('Telegram с проектом попадает в манифест (сбор идёт из вкладки ChatHub)', () => {
  const result = manifestOf([
    { id: 'tg1', serviceId: 'tg', title: 'Канал', url: 'https://web.telegram.org/k/#-1001234567890', mcpProject: '14544' }
  ])
  assert.equal(result.chats.length, 1)
  assert.equal(result.chats[0].service, 'tg')
  assert.equal(result.chats[0].chatId, '-1001234567890')
  assert.deepEqual(result.chats[0].projects, ['14544'])
  assert.deepEqual(result.skipped, [])
})

test('R1: Mattermost без структуры канала попадает в bad_url', () => {
  const result = manifestOf([
    { id: 'mm1', serviceId: 'mm', title: 'Пустой', url: 'https://im.example.com/', mcpProject: '14544' }
  ])
  assert.deepEqual(result.chats, [])
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].code, 'bad_url')
  assert.equal(result.skipped[0].chatId, null)
})

test('R1: MAX с нечисловым последним сегментом попадает в bad_url', () => {
  const result = manifestOf([
    { id: 'max1', serviceId: 'max', title: 'Канал', url: 'https://web.max.ru/chats/abc', mcpProject: '14544' }
  ])
  assert.deepEqual(result.chats, [])
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].code, 'bad_url')
  assert.equal(result.skipped[0].chatId, null)
})

test('R1: MAX с отрицательным числовым id принимается', () => {
  const result = manifestOf([
    { id: 'max-neg', serviceId: 'max', title: 'Группа', url: 'https://web.max.ru/-1001234567890', mcpProject: '15955' }
  ])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.chats, [{
    pinId: 'max-neg',
    service: 'max',
    chatId: '-1001234567890',
    title: 'Группа',
    url: 'https://web.max.ru/-1001234567890',
    projects: ['15955'],
    mcpProject: '15955'
  }])
})

test('R1: пустой mcpProject не попадает ни в чаты, ни в пропуски', () => {
  const result = manifestOf([
    { id: 'blank', serviceId: 'mm', title: 'Общий', url: 'https://mm.example.test/team/channels/general', mcpProject: '   ' },
    { id: 'null', serviceId: 'max', title: 'Личный', url: 'https://web.max.ru/42', mcpProject: null }
  ])
  assert.deepEqual(result.chats, [])
  assert.deepEqual(result.skipped, [])
})

test('YANDEX-ADAPTER: пин Яндекса с проектом попадает в manifest без chatId из URL', () => {
  const result = manifestOf([
    {
      id: 'y1',
      serviceId: 'ydx',
      title: 'Портал-Юг',
      url: 'https://telemost.yandex.ru/chats/0%2F11%2Faaaaaaaa-1111-4111-8111-111111111111',
      mcpProject: '14544'
    }
  ])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.chats, [{
    pinId: 'y1',
    service: 'ydx',
    chatId: null,
    title: 'Портал-Юг',
    url: 'https://telemost.yandex.ru/chats/0%2F11%2Faaaaaaaa-1111-4111-8111-111111111111',
    projects: ['14544'],
    mcpProject: '14544'
  }])
})

test('R2: заполненная страница без oldestTs считается обрезанной', () => {
  const { classifyCoverage } = core('coverage')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 100, windowStartMs: 100 }), 'truncated')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 150, windowStartMs: 100 }), 'truncated')
})

test('R2: NaN в oldestTs или windowStartMs считается отсутствием данных', () => {
  const { classifyCoverage } = core('coverage')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 100, oldestTs: NaN, windowStartMs: 100 }), 'truncated')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 100, oldestTs: 100, windowStartMs: NaN }), 'truncated')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 100, oldestTs: '100', windowStartMs: 100 }), 'truncated')
})

test('R2: неполная страница без oldestTs остаётся полной', () => {
  const { classifyCoverage } = core('coverage')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 99, windowStartMs: 100 }), 'full')
  assert.equal(classifyCoverage({ kind: 'paged', limit: 100, count: 0, oldestTs: NaN, windowStartMs: NaN }), 'full')
})

test('R3: перевод строки в заголовке и URL не ломает структуру MD', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [section({
      title: 'Общий\n## Fake',
      url: 'https://mm.example.test/team/channels/general\nвторая строка'
    })]
  })
  const headingLines = output.split('\n').filter(line => line.startsWith('## '))
  assert.deepEqual(headingLines, ['## Mattermost · Общий ## Fake'])
  const urlLines = output.split('\n').filter(line => line.startsWith('URL: '))
  assert.deepEqual(urlLines, ['URL: https://mm.example.test/team/channels/general вторая строка'])
})

test('R4: пустой список источников записывается как sources: []', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7, chatSections: []
  })
  assert.ok(output.startsWith('---\nproject: "14544"\nexported_at: "2026-11-23T11:45:00+07:00"\nexported_at_timezone: "Asia/Novosibirsk"\ndepth_days: 7\nsources: []\n---\n'))
})

test('R2/D1: отсутствующее или неразбираемое время форматируется как тире', () => {
  const { formatTimestamp } = core('markdown')
  assert.equal(formatTimestamp(null), '—')
  assert.equal(formatTimestamp(undefined), '—')
  assert.equal(formatTimestamp('не дата'), '—')
  assert.equal(formatTimestamp(''), '—')
})

test('R2/D1: секция без дат печатает Диапазон: — и тире вместо 1970', () => {
  const { renderProjectFile } = core('markdown')
  const output = renderProjectFile({
    project: '14544', exportedAt: '2026-11-23T11:45:00+07:00', depthDays: 7,
    chatSections: [section({
      from: null,
      to: null,
      messages: [{
        service: 'mm', chatId: 'team/general', messageId: 'm1', author: 'Иван',
        timestamp: null, text: 'Без времени', links: []
      }]
    })]
  })
  assert.ok(output.includes('Диапазон: —'))
  assert.equal(output.includes('1970'), false)
  const row = output.split('\n').find(line => line.includes('Без времени'))
  assert.ok(row)
  assert.equal(row.startsWith('| — | Иван | Без времени | m1 |'), true)
})
// --- Модули окна/лимита/целостности: поведение и покрытие ---

test('chat-limit: разбор, порядок источников и «самые новые N»', () => {
  const { isValidChatMessageLimit, parseChatMessageLimit, resolveChatMessageLimit, applyChatMessageLimit } = core('chat-limit')
  assert.equal(isValidChatMessageLimit(1), true)
  assert.equal(isValidChatMessageLimit(10000), true)
  assert.equal(isValidChatMessageLimit(0), false)
  assert.equal(isValidChatMessageLimit(10001), false)
  assert.equal(parseChatMessageLimit(' 250 '), 250)
  assert.equal(parseChatMessageLimit('1e3'), null)
  assert.equal(parseChatMessageLimit('0'), null)
  assert.equal(resolveChatMessageLimit(undefined, null, '', '300', 200), 300)
  assert.equal(resolveChatMessageLimit('bogus', undefined), 200)
  const messages = [
    { messageId: 'a', timestamp: '2026-11-22T10:00:00+07:00' },
    { messageId: 'b', timestamp: '2026-11-22T11:00:00+07:00' },
    { messageId: 'c', timestamp: null }
  ]
  const result = applyChatMessageLimit(messages, 2)
  // undated — самый старый кандидат: при лимите отбрасывается первым.
  assert.deepEqual(result.messages.map(message => message.messageId), ['a', 'b'])
  assert.equal(result.limited, true)
  assert.equal(result.omitted, 1)
})

test('chat-limit: UI и мост используют один контракт, диапазоны заданы явно', () => {
  const ui = require('../renderer-core/message-limit.js')
  const bridge = core('chat-limit')
  // Мост — тот же модуль, а не копия правил: функции совпадают по ссылке.
  assert.equal(bridge.isValidChatMessageLimit, ui.isValidChatMessageLimit)
  assert.equal(bridge.parseChatMessageLimit, ui.parseChatMessageLimit)
  assert.equal(bridge.resolveChatMessageLimit, ui.resolveChatMessageLimit)
  assert.equal(bridge.applyChatMessageLimit, ui.applyChatMessageLimit)
  assert.equal(bridge.DEFAULT_CHAT_MESSAGE_LIMIT, ui.DEFAULT_CHAT_MESSAGE_LIMIT)
  assert.equal(bridge.MAX_CHAT_MESSAGE_LIMIT, ui.MAX_CHAT_MESSAGE_LIMIT)
  // UI/экспортная сторона уже мостовой, но не выходит за её границы.
  assert.equal(ui.MCP_CHAT_MESSAGE_LIMIT_MIN, 10)
  assert.equal(ui.MCP_CHAT_MESSAGE_LIMIT_MAX, 1000)
  assert.equal(ui.MCP_CHAT_MESSAGE_LIMIT_STEP, 10)
  assert.equal(ui.MCP_CHAT_MESSAGE_LIMIT_DEFAULT, 200)
  assert.ok(ui.BRIDGE_CHAT_MESSAGE_LIMIT.min <= ui.MCP_CHAT_MESSAGE_LIMIT_MIN)
  assert.ok(ui.MCP_CHAT_MESSAGE_LIMIT_MAX <= ui.BRIDGE_CHAT_MESSAGE_LIMIT.max)
  // Разные стороны сохраняют своё поведение: UI откатывается к прежнему,
  // мост принимает явный CLI/env до ресурсного предела.
  assert.equal(ui.normalizeMcpChatMessageLimit(10000, 300), 300)
  assert.equal(ui.normalizeMcpChatMessageLimit(500), 500)
  assert.equal(bridge.parseChatMessageLimit('10000'), 10000)
  assert.equal(bridge.parseChatMessageLimit('10001'), null)
  // main держит свою ветку clamp с предупреждениями, но числа обязаны совпадать
  // с UI-контрактом; тест фиксирует это без исполнения main в этом стенде.
  const mainSource = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
  const mainConst = name => Number(new RegExp('const ' + name + ' = (\\d+)').exec(mainSource)[1])
  assert.equal(mainConst('MCP_CHAT_MESSAGE_LIMIT_MIN'), ui.MCP_CHAT_MESSAGE_LIMIT_MIN)
  assert.equal(mainConst('MCP_CHAT_MESSAGE_LIMIT_MAX'), ui.MCP_CHAT_MESSAGE_LIMIT_MAX)
  assert.equal(mainConst('MCP_CHAT_MESSAGE_LIMIT_DEFAULT'), ui.MCP_CHAT_MESSAGE_LIMIT_DEFAULT)
})

test('message-order: дедуп по id, хронология и undated-хвост', () => {
  const { buildChatWindow } = core('message-order')
  const entries = [
    { message: { messageId: 'b', timestamp: '2026-11-22T11:00:00+07:00' }, time: Date.parse('2026-11-22T11:00:00+07:00') },
    { message: { messageId: 'a', timestamp: '2026-11-22T10:00:00+07:00' }, time: Date.parse('2026-11-22T10:00:00+07:00') },
    { message: { messageId: 'b', timestamp: '2026-11-22T11:00:00+07:00' }, time: Date.parse('2026-11-22T11:00:00+07:00') },
    { message: { messageId: 'u', timestamp: null }, time: NaN }
  ]
  const window = buildChatWindow(entries, 200)
  assert.deepEqual(window.messages.map(message => message.messageId), ['a', 'b', 'u'])
  assert.equal(window.duplicates, 1)
  assert.equal(window.undated, 1)
  assert.deepEqual(window.datedMessages.map(message => message.messageId), ['a', 'b'])
})

test('export-integrity: совпадение окна и файла, потеря строки даёт коды', () => {
  const { verifyFileIntegrity, INTEGRITY_CODES } = core('export-integrity')
  const header = [
    '## Mattermost · Канал',
    '| Время | Автор | Текст и ссылки | Message ID |',
    '|---|---|---|---|'
  ]
  const sections = [section({
    messages: [
      { messageId: 'm1', timestamp: '2026-11-22T10:00:00+07:00', text: 'раз', author: 'Иван', links: [] },
      { messageId: 'm2', timestamp: '2026-11-22T11:00:00+07:00', text: 'два', author: 'Иван', links: [] }
    ]
  })]
  const good = [...header,
    '| 2026-11-22 10:00 +07:00 | Иван | раз | m1 |',
    '| 2026-11-22 11:00 +07:00 | Иван | два | m2 |'
  ].join('\n')
  const ok = verifyFileIntegrity({ text: good, sections })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.codes, [])
  assert.equal(ok.counts.missing, 0)

  const lost = [...header, '| 2026-11-22 10:00 +07:00 | Иван | раз | m1 |'].join('\n')
  const bad = verifyFileIntegrity({ text: lost, sections })
  assert.equal(bad.ok, false)
  assert.equal(bad.codes.includes('MISSING_IDS'), true)
  assert.equal(bad.codes.includes('COUNT_MISMATCH'), true)
  assert.equal(bad.codes.includes('NEWEST_MISSING'), true)
  // Наружу в отчёт идут только коды и счётчики, без самих Message ID.
  assert.equal(JSON.stringify({ ok: bad.ok, codes: bad.codes, counts: bad.counts }).includes('m2'), false)
    assert.deepEqual(INTEGRITY_CODES.slice(0, 3), ['MISSING_IDS', 'EXTRA_IDS', 'DUPLICATE_IDS'])
  })

  /* ---------- E-07: атомарная запись, rollback и конфликты ---------- */

  function fsError(code) {
    const error = new Error(code)
    error.code = code
    return error
  }

  // Патч методов fs только на время теста: write.js берёт объект node:fs и
  // обращается к методам в момент вызова, поэтому так детерминированно
  // воспроизводятся отказы ОС без реальных прав и сбоев диска.
  function patchFs(t, overrides) {
    const originals = new Map()
    for (const [method, wrap] of Object.entries(overrides)) {
      const original = fs[method]
      originals.set(method, original)
      fs[method] = wrap(original)
    }
    let restored = false
    const restore = () => {
      if (restored) return
      restored = true
      for (const [method, original] of originals) fs[method] = original
    }
    t.after(restore)
    return restore
  }

  function tempFiles(dir) {
    return fs.readdirSync(dir).filter(name => name.includes('.tmp-'))
  }

  test('write: fsync ENOSYS/EINVAL допустим, прочие ошибки чистят временный файл', t => {
    const { writeFileAtomic } = core('write')
    const dir = tempDir(t)
    for (const code of ['ENOSYS', 'EINVAL']) {
      const restore = patchFs(t, { fsyncSync: () => () => { throw fsError(code) } })
      const target = writeFileAtomic(dir, `fsync-${code}.md`, 'контент')
      assert.equal(fs.readFileSync(target, 'utf8'), 'контент')
      restore()
    }
    const restoreError = patchFs(t, { fsyncSync: () => () => { throw fsError('EIO') } })
    assert.throws(() => writeFileAtomic(dir, 'fsync-eio.md', 'контент'), error => error.code === 'EIO')
    assert.deepEqual(tempFiles(dir), [], 'временный файл удалён после ошибки fsync')
    restoreError()
  })

  test('write: ошибка очистки tmp даёт EXPORT_TEMP_CLEANUP_FAILED, EACCES записи — EXPORT_DIR_NOT_WRITABLE', t => {
    const { writeFileAtomic, describeWriteError } = core('write')
    const dir = tempDir(t)
    let restore = patchFs(t, {
      renameSync: () => () => { throw fsError('EIO') },
      rmSync: original => (target, options) => {
        if (String(target).includes('.tmp-')) throw fsError('EACCES')
        return original(target, options)
      }
    })
    let cleanupError = null
    try { writeFileAtomic(dir, 'cleanup.md', 'контент') } catch (error) { cleanupError = error }
    assert.ok(cleanupError)
        assert.equal(describeWriteError(cleanupError).code, 'EXPORT_TEMP_CLEANUP_FAILED')
        assert.equal(cleanupError.cleanupCode, 'EACCES')
        assert.equal(cleanupError.committed, false)
        const leftovers = tempFiles(dir)
        assert.equal(leftovers.length, 1, 'при сбое очистки временный файл остаётся')
        assert.ok(leftovers[0].startsWith('cleanup.md.tmp-'))
        restore()
        fs.rmSync(path.join(dir, leftovers[0]), { force: true })

        restore = patchFs(t, { renameSync: () => () => { throw fsError('EACCES') } })
        assert.throws(() => writeFileAtomic(dir, 'denied.md', 'контент'), /EXPORT_DIR_NOT_WRITABLE/)
        assert.equal(errorCode(() => writeFileAtomic(dir, 'denied.md', 'контент')), 'EXPORT_DIR_NOT_WRITABLE')
        assert.deepEqual(tempFiles(dir), [])
        restore()
  })

  test('write: readRegularFile различает исчезновение файла, ошибку чтения и lstat', t => {
    const { writeFileAtomic } = core('write')
    const dir = tempDir(t)
    const name = 'race.md'
    const target = path.join(dir, name)
    fs.writeFileSync(target, 'старое', 'utf8')

    // Файл виден lstat, но исчез до readFileSync: это создание, не перезапись.
    let restore = patchFs(t, { readFileSync: () => () => { throw fsError('ENOENT') } })
        assert.equal(writeFileAtomic(dir, name, 'новое'), path.resolve(target))
        restore()
        assert.equal(fs.readFileSync(target, 'utf8'), 'новое')

        fs.writeFileSync(target, 'старое', 'utf8')
        restore = patchFs(t, { readFileSync: () => () => { throw fsError('EIO') } })
        assert.throws(() => writeFileAtomic(dir, name, 'новое'), error => error.code === 'EIO')
        restore()
        assert.equal(fs.readFileSync(target, 'utf8'), 'старое')

        restore = patchFs(t, { lstatSync: () => () => { throw fsError('EACCES') } })
        assert.throws(() => writeFileAtomic(dir, name, 'новое'), error => error.code === 'EACCES')
        restore()
  })

  test('write: publishExclusive при недоступной жёсткой ссылке пишет через wx и чистит цель при сбое', t => {
    const { writeFileAtomic } = core('write')
    const name = 'favorites_15122026.md'

    // linkSync не поддерживается/запрещён: fallback openSync(target, wx).
    {
      const dir = tempDir(t)
      fs.writeFileSync(path.join(dir, name), 'чужой', 'utf8')
      const restore = patchFs(t, { linkSync: () => () => { throw fsError('EPERM') } })
      const result = writeFileAtomic(dir, name, favoriteContent('версия 1'), { isOwn: ownFavorite, onConflict: 'suffix' })
      assert.equal(path.basename(result), 'favorites_15122026-2.md')
      assert.equal(fs.readFileSync(result, 'utf8'), favoriteContent('версия 1'))
      assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'чужой')
      assert.deepEqual(tempFiles(dir), [])
      restore()
    }

    // ENOSYS fsync в atomicCreate и publishExclusive — не отказ.
    {
      const dir = tempDir(t)
      fs.writeFileSync(path.join(dir, name), 'чужой', 'utf8')
      const restore = patchFs(t, {
        linkSync: () => () => { throw fsError('EPERM') },
        fsyncSync: () => () => { throw fsError('ENOSYS') }
      })
      const result = writeFileAtomic(dir, name, favoriteContent('версия 2'), { isOwn: ownFavorite, onConflict: 'suffix' })
      assert.equal(path.basename(result), 'favorites_15122026-2.md')
      assert.equal(fs.readFileSync(result, 'utf8'), favoriteContent('версия 2'))
      restore()
    }

    // Сбой записи уже созданной цели: цель удаляется, чужой файл остаётся.
    {
      const dir = tempDir(t)
      fs.writeFileSync(path.join(dir, name), 'чужой', 'utf8')
      let writes = 0
      const restore = patchFs(t, {
        linkSync: () => () => { throw fsError('EPERM') },
        writeFileSync: original => function (target, ...args) {
          writes += 1
          if (writes === 2) throw fsError('EIO')
          return original.call(fs, target, ...args)
        }
      })
      assert.throws(
        () => writeFileAtomic(dir, name, favoriteContent('версия 3'), { isOwn: ownFavorite, onConflict: 'suffix' }),
        error => error.code === 'EIO'
      )
      assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'чужой')
      assert.equal(fs.existsSync(path.join(dir, 'favorites_15122026-2.md')), false, 'незавершённая цель удалена')
      assert.deepEqual(tempFiles(dir), [])
      restore()
    }
  })

  test('write: writeBeside перебирает EEXIST до EXPORT_NAME_CONFLICT и не оставляет tmp', t => {
    const { writeFileAtomic, describeWriteError } = core('write')
    const dir = tempDir(t)
    const name = 'favorites_15122026.md'
    fs.writeFileSync(path.join(dir, name), 'чужой', 'utf8')
    const restore = patchFs(t, {
      linkSync: () => () => { throw fsError('EEXIST') },
      openSync: original => function (target, flags, ...args) {
              if (flags === 'wx' && !String(target).includes('.tmp-')) throw fsError('EEXIST')
              return original.call(fs, target, flags, ...args)
            }
    })
    let error = null
    try {
      writeFileAtomic(dir, name, favoriteContent('наша'), { isOwn: ownFavorite, onConflict: 'suffix' })
    } catch (caught) { error = caught }
    assert.ok(error)
    assert.equal(describeWriteError(error).code, 'EXPORT_NAME_CONFLICT')
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'чужой')
    assert.deepEqual(tempFiles(dir), [])
    restore()
  })

  test('write: отказ создания tmp в суффиксной ветке — EXPORT_DIR_NOT_WRITABLE', t => {
    const { writeFileAtomic, describeWriteError } = core('write')
    const dir = tempDir(t)
    const name = 'favorites_15122026.md'
    fs.writeFileSync(path.join(dir, name), 'чужой', 'utf8')
    const restore = patchFs(t, {
      openSync: original => function (target, flags, ...args) {
        if (String(target).includes('.tmp-')) throw fsError('EACCES')
        return original.call(fs, target, flags, ...args)
      }
    })
    let error = null
    try {
      writeFileAtomic(dir, name, favoriteContent('наша'), { isOwn: ownFavorite, onConflict: 'suffix' })
    } catch (caught) { error = caught }
    assert.ok(error)
    assert.equal(describeWriteError(error).code, 'EXPORT_DIR_NOT_WRITABLE')
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'чужой')
    assert.deepEqual(tempFiles(dir), [])
    restore()
  })

  test('write: сбой записи recovery не трогает текущую и предыдущую версии', t => {
    const { writeFileAtomic } = core('write')
    const dir = tempDir(t)
    const name = 'favorites_15122026.md'
    const prev = 'favorites_15122026.prev.md'
    const targetContent = favoriteContent('текущая')
    const prevContent = favoriteContent('прошлая')
    fs.writeFileSync(path.join(dir, name), targetContent, 'utf8')
    fs.writeFileSync(path.join(dir, prev), prevContent, 'utf8')
    const restore = patchFs(t, {
      writeFileSync: original => function (...args) {
        throw fsError('EIO')
      }
    })
    assert.throws(
      () => writeFileAtomic(dir, name, favoriteContent('новая'), { isOwn: ownFavorite }),
      error => error.code === 'EIO'
    )
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), targetContent)
    assert.equal(fs.readFileSync(path.join(dir, prev), 'utf8'), prevContent)
    assert.deepEqual(fs.readdirSync(dir).filter(entry => entry.includes('.recovery-')), [])
    restore()
  })

  test('write: сбой rollback и cleanup recovery дают точные коды и сохраняют recovery', t => {
    const { writeFileAtomic, describeWriteError } = core('write')
    const name = 'favorites_15122026.md'
    const prev = 'favorites_15122026.prev.md'

    // Откат при отсутствующем старом .prev: rmSync(backup) падает.
    {
      const dir = tempDir(t)
      const target = path.join(dir, name)
      const backup = path.join(dir, prev)
      const oldContent = favoriteContent('текущая')
      fs.writeFileSync(target, oldContent, 'utf8')
      const restore = patchFs(t, {
        renameSync: original => function (from, to) {
          if (path.resolve(to) === path.resolve(target)) throw fsError('EACCES')
          return original.call(fs, from, to)
        },
        rmSync: original => function (entry, options) {
          if (path.resolve(entry) === path.resolve(backup)) throw fsError('EIO')
          return original.call(fs, entry, options)
        }
      })
      let error = null
      try {
        writeFileAtomic(dir, name, favoriteContent('новая'), { isOwn: ownFavorite })
      } catch (caught) { error = caught }
      assert.ok(error)
      assert.equal(describeWriteError(error).code, 'EXPORT_ROLLBACK_FAILED')
      assert.equal(error.committed, false)
      assert.equal(path.resolve(error.path), path.resolve(target))
      assert.equal(fs.readFileSync(target, 'utf8'), oldContent)
      assert.deepEqual(tempFiles(dir), [])
      restore()
    }

    // Ошибка записи .prev: cleanup recovery сам падает — recovery остаётся.
    {
      const dir = tempDir(t)
      const target = path.join(dir, name)
      const backup = path.join(dir, prev)
      fs.writeFileSync(target, favoriteContent('текущая'), 'utf8')
      fs.writeFileSync(backup, favoriteContent('прошлая'), 'utf8')
      const restore = patchFs(t, {
        renameSync: original => function (from, to) {
          if (path.resolve(to) === path.resolve(backup)) throw fsError('EIO')
          return original.call(fs, from, to)
        },
        rmSync: original => function (entry, options) {
          if (String(entry).includes('.recovery-')) throw fsError('EACCES')
          return original.call(fs, entry, options)
        }
      })
      let error = null
      try {
        writeFileAtomic(dir, name, favoriteContent('новая'), { isOwn: ownFavorite })
      } catch (caught) { error = caught }
      assert.ok(error)
      assert.equal(describeWriteError(error).code, 'EXPORT_RECOVERY_CLEANUP_FAILED')
      assert.equal(error.committed, false)
      assert.equal(typeof error.recoveryPath, 'string')
      assert.equal(fs.existsSync(error.recoveryPath), true, 'recovery сохранён для ручного восстановления')
      assert.deepEqual(tempFiles(dir), [])
      restore()
    }
  })

  test('write: после успешной записи сбой удаления recovery — предупреждение с committed=true', t => {
    const { writeFileAtomic, describeWriteError } = core('write')
    const dir = tempDir(t)
    const name = 'favorites_15122026.md'
    const prev = 'favorites_15122026.prev.md'
    const oldContent = favoriteContent('текущая')
    const prevContent = favoriteContent('прошлая')
    fs.writeFileSync(path.join(dir, name), oldContent, 'utf8')
    fs.writeFileSync(path.join(dir, prev), prevContent, 'utf8')
    const restore = patchFs(t, {
      rmSync: original => function (entry, options) {
        if (String(entry).includes('.recovery-')) throw fsError('EIO')
        return original.call(fs, entry, options)
      }
    })
    let error = null
    try {
      writeFileAtomic(dir, name, favoriteContent('новая'), { isOwn: ownFavorite })
    } catch (caught) { error = caught }
    assert.ok(error)
    assert.equal(describeWriteError(error).code, 'EXPORT_RECOVERY_CLEANUP_FAILED')
    assert.equal(describeWriteError(error).committed, true)
    assert.equal(error.cleanupCode, 'EIO')
    assert.equal(path.basename(error.path), name)
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), favoriteContent('новая'))
    assert.equal(fs.readFileSync(path.join(dir, prev), 'utf8'), oldContent)
    assert.deepEqual(tempFiles(dir), [])
    restore()
  })
