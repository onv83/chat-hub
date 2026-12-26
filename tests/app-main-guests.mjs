import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadMain, contentsStub, eventStub } from './app-main-harness.mjs'

const plain = value => JSON.parse(JSON.stringify(value))

const config = {
  services: [
    { id: 'mm', name: 'Mattermost', url: 'https://mattermost.example.com', partition: 'persist:mm' },
    { id: 'max', name: 'MAX', url: 'https://web.max.ru', partition: 'persist:max' }
  ],
  pinned: []
}

function withShell(t) {
  const f = loadMain(t, { config })
  f.runReady()
  const shell = f.windows[0].webContents
  return { f, shell }
}

function attach(shell, params, prefs = { preload: '/evil/preload.js', nodeIntegration: true }) {
  const event = eventStub()
  shell.emit('will-attach-webview', event, prefs, params)
  return { event, prefs }
}

// Гость сервиса в реальном окне всегда несёт сессию своего partition:
// guestServiceIdOf() определяет раздел ТОЛЬКО по совпадению guest.session с
// session.fromPartition(service.partition) (P2-10), а политика навигации и
// запрос согласия на redirect требуют известного раздела. Стенд обязан
// повторить это, иначе он проверяет несуществующего «гостя без сервиса».
function mmGuest(f, shell, url = 'https://mattermost.example.com/team/channels/general') {
  const guest = contentsStub('webview', url)
  guest.session = f.fromPartition('persist:mm')
  f.emitApp('web-contents-created', {}, guest)
  shell.emit('did-attach-webview', {}, guest)
  return guest
}

test('guest: shell вкладывает только настроенный partition, prefs принудительно ужесточаются', t => {
  const { shell } = withShell(t)
  const { event, prefs } = attach(shell, { partition: 'persist:mm', src: 'https://mattermost.example.com/team/channels/general' })
  assert.equal(event.prevented, false)
  assert.equal('preload' in prefs, false, 'preload из renderer удалён')
  assert.equal(prefs.partition, 'persist:mm')
  assert.equal(prefs.nodeIntegration, false)
  assert.equal(prefs.nodeIntegrationInWorker, false)
  assert.equal(prefs.contextIsolation, true)
  assert.equal(prefs.sandbox, true)
  assert.equal(prefs.webSecurity, true)
  assert.equal(prefs.allowRunningInsecureContent, false)

  const blank = attach(shell, { partition: 'persist:max', src: 'about:blank' }, {})
  assert.equal(blank.event.prevented, false, 'about:blank для настроенного partition разрешён')
  assert.equal(blank.prefs.partition, 'persist:max')
  assert.equal(blank.prefs.sandbox, true)
})

test('guest: чужой partition, чужой origin и http-служба отвергаются до изменения prefs', t => {
  const { f, shell } = withShell(t)
  const cases = [
    [{ partition: 'persist:unknown', src: 'https://mattermost.example.com/' }],
    [{ partition: 'persist:mm', src: 'https://evil.example/' }],
    [{ partition: 'persist:mm', src: 'http://mattermost.example.com/' }],
    [{ partition: '', src: 'about:blank' }],
    [{ partition: 'persist:mm', src: 'not a url' }]
  ]
  for (const [params] of cases) {
    const { event, prefs } = attach(shell, params)
    assert.equal(event.prevented, true, JSON.stringify(params) + ' обязан быть отвергнут')
    assert.equal('partition' in prefs, false, 'prefs не тронуты при отказе')
  }
  assert.equal(f.windows[0].calls.setOverlayIcon.length, 1)
})

test('guest: не-shell contents не может вложить webview даже с верным partition', t => {
  const { f } = withShell(t)
  const foreignHost = contentsStub('window', 'https://evil.example/')
  f.emitApp('web-contents-created', {}, foreignHost)
  const { event, prefs } = attach(foreignHost, { partition: 'persist:mm', src: 'https://mattermost.example.com/' })
  assert.equal(event.prevented, true)
  assert.equal('partition' in prefs, false)
})

test('guest: shell не может уйти с index.html, но остаётся на нём', t => {
  const { f, shell } = withShell(t)
  const away = eventStub()
  shell.emit('will-navigate', away, 'https://evil.example/', false, true)
  assert.equal(away.prevented, true)

  const home = eventStub()
  shell.emit('will-navigate', home, f.shellUrl + '#combined', false, true)
  assert.equal(home.prevented, true, 'любой другой URL документа запрещён')

  const same = eventStub()
  shell.emit('will-navigate', same, f.shellUrl, false, true)
  assert.equal(same.prevented, false, 'точный index.html разрешён')
})

test('guest: навигация разрешена только в свой сервис и на известные auth-хосты', t => {
  const { f, shell } = withShell(t)
  const guest = mmGuest(f, shell)

  for (const allowed of ['https://mattermost.example.com/team/channels/other', 'https://passport.yandex.ru/auth', 'https://login.microsoftonline.com/common/oauth2']) {
    const event = eventStub()
    guest.emit('will-navigate', event, allowed, false, true)
    assert.equal(event.prevented, false, allowed + ' должен оставаться внутри webview')
  }

  const blocked = eventStub()
  guest.emit('will-navigate', blocked, 'https://jira.example.com/issue/1', false, true)
  assert.equal(blocked.prevented, true)
  assert.deepEqual(f.shellCalls, [['external', 'https://jira.example.com/issue/1']])

  const nonHttp = eventStub()
  guest.emit('will-navigate', nonHttp, 'file:///C:/secret.txt', false, true)
  assert.equal(nonHttp.prevented, true)
  assert.equal(f.shellCalls.length, 1, 'file: не открывается в браузере')

  const subframe = eventStub()
  guest.emit('will-navigate', subframe, 'https://evil.example/frame', false, false)
  assert.equal(subframe.prevented, false, 'подфреймы не проходят через политику главного фрейма')
})

test('guest: неизвестный https-redirect блокируется, диалог отказа не загружает URL', async t => {
  const { f, shell } = withShell(t)
  const guest = mmGuest(f, shell)
  const before = guest.url
  const event = eventStub()
  guest.emit('will-redirect', event, 'https://sso.example.com/login', false, true)
  assert.equal(event.prevented, true)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(f.dialogs.some(entry => entry[0] === 'message'), 'пользователю задан вопрос о переходе')
  assert.equal(guest.url, before, 'без согласия навигации нет')
})

test('guest: явное согласие на redirect загружает только этот origin', async t => {
  const { f, shell } = withShell(t)
  f.electron.dialog.showMessageBox = async () => ({ response: 0 })
  const guest = mmGuest(f, shell)
  const event = eventStub()
  guest.emit('will-redirect', event, 'https://sso.example.com/login', false, true)
  assert.equal(event.prevented, true)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(guest.url, 'https://sso.example.com/login', 'согласованный origin открыт в том же webview')

  // Второй неизвестный origin в том же guest не получает согласие автоматически.
  const second = eventStub()
  guest.emit('will-redirect', second, 'https://other.example.com/login', false, true)
  assert.equal(second.prevented, true)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(guest.url, 'https://sso.example.com/login')
})

test('guest↔service: привязка только по точной идентичности session.fromPartition', t => {
  const { f, shell } = withShell(t)
  f.electron.app.getAppMetrics = () => [{ pid: 4242, memory: { privateBytes: 3 * 1024 } }]
  const guest = contentsStub('webview', 'https://mattermost.example.com/team/channels/general')
  guest.getOSProcessId = () => 4242
  guest.session = f.fromPartition('persist:mm')
  f.electron.webContents.getAllWebContents = () => [guest]
  shell.emit('did-attach-webview', {}, guest)
  // P2-10: без регистрации роли экземпляр честно помечен unknown, а не выдан
  // за «сервис целиком».
  assert.deepEqual(plain(f.invoke('service-memory:metrics')), {
    instances: [{ id: 'mm', role: 'unknown', instance: '', memoryMiB: 3 }],
    totalMiB: 3
  })
})

test('guest↔service: чужая и неоднозначная сессия не даёт привязки', t => {
  const ambiguous = loadMain(t, {
    config: {
      services: [
        { id: 'a', name: 'A', url: 'https://a.test/', partition: 'persist:shared' },
        { id: 'b', name: 'B', url: 'https://b.test/', partition: 'persist:shared' }
      ],
      pinned: []
    }
  })
  ambiguous.runReady()
  ambiguous.electron.app.getAppMetrics = () => [{ pid: 777, memory: { privateBytes: 1024 } }]
  const shared = contentsStub('webview', 'https://a.test/')
  shared.getOSProcessId = () => 777
  shared.session = ambiguous.fromPartition('persist:shared')
  ambiguous.electron.webContents.getAllWebContents = () => [shared]
  ambiguous.windows[0].webContents.emit('did-attach-webview', {}, shared)
  assert.deepEqual(plain(ambiguous.invoke('service-memory:metrics')), { instances: [], totalMiB: 1 }, 'total считается, привязки нет')

  const unknown = loadMain(t, { config })
  unknown.runReady()
  const guest = contentsStub('webview', 'https://mattermost.example.com/')
  guest.getOSProcessId = () => 4242
  guest.session = { fake: true }
  unknown.windows[0].webContents.emit('did-attach-webview', {}, guest)
  assert.deepEqual(plain(unknown.invoke('service-memory:metrics')), { instances: [], totalMiB: 0 })
})

const flushAsync = async (rounds = 12) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

const tgProxyConfig = proxy => ({
  services: [
    { id: 'tg', name: 'Telegram', url: 'https://web.telegram.org/k/', partition: 'persist:tg', proxy }
  ],
  pinned: []
})

function attachTgGuest(f, shell) {
  const guest = contentsStub('webview', 'https://web.telegram.org/k/')
  guest.session = f.fromPartition('persist:tg')
  f.emitApp('web-contents-created', {}, guest)
  shell.emit('did-attach-webview', {}, guest)
  return guest
}

function serviceNotices(shell) {
  return (shell.sent || []).filter(args => args[0] === 'service:notice').map(args => args[1])
}

test('guest: did-fail-load главного фрейма даёт уведомление, did-finish-load снимает', async t => {
  const f = loadMain(t, { config: tgProxyConfig('') })
  f.runReady()
  const shell = f.windows[0].webContents
  const guest = attachTgGuest(f, shell)
  const url = 'https://web.telegram.org/k/'

  guest.emit('did-fail-load', {}, -3, 'ERR_ABORTED', url, true)
  guest.emit('did-fail-load', {}, -111, 'ERR_PROXY_CONNECTION_FAILED', url, false)
  assert.equal(serviceNotices(shell).length, 0, 'отмена навигации и подфрейм не дают баннер')

  guest.emit('did-fail-load', {}, -111, 'ERR_PROXY_CONNECTION_FAILED', url, true)
  const failure = serviceNotices(shell).at(-1)
  assert.equal(failure.type, 'load-error')
  assert.equal(failure.serviceId, 'tg')
  assert.equal(failure.serviceName, 'Telegram')
  assert.equal(failure.errorCode, -111)
  assert.equal(failure.errorDescription, 'ERR_PROXY_CONNECTION_FAILED')
  assert.equal(failure.webContentsId, 900)
  assert.ok(f.invoke('service:notices').some(n => n.type === 'load-error' && n.serviceId === 'tg'))

  guest.emit('did-finish-load')
  const cleared = serviceNotices(shell).at(-1)
  assert.equal(cleared.type, 'load-ok')
  assert.equal(cleared.serviceId, 'tg')
  assert.equal(f.invoke('service:notices').some(n => n.type === 'load-error'), false, 'снимок очищен')
})

test('proxy: мёртвый прокси не применяется — mode:system и состояние proxyFallback', async t => {
  const f = loadMain(t, {
    config: tgProxyConfig('socks5://127.0.0.1:1081'),
    proxyProbe: async () => false
  })
  f.runReady()
  await flushAsync()
  const ses = f.sessions.get('persist:tg')
  assert.deepEqual(plain(ses.proxyCalls), [{ mode: 'system' }], 'мёртвый proxyRules не передан в Chromium')
  const notice = f.invoke('service:notices').find(n => n.type === 'proxy-fallback')
  assert.ok(notice, 'есть уведомление о fallback')
  assert.equal(notice.serviceId, 'tg')
  assert.equal(notice.serviceName, 'Telegram')
  assert.equal(notice.proxy, 'socks5://127.0.0.1:1081')
  assert.equal(notice.reason, 'unreachable')
})

test('proxy: живой прокси применяется как раньше', async t => {
  const f = loadMain(t, {
    config: tgProxyConfig('socks5://127.0.0.1:1082'),
    proxyProbe: async () => true
  })
  f.runReady()
  await flushAsync()
  assert.deepEqual(plain(f.sessions.get('persist:tg').proxyCalls), [{ proxyRules: 'socks5://127.0.0.1:1082' }])
  assert.equal(f.invoke('service:notices').some(n => n.type === 'proxy-fallback'), false)
})

test('A-07/A-08: setProxy-сбой не даёт proxy-ok, userinfo не утекает в уведомление', async t => {
  let reachable = false
  let failProxy = false
  const f = loadMain(t, {
    config: tgProxyConfig('http://user:pass@127.0.0.1:18888'),
    proxyProbe: async () => reachable
  })
  const ses = f.fromPartition('persist:tg')
  const calls = []
  ses.setProxy = async proxyConfig => {
    calls.push(proxyConfig)
    if (failProxy && proxyConfig.proxyRules) throw new Error('setProxy denied')
  }
  f.runReady()
  await flushAsync()
  const shell = f.windows[0].webContents
  assert.equal(f.invoke('service:notices').some(n => n.type === 'proxy-fallback'), true, 'мёртвый прокси даёт fallback')

  reachable = true
  failProxy = true
  const next = plain(f.config())
  next.services[0].proxy = 'http://user:pass@127.0.0.1:18889'
  assert.equal(await f.invoke('config:save', next), true)
  await flushAsync()
  assert.deepEqual(plain(calls.at(-2)), { proxyRules: 'http://user:pass@127.0.0.1:18889' }, 'Chromium получает исходные proxyRules')
  assert.deepEqual(plain(calls.at(-1)), { mode: 'system' }, 'после ошибки применения пробуем прямое')
  const notices = serviceNotices(shell)
  assert.equal(notices.some(n => n.type === 'proxy-ok'), false, 'ошибка setProxy не сообщается как успех')
  const fallback = f.invoke('service:notices').find(n => n.type === 'proxy-fallback')
  assert.ok(fallback, 'есть честное уведомление о fallback')
  assert.equal(fallback.reason, 'proxy-apply-failed')
  assert.equal(fallback.proxy, 'http://127.0.0.1:18889')
  assert.equal(JSON.stringify(notices).includes('user:pass'), false, 'userinfo не уходит в renderer')
})

test('A-07: ошибка setProxy({mode:system}) не очищает состояние и не шлёт proxy-ok', async t => {
  const f = loadMain(t, { config: tgProxyConfig('') })
  const ses = f.fromPartition('persist:tg')
  ses.setProxy = async () => { throw new Error('setProxy unavailable') }
  f.runReady()
  await flushAsync()
  const shell = f.windows[0].webContents
  const fallback = f.invoke('service:notices').find(n => n.type === 'proxy-fallback')
  assert.ok(fallback)
  assert.equal(fallback.reason, 'proxy-apply-failed')
  assert.equal(serviceNotices(shell).some(n => n.type === 'proxy-ok'), false)
})

test('proxy: «Повторить» перепроверяет прокси и перезагружает именно эту вьюху', async t => {
  let reachable = false
  const f = loadMain(t, {
    config: tgProxyConfig('socks5://127.0.0.1:1081'),
    proxyProbe: async () => reachable
  })
  f.runReady()
  await flushAsync()
  const shell = f.windows[0].webContents
  const guest = attachTgGuest(f, shell)
  f.electron.webContents.getAllWebContents = () => [guest]
  guest.url = 'chrome-error://chromewebdata/'

  reachable = true
  const result = await f.invoke('service:retry-load', { serviceId: 'tg', webContentsId: 900 })
  assert.equal(result.ok, true)
  assert.deepEqual(plain(f.sessions.get('persist:tg').proxyCalls.at(-1)), { proxyRules: 'socks5://127.0.0.1:1081' })
  assert.equal(guest.url, 'https://web.telegram.org/k/', 'вьюха перезагружена после применения прокси')

  reachable = false
  const fallback = await f.invoke('service:retry-load', { serviceId: 'tg', webContentsId: 900 })
  assert.equal(fallback.ok, true)
  assert.deepEqual(plain(f.sessions.get('persist:tg').proxyCalls.at(-1)), { mode: 'system' })
  assert.equal(fallback.proxy.proxyFallback, true)
})

test('proxy: «Повторить» повторяет адрес неудавшейся навигации, а не chrome-error', async t => {
  const f = loadMain(t, {
    config: tgProxyConfig('socks5://127.0.0.1:1081'),
    proxyProbe: async () => false
  })
  f.runReady()
  await flushAsync()
  const shell = f.windows[0].webContents
  const guest = attachTgGuest(f, shell)
  f.electron.webContents.getAllWebContents = () => [guest]
  const deepUrl = 'https://web.telegram.org/k/#@deep'
  guest.emit('did-fail-load', {}, -111, 'ERR_PROXY_CONNECTION_FAILED', deepUrl, true)
  guest.url = 'chrome-error://chromewebdata/'

  const result = await f.invoke('service:retry-load', { serviceId: 'tg', webContentsId: 900 })
  assert.equal(result.ok, true)
  assert.equal(result.proxy.proxyFallback, true)
  assert.equal(guest.url, deepUrl, 'повторяется исходный https-адрес, а не страница ошибки')
})

test('guest: сбой загрузки keyed by webContents — успешная pin-вьюха не снимает ошибку сервисной вкладки', async t => {
  const f = loadMain(t, { config: tgProxyConfig('') })
  f.runReady()
  const shell = f.windows[0].webContents
  const serviceTab = attachTgGuest(f, shell)
  serviceTab.id = 901
  const pin = attachTgGuest(f, shell)
  pin.id = 902
  const url = 'https://web.telegram.org/k/'

  serviceTab.emit('did-fail-load', {}, -111, 'ERR_PROXY_CONNECTION_FAILED', url, true)
  pin.emit('did-finish-load')
  const notices = f.invoke('service:notices').filter(n => n.type === 'load-error')
  assert.equal(notices.length, 1)
  assert.equal(notices[0].webContentsId, 901, 'осталась ошибка сервисной вкладки')
  assert.equal(serviceNotices(shell).some(n => n.type === 'load-ok'), false, 'чужой load-ok не отправлен')

  serviceTab.emit('did-finish-load')
  assert.equal(f.invoke('service:notices').some(n => n.type === 'load-error'), false)
  assert.equal(serviceNotices(shell).at(-1).type, 'load-ok')
})

test('A-15: query/hash сбоя остаются в main, renderer получает только origin', async t => {
  const f = loadMain(t, { config: tgProxyConfig('') })
  f.runReady()
  const shell = f.windows[0].webContents
  const guest = attachTgGuest(f, shell)
  f.electron.webContents.getAllWebContents = () => [guest]
  const full = 'https://web.telegram.org/k/?code=SECRET_QUERY#@private_chat'
  guest.emit('did-fail-load', {}, -111, 'ERR_PROXY_CONNECTION_FAILED', full, true)
  const notice = serviceNotices(shell).at(-1)
  assert.equal(notice.type, 'load-error')
  assert.equal(notice.url, 'https://web.telegram.org')
  assert.equal(JSON.stringify(notice).includes('SECRET_QUERY'), false)
  assert.equal(JSON.stringify(notice).includes('private_chat'), false)
  const snapshot = f.invoke('service:notices').find(n => n.type === 'load-error')
  assert.equal(snapshot.url, 'https://web.telegram.org')
  assert.equal(JSON.stringify(snapshot).includes('SECRET_QUERY'), false)

  guest.url = 'chrome-error://chromewebdata/'
  const result = await f.invoke('service:retry-load', { serviceId: 'tg', webContentsId: 900 })
  assert.equal(result.ok, true)
  assert.equal(guest.url, full, 'полный URL используется только внутри main для retry')
})

test('guest: retry использует сбой той же вьюхи, а notices агрегируются по сервису', async t => {
  const f = loadMain(t, { config: tgProxyConfig('') })
  f.runReady()
  const shell = f.windows[0].webContents
  const first = attachTgGuest(f, shell)
  first.id = 901
  const second = attachTgGuest(f, shell)
  second.id = 902
  f.electron.webContents.getAllWebContents = () => [first, second]
  const firstUrl = 'https://web.telegram.org/k/#@first'
  const secondUrl = 'https://web.telegram.org/k/#@second'
  first.emit('did-fail-load', {}, -111, 'ERR_PROXY_CONNECTION_FAILED', firstUrl, true)
  second.emit('did-fail-load', {}, -111, 'ERR_PROXY_CONNECTION_FAILED', secondUrl, true)
  first.url = 'chrome-error://chromewebdata/'
  second.url = 'chrome-error://chromewebdata/'

  const aggregate = f.invoke('service:notices').filter(n => n.type === 'load-error')
  assert.equal(aggregate.length, 1, 'одно уведомление на сервис')
  assert.equal(aggregate[0].webContentsId, 902, 'выбрана последняя ошибка')

  const result = await f.invoke('service:retry-load', { serviceId: 'tg', webContentsId: 902 })
  assert.equal(result.ok, true)
  assert.equal(second.url, secondUrl, 'повторяется адрес своей вьюхи')
  assert.equal(first.url, 'chrome-error://chromewebdata/', 'чужая вьюха не навигируется')
})
