import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  DEFAULT_PROXY_PROBE_TIMEOUT_MS,
  parseProxyEndpoint,
  probeProxyEndpoint,
  proxyDisplay,
  resolveProxyConfig
} = require('../service-proxy')

test('proxy: разбор socks5/http/https и host:port без схемы', () => {
  assert.deepEqual(parseProxyEndpoint('socks5://127.0.0.1:1082'), { protocol: 'socks5', host: '127.0.0.1', port: 1082 })
  assert.deepEqual(parseProxyEndpoint('http://127.0.0.1:18888'), { protocol: 'http', host: '127.0.0.1', port: 18888 })
  assert.deepEqual(parseProxyEndpoint(' https://proxy.example:8443/path '), { protocol: 'https', host: 'proxy.example', port: 8443 })
  assert.deepEqual(parseProxyEndpoint('127.0.0.1:1080'), { protocol: '', host: '127.0.0.1', port: 1080 })
  assert.deepEqual(parseProxyEndpoint('[::1]:8080'), { protocol: '', host: '::1', port: 8080 })
  assert.equal(parseProxyEndpoint(''), null)
  assert.equal(parseProxyEndpoint('http://proxy.example'), null, 'без порта TCP-проба не определена')
  assert.deepEqual(parseProxyEndpoint('http://user:pass@proxy.example:8080'), { protocol: 'http', host: 'proxy.example', port: 8080 }, 'userinfo отделён от host:port для пробы')
  assert.equal(parseProxyEndpoint('not a proxy'), null)
})

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.destroyed = false
    this.timeoutMs = 0
  }
  setTimeout(ms) { this.timeoutMs = ms }
  destroy() { this.destroyed = true }
}

function fakeNet(behavior) {
  return {
    connect(options) {
      const socket = new FakeSocket()
      behavior(socket, options)
      return socket
    }
  }
}

test('proxy: TCP-проба отличает живой порт от отказа и таймаута', async () => {
  const alive = fakeNet(socket => { queueMicrotask(() => socket.emit('connect')) })
  assert.equal(await probeProxyEndpoint({ host: '127.0.0.1', port: 1082 }, { net: alive, timeoutMs: 50 }), true)

  const refused = fakeNet(socket => { queueMicrotask(() => socket.emit('error', new Error('ECONNREFUSED'))) })
  assert.equal(await probeProxyEndpoint({ host: '127.0.0.1', port: 1081 }, { net: refused, timeoutMs: 50 }), false)

  const silent = fakeNet(() => {})
  const started = Date.now()
  assert.equal(await probeProxyEndpoint({ host: '127.0.0.1', port: 1081 }, { net: silent, timeoutMs: 15 }), false)
  assert.ok(Date.now() - started < 1000, 'таймаут короткий')
  assert.equal(DEFAULT_PROXY_PROBE_TIMEOUT_MS >= 500 && DEFAULT_PROXY_PROBE_TIMEOUT_MS <= 800, true)
})

test('proxy: мёртвый прокси даёт mode:system и флаг fallback, живой — proxyRules', async () => {
  const dead = await resolveProxyConfig('socks5://127.0.0.1:1081', { probe: async () => false })
  assert.equal(dead.mode, 'system')
  assert.equal(dead.proxyRules, undefined)
  assert.equal(dead.proxyFallback, true)
  assert.equal(dead.proxyUnreachable, true)
  assert.equal(dead.reason, 'unreachable')
  assert.deepEqual(dead.endpoint, { protocol: 'socks5', host: '127.0.0.1', port: 1081 })

  const alive = await resolveProxyConfig('socks5://127.0.0.1:1082', { probe: async () => true })
  assert.equal(alive.proxyRules, 'socks5://127.0.0.1:1082')
  assert.equal(alive.fallback, false)

  const none = await resolveProxyConfig('', { probe: async () => { throw new Error('не должны звать пробу') } })
  assert.deepEqual(none, { mode: 'system', proxy: '', reachable: null, fallback: false })

  const unparsed = await resolveProxyConfig('http://proxy.example', { probe: async () => { throw new Error('не должны звать пробу') } })
  assert.equal(unparsed.proxyRules, undefined, 'непонятная строка не остаётся за Chromium как проверенная')
  assert.equal(unparsed.mode, 'system')
  assert.equal(unparsed.unverified, true)
  assert.equal(unparsed.fallback, true)
  assert.equal(unparsed.proxyUnreachable, true)
  assert.equal(unparsed.reason, 'unparsed')

  let probed = null
  const withAuth = await resolveProxyConfig('http://user:pass@proxy.example:8080', {
    probe: async endpoint => { probed = endpoint; return true }
  })
  assert.deepEqual(probed, { protocol: 'http', host: 'proxy.example', port: 8080 }, 'проба получает только host:port')
  assert.equal(withAuth.proxyRules, 'http://user:pass@proxy.example:8080', 'Chromium получает исходные proxyRules с userinfo')
  assert.equal(withAuth.fallback, false)
  assert.equal(proxyDisplay('http://user:pass@proxy.example:8080'), 'http://proxy.example:8080', 'подпись не содержит userinfo')

  const authDead = await resolveProxyConfig('http://user:pass@proxy.example:8080', { probe: async () => false })
  assert.equal(authDead.mode, 'system')
  assert.equal(authDead.proxyFallback, true)
  assert.equal(authDead.proxyUnreachable, true)
  assert.equal(authDead.reason, 'unreachable')
})

  /* ---------- E-10: границы probe и cleanup без реальной сети ---------- */

  test('proxy: некорректный endpoint и исключение net.connect дают false без таймера', async () => {
    let connects = 0
    const net = { connect() { connects += 1; throw new Error('не должны звать connect') } }
    const timers = []
    const options = {
      net,
      setTimeout: () => { timers.push(true); return 1 },
      clearTimeout: () => {}
    }
    for (const endpoint of [
      null,
      undefined,
      {},
      { host: '', port: 8080 },
      { host: 'proxy.example', port: 0 },
      { host: 'proxy.example', port: -1 },
      { host: 'proxy.example', port: 1.5 }
    ]) {
      assert.equal(await probeProxyEndpoint(endpoint, options), false, JSON.stringify(endpoint))
    }
    assert.equal(connects, 0, 'некорректный endpoint не открывает сокет')
    assert.equal(timers.length, 0, 'некорректный endpoint не ставит таймер')

    const thrown = { connect() { throw new Error('connect failed') } }
    assert.equal(await probeProxyEndpoint({ host: '127.0.0.1', port: 8080 }, { net: thrown, timeoutMs: 5 }), false)
  })

  test('proxy: некорректный socket закрывается и не оставляет таймер', async () => {
    for (const socket of [null, {}, { once: null }]) {
      const net = { connect: () => socket }
      assert.equal(await probeProxyEndpoint({ host: '127.0.0.1', port: 8080 }, { net, timeoutMs: 5 }), false)
    }
  })

  test('proxy: исключение socket.setTimeout не ломает пробу, cleanup чистит таймер и сокет', async () => {
    const cleared = []
    const socket = new EventEmitter()
    socket.destroyed = false
    socket.setTimeout = () => { throw new Error('setTimeout failed') }
    socket.destroy = () => { socket.destroyed = true }
    const net = { connect: () => socket }
    const promise = probeProxyEndpoint({ host: '127.0.0.1', port: 8080 }, {
      net,
      timeoutMs: 50,
      setTimeout: () => 'timer-id',
      clearTimeout: id => cleared.push(id)
    })
    socket.emit('connect')
    assert.equal(await promise, true)
    assert.deepEqual(cleared, ['timer-id'], 'таймер снят при завершении')
    assert.equal(socket.destroyed, true, 'сокет уничтожен при завершении')
    assert.equal(socket.listenerCount('connect'), 0, 'слушатели сняты')
    assert.equal(socket.listenerCount('error'), 0)
    assert.equal(socket.listenerCount('timeout'), 0)
  })

  test('proxy: proxyDisplay и resolveProxyConfig не раскрывают userinfo при отказе', async () => {
    assert.equal(proxyDisplay('http://user:pass@'), 'http://')
    assert.equal(proxyDisplay('  '), '')
    const failed = await resolveProxyConfig('http://user:pass@proxy.example:8080', {
      probe: async () => { throw new Error('probe failed') }
    })
    assert.equal(failed.mode, 'system')
    assert.equal(failed.proxy, 'http://user:pass@proxy.example:8080')
    assert.equal(failed.reachable, false)
    assert.equal(failed.reason, 'unreachable')
    assert.equal(failed.proxyFallback, true)
    assert.equal(failed.proxyUnreachable, true)
  })