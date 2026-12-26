// Восстановление гостевых webview после render-process-gone.
// Main: безопасное уведомление/журнал, backoff и лимит авто-попыток,
// пересоздание только упавшей вьюхи, очистка после did-finish-load.
// Renderer: нормализация notice, точечное пересоздание service/pin.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadMain, contentsStub } from './app-main-harness.mjs'
import { loadRenderer } from './app-ui-harness.mjs'

const plain = value => JSON.parse(JSON.stringify(value))

const config = {
  services: [
    { id: 'mm', name: 'Mattermost', url: 'https://im.example.test/', partition: 'persist:mm' },
    { id: 'ydx', name: 'Телемост', url: 'https://telemost.example.test/', partition: 'persist:ydx' }
  ],
  pinned: [
    { id: 'p1', serviceId: 'mm', title: 'Чат', url: 'https://im.example.test/chat' }
  ]
}

function withShell(t) {
  const f = loadMain(t, { config })
  f.runReady()
  return { f, shell: f.windows[0].webContents }
}

function attachGuest(f, shell, { id, serviceId = 'mm', role, instance, url } = {}) {
  const guest = contentsStub('webview', url || 'https://im.example.test/')
  if (id) guest.id = id
  guest.session = f.fromPartition('persist:' + serviceId)
  f.emitApp('web-contents-created', {}, guest)
  shell.emit('did-attach-webview', {}, guest)
  if (role) {
    f.electron.webContents.fromId = wcId => (wcId === guest.id ? guest : null)
    const registered = f.invoke('webview:register', {
      webContentsId: guest.id,
      role,
      instance: instance || role + ':' + serviceId
    })
    assert.equal(registered, true)
  }
  return guest
}

const serviceNotices = shell => (shell.sent || []).filter(args => args[0] === 'service:notice').map(args => args[1])
const recoverCommands = shell => (shell.sent || []).filter(args => args[0] === 'service:recover-view').map(args => args[1])

test('guest crash: render-process-gone даёт безопасный notice, backoff и авто-пересоздание', t => {
  const { f, shell } = withShell(t)
  const guest = attachGuest(f, shell, { id: 901, role: 'service', instance: 'service:mm' })

  guest.emit('render-process-gone', {}, {
    reason: 'crashed',
    exitCode: 133,
    url: 'https://im.example.test/?token=SECRET_QUERY'
  })

  const notice = serviceNotices(shell).at(-1)
  assert.equal(notice.type, 'render-gone')
  assert.equal(notice.serviceId, 'mm')
  assert.equal(notice.serviceName, 'Mattermost')
  assert.equal(notice.reason, 'crashed')
  assert.equal(notice.exitCode, 133)
  assert.equal(notice.role, 'service')
  assert.equal(notice.autoRetry, true)
  assert.equal(notice.attempt, 1)
  assert.equal(notice.retryInMs, 1000)
  assert.equal(JSON.stringify(notice).includes('SECRET_QUERY'), false, 'URL/query не уходит в renderer')
  const snapshot = f.invoke('service:notices').find(item => item.type === 'render-gone')
  assert.ok(snapshot)
  assert.equal(JSON.stringify(snapshot).includes('SECRET_QUERY'), false)

  assert.deepEqual(recoverCommands(shell), [], 'пересоздание не происходит синхронно')
  assert.deepEqual(f.runTimers(), [1000])
  const command = recoverCommands(shell).at(-1)
  assert.equal(command.type, 'recover-view')
  assert.equal(command.serviceId, 'mm')
  assert.equal(command.webContentsId, 901)
  assert.equal(command.role, 'service')
  assert.equal(command.instance, 'service:mm')
  assert.equal(command.auto, true)

  const log = fs.readFileSync(path.join(f.configDir, 'window-open.log'), 'utf8')
  assert.match(log, /guest-render-process-gone service=mm role=service reason=crashed exitCode=133/)
  assert.equal(log.includes('SECRET_QUERY'), false, 'query не попадает в журнал')
})

test('guest crash: успешный did-finish-load новой сервисной вьюхи снимает notice и отменяет повтор', t => {
  const { f, shell } = withShell(t)
  const crashed = attachGuest(f, shell, { id: 901, role: 'service', instance: 'service:mm' })
  crashed.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
  assert.equal(f.invoke('service:notices').some(item => item.type === 'render-gone'), true)

  const replacement = attachGuest(f, shell, { id: 902, role: 'service', instance: 'service:mm:2' })
  replacement.emit('did-finish-load')

  assert.equal(f.invoke('service:notices').some(item => item.type === 'render-gone'), false, 'снимок очищен')
  assert.equal(serviceNotices(shell).at(-1).type, 'load-ok')
  assert.deepEqual(f.runTimers(), [], 'запланированный повтор отменён после успеха')
  assert.deepEqual(recoverCommands(shell), [])
})

test('guest crash: лимит авто-попыток останавливает повторы, notice остаётся без дублей', t => {
  const { f, shell } = withShell(t)
  const guest = attachGuest(f, shell, { id: 901, role: 'service', instance: 'service:mm' })

  const delays = []
  for (let attempt = 0; attempt < 3; attempt++) {
    guest.emit('render-process-gone', {}, { reason: 'crashed', exitCode: attempt + 1 })
    delays.push(...f.runTimers())
  }
  assert.deepEqual(delays, [1000, 3000, 7000])
  assert.equal(recoverCommands(shell).length, 3)

  guest.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 4 })
  assert.deepEqual(f.runTimers(), [])
  assert.equal(recoverCommands(shell).length, 3, 'четвёртая попытка не запускается')
  const exhausted = serviceNotices(shell).at(-1)
  assert.equal(exhausted.type, 'render-gone')
  assert.equal(exhausted.exhausted, true)
  assert.equal(exhausted.autoRetry, false)

  const count = serviceNotices(shell).length
  guest.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
  assert.deepEqual(f.runTimers(), [])
  assert.equal(recoverCommands(shell).length, 3)
  assert.equal(serviceNotices(shell).length, count, 'после лимита уведомление не дублируется')
})

test('guest crash: пин не пересоздаётся автоматически, retry возвращает recreate', async t => {
  const { f, shell } = withShell(t)
  const pin = attachGuest(f, shell, { id: 902, role: 'pin', instance: 'pin:p1', url: 'https://im.example.test/chat' })

  pin.emit('render-process-gone', {}, { reason: 'oom', exitCode: 5 })
  const notice = serviceNotices(shell).at(-1)
  assert.equal(notice.type, 'render-gone')
  assert.equal(notice.role, 'pin')
  assert.equal(notice.autoRetry, false)
  assert.deepEqual(f.runTimers(), [], 'пин ждёт явного повтора')
  assert.deepEqual(recoverCommands(shell), [])

  const result = await f.invoke('service:retry-load', { serviceId: 'mm', webContentsId: 902 })
  assert.equal(result.ok, true)
  assert.deepEqual(plain(result.recreate), {
    serviceId: 'mm',
    webContentsId: 902,
    role: 'pin',
    instance: 'pin:p1'
  })
})

test('guest crash: did-finish-load пина не снимает уведомление сервисной вкладки', t => {
  const { f, shell } = withShell(t)
  const service = attachGuest(f, shell, { id: 901, role: 'service', instance: 'service:mm' })
  service.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
  const pin = attachGuest(f, shell, { id: 902, role: 'pin', instance: 'pin:p1' })
  pin.emit('did-finish-load')

  const snapshot = f.invoke('service:notices').filter(item => item.type === 'render-gone')
  assert.equal(snapshot.length, 1)
  assert.equal(snapshot[0].role, 'service')
  assert.equal(snapshot[0].webContentsId, 901)
  assert.equal(serviceNotices(shell).some(item => item.type === 'load-ok'), false)
})

test('renderer: render-gone нормализуется в текст, сервисная вьюха пересоздаётся точечно', () => {
  const env = loadRenderer({
    functions: [
      'serviceNoticeServiceName', 'serviceNoticeText', 'serviceNoticeEntries',
      'applyServiceNotice', 'renderServiceNotices', 'recoverGuestView'
    ]
  })
  env.state.cfg = {
    services: [{ id: 'ydx', name: 'Телемост', url: 'https://telemost.example.test/', partition: 'persist:ydx' }],
    pinned: []
  }
  env.ctx.applyServiceNotice({
    type: 'render-gone',
    serviceId: 'ydx',
    serviceName: 'Телемост',
    reason: 'crashed',
    role: 'service',
    autoRetry: true,
    attempt: 1,
    maxAttempts: 3,
    webContentsId: 501
  })
  const entry = env.state.serviceNotices.ydx
  assert.equal(entry.load.type, 'render-gone')
  assert.equal(entry.load.reason, 'crashed')
  const text = env.doc.getElementById('service-notices').textContent
  assert.match(text, /Телемост/)
  assert.match(text, /Восстанавливаем автоматически/)
  assert.match(text, /Повторить/)

  const calls = []
  env.state.svcViews.ydx = { __hubInstance: 'service:ydx', getWebContentsId: () => 501 }
  env.ctx.replaceServiceView = id => { calls.push(id); return {} }
  assert.equal(env.ctx.recoverGuestView({
    serviceId: 'ydx',
    webContentsId: 501,
    role: 'service',
    instance: 'service:ydx',
    auto: true
  }), true)
  assert.deepEqual(calls, ['ydx'])

  assert.equal(env.ctx.recoverGuestView({
    serviceId: 'ydx',
    webContentsId: 999,
    role: 'service',
    instance: 'service:ydx:old',
    auto: true
  }), false, 'чужой/уже заменённый экземпляр не трогаем')
  assert.deepEqual(calls, ['ydx'])
})

test('renderer: пин пересоздаётся по команде, авто-команда без роли его не трогает', () => {
  const env = loadRenderer({
    functions: ['recoverGuestView', 'replacePinView'],
    state: {
      cfg: {
        services: [{ id: 'mm', name: 'Mattermost', url: 'https://im.example.test/', partition: 'persist:mm' }],
        pinned: [{ id: 'p1', serviceId: 'mm', title: 'Чат', url: 'https://im.example.test/chat' }]
      },
      svcViews: {},
      pinViews: {},
      activePinId: ''
    }
  })
  const destroyed = []
  const ensured = []
  env.state.pinViews.p1 = { __hubInstance: 'pin:p1', getWebContentsId: () => 502 }
  env.ctx.destroyPinView = (pinId, view) => { destroyed.push([pinId, view.__hubInstance]) }
  env.ctx.ensurePinView = pin => { ensured.push(pin.id); return {} }
  env.ctx.pumpPreload = () => {}
  env.ctx.syncChatSelection = () => {}

  assert.equal(env.ctx.recoverGuestView({
    serviceId: 'mm',
    webContentsId: 502,
    role: '',
    instance: 'pin:p1',
    auto: true
  }), false, 'авто без роли не пересоздаёт пин')
  assert.deepEqual(destroyed, [])

  assert.equal(env.ctx.recoverGuestView({
    serviceId: 'mm',
    webContentsId: 502,
    role: 'pin',
    instance: 'pin:p1',
    manual: true
  }), true)
  assert.deepEqual(destroyed, [['p1', 'pin:p1']])
  assert.deepEqual(ensured, ['p1'])
})

test('renderer: «Повторить» выполняет recreate из main, init подписывается на recover', async () => {
  const env = loadRenderer({
    functions: [
      'serviceNoticeServiceName', 'serviceNoticeText', 'serviceNoticeEntries',
      'applyServiceNotice', 'renderServiceNotices', 'retryServiceNotice',
      'recoverGuestView', 'replaceServiceNotices', 'initServiceNotices'
    ]
  })
  env.state.serviceNotices = {
    mm: {
      serviceId: 'mm',
      load: { type: 'render-gone', role: 'pin', webContentsId: 502, instance: 'pin:p1' }
    }
  }
  env.win.hub.retryServiceLoad = async () => ({
    ok: true,
    recreate: { serviceId: 'mm', webContentsId: 502, role: 'pin', instance: 'pin:p1' }
  })
  let recovered = null
  env.ctx.recoverGuestView = payload => { recovered = payload; return true }
  assert.equal(await env.ctx.retryServiceNotice('mm'), true)
  assert.equal(recovered.manual, true)
  assert.equal(recovered.role, 'pin')
  assert.equal(recovered.instance, 'pin:p1')

  let recoverListener = null
  let noticeListener = null
  env.win.hub.onServiceRecover = cb => { recoverListener = cb; return () => {} }
  env.win.hub.onServiceNotice = cb => { noticeListener = cb; return () => {} }
  env.win.hub.getServiceNotices = async () => []
  let auto = null
  env.ctx.recoverGuestView = payload => { auto = payload; return true }
  env.ctx.initServiceNotices()
  assert.equal(typeof recoverListener, 'function')
  assert.equal(typeof noticeListener, 'function')
  recoverListener({ serviceId: 'mm', webContentsId: 501, role: 'service', instance: 'service:mm' })
  assert.equal(auto.auto, true)
  assert.equal(auto.serviceId, 'mm')
})