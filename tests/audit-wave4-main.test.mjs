// Волна 4 аудита 26.12: A-13 — общий владелец CDP-сессии.
// Refcount не даёт параллельным операциям отсоединить друг друга, уже
// подключённый внешний отладчик не захватывается и не отсоединяется, тема
// держит один долгоживущий захват на webContents.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { loadMain, contentsStub } from './app-main-harness.mjs'

const require = createRequire(import.meta.url)
const { createCdpSessionRegistry } = require('../cdp-session.js')

function fakeDebugger(options = {}) {
  return {
    attached: options.attached === true,
    attachCalls: 0,
    detachCalls: 0,
    commands: [],
    isAttached() { return this.attached },
    attach() {
      this.attachCalls += 1
      if (this.attached) throw new Error('already attached')
      this.attached = true
    },
    detach() {
      this.detachCalls += 1
      this.attached = false
    },
    async sendCommand(method) { this.commands.push(method); return {} }
  }
}

test('A-13 cdp-session: вложенные захваты делят attach, detach после последнего release', () => {
  const dbg = fakeDebugger()
  const wc = { debugger: dbg }
  const registry = createCdpSessionRegistry()
  const first = registry.acquire(wc)
  const second = registry.acquire(wc)
  assert.equal(dbg.attachCalls, 1)
  first()
  assert.equal(dbg.detachCalls, 0, 'второй владелец ещё держит сессию')
  second()
  assert.equal(dbg.detachCalls, 1)
  second()
  assert.equal(dbg.detachCalls, 1, 'release идемпотентен')
})

test('A-13 cdp-session: чужая подключённая сессия не захватывается и не отсоединяется', () => {
  const dbg = fakeDebugger({ attached: true })
  const wc = { debugger: dbg }
  const registry = createCdpSessionRegistry()
  const release = registry.acquire(wc)
  assert.equal(dbg.attachCalls, 0)
  release()
  assert.equal(dbg.detachCalls, 0)
})

test('A-13 cdp-session: сбой attach не оставляет мёртвую запись в реестре', () => {
  const dbg = fakeDebugger()
  dbg.attach = () => { throw new Error('attach failed') }
  const wc = { debugger: dbg }
  const registry = createCdpSessionRegistry()
  assert.throws(() => registry.acquire(wc), /attach failed/)
  dbg.attach = () => { dbg.attachCalls += 1; dbg.attached = true }
  const release = registry.acquire(wc)
  assert.equal(dbg.attachCalls, 1)
  release()
  assert.equal(dbg.detachCalls, 1)
})

const baseConfig = { services: [], pinned: [] }

function setSendApiRuntime(f, runtime) {
  f.context.__sendApiRuntimeForTest = runtime
  vm.runInContext('sendApiRuntime = globalThis.__sendApiRuntimeForTest', f.context)
  delete f.context.__sendApiRuntimeForTest
}

function setGuestService(f, guest, serviceId) {
  f.context.__guestServiceForTest = guest
  vm.runInContext('guestServiceIds.set(globalThis.__guestServiceForTest, ' + JSON.stringify(serviceId) + ')', f.context)
  delete f.context.__guestServiceForTest
}

function maxGuest(id = 4242) {
  const guest = contentsStub('webview', 'https://web.max.ru/99255299')
  guest.id = id
  return guest
}

function cdpPayload(id = 4242) {
  return { requestId: 'req-cdp-wave4', webContentsId: id, x: 10, y: 20 }
}

test('A-13 IPC cdp-click: параллельные клики делят одну CDP-сессию', async t => {
  const guest = maxGuest()
  const dbg = fakeDebugger()
  let openGate = null
  const gate = new Promise(resolve => { openGate = resolve })
  let waiting = 0
  dbg.sendCommand = async method => { dbg.commands.push(method); waiting += 1; await gate }
  guest.debugger = dbg
  const f = loadMain(t, { config: baseConfig, webContentsList: [guest] })
  setSendApiRuntime(f, { getRequestPaths: () => ['C:/work/a.txt'] })
  setGuestService(f, guest, 'max')

  const first = f.invoke('send-api:cdp-click', cdpPayload())
  const second = f.invoke('send-api:cdp-click', cdpPayload())
  for (let i = 0; i < 20 && waiting < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 1))
  assert.equal(waiting >= 2, true, 'оба клика вошли в CDP')
  assert.equal(dbg.attachCalls, 1, 'один attach на два захвата')
  openGate()
  const results = await Promise.all([first, second])
  assert.deepEqual(JSON.parse(JSON.stringify(results)), [{ ok: true }, { ok: true }])
  assert.equal(dbg.detachCalls, 1, 'detach после завершения обоих')
})

test('A-13 IPC cdp-click: внешний отладчик не захватывается и не отсоединяется', async t => {
  const guest = maxGuest()
  const dbg = fakeDebugger({ attached: true })
  guest.debugger = dbg
  const f = loadMain(t, { config: baseConfig, webContentsList: [guest] })
  setSendApiRuntime(f, { getRequestPaths: () => ['C:/work/a.txt'] })
  setGuestService(f, guest, 'max')
  const result = await f.invoke('send-api:cdp-click', cdpPayload())
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { ok: true })
  assert.equal(dbg.attachCalls, 0)
  assert.equal(dbg.detachCalls, 0)
  assert.equal(dbg.commands.length, 3)
})

test('A-13 тема держит CDP-захват, операционный клик его не отсоединяет', async t => {
  const guest = maxGuest()
  const dbg = fakeDebugger()
  guest.debugger = dbg
  const f = loadMain(t, { config: baseConfig, webContentsList: [guest] })
  f.emitApp('web-contents-created', {}, guest)
  guest.emit('dom-ready')
  assert.equal(dbg.attachCalls, 1, 'тема подключила CDP один раз')
  setSendApiRuntime(f, { getRequestPaths: () => ['C:/work/a.txt'] })
  setGuestService(f, guest, 'max')
  const result = await f.invoke('send-api:cdp-click', cdpPayload())
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { ok: true })
  assert.equal(dbg.attachCalls, 1, 'клик переиспользует сессию темы')
  assert.equal(dbg.detachCalls, 0, 'клик не отсоединяет долгоживущий захват темы')
})