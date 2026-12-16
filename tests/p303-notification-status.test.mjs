// P3-03: честный статус доставки уведомлений, метрика переходов и целостность
// портативной поставки. Стенд offline: исходники читаются с диска, renderer-
// функции исполняются в vm с заглушками. Без Electron и системных уведомлений.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RENDERER = fs.readFileSync(path.join(ROOT, 'renderer.js'), 'utf8')
const PACKAGER = fs.readFileSync(path.join(ROOT, 'scripts/package-portable.mjs'), 'utf8')
const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
function extractFunction(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const match = re.exec(RENDERER)
  assert.ok(match, 'renderer.js: функция не найдена: ' + name)
  let depth = 0
  for (let i = match.index + match[0].length - 1; i < RENDERER.length; i++) {
    if (RENDERER[i] === '{') depth++
    else if (RENDERER[i] === '}' && --depth === 0) return RENDERER.slice(match.index, i + 1)
  }
  throw Error('renderer.js: незакрытая функция ' + name)
}
test('P3-03: метрика событийного пути называется переходами, а не уведомлениями', () => {
  const state = {}
  const ctx = vm.createContext({ state, Date, Math, JSON, Number })
  vm.runInContext(extractFunction('eventFastpathStats'), ctx)
  vm.runInContext(extractFunction('eventFastpathNoteUnread'), ctx)
  const stats = ctx.eventFastpathStats()
  assert.equal(stats.unreadTransitions, 0)
  assert.equal(Object.hasOwn(stats, 'notifications'), false, 'старого имени метрики нет')
  assert.equal(ctx.eventFastpathNoteUnread('p1', 0, 3), true)
  assert.equal(ctx.eventFastpathNoteUnread('p1', 0, 3), false, 'повтор не считается')
  assert.equal(ctx.eventFastpathNoteUnread('p2', 0, 1), true)
  assert.equal(stats.unreadTransitions, 2)
  assert.equal(Object.hasOwn(stats, 'notifications'), false)
})
test('P3-03: диагностический отчёт отдаёт статус доставки и счётчик переходов', () => {
  const stats = {
    startedAt: Date.now() - 1000, arms: 0, disarms: 0, failures: 0, batches: 0, rows: 0,
    sweeps: 0, pins: 0, extractCalls: 0, extractEvent: 0, extractPoll: 0,
    scrollEnabled: 0, unreadTransitions: 4, lastEventAt: 0, lastSweepAt: 0, lastFailure: ''
  }
  const ctx = vm.createContext({
    Date, Math, JSON, Number,
    eventFastpathStats: () => stats,
    eventFastpathSettings: () => ({ enabled: true, debounceMs: 250, safetyPollSeconds: 30 }),
    eventFastpathCoverage: () => ({ active: true, relevant: [], armed: [], blind: [] }),
    maxStallReport: () => ({ scans: 0, reloads: 0, lastReason: '' }),
    unreadPollPlan: () => [],
    unreadPollIntervalMs: () => 5000,
    unreadCounterAges: () => ({}),
    unreadServiceCovered: () => false,
    EVENT_FASTPATH_SERVICES: ['tg', 'max', 'ydx'],
    eventFastpathWatch: () => ({ titles: [] }),
    eventFastpathEntry: () => ({ watchedRows: 0 })
  })
  vm.runInContext(extractFunction('notificationDeliveryStatus'), ctx)
  vm.runInContext(extractFunction('eventFastpathReport'), ctx)
  const report = ctx.eventFastpathReport()
  assert.equal(report.notificationDelivery.connected, false)
  assert.equal(report.notificationDelivery.state, 'not-connected')
  assert.equal(report.counters.unreadTransitions, 4)
  assert.equal(Object.hasOwn(report.counters, 'notifications'), false, 'счётчик не выдаётся за доставку')
  assert.equal(Object.hasOwn(report.perMinute, 'notifications'), false)
  assert.ok(report.perMinute.unreadTransitions > 0)
})
test('P3-03: статус функции доставки явно not-connected и не создаёт уведомлений', () => {
  const broker = require('../notification-broker')
  assert.equal(broker.DELIVERY_STATUS.connected, false)
  assert.equal(broker.DELIVERY_STATUS.state, 'not-connected')
  assert.equal(broker.DELIVERY_STATUS.reason, 'no-trusted-event-source')
  assert.ok(Object.isFrozen(broker.DELIVERY_STATUS))
  const instance = broker.createNotificationBroker({
    Notification: class { static isSupported() { return true } },
    icon: '', ledger: { claim: () => true }, route() {}
  })
  assert.equal(instance.status, broker.DELIVERY_STATUS)
  const ctx = vm.createContext({ Object })
  vm.runInContext(extractFunction('notificationDeliveryStatus'), ctx)
  const status = ctx.notificationDeliveryStatus()
  assert.equal(status.connected, false)
  assert.equal(status.state, 'not-connected')
  assert.match(status.userText, /не подключен/i)
  assert.match(status.userText, /счётчики/)
  assert.match(status.userText, /завершении сеанса/, 'предупреждение о входе — отдельный механизм')
})
test('P3-03: портативная поставка не объявляет доставку подключённой', () => {
  const block = /const appFiles = \[([\s\S]*?)\n\]/.exec(PACKAGER)
  assert.ok(block, 'appFiles не найден')
  const files = [...block[1].matchAll(/'([^']+)'/g)].map(match => match[1])
  assert.ok(files.includes('guest-notification-policy.js'), 'политика гостей входит в поставку')
  assert.ok(!files.includes('notification-broker.js'), 'инертный broker не входит в поставку')
  assert.ok(!files.includes('notification-ledger.js'), 'инертный ledger не входит в поставку')
  assert.ok(!files.some(name => name.startsWith('notification-')), 'нет неподключённых модулей доставки')
  const local = new Set([...MAIN.matchAll(/require\('\.\/([^']+)'\)/g)].map(match => match[1]))
  for (const request of local) {
    // qa-tg-scope.cjs — только DEV-ветка, вне портативной сборки.
    if (request === 'qa-tg-scope.cjs') continue
    const entry = request.split('/')[0]
    assert.ok(files.includes(entry) || files.includes(entry + '.js'), `main.js требует ${request}, но поставка его не содержит`)
  }
})
