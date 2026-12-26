// Характеризационные тесты ChatHub 0.5.6: MCP-выгрузка.
// Фиксируют план по каждому сервису, имена файлов, лимит N сообщений на чат,
// коллизии/повтор и состав отчёта, а также «все чаты сервиса = файл на чат».
// Только синтетические фикстуры и временный каталог, без сети и коннекторов.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { root } from './base-behavior-harness.mjs'

const require = createRequire(import.meta.url)
const plan = require(path.join(root, 'mcp-export', 'core', 'plan.js'))
const naming = require(path.join(root, 'mcp-export', 'core', 'naming.js'))
const chatLimit = require(path.join(root, 'mcp-export', 'core', 'chat-limit.js'))
const { runExport } = require(path.join(root, 'mcp-export', 'bridge', 'main.js'))

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = new Date('2026-12-16T12:00:00+07:00')
const scratch = path.join(process.env.LOCALAPPDATA || path.dirname(root), 'hermes/cache/scratch')
fs.mkdirSync(scratch, { recursive: true })

function tempDir(t, prefix = 'base-export-') {
  const dir = fs.mkdtempSync(path.join(scratch, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function pin(overrides = {}) {
  return {
    id: 'p1',
    serviceId: 'tg',
    title: 'Саша',
    url: 'https://web.telegram.org/k/#@sasha',
    ...overrides
  }
}

function message(overrides = {}) {
  return {
    service: 'tg',
    chatId: '@sasha',
    messageId: 'm1',
    timestamp: '2026-12-15T10:00:00+07:00',
    author: 'Саша',
    text: 'привет',
    links: [],
    ...overrides
  }
}

function plain(value) { return JSON.parse(JSON.stringify(value)) }

test('0.5.6 export plan: exportAll takes every chat of every messenger, each with its own id', () => {
  const pins = [
    pin({ id: 'mm1', serviceId: 'mm', url: 'https://im.example.test/team/channels/room', title: 'Канал' }),
    pin({ id: 'tg1', serviceId: 'tg', url: 'https://web.telegram.org/k/#@sasha', title: 'Саша' }),
    pin({ id: 'tg2', serviceId: 'tg', url: 'https://web.telegram.org/k/#-100200300', title: 'Группа' }),
    pin({ id: 'max1', serviceId: 'max', url: 'https://web.max.ru/-7672', title: 'Макс' }),
    pin({ id: 'ydx1', serviceId: 'ydx', url: 'https://telemost.yandex.ru/chats/aaa', title: 'Телемост' }),
    pin({ id: 'bad1', serviceId: 'mm', url: 'https://im.example.test/', title: 'Корень' }),
    pin({ id: 'other1', serviceId: 'skype', url: 'https://skype.example.test/chat/1', title: 'Чужой' })
  ]
  const manifest = plan.buildManifest(pins, { exportDir: 'C:/exports', depthDays: 7, now: NOW })
  assert.deepEqual(plain(manifest.chats.map(chat => chat.pinId)), [], 'без exportAll выгружаются только пины с проектом')
  const all = plan.buildManifest(pins, { exportDir: 'C:/exports', depthDays: 7, now: NOW, exportAll: true })
  assert.deepEqual(plain(all.chats.map(chat => chat.pinId)), ['mm1', 'tg1', 'tg2', 'max1', 'ydx1'])
  assert.deepEqual(plain(all.chats.map(chat => chat.chatId)), ['team/room', '@sasha', '-100200300', '-7672', null],
    'ydx адресуется названием пина, остальные — идентификатором из URL')
  assert.deepEqual(plain(all.chats.filter(chat => chat.projectless).map(chat => chat.pinId)), ['mm1', 'tg1', 'tg2', 'max1', 'ydx1'])
  assert.deepEqual(plain(all.skipped.map(chat => [chat.pinId, chat.code])), [['bad1', 'bad_url'], ['other1', 'unsupported_service']])
})

test('0.5.6 export names: messenger prefix, Novosibirsk date, sanitized title and -2 collisions', () => {
  const date = new Date('2026-11-24T20:30:00Z') // 25.11.2026 03:30 в Новосибирске
  assert.equal(naming.fileNameFromTitle('Саша', date, { service: 'tg' }), 'Telegram_Саша_25112026.md')
  assert.equal(naming.fileNameFromTitle('Общий', date, { service: 'mm' }), 'Mattermost_Общий_25112026.md')
  assert.equal(naming.fileNameFromTitle('Макс', date, { service: 'max' }), 'MAX_Макс_25112026.md')
  assert.equal(naming.fileNameFromTitle('Телемост', date, { service: 'ydx' }), 'Yandex_Телемост_25112026.md')
  assert.equal(naming.fileNameFromTitle('a/b:c*d?', date), 'a-b-c-d_25112026.md', 'запрещённые Windows символы заменяются')
  assert.equal(naming.fileNameFromTitle('   ', date, { pinId: 'p9' }), 'chat-p9_25112026.md')
  const used = new Set()
  assert.equal(naming.fileNameFromTitle('Дубль', date, { used }), 'Дубль_25112026.md')
  assert.equal(naming.fileNameFromTitle('Дубль', date, { used }), 'Дубль_25112026-2.md')
  assert.equal(naming.fileNameFromTitle('Дубль', date, { used }), 'Дубль_25112026-3.md')
})

test('0.5.6 export limit: default 200 messages per chat, resolved once and applied to newest N', () => {
  assert.equal(chatLimit.DEFAULT_CHAT_MESSAGE_LIMIT, 200)
  assert.equal(chatLimit.resolveChatMessageLimit(), 200)
  assert.equal(chatLimit.resolveChatMessageLimit(undefined, 50), 50, 'значение из manifest')
  assert.equal(chatLimit.resolveChatMessageLimit(30, 50), 30, 'явный параметр важнее manifest')
  assert.equal(chatLimit.resolveChatMessageLimit('мусор', '45'), 45, 'мусор пропускается к следующему источнику')
  assert.equal(chatLimit.resolveChatMessageLimit(0, -1, 20000), 200, 'вне диапазона — дефолт')
  const messages = [
    message({ messageId: 'm1', text: 'старое', timestamp: '2026-12-10T10:00:00+07:00' }),
    message({ messageId: 'm2', text: 'среднее', timestamp: '2026-12-11T10:00:00+07:00' }),
    message({ messageId: 'm3', text: 'новое', timestamp: '2026-12-12T10:00:00+07:00' })
  ]
  const limited = chatLimit.applyChatMessageLimit(messages, 2)
  assert.equal(limited.limited, true)
  assert.equal(limited.total, 3)
  assert.equal(limited.omitted, 1)
  assert.deepEqual(limited.messages.map(item => item.messageId), ['m2', 'm3'], 'сохраняются самые новые N')
  assert.equal(chatLimit.applyChatMessageLimit(messages, 10).limited, false, 'лимит не сработал — порядок не меняется')
})

test('0.5.6 export: all chats of one messenger produce one file per chat', async t => {
  const dir = tempDir(t)
  const pins = [
    pin({ id: 'tg1', title: 'Саша', url: 'https://web.telegram.org/k/#@sasha' }),
    pin({ id: 'tg2', title: 'Группа', url: 'https://web.telegram.org/k/#-100200300' }),
    pin({ id: 'tg3', title: 'Работа', url: 'https://web.telegram.org/k/#@work' })
  ]
  const manifest = plan.buildManifest(pins, { exportDir: dir, depthDays: 7, now: NOW, exportAll: true })
  const ids = { tg1: '@sasha', tg2: '-100200300', tg3: '@work' }
  const adapters = {
    tg: async chat => ({ messages: [message({ chatId: ids[chat.pinId], messageId: 'm-' + chat.pinId, text: 'текст ' + chat.pinId })] })
  }
  const report = await runExport(manifest, { adapters, now: NOW })
  assert.equal(report.ok, true)
  assert.equal(report.files.length, 3, 'по файлу на каждый чат сервиса')
  assert.equal(new Set(report.files.map(file => file.path)).size, 3)
  assert.deepEqual(plain(report.chats.map(chat => chat.status)), ['ok', 'ok', 'ok'])
  for (const chat of manifest.chats) {
    const file = report.files.find(item => item.project === chat.title)
    assert.ok(file, 'файл чата ' + chat.title)
    const text = fs.readFileSync(file.path, 'utf8')
    assert.match(text, /^source_kind: chat$/m)
    assert.ok(text.includes('текст ' + chat.pinId))
    for (const other of manifest.chats) {
      if (other.pinId === chat.pinId) continue
      assert.equal(text.includes('текст ' + other.pinId), false, 'чужой чат не попадает в файл')
    }
  }
  assert.deepEqual(plain(report.files.map(item => item.writeStatus)), ['committed', 'committed', 'committed'])
  assert.deepEqual(plain(report.files.map(item => item.count)), [1, 1, 1])
})

test('0.5.6 export: identical titles get -2 and a re-run keeps the previous generation', async t => {
  const dir = tempDir(t)
  const pins = [
    pin({ id: 'tg1', title: 'Дубль', url: 'https://web.telegram.org/k/#@one' }),
    pin({ id: 'tg2', title: 'Дубль', url: 'https://web.telegram.org/k/#@two' })
  ]
  const manifest = plan.buildManifest(pins, { exportDir: dir, depthDays: 7, now: NOW, exportAll: true })
  const ids = { tg1: '@one', tg2: '@two' }
  const adapters = { tg: async chat => ({ messages: [message({ chatId: ids[chat.pinId], messageId: 'm-' + chat.pinId, text: 'v1 ' + chat.pinId })] }) }
  const first = await runExport(manifest, { adapters, now: NOW })
  assert.equal(first.files.length, 2)
  const names = first.files.map(file => path.basename(file.path)).sort()
  assert.equal(names.length, 2)
  assert.ok(names.some(name => /^Telegram_Дубль_\d{8}\.md$/.test(name)), names.join(','))
  assert.ok(names.some(name => /^Telegram_Дубль_\d{8}-2\.md$/.test(name)), 'второй файл получает суффикс -2')

  const adaptersV2 = { tg: async chat => ({ messages: [message({ chatId: ids[chat.pinId], messageId: 'm-' + chat.pinId, text: 'v2 ' + chat.pinId })] }) }
  const second = await runExport(manifest, { adapters: adaptersV2, now: NOW })
  assert.equal(second.files.length, 2)
  for (const file of second.files) {
    const prev = file.path.replace(/\.md$/, '.prev.md')
    assert.equal(fs.existsSync(prev), true, 'прежняя версия сохранена: ' + path.basename(prev))
    assert.match(fs.readFileSync(prev, 'utf8'), /v1 /)
    assert.match(fs.readFileSync(file.path, 'utf8'), /v2 /)
  }
})

test('0.5.6 export report: skipped chats are listed, a failed chat makes the run not ok', async t => {
  const dir = tempDir(t)
  const pins = [
    pin({ id: 'tg1', title: 'Саша', url: 'https://web.telegram.org/k/#@sasha' }),
    pin({ id: 'bad1', serviceId: 'mm', title: 'Корень', url: 'https://im.example.test/' })
  ]
  const manifest = plan.buildManifest(pins, { exportDir: dir, depthDays: 7, now: NOW, exportAll: true })
  const adapters = { tg: async () => ({ messages: [message()] }) }
  const report = await runExport(manifest, { adapters, now: NOW })
  assert.equal(report.ok, true)
  const skipped = report.chats.find(chat => chat.pinId === 'bad1')
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipped.code, 'bad_url')
  assert.equal(report.errors.length, 0)

  const failing = { tg: async () => { const error = new Error('синтетический сбой'); error.code = 'SYNTHETIC_FAILURE'; throw error } }
  const failed = await runExport(manifest, { adapters: failing, now: NOW })
  assert.equal(failed.ok, false)
  assert.equal(failed.chats.find(chat => chat.pinId === 'tg1').status, 'error')
  assert.ok(failed.errors.length >= 1)
  assert.equal(typeof failed.exportedAt, 'string')
  assert.ok(Array.isArray(failed.requested), 'отчёт содержит машинную проекцию по каждому пину')
})

test('0.5.6 export limit in a run: the chat file keeps the newest N and the report says so', async t => {
  const dir = tempDir(t)
  const pins = [pin({ id: 'tg1', title: 'История', url: 'https://web.telegram.org/k/#@history' })]
  const manifest = plan.buildManifest(pins, { exportDir: dir, depthDays: 30, now: NOW, exportAll: true })
  const messages = [
    message({ chatId: '@history', messageId: 'm1', text: 'первое', timestamp: '2026-12-10T10:00:00+07:00' }),
    message({ chatId: '@history', messageId: 'm2', text: 'второе', timestamp: '2026-12-11T10:00:00+07:00' }),
    message({ chatId: '@history', messageId: 'm3', text: 'третье', timestamp: '2026-12-12T10:00:00+07:00' })
  ]
  const report = await runExport(manifest, { adapters: { tg: async () => ({ messages }) }, now: NOW, chatMessageLimit: 2 })
  assert.equal(report.ok, true)
  const text = fs.readFileSync(report.files[0].path, 'utf8')
  assert.equal(text.includes('первое'), false, 'самое старое сообщение отброшено лимитом')
  assert.ok(text.includes('второе'))
  assert.ok(text.includes('третье'))
  const chat = report.chats.find(item => item.pinId === 'tg1')
  assert.equal(chat.limited, true)
  assert.equal(chat.messageLimit, 2)
  assert.equal(chat.omitted, 1)
  assert.ok(report.notes.some(note => note.includes('CHAT_MESSAGE_LIMIT')))
})

test('0.5.6 export: one run writes a prefixed file for every messenger', async t => {
  const dir = tempDir(t)
  const pins = [
    pin({ id: 'mm1', serviceId: 'mm', title: 'Канал', url: 'https://im.example.test/team/channels/room' }),
    pin({ id: 'tg1', serviceId: 'tg', title: 'Саша', url: 'https://web.telegram.org/k/#@sasha' }),
    pin({ id: 'max1', serviceId: 'max', title: 'Макс', url: 'https://web.max.ru/-7672' }),
    pin({ id: 'ydx1', serviceId: 'ydx', title: 'Телемост', url: 'https://telemost.yandex.ru/chats/aaa' })
  ]
  const manifest = plan.buildManifest(pins, { exportDir: dir, depthDays: 7, now: NOW, exportAll: true })
  const one = (service, chatId) => message({ service, chatId, messageId: 'm-' + service, text: 'текст ' + service })
  const adapters = {
    mm: async () => ({ messages: [one('mm', 'team/room')] }),
    tg: async () => ({ messages: [one('tg', '@sasha')] }),
    max: async () => ({ messages: [one('max', '-7672')] }),
    ydx: async () => ({ messages: [one('ydx', 'aaa')] })
  }
  const report = await runExport(manifest, {
    adapters,
    now: NOW,
    clients: { mm: { request: async () => ({ structuredContent: { timezone: 'UTC' }, content: [] }), close: async () => {} } }
  })
  assert.equal(report.ok, true)
  assert.equal(report.files.length, 4)
  const names = report.files.map(file => path.basename(file.path)).sort()
  assert.deepEqual(names, ['MAX_Макс_16122026.md', 'Mattermost_Канал_16122026.md', 'Telegram_Саша_16122026.md', 'Yandex_Телемост_16122026.md'])
  assert.deepEqual(plain(report.chats.map(chat => chat.status)), ['ok', 'ok', 'ok', 'ok'])
  for (const service of ['mm', 'tg', 'max', 'ydx']) {
    const file = report.files.find(item => fs.readFileSync(item.path, 'utf8').includes('текст ' + service))
    assert.ok(file, 'файл сервиса ' + service)
  }
})
