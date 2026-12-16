// Замер вспышки панели мессенджера в реальном Chromium (офлайн, изолированный
// профиль, без Electron и без сети). Сравнивает движок CSS из HEAD (как в
// 0.6.0) и из рабочего дерева на синтетической SPA-странице: панель
// монтируется через 250 мс после готовности документа (как React у Mattermost).
//
// Метрика — кадры: сэмплер в requestAnimationFrame (он идёт перед шагом
// отрисовки) фиксирует, видна ли панель в каждом кадре. «Кадров с панелью»
// должно быть 0, а задержка от вставки панели до её скрытия — 0 мс.
//
// Запуск: node scripts/panelflash-measure.mjs [--json]
import { spawn, execFileSync } from 'node:child_process'
import { readFileSync, existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function extract(source, name) {
  const re = new RegExp('^(?:async )?function ' + name + '\\(', 'm')
  const start = source.search(re)
  if (start < 0) throw new Error('нет функции ' + name)
  let depth = 0
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1)
  }
  throw new Error('незакрытая функция ' + name)
}

// git отдаёт файл с LF, рабочий каталог — с CRLF: сравнивать и извлекать
// движок нужно в одной форме, иначе одна и та же функция считается разной.
const normalize = text => String(text).replace(/\r\n/g, '\n')
const working = normalize(readFileSync(path.join(root, 'renderer.js'), 'utf8'))
const NEW_ENGINE = extract(working, '__chatHubApplyCss')

// «До» — ближайшая ревизия, где движок отличается от рабочего дерева: замер
// остаётся воспроизводимым и после коммита правки. Можно указать конкретный
// файл: node scripts/panelflash-measure.mjs --before-file=<путь к renderer.js>
// (например, дерево 0.5.6 из бэкапа — чтобы увидеть состояние до регрессии).
function beforeEngine() {
  const explicit = (process.argv.find(item => item.startsWith('--before-file=')) || '').slice('--before-file='.length)
  if (explicit) {
    const engine = extract(normalize(readFileSync(explicit, 'utf8')), '__chatHubApplyCss')
    if (engine === NEW_ENGINE) throw new Error('в указанном файле тот же движок')
    return { engine, revision: path.basename(path.dirname(path.dirname(explicit))) || explicit }
  }
  const revisions = execFileSync('git', ['-C', root, 'rev-list', '-n', '20', 'HEAD'], { encoding: 'utf8' }).trim().split('\n')
  for (const revision of revisions) {
    let source = ''
    try {
      source = normalize(execFileSync('git', ['-C', root, 'show', revision + ':renderer.js'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))
    } catch (error) { continue }
    let engine = ''
    try { engine = extract(source, '__chatHubApplyCss') } catch (error) { continue }
    if (engine !== NEW_ENGINE) return { engine, revision: revision.slice(0, 7) }
  }
  throw new Error('не нашёл ревизию с другим движком __chatHubApplyCss')
}
const before = beforeEngine()
const OLD_ENGINE = before.engine
const mainSource = readFileSync(path.join(root, 'main.js'), 'utf8')
const MM_CSS = new RegExp('^ {4}mm' + ": '([^']+)',\\r?$", 'm').exec(mainSource)[1]

// Синтетическая страница. staticPanel — панель в разметке (худший случай:
// она отрисована до dom-ready, и вставить правила «до неё» уже нельзя).
// Момент скрытия меряется точной подменой CSSStyleDeclaration.setProperty:
// движок ставит display:none inline-стилем, и мы видим время записи, а не
// время следующего кадра.
function fixture(staticPanel) {
  const sampler = `<script>
window.__mark = { inserted: 0, hidden: 0, frames: 0, visibleFrames: 0, firstVisible: 0, lastVisible: 0 };
(function(){
  var realSet = CSSStyleDeclaration.prototype.setProperty;
  CSSStyleDeclaration.prototype.setProperty = function(name, value, priority) {
    if (window.__mark && !window.__mark.hidden && String(name) === 'display' && String(value) === 'none') {
      window.__mark.hidden = performance.now();
    }
    return realSet.call(this, name, value, priority);
  };
})();
(function sample(){
  var bar = document.getElementById('SidebarContainer');
  if (bar) {
    var style = getComputedStyle(bar);
    var visible = style.display !== 'none' && style.visibility !== 'hidden' && bar.getBoundingClientRect().width > 0;
    window.__mark.frames++;
    if (visible) {
      window.__mark.visibleFrames++;
      if (!window.__mark.firstVisible) window.__mark.firstVisible = performance.now();
      window.__mark.lastVisible = performance.now();
    }
  }
  requestAnimationFrame(sample);
})();
</script>`
  const panel = '<div id="SidebarContainer">sidebar</div><script>window.__mark.inserted = performance.now();</script>'
  const body = staticPanel
    ? '<div id="root"><div class="loading">Загрузка …</div></div>' + panel
    : `<div id="root"><div class="loading">Загрузка …</div></div><script>
  document.addEventListener('DOMContentLoaded', function(){
    setTimeout(function(){
      var bar = document.createElement('div');
      bar.id = 'SidebarContainer';
      bar.textContent = 'sidebar';
      window.__mark.inserted = performance.now();
      document.body.appendChild(bar);
    }, 250);
  });
</script>`
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#fff}
#SidebarContainer{position:absolute;left:0;top:0;width:280px;height:100%;background:#ff00ff;color:#fff;font:16px sans-serif}
</style>${sampler}</head><body>${body}</body></html>`
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
}

function chromium() {
  const candidates = [
    process.env.CHATHUB_TEST_BROWSER,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  ]
  const found = candidates.find(item => item && existsSync(item))
  if (!found) throw new Error('нужен Chromium: задайте CHATHUB_TEST_BROWSER')
  return found
}

async function openBrowser(profile) {
  const child = spawn(chromium(), ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--disable-gpu',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' })
  const portFile = path.join(profile, 'DevToolsActivePort')
  let port = ''
  for (let i = 0; i < 200 && !port; i++) {
    if (existsSync(portFile)) {
      try { port = readFileSync(portFile, 'utf8').split('\n')[0].trim() } catch (error) { if (error?.code !== 'EBUSY') throw error }
    }
    if (!port) await sleep(50)
  }
  if (!port) { child.kill(); throw new Error('Chromium не отдал DevToolsActivePort') }
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find(item => item.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let seq = 0
  const pending = new Map()
  const events = []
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
    events.push(data)
    for (const waiter of [...waiters]) {
      if (waiter.method === data.method) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(data.params) }
    }
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const once = (method, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const waiter = { method, resolve: params => { clearTimeout(timer); resolve(params) } }
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter)
      if (index >= 0) waiters.splice(index, 1)
      reject(new Error('нет события ' + method))
    }, timeoutMs)
    waiters.push(waiter)
  })
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false })
    return result.result ? result.result.value : undefined
  }
  return { child, ws, send, once, evaluate, close() { try { ws.close() } catch (e) {} ; try { child.kill() } catch (e) {} } }
}

async function runCase(browser, options) {
  const {
    fixtureUrl, engine, applyAt, repeatAt = 0, label, waitMs = 3200
  } = options
  await browser.send('Page.navigate', { url: 'about:blank' })
  await sleep(80)
  let registered = ''
  if (applyAt === 'document-start') {
    // Аналог preload(document_start): скрипт исполняется до разметки и до
    // скриптов страницы — раньше любой возможной отрисовки панели.
    const added = await browser.send('Page.addScriptToEvaluateOnNewDocument', {
      source: '(' + engine + ')(' + JSON.stringify(MM_CSS) + ')'
    })
    registered = added.identifier
  }
  const domReady = browser.once('Page.domContentEventFired')
  const startedAt = Date.now()
  await browser.send('Page.navigate', { url: fixtureUrl })
  await domReady
  const applyDelayMs = Date.now() - startedAt
  if (applyAt !== 'document-start') {
    await browser.evaluate('(' + engine + ')(' + JSON.stringify(MM_CSS) + ')')
  }
  if (repeatAt) {
    await sleep(repeatAt)
    await browser.evaluate('(' + engine + ')(' + JSON.stringify(MM_CSS) + ')')
  }
  await sleep(waitMs)
  const mark = await browser.evaluate('JSON.stringify(window.__mark)')
  if (registered) await browser.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: registered })
  const data = JSON.parse(mark || '{}')
  const inserted = Number(data.inserted) || 0
  const hidden = Number(data.hidden) || 0
  return {
    label,
    applyDelayMs,
    frames: Number(data.frames) || 0,
    visibleFrames: Number(data.visibleFrames) || 0,
    hideAfterInsertMs: inserted && hidden ? Math.round((hidden - inserted) * 10) / 10 : null,
    firstVisibleAfterInsertMs: inserted && data.firstVisible ? Math.round((Number(data.firstVisible) - inserted) * 10) / 10 : null
  }
}

async function probeDidStartLoading(browser) {
  // Локальный сервер: страница /b отвечает с задержкой, поэтому видно, когда
  // именно вызов, сделанный в момент did-start-loading, реально исполняется.
  const { createServer } = await import('node:http')
  const server = createServer((request, response) => {
    const send = () => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html><html><body><script>window.__doc='${request.url}'</script>ok</body></html>`)
    }
    if (request.url === '/b') setTimeout(send, 1200)
    else send()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const loaded = browser.once('Page.loadEventFired', 8000)
    await browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/a` })
    await loaded
    const before = await browser.evaluate('window.__doc + "|" + document.readyState')
    // Page.frameStartedLoading — тот же момент, что did-start-loading: навигация
    // началась, нового документа ещё нет (ответ сервера придёт через 1200 мс).
    const started = browser.once('Page.frameStartedLoading', 8000)
    const navigation = browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/b` })
    await started
    const evaluateAt = Date.now()
    let answer = ''
    try { answer = await browser.evaluate('window.__doc + "|" + document.readyState') } catch (error) { answer = 'error: ' + error.message }
    const evaluateMs = Date.now() - evaluateAt
    await navigation
    return { before, evaluateAtStartLoadingMs: evaluateMs, answerAtStartLoading: answer }
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

const cases = []
const profile = mkdtempSync(path.join(process.env.LOCALAPPDATA || root, 'hermes', 'cache', 'scratch', 'panelflash-'))
mkdirSync(path.dirname(profile), { recursive: true })
const browser = await openBrowser(profile)
try {
  await browser.send('Page.enable')
  await browser.send('Runtime.enable')
  const spa = fixture(false)
  const staticHtml = fixture(true)

  cases.push(await runCase(browser, { label: 'до (' + before.revision + '): один повтор shell через 2500 мс', fixtureUrl: spa, engine: OLD_ENGINE, applyAt: 'dom-ready', repeatAt: 2500 }))
  cases.push(await runCase(browser, { label: 'после: движок с наблюдателем документа', fixtureUrl: spa, engine: NEW_ENGINE, applyAt: 'dom-ready' }))
  cases.push(await runCase(browser, { label: 'худший случай: панель в статическом HTML, вставка на dom-ready', fixtureUrl: staticHtml, engine: NEW_ENGINE, applyAt: 'dom-ready' }))
  cases.push(await runCase(browser, { label: 'худший случай: панель в статическом HTML, вставка на document_start', fixtureUrl: staticHtml, engine: NEW_ENGINE, applyAt: 'document-start' }))
  const probe = await probeDidStartLoading(browser)

  const report = { cases, didStartLoadingProbe: probe, css: MM_CSS, chromium: chromium() }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log('Chromium:', path.basename(chromium()), '| правила MM:', MM_CSS.slice(0, 48) + '…')
    for (const item of cases) {
      console.log([
        item.label,
        'видимых кадров: ' + item.visibleFrames,
        'скрытие после вставки: ' + (item.hideAfterInsertMs == null ? '—' : item.hideAfterInsertMs + ' мс'),
        'первый видимый кадр: ' + (item.firstVisibleAfterInsertMs == null ? '—' : item.firstVisibleAfterInsertMs + ' мс')
      ].join(' | '))
    }
    console.log('вызов на did-start-loading попадает в документ:', JSON.stringify(probe))
  }
} finally {
  browser.close()
  await sleep(200)
  try { rmSync(profile, { recursive: true, force: true }) } catch (e) {}
}
