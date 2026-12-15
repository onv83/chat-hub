// P2-12: производительность и надёжность моста.
// Проверяем ровно то, что было найдено аудитом: граница чанка UTF-8,
// предел байт с кодом отказа, одна компиляция шаблона имени и отсутствие
// повторной передачи той же записи в manifest.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scratchRoot = process.env.TMPDIR || os.tmpdir()
const bridgePath = path.join(root, 'mcp-export', 'bridge', 'main.js')

const streamCore = require(path.join(root, 'mcp-export', 'core', 'byte-stream.js'))
const namingPlan = require(path.join(root, 'mcp-export', 'core', 'naming-plan.js'))
const plan = require(path.join(root, 'mcp-export', 'core', 'plan.js'))
const bridgeMain = require(path.join(root, 'mcp-export', 'bridge', 'main.js'))

const CUTOFF_MS = Date.parse('2026-11-23T12:00:00+07:00')
const TITLE = 'Чат «Ёжик» 🌍 — тест границы'
const MESSAGE_TEXT = 'привет 🌍 и ёлка'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'p212-bridge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function prefetchedChat() {
  return {
    pinId: 'p1',
    service: 'max',
    chatId: '777',
    title: TITLE,
    url: 'https://web.max.ru/777',
    projects: ['14544'],
    prefetched: {
      messages: [{
        service: 'max', chatId: '777', messageId: 'max:/777:0',
        timestamp: '2026-11-22T10:00:00+07:00', author: 'Иван', text: MESSAGE_TEXT, links: []
      }],
      coverage: 'full',
      status: 'ok',
      code: null
    }
  }
}

function manifestFor(dir) {
  const chat = prefetchedChat()
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: CUTOFF_MS,
    runId: 'p212-test-run',
    exportedAt: '2026-11-23T12:00:00+07:00',
    exportDir: dir,
    chatMessageLimit: 300,
    selectedChats: [{ pinId: chat.pinId, service: chat.service }],
    chats: [chat]
  }
}

function registryFile(dir) {
  const file = path.join(dir, 'connectors.json')
  fs.writeFileSync(file, JSON.stringify({ version: 1, connectors: {} }))
  return file
}

function fakeStdout() {
  const chunks = []
  return { chunks, stream: { write: chunk => { chunks.push(String(chunk)); return true } } }
}

function parseReport(fake) {
  const text = fake.chunks.join('')
  const line = text.trim().split('\n').filter(Boolean).pop()
  assert.ok(line, 'мост не написал отчёт в stdout')
  return JSON.parse(line)
}

// Делит JSON на два байтовых чанка внутри многобайтного символа.
function splitInsideCharacter(text, character) {
  const buffer = Buffer.from(text, 'utf8')
  const charIndex = text.indexOf(character)
  assert.ok(charIndex >= 0, `в manifest нет символа ${character}`)
  const byteOffset = Buffer.byteLength(text.slice(0, charIndex), 'utf8')
  const width = Buffer.byteLength(character, 'utf8')
  assert.ok(width > 1, 'символ должен быть многобайтным')
  return { first: buffer.subarray(0, byteOffset + 1), second: buffer.subarray(byteOffset + 1) }
}

test('P2-12 stream: многобайтный символ на границе чанков не портит текст', () => {
  const text = JSON.stringify({ title: TITLE, text: MESSAGE_TEXT })
  const { first, second } = splitInsideCharacter(text, '🌍')
  const collector = streamCore.createUtf8Collector({ maxBytes: 1024 * 1024 })
  assert.equal(collector.push(first), true)
  assert.equal(collector.push(second), true)
  const result = collector.result()
  assert.equal(result.ok, true)
  assert.equal(result.text, text, 'текст после декодирования совпадает байт-в-байт')
  assert.deepEqual(JSON.parse(result.text), { title: TITLE, text: MESSAGE_TEXT })
})

test('P2-12 stream: побайтная нарезка всё равно даёт исходный JSON', async () => {
  const text = JSON.stringify({ title: TITLE, text: MESSAGE_TEXT })
  const chunks = []
  for (const byte of Buffer.from(text, 'utf8')) chunks.push(Buffer.from([byte]))
  const read = await streamCore.readUtf8Stream(Readable.from(chunks), { maxBytes: 1024 * 1024 })
  assert.equal(read.ok, true)
  assert.equal(read.text, text)
  assert.deepEqual(JSON.parse(read.text), { title: TITLE, text: MESSAGE_TEXT })
})

test('P2-12 stream: превышение предела даёт код, а не растущую строку', async () => {
  const chunks = [Buffer.alloc(64, 0x61), Buffer.alloc(64, 0x61)]
  const read = await streamCore.readUtf8Stream(Readable.from(chunks), { maxBytes: 100, code: 'MANIFEST_TOO_LARGE' })
  assert.equal(read.ok, false)
  assert.equal(read.code, 'MANIFEST_TOO_LARGE')
  assert.ok(read.bytes > 100)
})

test('P2-12 bridge: manifest на границе чанка доезжает до отчёта и файла', async t => {
  const dir = tempDir(t)
  const manifest = manifestFor(dir)
  const text = JSON.stringify(manifest)
  const { first, second } = splitInsideCharacter(text, '🌍')
  const stdout = fakeStdout()
  const report = await bridgeMain.main(['--manifest', '-', '--out', dir, '--registry', registryFile(dir), '--chat-limit', '300'], {
    stdin: Readable.from([first, second]),
    stdout: stdout.stream,
    registry: { version: 1, connectors: {} },
    adapters: {},
    now: new Date('2026-11-23T12:00:00+07:00'),
    log: () => {}
  })
  assert.equal(report.ok, true, JSON.stringify(report.errors))
  assert.equal(report.chats.length, 1)
  assert.equal(report.chats[0].title, TITLE, 'заголовок не повреждён границей чанка')
  assert.equal(report.files.length, 1)
  const written = fs.readFileSync(report.files[0].path, 'utf8')
  assert.ok(written.includes(MESSAGE_TEXT), 'сообщение с эмодзи записано целиком')
  assert.ok(written.includes(TITLE), 'заголовок в шапке MD цел')
  assert.deepEqual(parseReport(stdout), JSON.parse(JSON.stringify(report)))
})

test('P2-12 bridge: превышение предела manifest возвращает MANIFEST_TOO_LARGE', async t => {
  const dir = tempDir(t)
  const manifest = manifestFor(dir)
  manifest.chats[0].prefetched.messages[0].text = 'x'.repeat(4096)
  const text = JSON.stringify(manifest)
  const stdout = fakeStdout()
  const report = await bridgeMain.main(['--manifest', '-', '--out', dir, '--registry', registryFile(dir)], {
    stdin: Readable.from([Buffer.from(text, 'utf8')]),
    stdout: stdout.stream,
    registry: { version: 1, connectors: {} },
    adapters: {},
    maxManifestBytes: 1024,
    now: new Date('2026-11-23T12:00:00+07:00'),
    log: () => {}
  })
  assert.equal(report.ok, false)
  assert.equal(report.errors[0].code, 'MANIFEST_TOO_LARGE')
  assert.equal(report.files.length, 0)
  assert.equal(parseReport(stdout).errors[0].code, 'MANIFEST_TOO_LARGE')
})

test('P2-12 bridge CLI: предел из env даёт код и код возврата 1', t => {
  const dir = tempDir(t)
  const manifest = manifestFor(dir)
  manifest.chats[0].prefetched.messages[0].text = 'y'.repeat(4096)
  const run = spawnSync(process.execPath, [bridgePath, '--manifest', '-', '--out', dir, '--registry', registryFile(dir)], {
    input: JSON.stringify(manifest),
    encoding: 'utf8',
    env: { ...process.env, CHATHUB_MANIFEST_MAX_BYTES: '1024' },
    timeout: 60000
  })
  assert.equal(run.status, 1, run.stderr)
  const report = JSON.parse(String(run.stdout).trim().split('\n').filter(Boolean).pop())
  assert.equal(report.ok, false)
  assert.equal(report.errors[0].code, 'MANIFEST_TOO_LARGE')
})

test('P2-12 naming: шаблон имени компилируется один раз на группу', () => {
  const entries = Array.from({ length: 200 }, (_, index) => '2026-01-01_P212-MARKER-' + index + '.md')
  const prepared = namingPlan.prepareEntries(entries)
  const RealRegExp = globalThis.RegExp
  let compiled = 0
  globalThis.RegExp = class extends RealRegExp {
    constructor(...args) {
      super(...args)
      if (String(args[0]).includes('P212-MARKER')) compiled += 1
    }
  }
  let name
  try {
    name = namingPlan.findOwnedName(prepared, '2026-01-01_P212-MARKER.md', {
      isOwned: () => true,
      occupied: () => false
    })
  } finally {
    globalThis.RegExp = RealRegExp
  }
  assert.equal(name, '2026-01-01_P212-MARKER-0.md')
  assert.equal(compiled, 1, 'шаблон построен один раз независимо от числа файлов')
})

test('P2-12 naming: маркер владельца читается префиксом, а не всем файлом', t => {
  const dir = tempDir(t)
  const file = path.join(dir, 'big.md')
  const marker = '<!-- chathub-export-owner-v1:' + 'a'.repeat(64) + ' -->'
  fs.writeFileSync(file, marker + '\n' + 'тело прежней выгрузки\n'.repeat(100000))
  const realRead = fs.readFileSync
  let fullReads = 0
  fs.readFileSync = function (target, ...rest) {
    if (target === file) fullReads += 1
    return realRead.call(fs, target, ...rest)
  }
  try {
    assert.equal(namingPlan.hasOwnerMarker(file, [marker]), true)
    assert.equal(namingPlan.hasOwnerMarker(file, ['<!-- chathub-export-owner-v1:' + 'b'.repeat(64) + ' -->']), false)
  } finally {
    fs.readFileSync = realRead
  }
  assert.equal(fullReads, 0, 'файл целиком для проверки маркера не читается')
  assert.ok(streamCore.readFilePrefixSync(file).length <= 256)
})

test('P2-12 manifest: запись не передаётся дважды (chats + selectedChats)', () => {
  const chat = prefetchedChat()
  chat.prefetched.messages = Array.from({ length: 50 }, (_, index) => ({
    ...chat.prefetched.messages[0], messageId: 'max:/777:' + index, text: 'PAYLOAD-MARKER ' + index
  }))
  const base = { schemaVersion: 2, scope: 'all_history', cutoffMs: CUTOFF_MS, runId: 'r', exportDir: 'C:/tmp' }
  const batch = plan.singleChatManifest(base, chat, 3)
  assert.equal(batch.chats[0], chat, 'запись передаётся ссылкой, а не копией')
  assert.equal(batch.batchStart, 3)
  assert.deepEqual(batch.selectedChats, [{ pinId: 'p1', service: 'max' }])
  const batched = JSON.stringify(batch)
  assert.equal((batched.match(/PAYLOAD-MARKER/g) || []).length, 50, 'сообщения сериализуются один раз')
  // Прежняя схема несла тот же объект и в selectedChats — payload был вдвое больше.
  const duplicated = JSON.stringify({ ...batch, selectedChats: [chat] })
  assert.ok(Buffer.byteLength(batched) < Buffer.byteLength(duplicated) * 0.55)
})
