// app-export-write.mjs — запись файлов выгрузки: атомарная замена, .prev,
// отказы каталога/имени, ошибки диска, DEV-режим, коллизии имён и повтор шага.
// Исполняются реальные core/write.js и bridge/main.js на синтетических адаптерах.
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
const bridge = () => require(path.join(root, 'mcp-export', 'bridge', 'main.js'))

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(scratch, 'app-export-write-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const NOW = new Date('2026-11-23T12:00:00+07:00')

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

function projectless(overrides = {}) {
  return chat({ pinId: 'tg1', service: 'tg', chatId: '@sasha', title: 'Одинаковый', url: 'https://web.telegram.org/k/#@sasha', projects: [], projectless: true, ...overrides })
}

function message(overrides = {}) {
  return {
    service: 'mm', chatId: 'team/general', messageId: 'm1',
    timestamp: '2026-11-20T10:00:00+07:00', author: 'Иван', text: 'привет', links: [],
    ...overrides
  }
}

function manifest(exportDir, chats, extra = {}) {
  return { exportedAt: '2026-11-23T12:00:00+07:00', depthDays: 7, exportDir, chats, ...extra }
}

function withPatchedFs(patch, fn) {
  const saved = {}
  for (const key of Object.keys(patch)) {
    saved[key] = fs[key]
    fs[key] = patch[key]
  }
  try { return fn() } finally {
    for (const key of Object.keys(saved)) fs[key] = saved[key]
  }
}

// --- writeFileAtomic --------------------------------------------------------

test('write: первая запись атомарна и не оставляет tmp', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const target = writeFileAtomic(dir, '14544_23112026.md', 'версия 1')
  assert.equal(target, path.resolve(dir, '14544_23112026.md'))
  assert.equal(fs.readFileSync(target, 'utf8'), 'версия 1')
  assert.deepEqual(fs.readdirSync(dir), ['14544_23112026.md'])
})

test('write: перезапись хранит ровно одно поколение .prev', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const target = path.join(dir, '14544_23112026.md')
  const prev = path.join(dir, '14544_23112026.prev.md')
  writeFileAtomic(dir, '14544_23112026.md', 'v1')
  assert.equal(fs.existsSync(prev), false)
  writeFileAtomic(dir, '14544_23112026.md', 'v2')
  assert.equal(fs.readFileSync(target, 'utf8'), 'v2')
  assert.equal(fs.readFileSync(prev, 'utf8'), 'v1')
  writeFileAtomic(dir, '14544_23112026.md', 'v3')
  assert.equal(fs.readFileSync(target, 'utf8'), 'v3')
  assert.equal(fs.readFileSync(prev, 'utf8'), 'v2')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['14544_23112026.md', '14544_23112026.prev.md'])
})

test('write: недопустимые имена отклоняются до любых операций', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const names = ['', 'folder/x.md', 'folder\\x.md', '..', 'a..b.md', path.resolve(dir, 'x.md'), '/abs/x.md', 'C:/abs/x.md']
  for (const name of names) {
    assert.throws(() => writeFileAtomic(dir, name, 'x'), /EXPORT_NAME_INVALID/, JSON.stringify(name))
  }
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('write: NUL в имени не даёт EXPORT_NAME_INVALID — известный пробел валидации', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  // validateName (write.js:32) не проверяет управляющие символы, поэтому путь
  // падает внутри fs с TypeError, а не ожидаемым кодом EXPORT_NAME_INVALID.
  assert.throws(() => writeFileAtomic(dir, 'x\u0000.md', 'x'), error => !String(error.message).startsWith('EXPORT_NAME_INVALID'))
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('write: отсутствующий каталог, файл вместо каталога и недоступный каталог', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  assert.throws(() => writeFileAtomic(path.join(dir, 'nope'), 'a.md', 'x'), /EXPORT_DIR_MISSING/)
  const file = path.join(dir, 'file')
  fs.writeFileSync(file, 'x')
  assert.throws(() => writeFileAtomic(file, 'a.md', 'x'), /EXPORT_DIR_NOT_DIR/)
  withPatchedFs({ accessSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } }, () => {
    assert.throws(() => writeFileAtomic(dir, 'a.md', 'x'), /EXPORT_DIR_NOT_WRITABLE/)
  })
})

test('write: rename-сбой не портит существующий файл и убирает tmp', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const target = path.join(dir, 'name.md')
  fs.writeFileSync(target, 'старое', 'utf8')
  const original = fs.renameSync
  let calls = 0
  withPatchedFs({
    renameSync: (...args) => {
      calls += 1
      // Первый rename — цель (tmp → name), должен упасть.
      if (calls === 1) throw Object.assign(new Error('locked'), { code: 'EACCES' })
      return original(...args)
    }
  }, () => {
    assert.throws(() => writeFileAtomic(dir, 'name.md', 'новое'), error => String(error.message).startsWith('EXPORT_DIR_NOT_WRITABLE'))
  })
  assert.equal(fs.readFileSync(target, 'utf8'), 'старое')
  assert.deepEqual(fs.readdirSync(dir), ['name.md'])
})

test('write: сбой после создания .prev откатывает backup и цель', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const target = path.join(dir, 'name.md')
  const prev = path.join(dir, 'name.prev.md')
  fs.writeFileSync(target, 'v1', 'utf8')
  writeFileAtomic(dir, 'name.md', 'v2') // .prev = v1
  assert.equal(fs.readFileSync(prev, 'utf8'), 'v1')
  const original = fs.renameSync
  let targetRename = 0
  withPatchedFs({
    renameSync: (from, to, ...rest) => {
      if (String(to) === target) {
        targetRename += 1
        if (targetRename === 1) throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
      }
      return original(from, to, ...rest)
    }
  }, () => {
    assert.throws(() => writeFileAtomic(dir, 'name.md', 'v3'), /no space|ENOSPC|EXPORT_/)
  })
  // Цель осталась прежней, .prev — предыдущая версия (v1), не потеряна.
  assert.equal(fs.readFileSync(target, 'utf8'), 'v2')
  assert.equal(fs.readFileSync(prev, 'utf8'), 'v1')
  assert.equal(fs.readdirSync(dir).some(name => name.includes('.recovery-')), false)
})

test('write: CHATHUB_DEV_DATA больше не включает эксклюзивную запись — обычный .prev', t => {
  const { writeFileAtomic } = core('write')
  const dir = tempDir(t)
  const previous = process.env.CHATHUB_DEV_DATA
  process.env.CHATHUB_DEV_DATA = dir
  try {
    // 3dcda5d: исключительный wx в DEV удалён намеренно — при профиле
    // CHATHUB_DEV_DATA работает обычный прод-путь записи (.prev, -2), иначе
    // приёмка проверяла бы не тот код, который уходит пользователю.
    writeFileAtomic(dir, 'name.md', 'v1')
    assert.equal(writeFileAtomic(dir, 'name.md', 'v2'), path.resolve(dir, 'name.md'))
    assert.equal(fs.readFileSync(path.join(dir, 'name.md'), 'utf8'), 'v2')
    assert.equal(fs.readFileSync(path.join(dir, 'name.prev.md'), 'utf8'), 'v1')
  } finally {
    if (previous === undefined) delete process.env.CHATHUB_DEV_DATA
    else process.env.CHATHUB_DEV_DATA = previous
  }
})

test('write: ENOSPC доносит код диска, а отчёт отдаёт EXPORT_WRITE_FAILED', t => {
  const { writeFileAtomic, describeWriteError } = core('write')
  const dir = tempDir(t)
  withPatchedFs({ openSync: () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }) } }, () => {
    let caught
    try { writeFileAtomic(dir, 'name.md', 'x') } catch (error) { caught = error }
    assert.ok(caught)
    // Код диска не подменяется: он нужен для диагностики.
    assert.equal(caught.code, 'ENOSPC')
    assert.match(caught.message, /no space/)
    // Своих опознанных деталей у незнакомого отказа нет (3dcda5d убрал DEV-обёртку
    // wx), поэтому отчёт использует общий EXPORT_WRITE_FAILED — контракт
    // «describeWriteError → fallback» проверяется ниже на уровне моста.
    assert.equal(describeWriteError(caught), null)
  })
  assert.equal(describeWriteError(new Error('plain')), null)
  assert.equal(fs.existsSync(path.join(dir, 'name.md')), false, 'недописанный файл не появился')
})

// --- runExport: имена, .prev, коллизии -------------------------------------

test('runExport: две одинаковые projectless-темы дают -2 без перезаписи', async t => {
  const dir = tempDir(t)
  const chats = [projectless(), projectless({ pinId: 'tg2', chatId: '@other', url: 'https://web.telegram.org/k/#@other' })]
  const messages = [
    message({ service: 'tg', chatId: '@sasha', messageId: 't1', text: 'первый' }),
    message({ service: 'tg', chatId: '@other', messageId: 't2', text: 'второй' })
  ]
  const report = await bridge().runExport(manifest(dir, chats), {
    now: NOW,
    adapters: { tg: async target => ({ messages: messages.filter(item => item.chatId === target.chatId), coverage: 'full' }) }
  })
  assert.equal(report.ok, true)
  const names = report.files.map(file => path.basename(file.path)).sort()
  assert.deepEqual(names, ['Telegram_Одинаковый_23112026-2.md', 'Telegram_Одинаковый_23112026.md'])
  assert.equal(report.chats.length, 2)
})

test('runExport: чужой файл с тем же именем не перезаписывается, новый идёт в -2', async t => {
  const dir = tempDir(t)
  const foreign = path.join(dir, 'Telegram_Одинаковый_23112026.md')
  fs.writeFileSync(foreign, 'чужой файл без маркера', 'utf8')
  const report = await bridge().runExport(manifest(dir, [projectless()]), {
    now: NOW,
    adapters: { tg: async () => ({ messages: [message({ service: 'tg', chatId: '@sasha', messageId: 't1' })], coverage: 'full' }) }
  })
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'чужой файл без маркера')
  assert.equal(path.basename(report.files[0].path), 'Telegram_Одинаковый_23112026-2.md')
  assert.equal(fs.readFileSync(report.files[0].path, 'utf8').includes('привет'), true)
})

test('runExport: свой файл переиспользуется, прежняя версия уходит в .prev', async t => {
  const dir = tempDir(t)
  const run = text => bridge().runExport(manifest(dir, [projectless()]), {
    now: NOW,
    adapters: { tg: async () => ({ messages: [message({ service: 'tg', chatId: '@sasha', messageId: 't1', text })], coverage: 'full' }) }
  })
  const first = await run('первая версия')
  const second = await run('вторая версия')
  assert.equal(second.files[0].path, first.files[0].path)
  assert.equal(fs.readFileSync(second.files[0].path, 'utf8').includes('вторая версия'), true)
  const prev = second.files[0].path.replace(/\.md$/, '.prev.md')
  assert.equal(fs.readFileSync(prev, 'utf8').includes('первая версия'), true)
})

test('runExport: имя с «..» в названии чата пишется, серия точек сжимается', async t => {
  const dir = tempDir(t)
  // P3-05 (f97d531): генератор имён и валидатор записи согласованы — серия
  // внутренних точек сжимается до одной, имя проверяется ДО чтения источника,
  // поэтому «a..b» больше не ломает запись.
  const report = await bridge().runExport(manifest(dir, [projectless({ title: 'a..b' })]), {
    now: NOW,
    adapters: { tg: async () => ({ messages: [message({ service: 'tg', chatId: '@sasha', messageId: 't1' })], coverage: 'full' }) }
  })
  assert.equal(report.ok, true)
  assert.equal(report.files.length, 1)
  assert.equal(report.errors.length, 0)
  const name = path.basename(report.files[0].path)
  assert.equal(name.includes('..'), false, 'имя без двойных точек: ' + name)
  assert.equal(fs.existsSync(report.files[0].path), true)
  assert.equal(fs.readFileSync(report.files[0].path, 'utf8').includes('привет'), true)
})

test('runExport: отсутствие каталога — EXPORT_WRITE_FAILED в отчёте, ok=false', async t => {
  const dir = path.join(tempDir(t), 'missing')
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    adapters: { mm: async () => ({ messages: [message()], coverage: 'full' }) }
  })
  assert.equal(report.ok, false)
  assert.equal(report.files.length, 0)
  // F4 (e4a302b): каталожный отказ несёт точный код EXPORT_DIR_*, а не общий
  // EXPORT_WRITE_FAILED — по нему UI выбирает подсказку.
  assert.equal(report.errors[0].code, 'EXPORT_DIR_MISSING')
})

test('runExport: сбой writer-а даёт EXPORT_WRITE_FAILED и не считается записанным', async t => {
  const dir = tempDir(t)
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    adapters: { mm: async () => ({ messages: [message()], coverage: 'full' }) },
    writeFile: () => { throw Object.assign(new Error('locked'), { code: 'EACCES' }) }
  })
  assert.equal(report.ok, false)
  assert.equal(report.files.length, 0)
  assert.equal(report.errors[0].code, 'EXPORT_WRITE_FAILED')
})

// --- повтор шага чата -------------------------------------------------------

const retryable = () => Object.assign(new Error('peer not ready'), { code: 'TG_PEER_NOT_READY' })

test('retry: TG_PEER_NOT_READY адаптера доходит до повтора и спасает чат', async t => {
  const dir = tempDir(t)
  let attempts = 0
  const report = await bridge().runExport(manifest(dir, [chat({ service: 'tg', chatId: '@sasha', url: 'https://web.telegram.org/k/#@sasha', title: 'Саша' })]), {
    now: NOW,
    adapters: {
      tg: async () => {
        attempts += 1
        if (attempts === 1) throw retryable()
        return { messages: [message({ service: 'tg', chatId: '@sasha', messageId: 't1', text: 'после повтора' })], coverage: 'full' }
      }
    }
  })
  // 0.6.1: код адаптера больше не схлопывается в adapter_error, поэтому
  // RETRYABLE_CHAT_CODES работает и для адаптеров: ровно один повтор.
  assert.equal(attempts, 2, 'ровно одна повторная попытка')
  assert.equal(report.ok, true)
  assert.equal(report.chats[0].status, 'ok')
  assert.equal(report.chats[0].attempts, 2)
  assert.deepEqual(report.chats[0].retryWarnings, ['TG_PEER_NOT_READY'])
  assert.match(report.chats[0].note || '', /RETRIED_ONCE/)
  assert.equal(report.files.length, 1)
  assert.equal(fs.readFileSync(report.files[0].path, 'utf8').includes('после повтора'), true)
})

test('retry: повторный сбой TG_READ_FAILED остаётся отказом с точным кодом', async t => {
  const dir = tempDir(t)
  let attempts = 0
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    adapters: { mm: async () => { attempts += 1; throw Object.assign(new Error('read failed'), { code: 'TG_READ_FAILED' }) } }
  })
  // Повтор ровно один: второй такой же сбой не зацикливается.
  assert.equal(attempts, 2)
  assert.equal(report.chats[0].code, 'TG_READ_FAILED')
  assert.equal(report.chats[0].attempts, 2)
  assert.deepEqual(report.chats[0].retryWarnings, ['TG_READ_FAILED'])
  assert.equal(report.chats[0].note, 'RETRY_FAILED_TWICE')
  assert.equal(report.errors.length, 1)
})

test('retry: неретраибельный код не повторяется', async t => {
  const dir = tempDir(t)
  let attempts = 0
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    adapters: { mm: async () => { attempts += 1; throw Object.assign(new Error('forbidden'), { code: 'CHAT_NOT_FOUND' }) } }
  })
  assert.equal(attempts, 1)
  assert.equal(report.chats[0].attempts, undefined)
  assert.equal(report.chats[0].code, 'CHAT_NOT_FOUND')
})

test('retry: исчерпанный бюджет отменяет повтор и называет причину', async t => {
  const dir = tempDir(t)
  let attempts = 0
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    deadlineMs: Date.now() + 1,
    retryMinRemainingMs: 5000,
    adapters: { mm: async () => { attempts += 1; throw retryable() } }
  })
  // Кандидат на повтор есть, но остатка бюджета меньше минимума: попытки нет,
  // причина названа явно, а не проглочена.
  assert.equal(attempts, 1, 'повтор не запускался')
  assert.equal(report.chats[0].attempts, 1)
  assert.equal(report.chats[0].note, 'RETRY_SKIPPED_BUDGET')
  assert.equal(report.chats[0].code, 'TG_PEER_NOT_READY')
})

test('retry: prefetched-чат не повторяется коллектором моста', async t => {
  const dir = tempDir(t)
  const report = await bridge().runExport(manifest(dir, [chat({
    service: 'max', chatId: '777', url: 'https://web.max.ru/777', title: 'MAX',
    prefetched: { status: 'error', code: 'TG_PEER_NOT_READY', messages: [] }
  })]), { now: NOW })
  assert.equal(report.ok, false)
  assert.equal(report.chats[0].attempts, 1)
  assert.equal(report.chats[0].note, 'RETRY_SKIPPED_PREFETCHED')
  assert.equal(report.chats[0].code, 'TG_PEER_NOT_READY')
})

test('retry: второй код виден в отчёте, первый остаётся в note', async t => {
  const dir = tempDir(t)
  let attempts = 0
  const report = await bridge().runExport(manifest(dir, [chat()]), {
    now: NOW,
    adapters: {
      mm: async () => {
        attempts += 1
        if (attempts === 1) throw Object.assign(new Error('collision'), { code: 'MAX_IDENTITY_CHANGED' })
        throw Object.assign(new Error('again'), { code: 'TG_READ_FAILED' })
      }
    }
  })
  assert.equal(attempts, 2, 'повтор состоялся')
  assert.equal(report.chats[0].code, 'TG_READ_FAILED', 'в отчёт идёт код второго шага')
  assert.equal(report.chats[0].note, 'RETRY_FAILED_TWICE; RETRY_SOURCE_CODE=MAX_IDENTITY_CHANGED')
  assert.deepEqual(report.chats[0].retryWarnings, ['MAX_IDENTITY_CHANGED'])
})
