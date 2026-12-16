import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'

const source = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
function extractFrom(text, name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{')
  const m = re.exec(text)
  assert.ok(m, name + ' missing')
  let depth = 0
  for (let i = m.index + m[0].length - 1; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return text.slice(m.index, i + 1)
  }
  throw Error(name + ' unterminated')
}
const extract = name => extractFrom(source, name)

test('portable distribution keeps its data beside ChatHub.exe', () => {
  const ctx = vm.createContext({ path: path.win32 })
  vm.runInContext(extract('portableUserDataPath'), ctx)
  assert.equal(
    ctx.portableUserDataPath('C:/Apps/ChatHub/resources', 'C:/Apps/ChatHub/ChatHub.exe', 'C:/Apps/ChatHub/resources/app', true),
    path.win32.normalize('C:/Apps/ChatHub/data')
  )
  assert.equal(
    ctx.portableUserDataPath('C:/Apps/ChatHub/resources', 'C:/Apps/ChatHub/ChatHub.exe', 'C:/Apps/ChatHub/resources/app', false),
    ''
  )
  assert.equal(
    ctx.portableUserDataPath('C:/Apps/ChatHub/resources', 'C:/Apps/ChatHub/ChatHub.exe', 'C:/Users/Lenovo/chat-hub', true),
    ''
  )
})

test('portable packager validates the branded x64 launcher before archiving', () => {
  const packager = fs.readFileSync(new URL('../scripts/package-portable.mjs', import.meta.url), 'utf8')
  assert.match(packager, /process\.platform !== 'win32' \|\| process\.arch !== 'x64'/)
  // renderer-core копируется каталогом: webview-lifecycle и гостевые скрипты
  // P2-16 входят в поставку.
  assert.match(packager, /'renderer-core'/)
  assert.ok(fs.existsSync(new URL('../renderer-core/guest-scripts.js', import.meta.url)))
  assert.ok(fs.existsSync(new URL('../renderer-core/webview-lifecycle.js', import.meta.url)))
  const launcherProbe = extractFrom(packager, 'installedLauncher')
  assert.match(launcherProbe, /for \(const name of \['electron\.exe'\]\)/)
  assert.doesNotMatch(launcherProbe, /ChatHub\.exe/)
  assert.match(packager, /const launcherPath = await ensureBrandedLauncher\(\{ resolveElectron: \(\) => ensureElectronRuntime\(\) \}\)/)
  assert.match(packager, /ensureBrandedLauncher/)
  assert.match(packager, /electronDist, 'version'/)
  assert.match(packager, /async function smokePortable/)
  assert.match(packager, /createServer/)
  assert.match(packager, /pathToFileURL/)
  assert.match(packager, /await rm\(appDir, \{ recursive: true, force: true \}\)/)
  assert.match(packager, /await rmWithRetry\(outDir\)/)
  assert.match(packager, /await rmWithRetry\(zipPath\)/)
  assert.match(packager, /rename\(/)
  assert.match(packager, /await rm\(path\.join\(outDir, 'electron\.exe'\), \{ force: true \}\)/)
  assert.match(packager, /await rm\(path\.join\(outDir, '\.chathub-launcher\.json'\), \{ force: true \}\)/)
  assert.match(packager, /portable\.json/)
  assert.doesNotMatch(packager, /service-health\.js/)
  assert.match(packager, /async function ensureElectronRuntime/)
  assert.match(packager, /node_modules', 'electron', 'install\.js'/)
  assert.match(packager, /process\.execPath/)
})

test('portable packager retries delayed Windows data cleanup after smoke exit', async () => {
  const packager = fs.readFileSync(new URL('../scripts/package-portable.mjs', import.meta.url), 'utf8')
  let calls = 0, waits = 0
  const ctx = vm.createContext({
    rm: async () => {
      calls++
      if (calls < 3) {
        const error = Error('busy')
        error.code = 'EBUSY'
        throw error
      }
    },
    sleep: async () => { waits++ }
  })
  vm.runInContext(extractFrom(packager, 'rmWithRetry'), ctx)
  await ctx.rmWithRetry('C:/fixture/data')
  assert.equal(calls, 3)
  assert.equal(waits, 2)
})

test('portable smoke does not inherit a development profile path', async () => {
  const packager = fs.readFileSync(new URL('../scripts/package-portable.mjs', import.meta.url), 'utf8')
  let spawned
  const ctx = vm.createContext({
    Date,
    outDir: 'C:/stage',
    freePort: async () => 9229,
    spawn(...args) { spawned = args; return { pid: 0 } },
    sleep: async () => {},
    fetch: async () => ({ json: async () => [{ type: 'page', url: 'file:///C:/stage/resources/app/index.html' }] }),
    stat: async () => ({}),
    rmWithRetry: async () => {},
    execFileSync() {},
    process: { env: { CHATHUB_DEV_DATA: 'C:/live-profile', chathub_dev_data: 'C:/case-variant-profile' } }
  })
  vm.runInContext(extractFrom(packager, 'smokePortable'), ctx)
  await ctx.smokePortable('C:/stage/ChatHub.exe', 'C:/stage/data', 'file:///C:/stage/resources/app/index.html')
  assert.ok(spawned[2].env, 'smoke spawn must use an explicit sanitized environment')
  assert.equal(Object.keys(spawned[2].env).some(key => key.toUpperCase() === 'CHATHUB_DEV_DATA'), false)
})

// P3-04: смоук обязан спросить версию у preload и прогнать локальную проверку
// поставки. Проверка включается только на время сборки.
test('portable smoke runs the preload delivery probe only when the build asks for it', async () => {
  const packager = fs.readFileSync(new URL('../scripts/package-portable.mjs', import.meta.url), 'utf8')
  let spawned
  let probeArgs
  const ctx = vm.createContext({
    Date,
    outDir: 'C:/stage',
    freePort: async () => 9333,
    spawn(...args) { spawned = args; return { pid: 0 } },
    sleep: async () => {},
    fetch: async () => ({ json: async () => [{ type: 'page', url: 'file:///C:/stage/resources/app/index.html' }] }),
    stat: async () => ({}),
    rmWithRetry: async () => {},
    execFileSync() {},
    process: { env: {} }
  })
  vm.runInContext(extractFrom(packager, 'smokePortable'), ctx)
  const delivery = await ctx.smokePortable('C:/stage/ChatHub.exe', 'C:/stage/data', 'file:///C:/stage/resources/app/index.html', {
    expectedVersion: '0.5.6',
    probe: async args => { probeArgs = args; return { version: '0.5.6', modules: { count: 10 } } }
  })
  assert.deepEqual(JSON.parse(JSON.stringify(probeArgs)), {
    port: 9333,
    expectedShellUrl: 'file:///C:/stage/resources/app/index.html',
    expectedVersion: '0.5.6'
  })
  assert.equal(delivery.version, '0.5.6')
  assert.equal(spawned[2].env.CHATHUB_DELIVERY_CHECK, '1', 'проверка поставки включается только на время сборки')
  assert.equal(spawned[2].env.CHATHUB_DEV_DATA, undefined)
})

test('deliveryProbe asks the shell for the preload version and the local export', async () => {
  const packager = fs.readFileSync(new URL('../scripts/package-portable.mjs', import.meta.url), 'utf8')
  let expression = ''
  const makeContext = reply => vm.createContext({
    String,
    JSON,
    Buffer,
    findPageTarget: async () => ({ webSocketDebuggerUrl: 'ws://fixture' }),
    evaluateInPage: async (_url, source) => { expression = source; return reply }
  })

  const okContext = makeContext({
    version: '0.5.6',
    check: { ok: true, modules: { count: 10, ids: [] }, export: { messages: 3, rows: 3, integrityOk: true, reportOk: true } }
  })
  vm.runInContext(extractFrom(packager, 'deliveryProbe'), okContext)
  const result = await okContext.deliveryProbe({ port: 1, expectedShellUrl: 'file:///shell', expectedVersion: '0.5.6' })
  assert.match(expression, /window\.hub\.getVersion\(\)/)
  assert.match(expression, /window\.hub\.deliveryCheck\(\)/)
  assert.equal(result.modules.count, 10)
  assert.equal(result.export.integrityOk, true)

  const mismatchContext = makeContext({ version: '0.0.0', check: { ok: true } })
  vm.runInContext(extractFrom(packager, 'deliveryProbe'), mismatchContext)
  await assert.rejects(
    mismatchContext.deliveryProbe({ port: 1, expectedShellUrl: 'file:///shell', expectedVersion: '0.5.6' }),
    /preload version mismatch/
  )

  const failedContext = makeContext({ version: '0.5.6', check: { ok: false, code: 'SYNTHETIC_EXPORT_FAILED' } })
  vm.runInContext(extractFrom(packager, 'deliveryProbe'), failedContext)
  await assert.rejects(
    failedContext.deliveryProbe({ port: 1, expectedShellUrl: 'file:///shell', expectedVersion: '0.5.6' }),
    /delivery check failed/
  )
})

test('evaluateInPage speaks CDP and returns only the evaluated value', async () => {
  const packager = fs.readFileSync(new URL('../scripts/package-portable.mjs', import.meta.url), 'utf8')
  const sent = []
  class FakeWebSocket {
    constructor() { setTimeout(() => this.onopen(), 0) }
    send(data) {
      sent.push(JSON.parse(data))
      setTimeout(() => this.onmessage({ data: JSON.stringify({ id: 1, result: { result: { value: { version: '0.5.6' } } } }) }), 0)
    }
    close() {}
  }
  const ctx = vm.createContext({ WebSocket: FakeWebSocket, Buffer, JSON, String, setTimeout, clearTimeout })
  vm.runInContext(extractFrom(packager, 'evaluateInPage'), ctx)
  const value = await ctx.evaluateInPage('ws://fixture', '(() => "expression")()')
  assert.deepEqual(JSON.parse(JSON.stringify(value)), { version: '0.5.6' })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].method, 'Runtime.evaluate')
  assert.equal(sent[0].params.returnByValue, true)
  assert.equal(sent[0].params.awaitPromise, true)
})
