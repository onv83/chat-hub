// app-export-markdown.mjs — формат Markdown-выгрузки и имя файла.
// Проверяются реальные core/markdown.js и core/naming.js: шапка YAML, секции,
// время/автор/ссылки/вложения, dayOnly, partial-маркеры, санитизация имени,
// обрезка и коллизии -2/-3.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function core(name) {
  return require(path.join(root, 'mcp-export', 'core', name + '.js'))
}

const EXPORTED_AT = '2026-11-23T12:00:00+07:00'

function section(overrides = {}) {
  return {
    service: 'mm',
    title: 'Общий канал',
    url: 'https://mm.example.test/team/channels/general',
    from: '2026-11-16T04:45:00Z',
    to: '2026-11-23T04:45:00Z',
    messages: [],
    ...overrides
  }
}

function message(overrides = {}) {
  return {
    service: 'mm',
    chatId: 'team/general',
    messageId: 'm1',
    author: 'Иван Петров',
    timestamp: '2026-11-23T04:05:09Z',
    text: 'привет',
    links: [],
    ...overrides
  }
}

function render(options = {}) {
  const { renderProjectFile } = core('markdown')
  return renderProjectFile({ project: '14544', exportedAt: EXPORTED_AT, depthDays: 7, chatSections: [section()], ...options })
}

function rowOf(text, marker) {
  return text.split('\n').find(line => line.includes(marker)) || ''
}

// --- время и дата -----------------------------------------------------------

test('markdown: localDateStamp — новосибирская дата и переход через сутки/год', () => {
  const { localDateStamp } = core('markdown')
  assert.equal(localDateStamp(new Date('2026-11-23T04:45:00Z')), '23112026')
  // 16:30 UTC — ещё 23:30 того же дня по Новосибирску.
  assert.equal(localDateStamp(new Date('2026-11-23T16:30:00Z')), '23112026')
  // 17:30 UTC — уже 00:30 следующих суток.
  assert.equal(localDateStamp(new Date('2026-11-23T17:30:00Z')), '24112026')
  assert.equal(localDateStamp(new Date('2026-12-31T17:05:00Z')), '01012027')
})

test('markdown: formatTimestamp с подтверждённой зоной и без неё', () => {
  const { formatTimestamp } = core('markdown')
  assert.equal(formatTimestamp('2026-11-23T04:05:09Z', 'Europe/Moscow', 'mm'), '2026-11-23 07:05 Europe/Moscow')
  assert.equal(formatTimestamp('2026-11-23T04:05:09+07:00', null, 'mm'), '2026-11-23 04:05 +07:00')
  assert.equal(formatTimestamp('2026-11-23T04:05:09.123Z', null, 'mm'), '2026-11-23 04:05 Z')
  assert.equal(formatTimestamp(Date.parse('2026-11-23T04:05:09Z'), null, 'max'), '2026-11-23 04:05 UTC (исходная зона неизвестна)')
  // 0.6.1 (5328494): Телемост присылает created_at в UTC, а файл живёт в зоне
  // FILE_TIME_ZONE — печатаются местные часы и явное смещение, как у MM/MAX,
  // а не UTC с пометкой «зона неизвестна». Telegram — по тому же правилу.
  assert.equal(formatTimestamp(Date.parse('2026-11-23T04:05:09Z'), null, 'ydx'), '2026-11-23 11:05 +07:00')
  assert.equal(formatTimestamp(Date.parse('2026-11-23T04:05:09Z'), null, 'tg'), '2026-11-23 11:05 +07:00')
  // Строка с собственным смещением сохраняет его как есть (MM/MAX).
  assert.equal(formatTimestamp('2026-11-23T04:05:09+03:00', null, 'max'), '2026-11-23 04:05 +03:00')
})

test('markdown: formatTimestamp не выдаёт мусор за дату', () => {
  const { formatTimestamp, formatDateOnly } = core('markdown')
  for (const value of [null, undefined, '', 'not-a-date', Number.NaN, '   ']) {
    assert.equal(formatTimestamp(value, null, 'mm'), '—', JSON.stringify(value))
    assert.equal(formatDateOnly(value), '—', JSON.stringify(value))
  }
  assert.equal(formatTimestamp('2026-11-23T04:05:09Z', 'Not/AZone', 'mm'), '—')
})

test('markdown: formatDateOnly сохраняет календарный день из offset и строки', () => {
  const { formatDateOnly } = core('markdown')
  assert.equal(formatDateOnly('2026-01-01T23:00:00-05:00'), '2026-01-01')
  assert.equal(formatDateOnly('2026-01-01'), '2026-01-01')
  assert.equal(formatDateOnly(Date.parse('2026-01-01T23:00:00Z')), '2026-01-01 UTC (исходная зона неизвестна)')
})

// --- шапка и секции ---------------------------------------------------------

test('markdown: базовая шапка YAML и источники', () => {
  const text = render()
  const header = [
    '---',
    'project: "14544"',
    'exported_at: "2026-11-23T12:00:00+07:00"',
    'exported_at_timezone: "Asia/Novosibirsk"',
    'depth_days: 7',
    'sources:',
    '  - service: mm',
    '    title: "Общий канал"',
    '    url: "https://mm.example.test/team/channels/general"',
    '---',
    ''
  ].join('\n')
  assert.ok(text.startsWith(header))
  assert.equal(text.includes('partial:'), false)
  assert.equal(text.includes('incomplete:'), false)
})

test('markdown: pinProject и комментарий меняют шапку, заголовок и строки секции', () => {
  const text = render({ pinProject: '14544, 15955', pinAnnotation: 'важно' })
  assert.match(text, /^comment: "важно"$/m)
  assert.match(text, /^project: "14544, 15955"$/m)
  assert.match(text, /^## Mattermost · Общий канал · 14544, 15955$/m)
  assert.match(text, /^Комментарий: важно$/m)
  assert.match(text, /^Проект: 14544, 15955$/m)
})

test('markdown: пустая шапка без источников печатает sources: []', () => {
  const text = render({ chatSections: [] })
  assert.match(text, /^sources: \[\]$/m)
  assert.ok(text.startsWith('---\nproject: "14544"'))
})

test('markdown: v2-шапка содержит schema_version/scope/cutoff/run_id', () => {
  const text = render({ depthDays: null, scope: 'all_history', cutoffMs: 1795410000000, runId: 'run-abc' })
  for (const line of [
    'schema_version: 2',
    'scope: all_history',
    'cutoff_ms: 1795410000000',
    'run_id: "run-abc"',
    'file_verification: external_report'
  ]) assert.match(text, new RegExp('^' + line + '$', 'm'), line)
  assert.match(text, /^depth_days: null$/m)
})

test('markdown: YAML экранирует кавычки, слэши и переводы строк', () => {
  const text = render({
    pinProject: 'P "x"',
    pinAnnotation: 'первая\nвторая\\третья',
    chatSections: [section({ title: 'Заголовок\nс переводом', url: 'https://x.test/a b' })]
  })
  assert.match(text, /^project: "P \\"x\\""$/m)
  // Комментарий — одна строка (singleLine), поэтому перевод строки стал пробелом;
  // обратный слэш в YAML удвоен.
  assert.ok(text.includes('comment: "первая вторая\\\\третья"'), text.split('\n').slice(0, 5).join('\n'))
  // Заголовок и URL — одной строкой, без поломки разметки.
  assert.match(text, /^## Mattermost · Заголовок с переводом · P "x"$/m)
  assert.match(text, /^URL: https:\/\/x\.test\/a b$/m)
})

test('markdown: имена сервисов и неизвестный сервис', () => {
  const text = render({
    chatSections: [
      section({ service: 'mm' }),
      section({ service: 'max', title: 'MAX', url: 'https://web.max.ru/1' }),
      section({ service: 'tg', title: 'TG', url: 'https://web.telegram.org/k/#1' }),
      section({ service: 'ydx', title: 'YDX', url: 'https://telemost.yandex.ru/chats/x' }),
      section({ service: 'custom', title: 'Custom', url: 'https://example.test' })
    ]
  })
  for (const heading of ['## Mattermost · Общий канал', '## MAX · MAX', '## Telegram · TG', '## Яндекс · YDX', '## custom · Custom']) {
    assert.ok(text.includes(heading), heading)
  }
})

test('markdown: coverage/reason/acquisition/dimensions — только подтверждённые поля', () => {
  const text = render({
    scope: 'all_history',
    cutoffMs: 1795410000000,
    runId: 'r',
    chatSections: [section({
      coverage: 'truncated',
      reason: 'лимит 10 страниц',
      acquisition: 'partial',
      dimensions: { messages: 'complete', threads: 'unknown', attachments: 'partial', unsupportedTypes: 'error' }
    })]
  })
  assert.match(text, /^coverage: truncated$/m)
  assert.match(text, /^source_acquisition: partial$/m)
  assert.match(text, /^reason: лимит 10 страниц$/m)
  assert.match(text, /^dimensions: messages=complete, threads=unknown, attachments=partial, unsupported_types=error$/m)
  assert.match(text, /^partial: true$/m)
  assert.match(text, /^incomplete: \[mm\]$/m)
})

test('markdown: недопустимые значения acquisition/dimensions заменяются unknown', () => {
  const text = render({
    scope: 'all_history',
    cutoffMs: 1,
    runId: 'r',
    chatSections: [section({ coverage: 'full', acquisition: 'made-up', dimensions: { messages: 'weird', threads: 42 } })]
  })
  assert.equal(text.includes('source_acquisition:'), false)
  assert.match(text, /^dimensions: messages=unknown, threads=unknown, attachments=unknown, unsupported_types=unknown$/m)
})

test('markdown: покрытие full не помечает файл partial, window — помечает', () => {
  assert.equal(render({ chatSections: [section({ coverage: 'full' })] }).includes('partial:'), false)
  const window = render({ chatSections: [section({ coverage: 'window' })] })
  assert.match(window, /^partial: true$/m)
  assert.match(window, /^incomplete: \[mm\]$/m)
})

test('markdown: ошибка чата без секции добавляет служебный блок и partial', () => {
  const text = render({
    chatResults: [
      { service: 'mm', status: 'ok', coverage: 'full' },
      { service: 'max', title: 'MAX', status: 'error', code: 'CHAT_TIMEOUT', coverage: null },
      { service: 'ydx', title: 'Телемост', status: 'partial', coverage: 'truncated', reason: 'page 6: TOOL_ERROR' }
    ]
  })
  assert.match(text, /^partial: true$/m)
  assert.match(text, /^incomplete: \[max, ydx\]$/m)
  assert.ok(text.includes('## MAX · MAX'))
  assert.ok(text.includes('reason: CHAT_TIMEOUT'))
  assert.ok(text.includes('## Яндекс · Телемост'))
  assert.ok(text.includes('reason: page 6: TOOL_ERROR'))
})

test('markdown: секция уже есть — ошибка того же чата не дублируется', () => {
  const text = render({
    chatSections: [section({ pinId: 'p1', service: 'mm', coverage: 'truncated', reason: 'обрыв' })],
    chatResults: [{ pinId: 'p1', service: 'mm', title: 'Общий канал', status: 'error', code: 'CHAT_TIMEOUT' }]
  })
  assert.equal((text.match(/## Mattermost/g) || []).length, 1)
})

// --- таблица сообщений ------------------------------------------------------

test('markdown: строка сообщения — время, автор, текст со ссылками, ID', () => {
  const text = render({
    chatSections: [section({ timezone: 'Europe/Moscow', messages: [message({ messageId: 'm42', links: ['https://example.test/b'] }) ] })]
  })
  assert.equal(
    rowOf(text, 'm42'),
    '| 2026-11-23 07:05 Europe/Moscow | Иван Петров | привет https://example.test/b | m42 |'
  )
})

test('markdown: автор и текст с разделителем/переносами не ломают таблицу', () => {
  const text = render({
    chatSections: [section({ messages: [message({
      messageId: 'm|1',
      author: '  Иван | Петров \n ',
      text: '  Первая | строка\r\nВторая\n\nТретья  ',
      links: []
    })] })]
  })
  const row = rowOf(text, 'm\\|1')
  assert.ok(row, 'строка с экранированным ID не найдена')
  assert.ok(row.includes('Иван \\| Петров'))
  assert.ok(row.includes('Первая \\| строка Вторая Третья'))
  assert.ok(!row.includes('\n'))
})

test('markdown: ссылки не дублируются, порядок первых вхождений сохранён', () => {
  const text = render({
    chatSections: [section({ messages: [message({
      messageId: 'l1',
      text: 'Уже есть https://x.test/a и всё',
      links: ['https://x.test/a', 'https://x.test/b', 'https://x.test/b', 'https://x.test/c']
    })] })]
  })
  const row = rowOf(text, 'l1')
  assert.equal((row.match(/https:\/\/x\.test\/a/g) || []).length, 1)
  assert.equal((row.match(/https:\/\/x\.test\/b/g) || []).length, 1)
  assert.ok(row.includes('https://x.test/c'))
  assert.ok(row.indexOf('https://x.test/b') < row.indexOf('https://x.test/c'))
})

test('markdown: вложения и посторонние поля сообщения не печатаются', () => {
  const text = render({
    chatSections: [section({ messages: [message({
      messageId: 'att',
      text: 'файл во вложении',
      attachments: [{ type: 'file', name: 'secret.pdf', size: 10 }],
      forwarded_messages: [{ text: 'secret-forward' }],
      reaction: 'fire'
    })] })]
  })
  for (const secret of ['secret.pdf', 'secret-forward', 'attachments', 'forwarded', 'fire']) {
    assert.equal(text.includes(secret), false, secret)
  }
})

test('markdown: dayOnly печатает только дату, обычное сообщение — дату и время', () => {
  const text = render({
    chatSections: [section({ timezone: 'UTC', messages: [
      message({ messageId: 'd', timestamp: '2026-11-19T00:00:00+07:00', dayOnly: true }),
      message({ messageId: 'n', timestamp: '2026-11-19T10:15:00+07:00' })
    ] })]
  })
  assert.ok(rowOf(text, '| d |').includes('| 2026-11-19 |'))
  assert.ok(rowOf(text, '| n |').includes('| 2026-11-19 03:15 UTC |'))
})

test('markdown: диапазон dayOnly печатается датами без времени', () => {
  const text = render({
    chatSections: [section({
      timezone: 'UTC',
      messages: [message({ messageId: 'd', timestamp: '2026-11-19T00:00:00+07:00', dayOnly: true })],
      from: '2026-11-19T00:00:00+07:00',
      to: '2026-11-19T00:00:00+07:00'
    })]
  })
  assert.match(text, /^Диапазон: 2026-11-19 — 2026-11-19$/m)
})

test('markdown: диапазон без дат — одно тире, не 1970', () => {
  const text = render({ chatSections: [section({ from: null, to: null, messages: [message({ timestamp: null })] })] })
  assert.match(text, /^Диапазон: —$/m)
  assert.ok(rowOf(text, 'm1').startsWith('| — |'))
})

test('markdown: cutoffUncertain явно помечается в строке', () => {
  const text = render({
    scope: 'all_history',
    cutoffMs: 1,
    runId: 'r',
    chatSections: [section({ messages: [message({ messageId: 'u', timestamp: '2026-11-19T00:00:00+07:00', dayOnly: true, cutoffUncertain: true })] })]
  })
  assert.ok(rowOf(text, ' | u |').includes('(принадлежность до cutoff не подтверждена)'))
})

test('markdown: пустая секция не создаёт строк таблицы', () => {
  const text = render({ chatSections: [section({ messages: [] })] })
  assert.equal(text.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| Время')).length, 0)
  assert.ok(text.includes('| Время | Автор | Текст и ссылки | Message ID |'))
})

// --- имена файлов -----------------------------------------------------------

test('naming: сервис, проект, название, комментарий и дата в имени', () => {
  const { fileNameFromTitle } = core('naming')
  const name = fileNameFromTitle('Общий чат', new Date('2026-11-23T04:45:00Z'), {
    pinId: 'p1', service: 'mm', mcpProject: '15006, 15887', annotation: 'важно'
  })
  assert.equal(name, 'Mattermost_15006_15887_Общий чат_важно_23112026.md')
})

test('naming: отсутствующие поля не создают пустых сегментов, название всегда есть', () => {
  const { fileNameFromTitle } = core('naming')
  assert.equal(fileNameFromTitle('', new Date('2026-11-23T04:45:00Z'), { pinId: 'p77', service: 'tg' }), 'Telegram_chat-p77_23112026.md')
  assert.equal(fileNameFromTitle('   ', new Date('2026-11-23T04:45:00Z'), { pinId: 'p77', service: 'ydx', mcpProject: ' , ' }), 'Yandex_chat-p77_23112026.md')
})

test('naming: запрещённые символы и управляющие заменяются, края очищаются', () => {
  const { fileNameFromTitle } = core('naming')
  const name = fileNameFromTitle('  a<b>c:d"e/f\\g|h?i*j\u0001  ', new Date('2026-11-23T04:45:00Z'), { pinId: 'p', service: 'max' })
  assert.equal(name, 'MAX_a-b-c-d-e-f-g-h-i-j_23112026.md')
  assert.equal(/[<>:"/\\|?*\u0000-\u001f]/.test(name), false)
})

test('naming: проекты не сортируются, склеиваются подчёркиванием, дубли остаются', () => {
  const { fileNameFromTitle } = core('naming')
  assert.equal(
    fileNameFromTitle('Чат', new Date('2026-11-23T04:45:00Z'), { pinId: 'p', service: 'mm', mcpProject: '15955,14544,15955' }),
    'Mattermost_15955_14544_15955_Чат_23112026.md'
  )
})

test('naming: длинное имя режется — сначала комментарий, затем название', () => {
  const { fileNameFromTitle, MAX_BASE } = core('naming')
  const title = 'Название'.repeat(20)
  const annotation = 'Комментарий'.repeat(20)
  const name = fileNameFromTitle(title, new Date('2026-11-23T04:45:00Z'), { pinId: 'p', service: 'mm', mcpProject: '14544', annotation })
  assert.ok(name.length <= MAX_BASE + '-2.md'.length + 4, name.length + ': ' + name)
  assert.equal(name.endsWith('_23112026.md'), true)
  assert.ok(name.includes('Mattermost_14544_'))
  assert.ok(name.includes(title.slice(0, 10)))
})

test('naming: экстремальный список проектов сохраняет первый и помечает хвост', () => {
  const { fileNameFromTitle, MAX_BASE } = core('naming')
  const projects = Array.from({ length: 40 }, (_, index) => 'project-' + index).join(',')
  const name = fileNameFromTitle('Чат', new Date('2026-11-23T04:45:00Z'), { pinId: 'p', service: 'mm', mcpProject: projects })
  assert.ok(name.length <= MAX_BASE + 8)
  assert.ok(name.includes('project-0'))
  assert.ok(name.includes('…'))
})

test('naming: коллизии получают -2, -3 без перезаписи и с общей базой', () => {
  const { fileNameFromTitle } = core('naming')
  const used = new Set()
  const options = { pinId: 'p', service: 'mm', mcpProject: '14544', used }
  const first = fileNameFromTitle('Одинаковый', new Date('2026-11-23T04:45:00Z'), options)
  const second = fileNameFromTitle('Одинаковый', new Date('2026-11-23T04:45:00Z'), options)
  const third = fileNameFromTitle('Одинаковый', new Date('2026-11-23T04:45:00Z'), options)
  assert.equal(first, 'Mattermost_14544_Одинаковый_23112026.md')
  assert.equal(second, 'Mattermost_14544_Одинаковый_23112026-2.md')
  assert.equal(third, 'Mattermost_14544_Одинаковый_23112026-3.md')
})

test('naming: старый fileName(project,date,service) сохраняет контракт', () => {
  const { fileName } = core('markdown')
  assert.equal(fileName('14544', new Date('2026-11-23T04:45:00Z'), 'mm'), 'Mattermost_14544_23112026.md')
  assert.equal(fileName('14544', new Date('2026-11-23T04:45:00Z'), null), '14544_23112026.md')
  assert.equal(fileName('14544', new Date('2026-11-23T04:45:00Z'), 'unknown'), '14544_23112026.md')
})
