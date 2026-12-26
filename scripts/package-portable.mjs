import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureBrandedLauncher } from './ensure-branded-launcher.mjs'
import { writeReleaseAttestation } from './release-attestation.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error(`Portable build requires win32-x64 tooling; got ${process.platform}-${process.arch}`)
}
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version
const distRoot = path.join(root, 'dist')
const folderName = `ChatHub-${version}-win64`
const outDir = path.join(distRoot, folderName)
const zipPath = path.join(distRoot, `${folderName}.zip`)
const electronDist = path.join(root, 'node_modules', 'electron', 'dist')
async function installedLauncher() {
  let runtimeVersion
  try { runtimeVersion = (await readFile(path.join(electronDist, 'version'), 'utf8')).trim().replace(/^v/, '') } catch { return '' }
  if (runtimeVersion !== String(pkg.devDependencies?.electron || '').replace(/^v/, '')) return ''
  for (const name of ['electron.exe']) {
    const candidate = path.join(electronDist, name)
    try { await stat(candidate); return candidate } catch {}
  }
  return ''
}
async function ensureElectronRuntime() {
  const existing = await installedLauncher()
  if (existing) return existing
  const installer = path.join(root, 'node_modules', 'electron', 'install.js')
  await stat(installer)
  execFileSync(process.execPath, [installer], { cwd: root, stdio: 'inherit' })
  const installed = await installedLauncher()
  if (!installed) throw new Error('Electron runtime installation completed without a Windows launcher')
  return installed
}
const launcherPath = await ensureBrandedLauncher({ resolveElectron: () => ensureElectronRuntime() })

const appFiles = [
  'package.json', 'main.js', 'preload.js', 'app-delivery-check.js', 'send-api.js', 'renderer.js', 'renderer-core', 'styles.css', 'index.html',
  'guest-notification-policy.js', 'service-proxy.js', 'cdp-session.js', 'mcp-export', 'build', 'LICENSE', 'NOTICE', 'README.md'
]
// renderer-core копируется каталогом: webview-lifecycle.js (P2-16) и
// guest-scripts.js попадают в поставку тем же правилом, что
// message-limit/report-verdict/favorites/scheduler.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function rmWithRetry(target, attempts = 20) {
  let last
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await rm(target, { recursive: true, force: true })
      return
    } catch (error) {
      last = error
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error?.code) || attempt === attempts - 1) throw error
      await sleep(250)
    }
  }
  throw last
}
const freePort = () => new Promise((resolve, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(error => error ? reject(error) : resolve(port))
  })
})

// --- P3-04: проверка поставки через preload -------------------------------
// Смоук уже ждёт страницу оболочки. Следующий шаг — спросить у самой оболочки
// версию и прогнать локальную проверку поставки (модули + синтетическая
// выгрузка). Внешние сервисы и сеть не используются: только локальный IPC.

async function findPageTarget(port, expectedShellUrl) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const target = (Array.isArray(targets) ? targets : []).find(item =>
        item && item.type === 'page' && String(item.url || '') === expectedShellUrl && item.webSocketDebuggerUrl)
      if (target) return target
    } catch (e) {}
    await sleep(250)
  }
  throw new Error('Portable delivery check: shell target not found')
}

function evaluateInPage(webSocketUrl, expression) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') {
      reject(new Error('Portable delivery check: WebSocket is unavailable in this Node runtime'))
      return
    }
    let socket
    try { socket = new WebSocket(webSocketUrl) } catch (error) {
      reject(new Error('Portable delivery check: cannot connect to the shell target'))
      return
    }
    const timer = setTimeout(() => {
      try { socket.close() } catch (e) {}
      reject(new Error('Portable delivery check: CDP evaluation timed out'))
    }, 15000)
    const finish = (error, value) => {
      clearTimeout(timer)
      try { socket.close() } catch (e) {}
      if (error) reject(error)
      else resolve(value)
    }
    socket.onopen = () => {
      try {
        socket.send(JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true }
        }))
      } catch (error) {
        finish(new Error('Portable delivery check: cannot send CDP request'))
      }
    }
    socket.onerror = () => finish(new Error('Portable delivery check: CDP socket error'))
    socket.onmessage = event => {
      let message
      try {
        const data = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
        message = JSON.parse(data)
      } catch (e) { return }
      if (!message || message.id !== 1) return
      if (message.error) {
        finish(new Error('Portable delivery check: CDP error ' + JSON.stringify(message.error).slice(0, 200)))
        return
      }
      const payload = message.result || {}
      if (payload.exceptionDetails) {
        finish(new Error('Portable delivery check: page evaluation failed ' + JSON.stringify(payload.exceptionDetails).slice(0, 300)))
        return
      }
      finish(null, payload.result ? payload.result.value : undefined)
    }
  })
}

async function deliveryProbe({ port, expectedShellUrl, expectedVersion }) {
  const target = await findPageTarget(port, expectedShellUrl)
  const result = await evaluateInPage(
    target.webSocketDebuggerUrl,
    '(async () => { const deadline = Date.now() + 10000; while (!window.hub && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 100)); } if (!window.hub) return { error: "PRELOAD_UNAVAILABLE" }; const version = await window.hub.getVersion(); const check = await window.hub.deliveryCheck(); return { version: version, check: check }; })()'
  )
  if (!result || typeof result !== 'object') throw new Error('Portable delivery check: no result from the shell')
  if (result.error === 'PRELOAD_UNAVAILABLE') throw new Error('Portable delivery check: preload bridge is not available in the shell')
  if (String(result.version || '') !== String(expectedVersion || '')) {
    throw new Error(`Portable delivery check: preload version mismatch (expected ${expectedVersion}, got ${result.version})`)
  }
  const check = result.check && typeof result.check === 'object' ? result.check : {}
  if (check.ok !== true) {
    throw new Error('Portable delivery check failed: ' + JSON.stringify({
      code: check.code || '',
      modules: check.modules || null,
      export: check.export || null
    }).slice(0, 400))
  }
  if (!check.export || check.export.integrityOk !== true || check.export.reportOk !== true) {
    throw new Error('Portable delivery check: synthetic export did not pass')
  }
  return { version: result.version, modules: check.modules || null, export: check.export || null }
}

async function closeSmokeWindow(port, expectedShellUrl) {
  try {
    const target = await findPageTarget(port, expectedShellUrl)
    await evaluateInPage(target.webSocketDebuggerUrl, 'window.close()')
    return true
  } catch (error) {
    return false
  }
}

async function smokePortable(launcher, dataDir, expectedShellUrl, options = {}) {
  const port = await freePort()
  const smokeEnv = { ...process.env }
  for (const key of Object.keys(smokeEnv)) {
    const upper = key.toUpperCase()
    // Профиль разработки и ключи выпуска не должны попадать в проверяемый
    // экземпляр: смоук не участвует в подписи и не читает секреты.
    if (upper === 'CHATHUB_DEV_DATA' || upper.startsWith('CHATHUB_RELEASE_') || upper === 'CHATHUB_EXPECTED_PUBLISHER') delete smokeEnv[key]
  }
  // Канал проверки поставки включается только на время сборки; в обычном
  // запуске он отвечает DELIVERY_CHECK_DISABLED.
  smokeEnv.CHATHUB_DELIVERY_CHECK = '1'
  const child = spawn(launcher, [`--remote-debugging-port=${port}`], { cwd: outDir, windowsHide: true, stdio: 'ignore', env: smokeEnv })
  try {
    const deadline = Date.now() + 15000
    let ready = false
    while (Date.now() < deadline) {
      await sleep(500)
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
        if (targets.some(t => t.type === 'page' && String(t.url || '') === expectedShellUrl)) {
          ready = true
          break
        }
      } catch (e) {}
    }
    if (!ready) throw new Error('Portable smoke failed: ChatHub shell did not open')
    let delivery = null
    if (typeof options.probe === 'function') {
      delivery = await options.probe({ port, expectedShellUrl, expectedVersion: options.expectedVersion || '' })
    }
    await stat(dataDir)
    return delivery
  } finally {
    // Сначала закрываем окно штатно: при force-kill Chromium не успевает
    // отпустить leveldb-файлы в data, и уборка падает на EBUSY.
    if (typeof options.probe === 'function' && typeof closeSmokeWindow === 'function') {
      try { await closeSmokeWindow(port, expectedShellUrl) } catch (e) {}
      await sleep(1500)
    }
    if (child.pid) {
      try { execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch (e) {}
    }
    await sleep(1000)
    await rmWithRetry(dataDir, 120)
  }
}

async function readPemFromEnv(name) {
  const file = String(process.env[name] || '').trim()
  if (!file) return ''
  // Если ключ задан, но не читается, сборка должна упасть: молча выпустить
  // неподписанный пакет вместо подписанного нельзя.
  return await readFile(file, 'utf8')
}

for (const file of appFiles) {
  try { await stat(path.join(root, file)) }
  catch { throw new Error(`Packaging input is missing: ${file}`) }
}

await rmWithRetry(outDir)
await rmWithRetry(zipPath)
await mkdir(distRoot, { recursive: true })
const appDir = path.join(outDir, 'resources', 'app')
await cp(electronDist, outDir, { recursive: true, force: true })
// Остатки прошлых правок ресурсов (бэкапы/временные копии launcher-а) не
// должны попадать ни в распакованную поставку, ни в архив.
for (const entry of await readdir(outDir)) {
  if (/^ChatHub\.exe\.\d+\.\d+\.(?:bak|tmp)$/.test(entry)) await rm(path.join(outDir, entry), { force: true })
}
await rm(path.join(outDir, '.chathub-launcher.json'), { force: true })
await rm(appDir, { recursive: true, force: true })
await mkdir(appDir, { recursive: true })

const packagedLauncher = path.join(outDir, 'ChatHub.exe')
const stagedElectron = path.join(outDir, 'electron.exe')
if (path.basename(launcherPath).toLowerCase() !== 'chathub.exe') {
  await rename(stagedElectron, packagedLauncher)
} else {
  await rm(path.join(outDir, 'electron.exe'), { force: true })
}
await stat(packagedLauncher)
try {
  await stat(path.join(outDir, 'data'))
  throw new Error('Portable staging unexpectedly contains user data')
} catch (e) {
  if (e && e.code !== 'ENOENT') throw e
}

for (const file of appFiles) {
  await cp(path.join(root, file), path.join(appDir, file), { recursive: true, force: true })
}
await writeFile(path.join(appDir, 'portable.json'), JSON.stringify({ product: pkg.productName, version }, null, 2) + '\n', 'utf8')

await writeFile(path.join(outDir, 'README-PORTABLE.txt'), [
  `ChatHub ${version} — portable Windows build`,
  '',
  '1. Extract the entire archive into a writable folder.',
  '2. Start ChatHub.exe.',
  '3. The portable build stores its settings and messenger sessions in the data folder next to ChatHub.exe.',
  '4. Do not copy the data folder between people: it contains their own local sessions.'
].join('\r\n') + '\r\n', 'utf8')

const manifest = {
  product: pkg.productName,
  version,
  platform: 'win32-x64',
  entry: 'ChatHub.exe',
  appFiles
}
await writeFile(path.join(outDir, 'BUILD-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')

const deliveryCheck = await smokePortable(
  packagedLauncher,
  path.join(outDir, 'data'),
  pathToFileURL(path.join(appDir, 'index.html')).href,
  { expectedVersion: version, probe: deliveryProbe }
)

const ps = `Compress-Archive -LiteralPath '${outDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`
execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { stdio: 'inherit' })

const archive = await readFile(zipPath)
const sha256 = createHash('sha256').update(archive).digest('hex')
await writeFile(`${zipPath}.sha256`, `${sha256}  ${path.basename(zipPath)}\n`, 'utf8')

// P3-04: аттестация считается по итоговому состоянию поставки — после rcedit
// (launcherSha256) и после упаковки архива. Отчёт проверки пишется рядом и
// содержит только измеренные факты; без ключа авторство не заявляется.
const release = await writeReleaseAttestation({
  distDir: distRoot,
  rootDir: outDir,
  archivePath: zipPath,
  launcherPath: packagedLauncher,
  appDir,
  product: pkg.productName,
  version,
  platform: 'win32-x64',
  build: {
    mode: 'manual',
    builder: String(process.env.CHATHUB_RELEASE_BUILDER || '').slice(0, 120),
    node: process.version,
    electron: String(pkg.devDependencies?.electron || '')
  },
  runtimeChecks: deliveryCheck
    ? [
        {
          id: 'runtime-preload-version',
          status: String(deliveryCheck.version || '') === String(version) ? 'pass' : 'fail',
          expected: version,
          observed: deliveryCheck.version
        },
        {
          id: 'runtime-module-load',
          status: deliveryCheck.modules && deliveryCheck.modules.count > 0 ? 'pass' : 'fail',
          modules: deliveryCheck.modules ? deliveryCheck.modules.count : 0
        },
        {
          id: 'runtime-synthetic-export',
          status: deliveryCheck.export && deliveryCheck.export.integrityOk === true && deliveryCheck.export.reportOk === true ? 'pass' : 'fail',
          messages: deliveryCheck.export ? deliveryCheck.export.messages : 0,
          rows: deliveryCheck.export ? deliveryCheck.export.rows : 0,
          integrityOk: Boolean(deliveryCheck.export && deliveryCheck.export.integrityOk),
          reportOk: Boolean(deliveryCheck.export && deliveryCheck.export.reportOk)
        }
      ]
    : [{ id: 'runtime-preload-version', status: 'fail', reason: 'DELIVERY_CHECK_NOT_RUN' }],
  signingKeyPem: await readPemFromEnv('CHATHUB_RELEASE_SIGNING_KEY'),
  trustedPublicKeyPem: await readPemFromEnv('CHATHUB_RELEASE_PUBLIC_KEY'),
  expectedPublisher: String(process.env.CHATHUB_EXPECTED_PUBLISHER || '').trim()
})
if (!release.report.integrity.verified) throw new Error('Release verification failed: integrity mismatch')
if (release.report.signature.status === 'invalid') throw new Error('Release verification failed: signature is invalid')
if (!release.report.ok) throw new Error('Release verification failed: ' + JSON.stringify(release.report.checks.filter(item => item.status === 'fail')).slice(0, 500))

console.log(JSON.stringify({
  outDir,
  zipPath,
  sha256,
  version,
  attestation: path.basename(release.attestationPath),
  verification: path.basename(release.reportPath),
  integrity: release.report.integrity.verified,
  signature: release.report.signature.status,
  authorshipProven: release.report.provenance.authorshipProven
}))
