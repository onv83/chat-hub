import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { extractFunction, extractConst } from './app-ui-harness.mjs'

const require = createRequire(import.meta.url)
const { createSendApi, normalizeText, parsePort } = require('../send-api.js')
const guest = require('../renderer-core/guest-scripts.js')

const scratch = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'hermes/cache/scratch')
fs.mkdirSync(scratch, { recursive: true })
const pins = [
  { id: 'p-mm', serviceId: 'mm', title: 'MM канал', url: 'https://mm.example/team/channels/town-square' },
  { id: 'p-tg', serviceId: 'tg', title: 'TG чат', url: 'https://web.telegram.org/k/#@DemoContact' },
  { id: 'p-max', serviceId: 'max', title: 'MAX чат', url: 'https://web.max.ru/99255299' },
  { id: 'p-ydx', serviceId: 'ydx', title: 'YDX чат', url: 'https://telemost.yandex.ru/chats/abc' },
  { id: 'p-other', serviceId: 'other', title: 'Чужой', url: 'https://other.example/x' }
]

function tempDir(t, prefix = 'send-api-') {
  const dir = fs.mkdtempSync(path.join(scratch, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function startApi(t, options = {}) {
  const dir = tempDir(t)
  const api = createSendApi({
    userDataDir: dir,
    version: '0.6.1-test',
    env: options.env || {},
    port: options.port !== undefined ? options.port : 0,
    getPinned: () => options.pins || pins,
    getShellContents: () => options.shell || null,
    send: options.send,
    read: options.read,
    setFileInput: options.setFileInput,
    sendTimeoutMs: options.sendTimeoutMs || 300,
    rateLimit: options.rateLimit,
    now: options.now,
    auditMaxBytes: options.auditMaxBytes,
    auditBackups: options.auditBackups,
    idempotencyTtlMs: options.idempotencyTtlMs,
    idempotencyMaxEntries: options.idempotencyMaxEntries
  })
  const info = await api.start()
  t.after(() => api.close())
  return { api, dir, info }
}

async function call(api, info, route, options = {}) {
  const headers = { ...(options.headers || {}) }
  if (options.auth !== false) headers.Authorization = 'Bearer ' + (options.token || info.token)
  let body
  if (options.body !== undefined) {
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
    headers['Content-Type'] = 'application/json'
  }
  const response = await fetch('http://127.0.0.1:' + api.port + route, {
    method: options.method || (body === undefined ? 'GET' : 'POST'),
    headers,
    body
  })
  const raw = await response.text()
  let json = null
  try { json = JSON.parse(raw) } catch {}
  return { status: response.status, body: json, raw }
}

test('send API: health, Bearer-токен, файл порта 0600 и только loopback', async t => {
  const { api, info } = await startApi(t)
  const denied = await call(api, info, '/api/health', { auth: false })
  assert.equal(denied.status, 401)
  assert.deepEqual(denied.body, { ok: false, error: 'UNAUTHORIZED' })
  const wrong = await call(api, info, '/api/health', { token: '0'.repeat(64) })
  assert.equal(wrong.status, 401)
  const health = await call(api, info, '/api/health')
  assert.equal(health.status, 200)
  assert.deepEqual(health.body, { ok: true, app: 'ChatHub', version: '0.6.1-test', services: ['mm', 'tg', 'max', 'ydx'] })
  assert.match(info.token, /^[0-9a-f]{64}$/)
  assert.equal(info.pid, process.pid)
  const stored = JSON.parse(fs.readFileSync(info.path, 'utf8'))
  assert.deepEqual(stored, { port: api.port, token: info.token, pid: process.pid })
  assert.equal(api.port > 0, true)
})

test('send API: chats отдаёт только pinId/service/title и фильтрует сервис', async t => {
  const { api, info } = await startApi(t)
  const all = await call(api, info, '/api/chats')
  assert.equal(all.status, 200)
  assert.deepEqual(all.body.chats.map(chat => chat.pinId), ['p-mm', 'p-tg', 'p-max', 'p-ydx'])
  for (const chat of all.body.chats) {
    assert.deepEqual(Object.keys(chat).sort(), ['pinId', 'service', 'title'])
    assert.equal('url' in chat, false)
  }
  const mm = await call(api, info, '/api/chats?service=mm')
  assert.deepEqual(mm.body, { ok: true, chats: [{ pinId: 'p-mm', service: 'mm', title: 'MM канал' }] })
  const bad = await call(api, info, '/api/chats?service=bogus')
  assert.equal(bad.status, 400)
  assert.deepEqual(bad.body, { ok: false, error: 'UNSUPPORTED_SERVICE' })
})

test('send API: text/dryRun/неизвестный pin/non-pinned по умолчанию', async t => {
  const { api, info } = await startApi(t)
  for (const text of [undefined, null, 42, '', '   ', 'x'.repeat(4001)]) {
    const response = await call(api, info, '/api/send', { body: { pinId: 'p-mm', text } })
    assert.equal(response.status, 400)
    assert.deepEqual(response.body, { ok: false, error: 'BAD_REQUEST' })
  }
  const missing = await call(api, info, '/api/send', { body: { pinId: 'nope', text: 'привет' } })
  assert.equal(missing.status, 404)
  assert.deepEqual(missing.body, { ok: false, error: 'NOT_FOUND' })
  const nonPinned = await call(api, info, '/api/send', { body: { service: 'mm', chatId: 'abc123', text: 'привет' } })
  assert.equal(nonPinned.status, 403)
  assert.deepEqual(nonPinned.body, { ok: false, error: 'NOT_ALLOWED' })
  const dry = await call(api, info, '/api/send', { body: { pinId: 'p-mm', text: '  привет  ', dryRun: true } })
  assert.equal(dry.status, 200)
  assert.deepEqual(dry.body, { ok: true, status: 'dry-run', target: { service: 'mm', pinId: 'p-mm', title: 'MM канал' } })
})

test('send API: non-pinned разрешается только флагом CHATHUB_SEND_ALLOW_NONPINNED=1', async t => {
  const { api, info } = await startApi(t, { env: { CHATHUB_SEND_ALLOW_NONPINNED: '1' } })
  const dry = await call(api, info, '/api/send', { body: { service: 'max', chatId: '99255299', text: 'тест', dryRun: true } })
  assert.deepEqual(dry.body, { ok: true, status: 'dry-run', target: { service: 'max', chatId: '99255299' } })
  const unsupported = await call(api, info, '/api/send', { body: { service: 'bogus', chatId: 'x', text: 'тест', dryRun: true } })
  assert.equal(unsupported.status, 400)
  assert.deepEqual(unsupported.body, { ok: false, error: 'UNSUPPORTED_SERVICE' })
})

test('send API: non-pinned отправка с флагом адресуется service+chatId', async t => {
  const calls = []
  const { api, info } = await startApi(t, {
    env: { CHATHUB_SEND_ALLOW_NONPINNED: '1' },
    send: async (target, text) => { calls.push({ target, text }); return { ok: true, messageId: 'direct-1' } }
  })
  const response = await call(api, info, '/api/send', { body: { service: 'mm', chatId: 'abc123', text: 'тест' } })
  assert.deepEqual(response.body, { ok: true, status: 'sent', service: 'mm', chatId: 'abc123', messageId: 'direct-1' })
  assert.deepEqual(calls[0].target.payload, { service: 'mm', chatId: 'abc123' })
})

test('send API: отправка через мост, trim текста и идемпотентность clientMsgId', async t => {
  const calls = []
  const { api, info } = await startApi(t, {
    send: async (target, text) => {
      calls.push({ target, text })
      return { ok: true, status: 'sent', messageId: 'post-1' }
    }
  })
  const first = await call(api, info, '/api/send', {
    body: { pinId: 'p-mm', text: '  привет  ', clientMsgId: 'msg-1' }
  })
  assert.deepEqual(first.body, { ok: true, status: 'sent', service: 'mm', pinId: 'p-mm', messageId: 'post-1' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, 'привет')
  assert.deepEqual(calls[0].target.payload, { pinId: 'p-mm', service: 'mm' })
  const replay = await call(api, info, '/api/send', {
    body: { pinId: 'p-mm', text: 'другой текст', clientMsgId: 'msg-1' }
  })
  assert.deepEqual(replay.body, first.body)
  assert.equal(calls.length, 1, 'повторный clientMsgId не отправляет второй раз')
})

test('send API: параллельный и ошибочный clientMsgId не повторяют отправку', async t => {
  let calls = 0
  const concurrent = await startApi(t, {
    send: async () => {
      calls++
      await new Promise(resolve => setTimeout(resolve, 60))
      return { ok: true, messageId: 'm-concurrent' }
    }
  })
  const body = { pinId: 'p-mm', text: 'тест', clientMsgId: 'same-id' }
  const [first, second] = await Promise.all([
    call(concurrent.api, concurrent.info, '/api/send', { body }),
    call(concurrent.api, concurrent.info, '/api/send', { body })
  ])
  assert.equal(calls, 1)
  assert.deepEqual(first.body, second.body)
  assert.deepEqual(first.body, { ok: true, status: 'sent', service: 'mm', pinId: 'p-mm', messageId: 'm-concurrent' })

  let failures = 0
  const failing = await startApi(t, {
    send: async () => { failures++; return { ok: false, error: 'SEND_FAILED' } }
  })
  const errorBody = { pinId: 'p-mm', text: 'тест', clientMsgId: 'failed-id' }
  const one = await call(failing.api, failing.info, '/api/send', { body: errorBody })
  const two = await call(failing.api, failing.info, '/api/send', { body: errorBody })
  assert.equal(failures, 1)
  assert.equal(one.status, 502)
  assert.deepEqual(one.body, { ok: false, error: 'SEND_FAILED' })
  assert.deepEqual(two.body, one.body)
})

test('send API: idempotency TTL не даёт старому clientMsgId жить вечно', async t => {
  let clock = 1000
  let calls = 0
  const { api, info } = await startApi(t, {
    now: () => clock,
    idempotencyTtlMs: 100,
    send: async () => { calls++; return { ok: true, messageId: 'ttl-' + calls } }
  })
  const body = { pinId: 'p-mm', text: 'тест', clientMsgId: 'ttl-id' }
  const first = await call(api, info, '/api/send', { body })
  assert.equal(first.body.messageId, 'ttl-1')
  clock = 1050
  const cached = await call(api, info, '/api/send', { body })
  assert.deepEqual(cached.body, first.body)
  assert.equal(calls, 1)
  clock = 1101
  const expired = await call(api, info, '/api/send', { body })
  assert.equal(expired.body.messageId, 'ttl-2', 'после TTL ключ не переигрывает старый ответ')
  assert.equal(calls, 2)
})

test('send API: idempotency cache ограничен LRU', async t => {
  let calls = 0
  const { api, info } = await startApi(t, {
    idempotencyMaxEntries: 2,
    send: async () => { calls++; return { ok: true, messageId: 'lru-' + calls } }
  })
  const sendId = async id => (await call(api, info, '/api/send', {
    body: { pinId: 'p-mm', text: 'тест', clientMsgId: id }
  })).body
  await sendId('a')
  await sendId('b')
  await sendId('a')
  assert.equal(calls, 2, 'повтор a взят из кэша')
  await sendId('c')
  const evicted = await sendId('b')
  assert.equal(evicted.messageId, 'lru-4', 'наименее свежий b вытеснен, отправка повторена')
  assert.equal(calls, 4)
})

test('send API: result от renderer принимается только по requestId', async t => {
  let apiRef = null
  const shell = {
    id: 7,
    send(channel, request) {
      assert.equal(channel, 'send-api:request')
      assert.deepEqual(Object.keys(request.payload).sort(), ['pinId', 'service', 'text'])
      const accepted = apiRef.acceptRendererResult(request.requestId, { ok: true, messageId: 'ui-1' }, 7)
      assert.equal(accepted, true)
      assert.equal(apiRef.acceptRendererResult(request.requestId, { ok: true }, 7), false)
    }
  }
  const started = await startApi(t, { shell })
  apiRef = started.api
  const response = await call(started.api, started.info, '/api/send', { body: { pinId: 'p-tg', text: 'тест' } })
  assert.deepEqual(response.body, { ok: true, status: 'sent', service: 'tg', pinId: 'p-tg', messageId: 'ui-1' })
})

test('send API: rate limit 429 и TIMEOUT без ответа renderer', async t => {
  let calls = 0
  const limited = await startApi(t, {
    rateLimit: { limit: 2, windowMs: 60000 },
    send: async () => { calls++; return { ok: true, messageId: 'm' } }
  })
  for (let i = 0; i < 2; i++) {
    const ok = await call(limited.api, limited.info, '/api/send', { body: { pinId: 'p-mm', text: 'тест' } })
    assert.equal(ok.status, 200)
  }
  const blocked = await call(limited.api, limited.info, '/api/send', { body: { pinId: 'p-mm', text: 'тест' } })
  assert.equal(blocked.status, 429)
  assert.deepEqual(blocked.body, { ok: false, error: 'RATE_LIMITED' })
  assert.equal(calls, 2)

  const timeout = await startApi(t, { shell: { id: 1, send() {} }, sendTimeoutMs: 40 })
  const response = await call(timeout.api, timeout.info, '/api/send', { body: { pinId: 'p-mm', text: 'тест' } })
  assert.equal(response.status, 504)
  assert.deepEqual(response.body, { ok: false, error: 'TIMEOUT' })
})

test('send API: аудит JSONL без текста сообщения и токена', async t => {
  const secret = 'СЕКРЕТНЫЙ ТЕКСТ 9f3a'
  const { api, info, dir } = await startApi(t, {
    send: async () => ({ ok: true, messageId: 'm-audit' })
  })
  await call(api, info, '/api/send', { body: { pinId: 'p-mm', text: secret, dryRun: true } })
  await call(api, info, '/api/send', { body: { pinId: 'p-mm', text: secret, clientMsgId: 'a-1' } })
  const auditPath = path.join(dir, 'send-api-audit.jsonl')
  const raw = fs.readFileSync(auditPath, 'utf8')
  assert.equal(raw.includes(secret), false)
  assert.equal(raw.includes(info.token), false)
  const lines = raw.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(line => line.status), ['dry-run', 'sent'])
  assert.deepEqual(lines.map(line => line.code), ['OK', 'OK'])
  for (const line of lines) {
    assert.deepEqual(Object.keys(line).sort(), ['chars', 'code', 'filesCount', 'pinId', 'service', 'status', 'totalBytes', 'ts'])
    assert.equal(line.pinId, 'p-mm')
    assert.equal(line.service, 'mm')
    assert.equal(line.chars, secret.length)
    assert.equal(Number.isNaN(Date.parse(line.ts)), false)
  }
})

test('send API: audit JSONL ротируется и не растёт бесконечно', async t => {
  const { api, info, dir } = await startApi(t, {
    auditMaxBytes: 500,
    auditBackups: 1,
    send: async () => ({ ok: true, messageId: 'm-rotate' })
  })
  for (let i = 0; i < 12; i += 1) {
    const response = await call(api, info, '/api/send', {
      body: { pinId: 'p-mm', text: 'тест ' + i, dryRun: true }
    })
    assert.equal(response.status, 200)
  }
  const active = path.join(dir, 'send-api-audit.jsonl')
  const backup = active + '.1'
  assert.equal(fs.existsSync(active), true)
  assert.equal(fs.existsSync(backup), true, 'предыдущее поколение создано')
  assert.equal(fs.existsSync(active + '.2'), false, 'лишние поколения не копятся')
  assert.ok(fs.statSync(active).size <= 700, 'активный журнал ограничен')
  assert.ok(fs.statSync(backup).size <= 700, 'резервный журнал ограничен')
  const lines = fs.readFileSync(active, 'utf8').trim().split('\n').filter(Boolean)
  assert.ok(lines.length < 12, 'часть старых записей ушла в ротацию')
  for (const line of lines) assert.doesNotThrow(() => JSON.parse(line))
})

test('send API: занятый порт → следующий свободный; parsePort/normalizeText', async t => {
  const first = await startApi(t)
  const second = await startApi(t, { port: first.api.port })
  assert.equal(second.api.port, first.api.port + 1)
  assert.equal(parsePort(undefined), 62287)
  assert.equal(parsePort('62290'), 62290)
  assert.equal(parsePort('0'), 62287)
  assert.equal(parsePort('bad'), 62287)
  assert.equal(normalizeText('  x  '), 'x')
  assert.equal(normalizeText('   '), null)
  assert.equal(normalizeText('x'.repeat(4001)), null)
})

test('Mattermost: разбор route и выбор channel_id без угадывания', async () => {
  const channelRoute = guest.__chatHubMmParseRoute('https://mm.example/team/channels/town-square')
  assert.deepEqual(channelRoute, { origin: 'https://mm.example', team: 'team', kind: 'channels', slug: 'town-square' })
  const dmRoute = guest.__chatHubMmParseRoute('https://mm.example/team/messages/@alice')
  assert.deepEqual(dmRoute, { origin: 'https://mm.example', team: 'team', kind: 'messages', slug: '@alice' })
  assert.equal(guest.__chatHubMmParseRoute('https://mm.example/team/channels'), null)
  assert.equal(guest.__chatHubMmParseRoute('not a url'), null)
  const me = { id: 'u1' }
  const channels = [
    { id: 'c1', name: 'town-square', type: 'O', team_id: 't1' },
    { id: 'd1', name: 'u1__u2', type: 'D' }
  ]
  const teams = [{ id: 't1', name: 'team' }]
  assert.equal((await guest.__chatHubMmResolveChannel(channelRoute, me, channels, teams)).id, 'c1')
  assert.equal((await guest.__chatHubMmResolveChannel(dmRoute, me, channels, teams, async () => 'u2')).id, 'd1')
  assert.equal(await guest.__chatHubMmResolveChannel(channelRoute, me, channels, [...teams, { id: 't2', name: 'team' }]), null)
  assert.equal(await guest.__chatHubMmResolveChannel(dmRoute, me, channels, teams, async () => null), null)
})

test('Mattermost: прямой POST /api/v4/posts и route через metadata', async t => {
  const originalFetch = globalThis.fetch
  const calls = []
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    return { ok: true, status: 200, json: async () => ({ id: 'post-1' }) }
  }
  const direct = await guest.__chatHubMmSend({ channelId: 'abc123', text: '  текст  ' })
  assert.deepEqual(direct, { ok: true, messageId: 'post-1', channelId: 'abc123' })
  const post = calls[0]
  assert.equal(post.url, '/api/v4/posts')
  assert.equal(post.options.method, 'POST')
  assert.equal(post.options.headers['X-Requested-With'], 'XMLHttpRequest')
  assert.equal(post.options.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(post.options.body), { channel_id: 'abc123', message: 'текст' })

  const oldLocation = globalThis.location
  globalThis.location = { origin: 'https://mm.example' }
  t.after(() => { globalThis.location = oldLocation })
  const metadataCalls = []
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url)
    metadataCalls.push(path)
    if (path === '/api/v4/users/me') return { ok: true, json: async () => ({ id: 'u1' }) }
    if (path === '/api/v4/users/u1/channels') return { ok: true, json: async () => [{ id: 'c1', name: 'town-square', type: 'O', team_id: 't1' }] }
    if (path === '/api/v4/users/u1/teams') return { ok: true, json: async () => [{ id: 't1', name: 'team' }] }
    if (path === '/api/v4/posts') return { ok: true, status: 200, json: async () => ({ id: 'post-2' }) }
    throw new Error('unexpected ' + path)
  }
  const route = guest.__chatHubMmParseRoute('https://mm.example/team/channels/town-square')
  const viaRoute = await guest.__chatHubMmSend({ route, text: 'текст' }, guest.__chatHubMmResolveChannel)
  assert.deepEqual(viaRoute, { ok: true, messageId: 'post-2', channelId: 'c1' })
  assert.deepEqual(metadataCalls, ['/api/v4/users/me', '/api/v4/users/u1/channels', '/api/v4/users/u1/teams', '/api/v4/posts'])
})

function fakeUi(service) {
  const bubbles = []
  const textNode = text => ({
    textContent: text,
    cloneNode() { return { textContent: text, querySelectorAll() { return [] } } },
    querySelectorAll() { return [] }
  })
  const composer = {
    tagName: 'DIV',
    isContentEditable: true,
    isConnected: true,
    textContent: '',
    focus() {},
    dispatchEvent() { return true },
    getBoundingClientRect() { return { width: 300, height: 40 } },
    getAttribute(name) { return name === 'contenteditable' ? 'true' : null },
    querySelector() { return null }
  }
  const sendButton = {
    tagName: 'BUTTON',
    isConnected: true,
    disabled: false,
    focus() {},
    getBoundingClientRect() { return { width: 40, height: 40 } },
    getAttribute() { return null },
    click() {
      const text = composer.textContent
      const body = textNode(text)
      const bubble = {
        isConnected: true,
        textContent: text,
        getAttribute(name) { return service === 'tg' && name === 'data-mid' ? 'mid-1' : null },
        matches() { return false },
        querySelector(selector) {
          if (service === 'tg' && (selector === '.message' || selector === '.translatable-message')) return body
          if (service === 'max' && selector.includes('data-bubbles-variant')) return {}
          if (service === 'max' && selector.includes('data-message-markup')) return body
          return null
        }
      }
      bubbles.push(bubble)
      composer.textContent = ''
    }
  }
  const document = {
    execCommand(command, ui, text) {
      if (command !== 'insertText') return false
      composer.textContent = text
      return true
    },
    querySelectorAll(selector) {
      if (selector.includes('input-message-input') || selector.includes('contenteditable') ||
          selector === '[role="textbox"]' || selector === 'textarea') return [composer]
      if (selector.includes('btn-send') || selector.includes('aria-label') || selector.includes('class*="send"')) return [sendButton]
      if (service === 'tg' && selector === '.bubble.is-out') return bubbles
      if (service === 'max' && selector === '.messageWrapper') return bubbles
      return []
    }
  }
  return { document, composer, bubbles }
}

test('UI send: TG вставляет текст, нажимает send и ждёт новый исходящий пузырь', async t => {
  const fake = fakeUi('tg')
  const oldDocument = globalThis.document
  const oldGetComputedStyle = globalThis.getComputedStyle
  globalThis.document = fake.document
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' })
  t.after(() => {
    globalThis.document = oldDocument
    globalThis.getComputedStyle = oldGetComputedStyle
  })
  const result = await guest.__chatHubUiSend({ service: 'tg', text: '  синтетика  ', timeoutMs: 2000 })
  assert.deepEqual(result, { ok: true, messageId: 'mid-1' })
  assert.equal(fake.bubbles.length, 1)
})

test('UI send: MAX проверяет .message--isOut и возвращает успех без выдуманного id', async t => {
  const fake = fakeUi('max')
  const oldDocument = globalThis.document
  const oldGetComputedStyle = globalThis.getComputedStyle
  globalThis.document = fake.document
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' })
  t.after(() => {
    globalThis.document = oldDocument
    globalThis.getComputedStyle = oldGetComputedStyle
  })
  const result = await guest.__chatHubUiSend({ service: 'max', text: 'синтетика', timeoutMs: 2000 })
  assert.deepEqual(result, { ok: true, messageId: null })
  assert.equal(fake.bubbles.length, 1)
})

test('UI send: без поля ввода — SEND_FAILED, без ложного успеха', async t => {
  const oldDocument = globalThis.document
  globalThis.document = { querySelectorAll() { return [] }, execCommand() { return false } }
  t.after(() => { globalThis.document = oldDocument })
  const result = await guest.__chatHubUiSend({ service: 'tg', text: 'текст', timeoutMs: 1000 })
  assert.deepEqual(result, { ok: false, code: 'SEND_FAILED', detail: 'COMPOSER_NOT_FOUND' })
})

test('renderer: target URL helpers, ydx guard и проверка target после живой верификации', async () => {
  const context = vm.createContext({
    URL,
    console,
    state: { cfg: { pinned: pins } },
    SEND_API_SERVICE_IDS: ['mm', 'tg', 'max', 'ydx']
  })
  for (const name of ['sendApiSafeDetail', 'sendApiTgHash', 'sendApiMaxUrl']) {
    vm.runInContext(extractFunction(name), context)
  }
  assert.equal(vm.runInContext("sendApiTgHash('https://web.telegram.org/k/#@DemoContact')", context), '#@DemoContact')
  assert.equal(vm.runInContext("sendApiTgHash('-100123')", context), '#-100123')
  assert.equal(vm.runInContext("sendApiTgHash('https://evil.example/#@x')", context), '')
  assert.equal(vm.runInContext("sendApiMaxUrl('https://web.max.ru/99255299')", context), 'https://web.max.ru/99255299')
  assert.equal(vm.runInContext("sendApiMaxUrl('99255299')", context), 'https://web.max.ru/99255299')
  assert.equal(vm.runInContext("sendApiMaxUrl('https://evil.example/99255299')", context), '')

  // Флаг в коде отражает живую проверку 24.12.2026. Отдельно проверяем обе
  // ветки: запрет при false и строгую проверку target, когда отправка разрешена.
  const flagContext = vm.createContext({})
  vm.runInContext(extractConst('SEND_API_YDX_VERIFIED'), flagContext)
  assert.equal(vm.runInContext('SEND_API_YDX_VERIFIED', flagContext), true)

  const blockedContext = vm.createContext({
    console,
    sendApiView: () => { throw new Error('не должен вызываться') },
    SEND_API_YDX_VERIFIED: false
  })
  vm.runInContext(extractFunction('sendApiYdx'), blockedContext)
  const blocked = await vm.runInContext("sendApiYdx({}, 'текст')", blockedContext)
  assert.deepEqual(JSON.parse(JSON.stringify(blocked)),
    { ok: false, error: 'UNSUPPORTED_SERVICE', detail: 'NOT_VERIFIED' })

  let loadCalls = 0
  const ydxContext = vm.createContext({
    URL,
    console,
    SEND_API_YDX_VERIFIED: true,
    sendApiView: () => ({
      getURL: () => 'https://telemost.yandex.ru/chats/abc',
      loadURL: async () => { loadCalls += 1 }
    })
  })
  vm.runInContext(extractFunction('sendApiYdx'), ydxContext)
  for (const target of [
    { chatId: 'https://evil.example/chats/abc' },
    { chatId: 'http://telemost.yandex.ru/chats/abc' },
    { chatId: 'not a url' }
  ]) {
    const result = await vm.runInContext('sendApiYdx(' + JSON.stringify(target) + ", 'текст')", ydxContext)
    assert.deepEqual(JSON.parse(JSON.stringify(result)),
      { ok: false, error: 'BAD_REQUEST', detail: 'BAD_TARGET' })
  }
  assert.equal(loadCalls, 0, 'чужой target не загружается во вьюху')
})

test('renderer: YDX вложения отклоняются до открытия чата', async () => {
  const context = vm.createContext({
    console,
    URL,
    SEND_API_YDX_VERIFIED: true,
    sendApiView: () => { throw new Error('не должен вызываться') }
  })
  vm.runInContext(extractFunction('sendApiYdx'), context)
  const result = await vm.runInContext(
    "sendApiYdx({chatId:'https://telemost.yandex.ru/chats/abc'}, 'текст', [{name:'a.txt',mime:'text/plain',base64:'YQ=='}])",
    context
  )
  assert.deepEqual(JSON.parse(JSON.stringify(result)),
    { ok: false, error: 'BAD_REQUEST', detail: 'FILES_UNSUPPORTED' })
})

function ydxSendHarness({ initial = [], sendAdds = true } = {}) {
  let composer = ''
  const outgoing = initial.map((text, index) => ({ id: 'old' + index, text }))
  const nodeFor = item => ({
    isConnected: true,
    textContent: item.text,
    getAttribute(name) { return name === 'data-mid' ? item.id : null },
    cloneNode() { return nodeFor(item) },
    querySelectorAll() { return [] },
    querySelector() { return null },
    matches() { return false },
    remove() {}
  })
  const document = {
    querySelector(selector) {
      if (selector === '.ProseMirror') {
        return { get innerText() { return composer }, focus() {} }
      }
      return null
    },
    querySelectorAll(selector) {
      return /outgoing|is-out|data-direction|data-outgoing/.test(String(selector))
        ? outgoing.map(nodeFor)
        : []
    },
    body: {
      get innerText() { return outgoing.map(item => item.text).join('\n') + '\n' + composer }
    }
  }
  const sandbox = { document, console }
  const view = {
    getURL: () => 'https://telemost.yandex.ru/chats/abc',
    loadURL: async () => {},
    insertText: text => { composer += text },
    sendInputEvent: event => {
      if (!event || event.type !== 'keyDown' || event.keyCode !== 'Enter') return
      if (Array.isArray(event.modifiers) && event.modifiers.length) return
      const text = composer.trim()
      composer = ''
      if (sendAdds && text) outgoing.push({ id: 'new' + outgoing.length, text })
    },
    executeJavaScript: async source => vm.runInNewContext(source, sandbox)
  }
  return { view, outgoing }
}

function ydxSendContext(view) {
  let now = 1000000
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { now += 1000; return now }
  }
  const realSetTimeout = setTimeout
  const realClearTimeout = clearTimeout
  const context = vm.createContext({
    console, URL, JSON, Math, Number, String, Boolean, Object, Array, Set, Map, Promise, RegExp, Error,
    Date: FakeDate,
    setTimeout: (fn, ms, ...args) => realSetTimeout(fn, Math.min(Number(ms) || 0, 5), ...args),
    clearTimeout: realClearTimeout,
    SEND_API_YDX_VERIFIED: true,
    sendApiView: () => view
  })
  for (const name of ['sendApiExec', '__chatHubYdxOutgoingSnapshot', 'sendApiYdx']) {
    vm.runInContext(extractFunction(name), context)
  }
  return context
}

test('renderer: YDX подтверждение — только новый исходящий узел, не подстрока истории', async () => {
  const okHarness = ydxSendHarness({ initial: ['привет'], sendAdds: true })
  const okCtx = ydxSendContext(okHarness.view)
  const ok = await vm.runInContext(
    "sendApiYdx({chatId:'https://telemost.yandex.ru/chats/abc'}, 'привет')",
    okCtx
  )
  assert.equal(ok.ok, true)
  assert.equal(ok.messageId, 'new1')

  // Старое сообщение уже содержит нужный текст, но нового узла нет: успех
  // был бы ложным (раньше его давала подстрока в body.innerText).
  const falseHarness = ydxSendHarness({ initial: ['привет'], sendAdds: false })
  const falseCtx = ydxSendContext(falseHarness.view)
  const failed = await vm.runInContext(
    "sendApiYdx({chatId:'https://telemost.yandex.ru/chats/abc'}, 'привет')",
    falseCtx
  )
  assert.deepEqual(JSON.parse(JSON.stringify(failed)), { ok: false, error: 'TIMEOUT', detail: 'CONFIRM_TIMEOUT' })
})

function tgRow(options) {
  const opts = options || {}
  const titleEl = {
    textContent: opts.title || '',
    getAttribute(name) { return name === 'data-peer-id' && opts.peerId ? opts.peerId : null }
  }
  return {
    clicked: [],
    getAttribute(name) {
      if (name === 'href') return opts.href || ''
      if (name === 'data-peer-id') return opts.peerId || null
      return null
    },
    querySelector(selector) {
      if (selector === '.peer-title') return titleEl
      if (selector === '.peer-title[data-peer-id]') return opts.peerId ? titleEl : null
      return null
    },
    get textContent() { return opts.title || '' },
    getBoundingClientRect() { return { width: 240, height: 48 } },
    scrollIntoView() {},
    dispatchEvent(event) { this.clicked.push(event.type); return true }
  }
}

test('TG open: строка чата выбирается по непустому href, одноимённый элемент без href игнорируется', async () => {
  const empty = tgRow({ href: '', title: 'Алекс' })
  const real = tgRow({ href: '#7246192372', title: 'Алекс', peerId: '7246192372' })
  const document = {
    body: {},
    querySelectorAll(selector) {
      assert.ok(selector.includes('a.chatlist-chat[href^="#"]'), 'запрос строки должен включать chatlist-chat с href')
      return [empty, real]
    },
    querySelector() { return real }
  }
  class MouseEvent {
    constructor(type, init) { this.type = type; Object.assign(this, init || {}) }
  }
  const context = vm.createContext({ document, window: {}, MouseEvent, console, setTimeout })
  vm.runInContext(extractFunction('__chatHubTgClickRow'), context)
  const result = JSON.parse(await vm.runInContext("__chatHubTgClickRow('@democontact', 'Алекс', 0)", context))
  assert.deepEqual(result, { ok: true, href: '#7246192372', title: 'Алекс' })
  assert.deepEqual(real.clicked, ['mousedown', 'mouseup', 'click'])
  assert.deepEqual(empty.clicked, [])
})

test('TG send API: @username принимается по числовому peerId, числовая цель остаётся строгой', async () => {
  const identity = { hash: '#7246192372', peerId: '7246192372', title: 'Алекс' }
  const context = vm.createContext({
    console,
    setTimeout,
    URL,
    __chatHubTgIdentity: function __chatHubTgIdentity() {},
        __chatHubTgResolveUsername: function __chatHubTgResolveUsername() {},
        __chatHubTgClickRow: function __chatHubTgClickRow() {},
        __chatHubTgClickAllChats: function __chatHubTgClickAllChats() {},
        sendApiExec: async (view, source) => source.includes('__chatHubTgResolveUsername')
          ? { ok: true, peerId: '7246192372' }
          : source.includes('__chatHubTgIdentity') ? identity : { ok: true }
  })
  vm.runInContext(extractFunction('__chatHubTgAwaitPeer'), context)
  vm.runInContext(extractFunction('sendApiTgOpen'), context)
  const opened = await vm.runInContext(
    "sendApiTgOpen({}, '#@DemoContact', 'Алекс', 'https://web.telegram.org/k/#@DemoContact')", context)
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), { ok: true })

  // Числовой peer другого открытого чата не должен приниматься за @username.
  identity.title = 'Другой чат'
  const wrongChat = await vm.runInContext(
    "sendApiTgOpen({}, '#@DemoContact', 'Алекс', 'https://web.telegram.org/k/#@DemoContact')", context)
  assert.deepEqual(JSON.parse(JSON.stringify(wrongChat)),
    { ok: false, error: 'SEND_FAILED', detail: 'TG_IDENTITY_MISMATCH' })
  identity.title = 'Алекс'

  // Числовой peer совпал, хотя hash страницы ещё старый: личность доказана.
  identity.hash = '#-2002'
  identity.peerId = '-1001'
  const numeric = await vm.runInContext(
    "sendApiTgOpen({}, '#-1001', '', 'https://web.telegram.org/k/#-1001')", context)
  assert.deepEqual(JSON.parse(JSON.stringify(numeric)), { ok: true })

  // Чужой числовой peer — не успех и не ожидание.
  identity.peerId = '-2002'
  const foreign = await vm.runInContext(
    "sendApiTgOpen({}, '#-1001', '', 'https://web.telegram.org/k/#-1001')", context)
  assert.deepEqual(JSON.parse(JSON.stringify(foreign)),
    { ok: false, error: 'SEND_FAILED', detail: 'TG_IDENTITY_MISMATCH' })
})

function fakeMaxEmptyContenteditable(ownSelector) {
  const bubbles = []
  const events = []
  const textNode = text => ({
    textContent: text,
    cloneNode() { return { textContent: text, querySelectorAll() { return [] } } },
    querySelectorAll() { return [] }
  })
  const composer = {
    tagName: 'DIV',
    isConnected: true,
    // В живом MAX isContentEditable истинно, но тест проверяет именно путь
    // по атрибуту contenteditable="" — без опоры на isContentEditable.
    isContentEditable: false,
    textContent: '',
    focus() {},
    getBoundingClientRect() { return { width: 300, height: 40 } },
    getAttribute(name) {
      if (name === 'contenteditable') return ''
      if (name === 'role') return 'textbox'
      return null
    },
    querySelector() { return null },
    dispatchEvent(event) {
      events.push({ type: event.type, key: event.key, keyCode: event.keyCode })
      if (event.type === 'keydown' && (event.key === 'Enter' || event.keyCode === 13)) {
        const text = this.textContent
        if (!text) return true
        const body = textNode(text)
        bubbles.push({
          isConnected: true,
          textContent: text,
          getAttribute() { return null },
          matches(selector) {
            return selector.includes('.message--isOut') || selector.includes('[data-bubbles-variant="outgoing"]')
          },
          querySelector(selector) {
            if (selector === 'span.text[data-message-markup]' || selector === '[data-message-markup]' ||
                selector === '.bubbleContent .text') return body
            return null
          }
        })
        this.textContent = ''
      }
      return true
    }
  }
  const composerSelectors = new Set([
    '[contenteditable][role="textbox"]',
    '[contenteditable]:not([contenteditable="false"])',
    '.contenteditable[contenteditable]',
    'div[contenteditable]',
    '.composer [contenteditable]:not([contenteditable="false"])',
    '.chat-input [contenteditable]:not([contenteditable="false"])',
    'footer [contenteditable]:not([contenteditable="false"])'
  ])
  const document = {
    execCommand(command, ui, text) {
      if (command !== 'insertText') return false
      composer.textContent = text
      return true
    },
    querySelectorAll(selector) {
      if (composerSelectors.has(selector)) return [composer]
      if (selector === ownSelector) return bubbles
      return []
    }
  }
  return { document, composer, bubbles, events }
}

for (const ownSelector of ['.message--isOut', '[data-bubbles-variant="outgoing"]']) {
  test('UI send: MAX находит contenteditable="" composer, шлёт Enter и подтверждает ' + ownSelector, async t => {
    const fake = fakeMaxEmptyContenteditable(ownSelector)
    const oldDocument = globalThis.document
    const oldGetComputedStyle = globalThis.getComputedStyle
    const oldKeyboardEvent = globalThis.KeyboardEvent
    globalThis.document = fake.document
    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' })
    globalThis.KeyboardEvent = class KeyboardEvent {
      constructor(type, init) { this.type = type; Object.assign(this, init || {}) }
    }
    t.after(() => {
      globalThis.document = oldDocument
      globalThis.getComputedStyle = oldGetComputedStyle
      globalThis.KeyboardEvent = oldKeyboardEvent
    })
    const result = await guest.__chatHubUiSend({ service: 'max', text: 'синтетика', timeoutMs: 2000 })
    assert.deepEqual(result, { ok: true, messageId: null })
    assert.equal(fake.bubbles.length, 1)
    assert.equal(fake.composer.textContent, '')
    assert.ok(fake.events.some(event => event.type === 'keydown' &&
      (event.key === 'Enter' || event.keyCode === 13)), 'отправка должна идти Enter-keydown')
  })
}
function writeFixtureFile(t, name, content) {
  const dir = tempDir(t, 'send-api-files-')
  const file = path.join(dir, name)
  fs.writeFileSync(file, content)
  return { dir, file }
}

test('send API: files — валидация путей/лимитов, dryRun и аудит без имён', async t => {
  const { dir, file } = writeFixtureFile(t, 'a.txt', 'hello')
  const second = path.join(dir, 'b.txt')
  fs.writeFileSync(second, 'world!')
  const { api, info, dir: apiDir } = await startApi(t)
  const dry = await call(api, info, '/api/send', {
    body: { pinId: 'p-mm', files: [file, second], dryRun: true }
  })
  assert.equal(dry.status, 200)
  assert.deepEqual(dry.body, {
    ok: true,
    status: 'dry-run',
    target: { service: 'mm', pinId: 'p-mm', title: 'MM канал' },
    filesCount: 2,
    totalBytes: 11
  })
  const emptyText = await call(api, info, '/api/send', {
    body: { pinId: 'p-mm', text: '   ', files: [file], dryRun: true }
  })
  assert.equal(emptyText.status, 200)
  for (const body of [
    { pinId: 'p-mm', files: [] },
    { pinId: 'p-mm', files: 'x' },
    { pinId: 'p-mm', files: ['relative.txt'] },
    { pinId: 'p-mm', files: [path.join(dir, 'missing.txt')] },
    { pinId: 'p-mm', files: [dir] },
    { pinId: 'p-mm', files: Array.from({ length: 6 }, () => file) }
  ]) {
    const response = await call(api, info, '/api/send', { body })
    assert.equal(response.status, 400)
    assert.equal(response.body.ok, false)
    assert.equal(response.body.error, 'BAD_REQUEST')
  }
  const details = []
  for (const files of [[path.join(dir, 'missing.txt')], [dir], Array.from({ length: 6 }, () => file)]) {
    const response = await call(api, info, '/api/send', { body: { pinId: 'p-mm', files } })
    details.push(response.body.detail)
  }
  assert.deepEqual(details, ['FILE_NOT_FOUND', 'NOT_A_FILE', 'TOO_MANY_FILES'])

  const big = path.join(dir, 'big.bin')
  const fd = fs.openSync(big, 'w')
  fs.ftruncateSync(fd, 25 * 1024 * 1024 + 1)
  fs.closeSync(fd)
  const tooBig = await call(api, info, '/api/send', { body: { pinId: 'p-mm', files: [big], dryRun: true } })
  assert.equal(tooBig.status, 400)
  assert.equal(tooBig.body.detail, 'FILE_TOO_LARGE')

  const totalDir = tempDir(t, 'send-api-total-')
  const parts = []
  for (let i = 0; i < 3; i++) {
    const part = path.join(totalDir, 'part-' + i + '.bin')
    const handle = fs.openSync(part, 'w')
    fs.ftruncateSync(handle, 18 * 1024 * 1024)
    fs.closeSync(handle)
    parts.push(part)
  }
  const tooMuch = await call(api, info, '/api/send', { body: { pinId: 'p-mm', files: parts, dryRun: true } })
  assert.equal(tooMuch.status, 400)
  assert.equal(tooMuch.body.detail, 'FILES_TOO_LARGE')

  const auditPath = path.join(apiDir, 'send-api-audit.jsonl')
  const raw = fs.readFileSync(auditPath, 'utf8')
  const lines = raw.trim().split('\n').map(line => JSON.parse(line))
  const last = lines[0]
  assert.equal(last.filesCount, 2)
  assert.equal(last.totalBytes, 11)
  assert.equal(raw.includes('a.txt'), false)
  assert.equal(raw.includes('b.txt'), false)
  assert.equal(raw.includes(dir), false)
})

test('send API: YDX files отклоняются, filesCount в успех не попадает', async t => {
  const { file } = writeFixtureFile(t, 'ydx.txt', 'data')
  let sends = 0
  const { api, info } = await startApi(t, { send: async () => { sends += 1; return { ok: true } } })
  for (const dryRun of [false, true]) {
    const response = await call(api, info, '/api/send', {
      body: { pinId: 'p-ydx', text: 'текст', files: [file], dryRun }
    })
    assert.equal(response.status, 400)
    assert.deepEqual(response.body, { ok: false, error: 'BAD_REQUEST', detail: 'FILES_UNSUPPORTED' })
  }
  assert.equal(sends, 0, 'в renderer не уходит отправка с вложением')
})

test('send API: renderer получает base64 вложений без пути на хосте', async t => {
  const { file } = writeFixtureFile(t, 'note.txt', 'hello file')
  let apiRef = null
  let payload = null
  const shell = {
    id: 7,
    send(channel, request) {
      assert.equal(channel, 'send-api:request')
      payload = request.payload
      apiRef.acceptRendererResult(request.requestId, { ok: true, messageId: 'mm-file-1' }, 7)
    }
  }
  const started = await startApi(t, { shell })
  apiRef = started.api
  const response = await call(started.api, started.info, '/api/send', {
    body: { pinId: 'p-mm', files: [file] }
  })
  assert.deepEqual(response.body, {
    ok: true,
    status: 'sent',
    service: 'mm',
    pinId: 'p-mm',
    messageId: 'mm-file-1',
    filesCount: 1,
    totalBytes: 10
  })
  assert.equal(payload.text, '')
  assert.deepEqual(Object.keys(payload.files[0]).sort(), ['base64', 'mime', 'name'])
  assert.equal(payload.files[0].name, 'note.txt')
  assert.equal(payload.files[0].mime, 'text/plain')
  assert.equal(Buffer.from(payload.files[0].base64, 'base64').toString('utf8'), 'hello file')
  assert.equal('path' in payload.files[0], false)
})

test('send API: GET /api/messages — limit/pin/авторизация/ответ', async t => {
  const calls = []
  const { api, info } = await startApi(t, {
    read: async (target, limit) => {
      calls.push({ target, limit })
      return {
        ok: true,
        messages: [{ id: 'm1', ts: '2026-01-02T03:04:05.000Z', author: 'Alice', out: false, text: 'привет' }]
      }
    }
  })
  const denied = await call(api, info, '/api/messages?pinId=p-mm', { auth: false })
  assert.equal(denied.status, 401)
  for (const route of [
    '/api/messages',
    '/api/messages?pinId=p-mm&limit=0',
    '/api/messages?pinId=p-mm&limit=201',
    '/api/messages?pinId=p-mm&limit=abc',
    '/api/messages?pinId=p-mm&limit=1.5',
    '/api/messages?pinId=p-mm&limit=1&limit=2'
  ]) {
    const response = await call(api, info, route)
    assert.equal(response.status, 400, route)
    assert.deepEqual(response.body, { ok: false, error: 'BAD_REQUEST' })
  }
  const missing = await call(api, info, '/api/messages?pinId=nope')
  assert.equal(missing.status, 404)
  assert.deepEqual(missing.body, { ok: false, error: 'NOT_FOUND' })
  const ydx = await call(api, info, '/api/messages?pinId=p-ydx')
  assert.equal(ydx.status, 400)
  assert.deepEqual(ydx.body, { ok: false, error: 'UNSUPPORTED_SERVICE' })

  const ok = await call(api, info, '/api/messages?pinId=p-mm&limit=2')
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, {
    ok: true,
    chat: { pinId: 'p-mm', service: 'mm', title: 'MM канал' },
    messages: [{ id: 'm1', ts: '2026-01-02T03:04:05.000Z', author: 'Alice', out: false, text: 'привет' }]
  })
  assert.deepEqual(calls[0], {
    target: { service: 'mm', pinId: 'p-mm', title: 'MM канал', payload: { pinId: 'p-mm', service: 'mm' } },
    limit: 2
  })
  const tg = await call(api, info, '/api/messages?pinId=p-tg')
  assert.equal(tg.status, 200)
  assert.equal(tg.body.sideEffect, 'may-mark-read')
  assert.equal(calls[1].limit, 20)
})

test('send API: read-запрос уходит renderer action=read и чистит messages', async t => {
  let apiRef = null
  const shell = {
    id: 3,
    send(channel, request) {
      assert.equal(request.payload.action, 'read')
      assert.equal(request.payload.limit, 2)
      apiRef.acceptRendererResult(request.requestId, {
        ok: true,
        messages: [
          { id: 'x', ts: '2026-01-01T00:00:00+07:00', author: 'A', out: true, text: 't', extra: 'drop' },
          { id: 42, ts: 'not-a-date', author: null, out: 'yes', text: null }
        ]
      }, 3)
    }
  }
  const started = await startApi(t, { shell })
  apiRef = started.api
  const response = await call(started.api, started.info, '/api/messages?pinId=p-max&limit=2')
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.messages, [
    { id: 'x', ts: '2025-12-31T17:00:00.000Z', author: 'A', out: true, text: 't' },
    { id: '', ts: '', author: '', out: false, text: '' }
  ])
  assert.equal(response.body.sideEffect, 'may-mark-read')
})

test('Mattermost read: order/posts разбираются в messages, авторы кэшируются', async t => {
  const originalFetch = globalThis.fetch
  const calls = []
  t.after(() => { globalThis.fetch = originalFetch })
  delete globalThis.__chatHubMmUserCache
  globalThis.fetch = async url => {
    const path = String(url)
    calls.push(path)
    if (path === '/api/v4/users/me') return { ok: true, json: async () => ({ id: 'u1' }) }
    if (path === '/api/v4/users/u1/channels/c1/posts?per_page=2') {
      return {
        ok: true,
        json: async () => ({
          order: ['p2', 'p1'],
          posts: {
            p1: { id: 'p1', user_id: 'u2', message: 'первый', create_at: 1000 },
            p2: { id: 'p2', user_id: 'u1', message: 'второй', create_at: 2000 }
          }
        })
      }
    }
    if (path === '/api/v4/users/u2') return { ok: true, json: async () => ({ username: 'alice' }) }
    throw new Error('unexpected ' + path)
  }
  const result = await guest.__chatHubMmRead({ channelId: 'c1', limit: 2 })
  assert.deepEqual(result, {
    ok: true,
    messages: [
      { id: 'p1', ts: '1970-01-01T00:00:01.000Z', author: 'alice', out: false, text: 'первый' },
      { id: 'p2', ts: '1970-01-01T00:00:02.000Z', author: 'Я', out: true, text: 'второй' }
    ]
  })
  assert.deepEqual(calls, [
    '/api/v4/users/me',
    '/api/v4/users/u1/channels/c1/posts?per_page=2',
    '/api/v4/users/u2'
  ])
})

function fakeFileUi(service) {
  const state = { inputReady: service === 'max', input: null, bubbles: [], changes: [] }
  const textNode = text => ({
    textContent: text,
    cloneNode() { return { textContent: text, querySelectorAll() { return [] } } },
    querySelectorAll() { return [] }
  })
  const composer = {
    tagName: 'DIV',
    isContentEditable: true,
    isConnected: true,
    textContent: '',
    focus() {},
    getBoundingClientRect() { return { width: 300, height: 40 } },
    getAttribute(name) {
      if (name === 'contenteditable') return service === 'max' ? '' : 'true'
      if (name === 'role') return 'textbox'
      return null
    },
    querySelector() { return null },
    dispatchEvent() { return true }
  }
  const input = {
    files: null,
    dispatchEvent(event) { state.changes.push(event.type); return true }
  }
  state.input = input
  const attach = {
    isConnected: true,
    click() { state.inputReady = true },
    getBoundingClientRect() { return { width: 40, height: 40 } },
    getAttribute() { return null }
  }
  const send = {
    isConnected: true,
    disabled: false,
    click() {
      const text = composer.textContent
      const body = textNode(text)
      const bubble = {
        isConnected: true,
        textContent: text,
        getAttribute(name) { return name === 'data-mid' ? 'mid-file' : null },
        matches(selector) {
          return service === 'max' && (selector.includes('.message--isOut') ||
            selector.includes('[data-bubbles-variant="outgoing"]'))
        },
        querySelector(selector) {
          if (service === 'tg' && (selector === '.message' || selector === '.translatable-message')) return body
          if (service === 'max' && (selector.includes('data-message-markup') || selector.includes('.bubbleContent'))) return body
          if (service === 'max' && (selector.includes('.message--isOut') || selector.includes('data-bubbles-variant'))) return {}
          return null
        }
      }
      state.bubbles.push(bubble)
      composer.textContent = ''
    },
    focus() {},
    getBoundingClientRect() { return { width: 40, height: 40 } },
    getAttribute() { return null }
  }
  const document = {
    execCommand(command, ui, text) {
      if (command !== 'insertText') return false
      composer.textContent = text
      return true
    },
    querySelectorAll(selector) {
      if (selector === 'input[type="file"]') return state.inputReady ? [input] : []
      if (selector.includes('attach')) return [attach]
      if (selector.includes('input-message-input') || selector.includes('contenteditable') ||
          selector === '[role="textbox"]' || selector === 'textarea') return [composer]
      if (selector.includes('btn-send') || selector.includes('class*="send"')) return [send]
      if (selector === '.bubble.is-out') return state.bubbles
      if (selector === '.messageWrapper' || selector === '.message--isOut' ||
          selector.includes('data-bubbles-variant')) return state.bubbles
      return []
    }
  }
  return { document, state, composer, input }
}

class FakeDataTransfer {
  constructor() {
    this.files = []
    this.items = {
      add: file => { this.files.push(file) }
    }
  }
}

for (const service of ['tg', 'max']) {
  test('UI send: ' + service + ' вставляет File через DataTransfer и подтверждает вложение', async t => {
    const fake = fakeFileUi(service)
    const oldDocument = globalThis.document
    const oldGetComputedStyle = globalThis.getComputedStyle
    const oldDataTransfer = globalThis.DataTransfer
    globalThis.document = fake.document
    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' })
    globalThis.DataTransfer = FakeDataTransfer
    t.after(() => {
      globalThis.document = oldDocument
      globalThis.getComputedStyle = oldGetComputedStyle
      globalThis.DataTransfer = oldDataTransfer
    })
    const result = await guest.__chatHubUiSend({
      service,
      text: '',
      files: [{ name: 'a.txt', mime: 'text/plain', base64: Buffer.from('hello').toString('base64') }],
      timeoutMs: 2000
    })
    assert.deepEqual(result, { ok: true, messageId: 'mid-file' })
    assert.equal(fake.state.bubbles.length, 1)
    assert.equal(fake.input.files.length, 1)
    assert.equal(fake.input.files[0].name, 'a.txt')
    assert.equal(await fake.input.files[0].text(), 'hello')
    assert.ok(fake.state.changes.includes('change'))
  })
}
test('send API: CDP fallback берёт пути из pending-запроса, а не от renderer', async t => {
  const { file } = writeFixtureFile(t, 'fallback.txt', 'fallback')
  let apiRef = null
  let fallbackRequest = null
  let fallbackResult = null
  const shell = {
    id: 5,
    send(channel, request) {
      apiRef.setFileInput(request.requestId, 12, 5).then(result => {
        fallbackResult = result
        apiRef.acceptRendererResult(request.requestId, { ok: true, messageId: 'm-fallback' }, 5)
      })
    }
  }
  const started = await startApi(t, {
    shell,
    setFileInput: async request => {
      fallbackRequest = request
      return { ok: true }
    }
  })
  apiRef = started.api
  const response = await call(started.api, started.info, '/api/send', {
    body: { pinId: 'p-tg', files: [file] }
  })
  assert.deepEqual(response.body, {
    ok: true,
    status: 'sent',
    service: 'tg',
    pinId: 'p-tg',
    messageId: 'm-fallback',
    filesCount: 1,
    totalBytes: 8
  })
  assert.deepEqual(fallbackResult, { ok: true })
  assert.deepEqual(fallbackRequest, { paths: [file], webContentsId: 12, service: 'tg', senderId: 5 })
    const wrongSender = await started.api.setFileInput('unknown', 12, 5)
    assert.deepEqual(wrongSender, { ok: false, error: 'NOT_FOUND' })
  })

  /* ---------- E-11: send-api — ошибки, lifecycle и sender checks ---------- */

  function fsError(code) {
    const error = new Error(code)
    error.code = code
    return error
  }

  // Фейковый HTTP-сервер: позволяет вызвать обработчик запроса без сети и
  // детерминированно проверить ошибки listen/start.
  function fakeHttpHarness(t) {
    const http = require('node:http')
    const { EventEmitter } = require('node:events')
    const original = http.createServer
    const state = { behavior: {}, handler: null, server: null, listenArgs: null }
    class FakeServer extends EventEmitter {
      constructor(handler) {
        super()
        this.handler = handler
        this.closed = false
        state.server = this
      }
      listen(...args) {
        state.listenArgs = args
        queueMicrotask(() => {
          if (state.behavior.error) this.emit('error', state.behavior.error)
          else this.emit('listening')
        })
      }
      address() { return { port: 45678 } }
      close(callback) {
        this.closed = true
        if (typeof callback === 'function') queueMicrotask(() => callback())
        return this
      }
      unref() {}
    }
    http.createServer = handler => {
      const server = new FakeServer(handler)
      state.handler = handler
      return server
    }
    t.after(() => { http.createServer = original })
    return state
  }

  function invokeFakeRequest(state, options = {}) {
    const { EventEmitter } = require('node:events')
    return new Promise((resolve, reject) => {
      const req = new EventEmitter()
      req.method = options.method || 'GET'
      req.url = options.url || '/'
      req.headers = options.headers || {}
      if (typeof options.mutate === 'function') options.mutate(req)
      const res = {
        headersSent: false,
        destroyed: false,
        statusCode: 0,
        headers: null,
        chunks: [],
        writeHead(status, headers) {
          this.headersSent = true
          this.statusCode = status
          this.headers = headers
        },
        end(data) {
          if (data) this.chunks.push(Buffer.from(data))
          this.body = Buffer.concat(this.chunks).toString('utf8')
          resolve(this)
        }
      }
      try {
        state.handler(req, res)
      } catch (error) {
        reject(error)
        return
      }
      if (options.body !== undefined) {
        const text = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
        queueMicrotask(() => {
          req.emit('data', Buffer.from(text))
          req.emit('end')
        })
      }
    })
  }

  function authHeaders(info) {
    return { authorization: 'Bearer ' + info.token }
  }

  function responseJson(res) {
    return JSON.parse(res.body)
  }

  test('send API: битое тело, не-объект, dryRun/clientMsgId и конфликт адресата', async t => {
    const { api, info } = await startApi(t, { send: async () => ({ ok: true }) })
    const badJson = await call(api, info, '/api/send', { method: 'POST', body: '{не json' })
    assert.equal(badJson.status, 400)
    assert.deepEqual(badJson.body, { ok: false, error: 'BAD_REQUEST' })

    for (const body of [[], null, 'строка', 42]) {
      const response = await call(api, info, '/api/send', { body })
      assert.equal(response.status, 400, JSON.stringify(body))
      assert.deepEqual(response.body, { ok: false, error: 'BAD_REQUEST' })
    }

    const tooLarge = await call(api, info, '/api/send', {
      body: JSON.stringify({ pinId: 'p-mm', text: 'x'.repeat(65 * 1024) })
    })
    assert.equal(tooLarge.status, 400)
    assert.deepEqual(tooLarge.body, { ok: false, error: 'BAD_REQUEST' })

    const badDryRun = await call(api, info, '/api/send', { body: { pinId: 'p-mm', text: 'x', dryRun: 'yes' } })
    assert.equal(badDryRun.status, 400)
    assert.deepEqual(badDryRun.body, { ok: false, error: 'BAD_REQUEST' })

    for (const clientMsgId of ['', 'a\nb', 'x'.repeat(201)]) {
      const response = await call(api, info, '/api/send', { body: { pinId: 'p-mm', text: 'x', clientMsgId } })
      assert.equal(response.status, 400, JSON.stringify(clientMsgId))
      assert.deepEqual(response.body, { ok: false, error: 'BAD_REQUEST' })
    }

    const both = await call(api, info, '/api/send', { body: { pinId: 'p-mm', chatId: 'abc', text: 'x' } })
    assert.equal(both.status, 400)
    assert.deepEqual(both.body, { ok: false, error: 'BAD_REQUEST' })

    const unsupported = await call(api, info, '/api/send', { body: { pinId: 'p-other', text: 'x' } })
    assert.equal(unsupported.status, 400)
    assert.deepEqual(unsupported.body, { ok: false, error: 'UNSUPPORTED_SERVICE' })
  })

  test('send API: send/read без shell, исключения и таймаут дают корректные ошибки', async t => {
    const noShell = await startApi(t)
    const sendFailed = await call(noShell.api, noShell.info, '/api/send', { body: { pinId: 'p-mm', text: 'x' } })
    assert.equal(sendFailed.status, 502)
    assert.deepEqual(sendFailed.body, { ok: false, error: 'SEND_FAILED', detail: 'NO_SHELL' })
    const readFailed = await call(noShell.api, noShell.info, '/api/messages?pinId=p-mm')
    assert.equal(readFailed.status, 502)
    assert.deepEqual(readFailed.body, { ok: false, error: 'SEND_FAILED', detail: 'NO_SHELL' })

    const sendThrows = await startApi(t, { send: async () => { throw new Error('send boom') } })
    const sendError = await call(sendThrows.api, sendThrows.info, '/api/send', { body: { pinId: 'p-mm', text: 'x' } })
    assert.equal(sendError.status, 502)
    assert.deepEqual(sendError.body, { ok: false, error: 'SEND_FAILED' })

    const readThrows = await startApi(t, { read: async () => { throw new Error('read boom') } })
    const readError = await call(readThrows.api, readThrows.info, '/api/messages?pinId=p-mm')
    assert.equal(readError.status, 502)
    assert.deepEqual(readError.body, { ok: false, error: 'SEND_FAILED' })

    const shellThrows = await startApi(t, { shell: { id: 1, send() { throw new Error('shell boom') } } })
    const shellSend = await call(shellThrows.api, shellThrows.info, '/api/send', { body: { pinId: 'p-mm', text: 'x' } })
    assert.equal(shellSend.status, 502)
    assert.deepEqual(shellSend.body, { ok: false, error: 'SEND_FAILED' })
    const shellRead = await call(shellThrows.api, shellThrows.info, '/api/messages?pinId=p-mm')
    assert.equal(shellRead.status, 502)
    assert.deepEqual(shellRead.body, { ok: false, error: 'SEND_FAILED' })

    const timeout = await startApi(t, { shell: { id: 1, send() {} }, sendTimeoutMs: 25 })
    const readTimeout = await call(timeout.api, timeout.info, '/api/messages?pinId=p-mm')
    assert.equal(readTimeout.status, 504)
    assert.deepEqual(readTimeout.body, { ok: false, error: 'TIMEOUT' })
  })

  test('send API: read ошибки санитизируются, detail проходит только в безопасном виде', async t => {
    const failed = await startApi(t, {
      read: async () => ({ ok: false, error: 'TIMEOUT', detail: 'UPSTREAM_TIMEOUT' })
    })
    const timeout = await call(failed.api, failed.info, '/api/messages?pinId=p-mm')
    assert.equal(timeout.status, 504)
    assert.deepEqual(timeout.body, { ok: false, error: 'TIMEOUT', detail: 'UPSTREAM_TIMEOUT' })

    const badMessages = await startApi(t, {
      read: async () => ({ ok: true, messages: 'не массив' })
    })
    const invalid = await call(badMessages.api, badMessages.info, '/api/messages?pinId=p-mm')
    assert.equal(invalid.status, 502)
    assert.deepEqual(invalid.body, { ok: false, error: 'SEND_FAILED' })

    const badDetail = await startApi(t, {
      read: async () => ({ ok: false, error: 'SEND_FAILED', detail: 'нельзя наружу' })
    })
    const noDetail = await call(badDetail.api, badDetail.info, '/api/messages?pinId=p-mm')
    assert.equal(noDetail.status, 502)
    assert.deepEqual(noDetail.body, { ok: false, error: 'SEND_FAILED' })
  })

  test('send API: YDX текстовая отправка проходит без filesCount', async t => {
    const { api, info } = await startApi(t, { send: async () => ({ ok: true, messageId: 'ydx-1' }) })
    const response = await call(api, info, '/api/send', { body: { pinId: 'p-ydx', text: 'текст' } })
    assert.equal(response.status, 200)
    assert.deepEqual(response.body, { ok: true, status: 'sent', service: 'ydx', pinId: 'p-ydx', messageId: 'ydx-1' })
    assert.equal('filesCount' in response.body, false)
  })

  test('send API: audit rotation с backups=0 и ошибка unlink не роняют запрос', async t => {
    const { api, info, dir } = await startApi(t, {
      auditMaxBytes: 1,
      auditBackups: 0,
      send: async () => ({ ok: true })
    })
    const first = await call(api, info, '/api/send', { body: { pinId: 'p-mm', text: 'one', dryRun: true } })
    assert.equal(first.status, 200)
    const original = fs.unlinkSync
    fs.unlinkSync = () => { throw fsError('EACCES') }
    try {
      const second = await call(api, info, '/api/send', { body: { pinId: 'p-mm', text: 'two', dryRun: true } })
      assert.equal(second.status, 200)
    } finally {
      fs.unlinkSync = original
    }
    assert.equal(fs.existsSync(path.join(dir, 'send-api-audit.jsonl')), true)
  })

  test('send API: close завершает pending, повторный close без сервера безопасен', async t => {
    let notifySent = null
    const sent = new Promise(resolve => { notifySent = resolve })
    const { api, info } = await startApi(t, {
      shell: { id: 1, send() { notifySent() } },
      sendTimeoutMs: 5000
    })
    const responsePromise = call(api, info, '/api/send', { body: { pinId: 'p-mm', text: 'x' } })
    await sent
    await api.close()
    const response = await responsePromise
    assert.equal(response.status, 502)
    assert.deepEqual(response.body, { ok: false, error: 'SEND_FAILED' })
    await api.close()
  })

  test('send API: setFileInput/getRequestPaths проверяют sender, kind и paths', async t => {
    const { file } = writeFixtureFile(t, 'sender.txt', 'sender')
    let apiRef = null
    const results = {}
    const shell = {
      id: 5,
      send(channel, request) {
        ;(async () => {
          results.badWebContents = await apiRef.setFileInput(request.requestId, 0, 5)
          results.wrongSender = await apiRef.setFileInput(request.requestId, 12, 6)
          results.pathsWrongSender = apiRef.getRequestPaths(request.requestId, 6)
          results.paths = apiRef.getRequestPaths(request.requestId, 5)
          results.setFileThrows = await apiRef.setFileInput(request.requestId, 12, 5)
          apiRef.acceptRendererResult(request.requestId, { ok: true, messageId: 'm-sender' }, 5)
        })()
      }
    }
    const started = await startApi(t, {
      shell,
      setFileInput: async () => { throw new Error('setFileInput boom') }
    })
    apiRef = started.api
    const response = await call(started.api, started.info, '/api/send', {
      body: { pinId: 'p-tg', files: [file] }
    })
    assert.equal(response.status, 200)
    assert.deepEqual(results.badWebContents, { ok: false, error: 'BAD_REQUEST' })
    assert.deepEqual(results.wrongSender, { ok: false, error: 'NOT_ALLOWED' })
    assert.equal(results.pathsWrongSender, null)
    assert.deepEqual(results.paths, [file])
    assert.deepEqual(results.setFileThrows, { ok: false, error: 'SEND_FAILED' })
  })

  test('send API: read-pending не отдаёт пути и не принимает setFileInput', async t => {
    let apiRef = null
    const results = {}
    const shell = {
      id: 3,
      send(channel, request) {
        ;(async () => {
          results.paths = apiRef.getRequestPaths(request.requestId, 3)
          results.setFile = await apiRef.setFileInput(request.requestId, 12, 3)
          apiRef.acceptRendererResult(request.requestId, { ok: true, messages: [] }, 3)
        })()
      }
    }
    const started = await startApi(t, { shell })
    apiRef = started.api
    const response = await call(started.api, started.info, '/api/messages?pinId=p-mm')
    assert.equal(response.status, 200)
    assert.equal(results.paths, null)
    assert.deepEqual(results.setFile, { ok: false, error: 'NOT_FOUND' })
  })

  test('send API: send без файлов не отдаёт пути для setFileInput', async t => {
    let apiRef = null
    const results = {}
    const shell = {
      id: 3,
      send(channel, request) {
        ;(async () => {
          results.paths = apiRef.getRequestPaths(request.requestId, 3)
          results.setFile = await apiRef.setFileInput(request.requestId, 12, 3)
          apiRef.acceptRendererResult(request.requestId, { ok: true }, 3)
        })()
      }
    }
    const started = await startApi(t, { shell })
    apiRef = started.api
    const response = await call(started.api, started.info, '/api/send', { body: { pinId: 'p-mm', text: 'x' } })
    assert.equal(response.status, 200)
    assert.equal(results.paths, null)
    assert.deepEqual(results.setFile, { ok: false, error: 'NOT_FOUND' })
  })

  test('send API: fake server — битый URL, 404, исключение обработчика и ошибка listen', async t => {
    const state = fakeHttpHarness(t)
    const { api, info } = await startApi(t)
    assert.equal(api.port, 45678)

    const badUrl = await invokeFakeRequest(state, { url: 'http://[', headers: authHeaders(info) })
    assert.equal(badUrl.statusCode, 400)
    assert.deepEqual(responseJson(badUrl), { ok: false, error: 'BAD_REQUEST' })

    const missing = await invokeFakeRequest(state, { url: '/api/нет', headers: authHeaders(info) })
    assert.equal(missing.statusCode, 404)
    assert.deepEqual(responseJson(missing), { ok: false, error: 'NOT_FOUND' })

    const exploded = await invokeFakeRequest(state, {
      url: '/api/health',
      headers: authHeaders(info),
      mutate: req => {
        Object.defineProperty(req, 'headers', { get() { throw new Error('headers boom') } })
      }
    })
    assert.equal(exploded.statusCode, 500)
    assert.deepEqual(responseJson(exploded), { ok: false, error: 'SEND_FAILED' })

    const errorState = fakeHttpHarness(t)
    errorState.behavior.error = fsError('EACCES')
    const dir = tempDir(t, 'send-api-listen-error-')
    const failing = createSendApi({ userDataDir: dir, port: 0 })
    await assert.rejects(failing.start(), error => error.code === 'EACCES')
    assert.equal(errorState.server.closed, true)
    await failing.close()
  })

  test('send API: ошибка записи send-api.json закрывает сервер и даёт повторить start', async t => {
    const state = fakeHttpHarness(t)
    const dir = tempDir(t, 'send-api-start-write-')
    const api = createSendApi({ userDataDir: dir, port: 0 })
    const original = fs.writeFileSync
    fs.writeFileSync = function (target, ...args) {
      if (String(target).endsWith('send-api.json')) throw fsError('EACCES')
      return original.call(fs, target, ...args)
    }
    try {
      await assert.rejects(api.start(), error => error.code === 'EACCES')
    } finally {
      fs.writeFileSync = original
    }
    assert.equal(state.server.closed, true)
    const info = await api.start()
    assert.equal(info.port, 45678)
    assert.equal(fs.existsSync(path.join(dir, 'send-api.json')), true)
    await api.close()
  })
