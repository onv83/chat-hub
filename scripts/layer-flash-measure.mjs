// Оконный замер «мигания слоёв» ChatHub: настоящий Electron, изолированный
// профиль, локальные HTTPS-страницы-фикстуры. Снимает окно через GDI
// (CopyFromScreen) в цикле и считает кадры с цветами сервисных списков и с
// чёрным кадром. Проверяет два события: открытие пина из «Избранного» и
// правый клик внутри гостя.
//
// Запуск:
//   node scripts/layer-flash-measure.mjs --app=<каталог приложения> --label=before
//   node scripts/layer-flash-measure.mjs --app=. --label=after
// Требует Windows, PowerShell и node_modules/electron в корне репозитория.
import { spawn, execFileSync } from 'node:child_process'
import { createServer } from 'node:https'
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback = '') => {
  const found = process.argv.find(item => item.startsWith('--' + name + '='))
  return found ? found.slice(name.length + 3) : fallback
}
const appDir = path.resolve(root, arg('app', '.'))
const label = arg('label', 'run')
const outDir = path.resolve(root, arg('out', path.join('.layer-flash', label)))
const durationMs = Number(arg('duration', '16000'))
const control = arg('control', '') === '1'
// Настоящий клик мышью по гостю: синтетика CDP не воспроизводит исчезновение
// native-поверхности <webview>. В этом режиме открывается только TG-пин.
const osClick = arg('os-click', '') === '1'
const clickButton = arg('os-click-button', 'left') === 'right' ? 'right' : 'left'
// Диагностика гейта: открыть MM-пин и прочитать __chatHubCssState в госте
// (наблюдаемые корни, pendingHides/wildcard, реальное display панели).
const gateProbe = arg('gate-probe', '') === '1'
// Проверка гипотезы «фокус оболочки запускает тяжёлый опрос и поверхность
// гостя пропадает»: синтетический focus оболочки после открытия TG-пина.
const focusPoll = arg('focus-poll', '') === '1'
const electron = path.resolve(root, 'node_modules/electron/dist/electron.exe')
const captureScript = path.join(root, 'scripts/layer-flash-capture.ps1')
if (!existsSync(electron)) throw new Error('нет electron: ' + electron)
if (!existsSync(captureScript)) throw new Error('нет capture script: ' + captureScript)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })
const profile = path.join(outDir, 'profile')
mkdirSync(profile, { recursive: true })

/* ---------- локальный HTTPS с цветными фикстурами ---------- */
const certDir = path.join(outDir, 'cert')
mkdirSync(certDir, { recursive: true })
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
  '-keyout', path.join(certDir, 'key.pem'), '-out', path.join(certDir, 'cert.pem'),
  '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })

function page(color, title, note) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:${color};color:#000;font:700 44px sans-serif;overflow:hidden}
#mark{position:fixed;left:24px;top:24px;font:700 44px sans-serif;z-index:5}
#note{position:fixed;left:24px;top:90px;font:20px sans-serif;z-index:5}
#layer{position:fixed;inset:0;transform:translateZ(0);will-change:transform;background:linear-gradient(120deg,rgba(255,255,255,.10),rgba(0,0,0,.10))}
#rows{position:fixed;left:0;top:150px;right:0;bottom:0;overflow:auto;font:18px sans-serif;z-index:4}
#rows div{height:52px;border-bottom:1px solid rgba(0,0,0,.25);padding:12px}
canvas{position:fixed;right:16px;top:16px;width:220px;height:140px;z-index:6}
</style></head><body><div id="layer"></div><div id="mark">${title}</div><div id="note">${note}</div>
<div id="rows">${Array.from({ length: 120 }, (_, index) => '<div>row ' + index + ' — ' + title + '</div>').join('')}</div>
<canvas id="anim" width="220" height="140"></canvas>
<script>
document.addEventListener('contextmenu', function(event){
  event.preventDefault();
  var menu = document.createElement('div');
  menu.textContent = 'CONTEXT MENU';
  menu.style.cssText = 'position:fixed;left:80px;top:80px;width:420px;height:520px;background:#ffffff;color:#000;border:6px solid #000;z-index:99999;font:28px sans-serif;padding:16px';
  document.body.appendChild(menu);
  setTimeout(function(){ menu.remove(); }, 1800);
});
var canvas = document.getElementById('anim'), ctx = canvas.getContext('2d'), t = 0;
(function tick(){
  t += 0.08;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 220, 140);
  ctx.fillStyle = '#ff8800'; ctx.beginPath(); ctx.arc(110 + Math.sin(t) * 60, 70, 34, 0, Math.PI * 2); ctx.fill();
  requestAnimationFrame(tick);
})();
</script></body></html>`
}

const pages = {
  '/mm/': () => page('#ff00ff', 'MM LIST', 'Mattermost service tab fixture'),
  '/tg/': () => page('#00ff00', 'TG LIST', 'Telegram service tab fixture'),
  '/max/': () => page('#ff8800', 'MAX LIST', 'MAX service tab fixture'),
  '/ydx/': () => page('#00ffff', 'YDX LIST', 'Telemost service tab fixture'),
  '/mm/chat': () => chatPage('mm'),
  '/tg/chat': () => chatPage('tg'),
  '/max/chat': () => chatPage('max'),
  '/ydx/chat': () => chatPage('ydx')
}

// Пин-фикстура с НАСТОЯЩЕЙ панелью мессенджера: magenta-панель обязана быть
// скрыта columnCss. У MM панель вставляется позже dom-ready — ровно та гонка,
// в которой старый движок сужал наблюдатель до .app-bar и пропускал панель до
// 3-секундного тика. Исправленный движок держит корень документа, пока
// скрывающее правило не нашло свою цель.
function chatPage(kind) {
  const panels = {
    mm: '<div class="app-bar" style="display:none"></div>',
    tg: '<div class="sidebar qa-panel">TG CHAT LIST</div><div class="right-column"></div>',
    max: '<div class="app"><aside class="navigation qa-panel">MAX NAV</aside><main class="qa-chat">MAX CHAT</main></div>',
    ydx: '<div class="GlobalBarRoot_qa qa-panel">YDX RAIL</div><div class="qa-chat">YDX CHAT</div>'
  }
  const late = kind === 'mm'
    ? `<script>setTimeout(function(){
        var p = document.createElement('div');
        p.id = 'SidebarContainer';
        p.className = 'qa-panel';
        p.textContent = 'MM CHAT LIST (LATE)';
        document.body.appendChild(p);
      }, 1500);</script>`
    : ''
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#0022cc;color:#fff;font:700 40px sans-serif;overflow:hidden}
.qa-chat{position:fixed;left:0;top:0;right:0;bottom:0;background:#0022cc;z-index:1;padding:24px}
.qa-panel{position:fixed;left:0;top:0;bottom:0;width:300px;background:#ff00ff;color:#000;z-index:4;padding:20px;font:700 26px sans-serif}
#column-center.qa-chat{left:0;right:0}
</style></head><body>${panels[kind] || ''}${kind === 'tg' || kind === 'mm' ? '<div id="column-center" class="qa-chat">' + kind.toUpperCase() + ' CHAT</div>' : ''}
<script>document.addEventListener('contextmenu', function(event){
  event.preventDefault();
  var menu = document.createElement('div');
  menu.textContent = 'CONTEXT MENU';
  menu.style.cssText = 'position:fixed;left:80px;top:80px;width:420px;height:520px;background:#fff;color:#000;border:6px solid #000;z-index:99999;font:28px sans-serif;padding:16px';
  document.body.appendChild(menu);
  setTimeout(function(){ menu.remove(); }, 1800);
});</script>
${late}</body></html>`
}
const server = createServer({
  key: readFileSync(path.join(certDir, 'key.pem')),
  cert: readFileSync(path.join(certDir, 'cert.pem'))
}, (request, response) => {
  const render = pages[String(request.url || '').split('?')[0]]
  if (!render) { response.writeHead(404); response.end('not found'); return }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  response.end(render())
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'https://127.0.0.1:' + server.address().port

/* ---------- профиль и конфиг ---------- */
const windowState = { x: 80, y: 60, width: 1280, height: 820 }
const config = {
  cssDefaultsVersion: 6,
  theme: 'dark',
  windowState,
  services: [
    { id: 'mm', name: 'Mattermost', url: origin + '/mm/', partition: 'persist:layer-mm', proxy: '' },
    { id: 'tg', name: 'Telegram', url: origin + '/tg/', partition: 'persist:layer-tg', proxy: '' },
    { id: 'max', name: 'MAX', url: origin + '/max/', partition: 'persist:layer-max', proxy: '' },
    { id: 'ydx', name: 'Телемост', url: origin + '/ydx/', partition: 'persist:layer-ydx', proxy: '' }
  ],
  pinned: [
    { id: 'p-mm', serviceId: 'mm', title: 'MM QA', url: origin + '/mm/chat' },
    { id: 'p-tg', serviceId: 'tg', title: 'TG QA', url: origin + '/tg/chat' },
    { id: 'p-max', serviceId: 'max', title: 'MAX QA', url: origin + '/max/chat' },
    { id: 'p-ydx', serviceId: 'ydx', title: 'YDX QA', url: origin + '/ydx/chat' }
  ],
  columnCss: {
    // Реальные правила по умолчанию (main.js DEFAULT_CONFIG): фикстуры содержат
    // настоящие панели MM/TG/MAX/YDX, поэтому проверяется именно их скрытие.
    mm: '#SidebarContainer,#sidebar-left,.sidebar--left,.team-sidebar{display:none!important}#global-header{display:none!important}.channel-header{display:none!important}.app-bar{display:none!important}',
    tg: '.sidebar,.right-column{display:none!important} #column-center{margin:0!important;left:0!important;right:0!important;width:auto!important;max-width:none!important;transform:none!important}',
    max: '.app>aside{display:none!important}.app{margin:0!important;width:100%!important;max-width:none!important;min-width:0!important;box-sizing:border-box!important}',
    ydx: '.yamb-root__layout>.ui-layout_direction_column,.yamb-sidebar,[class^="GlobalBarRoot"]{display:none!important}'
  },
  zoom: {},
  pinnedOrder: []
}
writeFileSync(path.join(profile, 'config.json'), JSON.stringify(config, null, 2))

/* ---------- запуск Electron ---------- */
const cdpPort = 64000 + Math.floor(Math.random() * 900)
const child = spawn(electron, [
  '--remote-debugging-port=' + cdpPort,
  '--ignore-certificate-errors',
  '--no-first-run',
  appDir
], {
  cwd: appDir,
  env: { ...process.env, CHATHUB_DEV_DATA: profile, ELECTRON_ENABLE_LOGGING: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: false
})
let appLog = ''
child.stdout.on('data', chunk => { appLog += chunk })
child.stderr.on('data', chunk => { appLog += chunk })

const listTargets = async () => {
  try { return await (await fetch('http://127.0.0.1:' + cdpPort + '/json/list')).json() } catch { return [] }
}
let targets = []
for (let i = 0; i < 400; i++) {
  targets = await listTargets()
  if (targets.some(item => item.type === 'page' && /ChatHub/i.test(item.title || ''))) break
  await sleep(100)
}
const shellTarget = targets.find(item => item.type === 'page' && /ChatHub/i.test(item.title || ''))
if (!shellTarget) {
  try { child.kill() } catch {}
  throw new Error('оболочка не поднялась; лог: ' + appLog.slice(-2000))
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let seq = 0
  const pending = new Map()
  const waiters = []
  ws.onmessage = message => {
    const data = JSON.parse(message.data)
    if (data.id && pending.has(data.id)) {
      const job = pending.get(data.id)
      pending.delete(data.id)
      if (data.error) job.reject(new Error(data.error.message))
      else job.resolve(data.result)
      return
    }
    for (const waiter of [...waiters]) {
      if (waiter.method === data.method) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(data.params) }
    }
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => {
      if (!pending.has(id)) return
      pending.delete(id)
      reject(new Error('CDP timeout: ' + method))
    }, 15000)
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'evaluate failed')
    return result.result ? result.result.value : undefined
  }
  return {
    ws, send, evaluate,
    async open() { await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject }) },
    close() { try { ws.close() } catch {} }
  }
}

const shell = connect(shellTarget.webSocketDebuggerUrl)
await shell.open()
await shell.send('Runtime.enable')
// Журнал class-мутаций shell: до/после различаются костылями слоёв 0.6.1
// (body.combined-tab, #chat-gate-shield) на каждой активации пина. Сам замер
// окна это не заменяет, но показывает причину перестройки слоёв.
await shell.evaluate(`(function(){
  window.__layerLog = [];
  window.__focusLog = [];
  var t0 = performance.now();
  var target = function(node){
    if (!node || !node.dataset) return String(node && node.tagName || '?');
    return node.dataset.tab || node.id || String(node.tagName || '?');
  };
  var logEvent = function(kind, node){ window.__focusLog.push({ at: Math.round(performance.now() - t0), kind: kind, target: target(node) }); };
  window.addEventListener('focus', function(){ logEvent('window-focus') }, true);
  window.addEventListener('blur', function(){ logEvent('window-blur') }, true);
  document.addEventListener('visibilitychange', function(){ logEvent('visibility:' + document.visibilityState) }, true);
  new MutationObserver(function(list){
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (m.type === 'attributes' && m.attributeName === 'class') {
        window.__layerLog.push({ at: Math.round(performance.now() - t0), target: target(m.target), cls: String(m.target.className || ''), old: String(m.oldValue || ''), kind: 'class' });
      }
    }
  }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['class'], attributeOldValue: true });
  new MutationObserver(function(list){
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (m.type === 'attributes' && m.attributeName === 'style') {
        window.__layerLog.push({ at: Math.round(performance.now() - t0), target: target(m.target), cls: String(m.target.getAttribute('style') || ''), old: String(m.oldValue || ''), kind: 'style' });
      }
    }
  }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['style'], attributeOldValue: true });
  var watchViews = function(){
    document.querySelectorAll('webview.chat-webview').forEach(function(v){
      if (v.__layerWatched) return; v.__layerWatched = true;
      ['focus','blur'].forEach(function(name){ v.addEventListener(name, function(){ logEvent('webview-' + name + ':' + (v.dataset.pin || v.id || '?') ) }) });
    });
  };
  watchViews(); setInterval(watchViews, 500);
  document.addEventListener('focusin', function(e){ logEvent('focusin', e.target) }, true);
  document.addEventListener('focusout', function(e){ logEvent('focusout', e.target) }, true);
})()`)

const waitExpression = async (expression, timeoutMs, note) => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try { if (await shell.evaluate(expression)) return true } catch {}
    await sleep(150)
  }
  throw new Error('не дождались: ' + note)
}
await waitExpression('document.querySelectorAll(".chat-row").length >= 4', 20000, 'строк избранного')
// Дать окну отрисоваться до старта захвата.
await sleep(600)

/* ---------- оконный захват ---------- */
// print — PrintWindow(PW_RENDERFULLCONTENT): содержимое конкретного окна даже
// под другим приложением; screen — CopyFromScreen (реальный экран, ловит
// native-слои). Оба режима считают одни и те же цвета.
const captureMode = arg('capture', 'print')
// Область чата (правая панель ниже заголовка) в координатах кадра. Ширина
// окна из windowState минус рамка; захват сам обрежет по фактическому кадру.
const region = [
  Math.round(windowState.width * 0.34),
  Math.round(windowState.height * 0.20),
  Math.round(windowState.width * 0.62),
  Math.round(windowState.height * 0.74)
].join(',')
const readyFile = path.join(outDir, 'capture.ready')
const capture = spawn('powershell.exe', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', captureScript,
  '-ProcessId', String(child.pid), '-Out', outDir, '-DurationMs', String(durationMs), '-SaveEvery', '10',
  '-Mode', captureMode, '-ReadyFile', readyFile, '-Region', region
], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
let captureLog = ''
capture.stdout.on('data', chunk => { captureLog += chunk })
capture.stderr.on('data', chunk => { captureLog += chunk })

// Ждём готовности PowerShell (Add-Type компилируется ~2 с), иначе клики
// пройдут до первого кадра и вспышка активации останется вне замера.
for (let i = 0; i < 300 && !existsSync(readyFile); i++) await sleep(50)
if (!existsSync(readyFile)) throw new Error('захват не стартовал: ' + captureLog.slice(-500))
// Момент готовности захвата — точка отсчёта для «клик на такой-то мс».
const captureStartedWall = Date.now()
await sleep(350)
let osClickLog = null
const clickRow = async pinId => {
  const result = await shell.evaluate('(function(){var row=document.querySelector(".chat-row[data-pin=\\"' + pinId + '\\"]");if(!row)return "no-row";row.click();return "clicked"})()')
  if (result !== 'clicked') throw new Error('не нашли строку ' + pinId + ': ' + result)
}
const waitGuest = async suffix => {
  const started = Date.now()
  while (Date.now() - started < 15000) {
    const list = await listTargets()
    const guest = list.find(item => item.type === 'webview' && String(item.url || '').includes(suffix))
    if (guest) return guest
    await sleep(120)
  }
  return null
}
const clickTab = async id => {
  const result = await shell.evaluate('(function(){var tab=document.querySelector("#tabs .tab[data-tab=\\"' + id + '\\"]");if(!tab)return "no-tab";tab.click();return "clicked"})()')
  if (result !== 'clicked') throw new Error('не нашли вкладку ' + id + ': ' + result)
}
if (control) {
  // Контроль детектора: настоящая сервисная вкладка обязана дать цвет списка.
  await clickTab('svc:mm')
  await sleep(2200)
  await clickTab('svc:tg')
  await sleep(2200)
} else if (gateProbe) {
  await clickRow('p-mm')
  const guest = await waitGuest('/mm/chat')
  await sleep(2600)
  if (guest) {
    const g = connect(guest.webSocketDebuggerUrl)
    await g.open()
    await g.send('Runtime.enable')
    const state = await g.evaluate(`JSON.stringify((function(){
      var b = window.__chatHubCssState;
      var p = document.getElementById('SidebarContainer');
      return {
        rules: b && b.rules ? b.rules.length : 0,
        roots: b && b.roots ? b.roots.map(function(e){ return String(e.tagName) + '#' + String(e.id || '') + '.' + String(e.className || '') }) : [],
        last: b && b.lastApply ? b.lastApply : null,
        timer: !!window.__chatHubCssTimer,
        panel: p ? { display: getComputedStyle(p).display, rects: p.getClientRects().length } : null
      };
    })())`)
    console.log('GUEST_STATE ' + state)
    g.close()
  }
} else if (focusPoll) {
  await clickRow('p-tg')
  await waitGuest('/tg/chat')
  await sleep(1600)
  // focus оболочки — тот же путь, что и возврат фокуса после клика в гостя.
  await shell.evaluate('window.dispatchEvent(new Event("focus"))')
  await sleep(2400)
  await shell.evaluate('window.dispatchEvent(new Event("blur"))')
  await sleep(1200)
} else if (osClick) {
  // TG-пин, затем НАСТОЯЩИЙ клик мышью в область чата. Замер ловит «плоский
  // кадр»: native-поверхность webview исчезает, остаётся фон оболочки.
  const captureStartedAt = captureStartedWall
  await clickRow('p-tg')
  await waitGuest('/tg/chat')
  await sleep(2400)
  const clickScript = path.join(root, 'scripts/layer-flash-click.ps1')
  const clickResult = execFileSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', clickScript,
    '-ProcessId', String(child.pid), '-XFraction', '0.65', '-YFraction', '0.55', '-Button', clickButton
  ], { encoding: 'utf8' }).trim()
  const osClickAt = Date.now() - captureStartedAt
  const activeAfter = await shell.evaluate('document.activeElement ? String(document.activeElement.tagName) : ""')
  await sleep(2200)
  const second = execFileSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', clickScript,
    '-ProcessId', String(child.pid), '-XFraction', '0.72', '-YFraction', '0.42', '-Button', clickButton
  ], { encoding: 'utf8' }).trim()
  const osClickAt2 = Date.now() - captureStartedAt
  await sleep(1800)
  osClickLog = { at: [osClickAt, osClickAt2], result: [clickResult, second], activeElement: activeAfter }
} else {
  await clickRow('p-mm')
  await waitGuest('/mm/chat')
  await sleep(2200)
  await clickRow('p-tg')
  await waitGuest('/tg/chat')
  await sleep(2200)
  await clickRow('p-max')
  await waitGuest('/max/chat')
  await sleep(1600)
  await clickRow('p-ydx')
  await waitGuest('/ydx/chat')
  await sleep(1600)
  await clickRow('p-tg')
  await sleep(1600)
  const guestTarget = (await listTargets()).find(item => item.type === 'webview' && String(item.url || '').includes('/tg/chat'))
  if (guestTarget) {
    const guest = connect(guestTarget.webSocketDebuggerUrl)
    await guest.open()
    await guest.send('Runtime.enable')
    await guest.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 500, y: 360, button: 'right', clickCount: 1 })
    await guest.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 500, y: 360, button: 'right', clickCount: 1 })
    await sleep(2200)
    guest.close()
  }
}
await new Promise(resolve => {
  if (capture.exitCode !== null) return resolve()
  capture.on('exit', resolve)
})
const captureExit = capture.exitCode
let classLog = []
let focusLog = []
try { classLog = JSON.parse(await shell.evaluate('JSON.stringify(window.__layerLog || [])')) || [] } catch {}
try { focusLog = JSON.parse(await shell.evaluate('JSON.stringify(window.__focusLog || [])')) || [] } catch {}
try { shell.close() } catch {}
try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
server.close()
await sleep(500)

/* ---------- разбор кадров ---------- */
// Полный журнал событий слоёв: классы, inline-стили, focus/blur оболочки и
// webview. Нужен, чтобы отличить «поверхность исчезла» от «класс/стиль сменился».
writeFileSync(path.join(outDir, 'layerlog.json'), JSON.stringify({ layer: classLog, focus: focusLog }, null, 2))
const csvPath = path.join(outDir, 'frames.csv')
const rows = existsSync(csvPath)
  ? readFileSync(csvPath, 'utf8').split(String.fromCharCode(10)).map(line => line.trimEnd()).filter(line => /^[0-9]/.test(line)).map(line => {
    const [frame, ms, magenta, lime, black, blue, width, height, saved, flat, regionSamples] = line.split(';')
    return { frame: +frame, ms: +ms, magenta: +magenta, lime: +lime, black: +black, blue: +blue, width: +width, height: +height, saved: +saved, flat: +flat || 0, region: +regionSamples || 0 }
  })
  : []
const sampled = rows.length ? Math.round((rows[0].width / 2) * (rows[0].height / 2)) : 0
const serviceLeak = rows.filter(row => row.magenta > 300 || row.lime > 300)
const blackFrames = rows.filter(row => row.black > Math.max(2000, sampled * 0.05))
// «Плоский кадр» — 80% области чата залито фоном оболочки: native-поверхность
// активной пин-вьюхи на этот кадр отсутствует (симптом «чёрной области»).
const flatFrames = rows.filter(row => row.region > 0 && row.flat / row.region >= 0.8)
const flatShare = row => row.region > 0 ? Math.round((row.flat / row.region) * 1000) / 1000 : 0
const summary = {
  label,
  control,
  appDir,
  config: { origin, cdpPort, profile },
  capture: { exit: captureExit, frames: rows.length, sampled, log: captureLog.trim().slice(-500) },
  classLog: (() => {
    const has = (value, name) => String(value || '').split(/\s+/).indexOf(name) >= 0
    const transitions = name => classLog.filter(item => has(item.old, name) !== has(item.cls, name))
    return {
      total: classLog.length,
      pinCssGate: transitions('pin-css-gate').length,
      combinedTab: transitions('combined-tab').length,
      cssPending: transitions('css-pending').length,
      serviceVisible: classLog.filter(item => /^svc:/.test(String(item.target)) && has(item.old, 'visible') !== has(item.cls, 'visible')).length,
      // Щит 0.6.1: любая смена hidden на #chat-gate-shield — это непрозрачный
      // слой поверх области чата. В 0.5.7 и после порта элемента нет вовсе.
      shield: (() => {
        const items = classLog.filter(item => item.target === 'chat-gate-shield' && has(item.old, 'hidden') !== has(item.cls, 'hidden'))
        return {
          transitions: items.length,
          shownMs: items.length ? items.filter(item => !has(item.cls, 'hidden')).map(item => item.at) : [],
          entries: items.slice(0, 40)
        }
      })(),
      entries: transitions('pin-css-gate').concat(transitions('combined-tab')).slice(0, 40)
    }
  })(),
  leak: {
    frames: serviceLeak.length,
    firstMs: serviceLeak.length ? serviceLeak[0].ms : null,
    lastMs: serviceLeak.length ? serviceLeak[serviceLeak.length - 1].ms : null,
    maxMagenta: rows.reduce((max, row) => Math.max(max, row.magenta), 0),
    maxLime: rows.reduce((max, row) => Math.max(max, row.lime), 0)
  },
  black: {
    frames: blackFrames.length,
    firstMs: blackFrames.length ? blackFrames[0].ms : null,
    maxBlack: rows.reduce((max, row) => Math.max(max, row.black), 0),
    threshold: Math.max(2000, Math.round(sampled * 0.05))
  },
  flat: {
    frames: flatFrames.length,
    firstMs: flatFrames.length ? flatFrames[0].ms : null,
    lastMs: flatFrames.length ? flatFrames[flatFrames.length - 1].ms : null,
    maxShare: rows.reduce((max, row) => Math.max(max, flatShare(row)), 0),
    threshold: 0.8,
    region,
    click: osClickLog
  },
  samples: rows.filter(row => row.saved).slice(0, 12).map(row => 'frame_' + String(row.frame).padStart(5, '0') + '.png'),
  appLogTail: appLog.trim().slice(-500)
}
writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
console.log(JSON.stringify(summary, null, 2))
process.exitCode = serviceLeak.length || blackFrames.length || flatFrames.length ? 2 : 0
