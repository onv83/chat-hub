import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadMain, makeTempDir, ROOT } from './app-main-harness.mjs'

const plain = value => JSON.parse(JSON.stringify(value))
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8')
const pkg = JSON.parse(read('package.json'))

const portableServiceUrl = 'https://mattermost.example.com/team/channels/general'
const portableConfig = {
  services: [{ id: 'mm', name: 'Mattermost', url: 'https://mattermost.example.com', partition: 'persist:mm' }],
  pinned: []
}

function portableFixture(t) {
  const root = makeTempDir(t, 'app-main-portable-')
  const resources = path.join(root, 'resources')
  const appDir = path.join(resources, 'app')
  const dataDir = path.join(root, 'data')
  const profileDir = path.join(root, 'profile')
  fs.mkdirSync(appDir, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(profileDir, { recursive: true })
  return { root, resources, appDir, dataDir, profileDir, execPath: path.join(root, 'ChatHub.exe') }
}

test('portable: маркер и раскладка resources/app переносят userData рядом с ChatHub.exe', t => {
  const p = portableFixture(t)
  // конфиг лежит только в portable-каталоге; штатный профиль пуст
  fs.writeFileSync(path.join(p.dataDir, 'config.json'), JSON.stringify({ ...portableConfig, tabIcons: true }))
  const f = loadMain(t, {
    appDir: p.appDir,
    configDir: p.profileDir,
    writePortableMarker: true,
    portable: { resourcesPath: p.resources, execPath: p.execPath }
  })
  assert.equal(f.paths.userData, p.dataDir)
  assert.equal(f.mainConfigPath, path.join(p.dataDir, 'config.json'))
  assert.equal(f.config().tabIcons, true, 'конфиг прочитан из portable-каталога')
  assert.deepEqual(f.aumids, ['ChatHub'])
})

test('portable: без файла-маркера каталог приложения не учитывается', t => {
  const p = portableFixture(t)
  fs.writeFileSync(path.join(p.profileDir, 'config.json'), JSON.stringify({ ...portableConfig, tabIcons: true }))
  const f = loadMain(t, { appDir: p.appDir, configDir: p.profileDir, portable: { resourcesPath: p.resources, execPath: p.execPath } })
  assert.equal(f.paths.userData, p.profileDir, 'profile остаётся штатным userData')
  assert.equal(f.config().tabIcons, true, 'конфиг прочитан из штатного профиля')
})

test('portable: маркер при чужой раскладке (appDir != resources/app) игнорируется', t => {
  const p = portableFixture(t)
  const otherDir = path.join(p.resources, 'app-other')
  fs.mkdirSync(otherDir, { recursive: true })
  const f = loadMain(t, {
    appDir: otherDir,
    configDir: p.profileDir,
    writePortableMarker: true,
    portable: { resourcesPath: p.resources, execPath: p.execPath }
  })
  assert.equal(f.paths.userData, p.profileDir)
})

test('portable: пустые resourcesPath/execPath отключают перенос данных', t => {
  const p = portableFixture(t)
  const f = loadMain(t, { appDir: p.appDir, configDir: p.profileDir, writePortableMarker: true })
  assert.equal(f.paths.userData, p.profileDir)
})

test('DEV-профиль имеет приоритет над portable-раскладкой', t => {
  const p = portableFixture(t)
  const devDir = path.join(p.root, 'dev-profile')
  fs.mkdirSync(devDir, { recursive: true })
  fs.writeFileSync(path.join(devDir, 'config.json'), JSON.stringify(portableConfig))
  const f = loadMain(t, {
    appDir: p.appDir,
    configDir: devDir,
    env: { CHATHUB_DEV_DATA: devDir },
    writePortableMarker: true,
    portable: { resourcesPath: p.resources, execPath: p.execPath }
  })
  assert.equal(f.paths.userData, devDir)
  assert.equal(f.paths.sessionData, devDir)
  assert.deepEqual(f.aumids, ['ChatHub.Dev'])
})

test('журнал Телемоста: строка на событие, известные state/scope, файл в userData', t => {
  const f = loadMain(t, { config: portableConfig })
  const log = path.join(f.configDir, 'telemost-connection.log')
  assert.equal(f.invoke('diagnostics:telemost-connection', { state: 'retry-visible', scope: 'pin' }), true)
  assert.equal(f.invoke('diagnostics:telemost-connection', { state: 'retry-cleared', scope: 'service' }), true)
  assert.equal(f.invoke('diagnostics:telemost-connection', { state: 'retry-visible', scope: 'pin', extra: 'x'.repeat(100000) }), true)
  const lines = fs.readFileSync(log, 'utf8').trimEnd().split('\n')
  assert.equal(lines.length, 3)
  assert.match(lines[0], /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] retry-visible pin$/)
  assert.match(lines[1], /retry-cleared service$/)
  assert.equal(lines[2].length < 120, true, 'посторонние поля payload не попадают в журнал')
})

test('журнал window.open: только origin, без пути/query, и решения по типам ссылок', t => {
  const f = loadMain(t, { config: portableConfig })
  const guest = f.makeWebContents('webview', portableServiceUrl)
  // Гость реального сервиса всегда привязан к сессии своего partition:
  // иначе main считает его «чужим разделом» и не открывает ссылку в нём (P2-10).
  guest.session = f.fromPartition('persist:mm')
  f.emitApp('web-contents-created', {}, guest)
  assert.equal(typeof guest.windowOpenHandler, 'function')

  assert.deepEqual(plain(guest.windowOpenHandler({ url: 'https://mattermost.example.com/team/channels/other?token=SECRET#frag' })), { action: 'deny' })
  f.runImmediates()
  assert.equal(guest.url, 'https://mattermost.example.com/team/channels/other?token=SECRET#frag', 'навигация остаётся в том же webview')

  const authInView = plain(guest.windowOpenHandler({ url: 'https://passport.yandex.ru/auth?token=SECRET' }))
  assert.deepEqual(authInView, { action: 'deny' }, 'логин открывается в текущем webview, а не всплывающим окном')
  f.runImmediates()
  assert.equal(guest.url, 'https://passport.yandex.ru/auth?token=SECRET', 'навигация на логин остаётся в том же webview')

  assert.deepEqual(plain(guest.windowOpenHandler({ url: 'https://jira.example.com/issue/1' })), { action: 'deny' })
  assert.deepEqual(f.shellCalls, [['external', 'https://jira.example.com/issue/1']])

  assert.deepEqual(plain(guest.windowOpenHandler({ url: 'mailto:user@example.com' })), { action: 'deny' })

  const log = fs.readFileSync(path.join(f.configDir, 'window-open.log'), 'utf8')
  assert.match(log, /in-view https:\/\/mattermost\.example\.com <- https:\/\/mattermost\.example\.com/)
  assert.match(log, /in-view-auth https:\/\/passport\.yandex\.ru <- https:\/\/mattermost\.example\.com/)
  assert.match(log, /browser https:\/\/jira\.example\.com <- https:\/\/(mattermost\.example\.com|passport\.yandex\.ru)/)
  assert.match(log, /deny/)
  assert.equal(log.includes('SECRET'), false, 'query-строка не пишется в журнал')
  assert.equal(log.includes('/team/channels'), false, 'путь не пишется в журнал')
})

test('журнал window.open в DEV-профиле не создаётся', t => {
  const devRoot = makeTempDir(t, 'app-main-dev-log-')
  const devDir = path.join(devRoot, 'profile')
  fs.mkdirSync(devDir, { recursive: true })
  fs.writeFileSync(path.join(devDir, 'config.json'), JSON.stringify(portableConfig))
  const f = loadMain(t, { env: { CHATHUB_DEV_DATA: devDir }, configDir: devDir })
  const guest = f.makeWebContents('webview', portableServiceUrl)
  f.emitApp('web-contents-created', {}, guest)
  guest.windowOpenHandler({ url: 'https://jira.example.com/issue/1' })
  assert.equal(fs.existsSync(path.join(devDir, 'window-open.log')), false)
  assert.equal(f.shellCalls.length, 1, 'открытие в браузере всё равно происходит')
})

test('автообновление отсутствует: ни в коде, ни в зависимостях, ни в конфигурации сборки', () => {
  for (const file of ['main.js', 'preload.js', 'scripts/package-portable.mjs', 'scripts/start-branded.mjs', 'scripts/ensure-branded-launcher.mjs']) {
    const source = read(file)
    for (const marker of ['autoUpdater', 'electron-updater', 'update-electron-app', 'electron-builder', 'setFeedURL', 'checkForUpdates', 'squirrel']) {
      assert.equal(source.includes(marker), false, file + ' не должен содержать ' + marker)
    }
  }
  assert.equal('dependencies' in pkg, false, 'runtime-зависимостей нет')
  assert.equal(pkg.devDependencies.electron, '45.3.4', 'Electron закреплён точной версией')
  assert.equal('build' in pkg, false)
  assert.equal('publish' in pkg, false)
  assert.equal('files' in pkg, false)
  for (const script of Object.keys(pkg.scripts)) assert.equal(/^(publish|update|release|dist)/.test(script), false, script)
  const lock = JSON.parse(read('package-lock.json'))
  const installed = Object.keys(lock.packages || {}).join('\n')
  assert.equal(/electron-updater|electron-builder|update-electron-app|squirrel/.test(installed), false)
})

test('packaging: package.json, entry и npm-скрипты ссылаются на существующие файлы', () => {
  assert.equal(pkg.name, 'chat-hub')
  assert.equal(pkg.productName, 'ChatHub')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(pkg.main, 'main.js')
  assert.equal(pkg.license, 'Apache-2.0')
  assert.equal(pkg.overrides['cross-spawn'], '7.1.2')
  for (const file of ['main.js', 'preload.js', 'renderer.js', 'index.html', 'styles.css', 'package.json']) {
    assert.equal(fs.existsSync(path.join(ROOT, file)), true, file + ' отсутствует в корне')
  }
  const scripts = Object.values(pkg.scripts).join('\n')
  for (const reference of ['scripts/start-branded.mjs', 'scripts/ensure-branded-launcher.mjs', 'scripts/package-portable.mjs', 'tests/selfcheck.mjs']) {
    assert.equal(scripts.includes(reference), true, 'скрипт ' + reference + ' не подключён')
    assert.equal(fs.existsSync(path.join(ROOT, reference)), true, reference + ' отсутствует')
  }
})

test('packaging: portable appFiles полны, существуют и не тянут dev-каталоги', () => {
  const source = read('scripts/package-portable.mjs')
  const block = source.slice(source.indexOf('const appFiles = ['), source.indexOf(']', source.indexOf('const appFiles = [')))
  const files = [...block.matchAll(/'([^']+)'/g)].map(match => match[1])
  assert.ok(files.length >= 12)
  for (const required of ['package.json', 'main.js', 'preload.js', 'send-api.js', 'renderer.js', 'styles.css', 'index.html', 'guest-notification-policy.js', 'mcp-export', 'build', 'LICENSE', 'NOTICE', 'README.md']) {
    assert.equal(files.includes(required), true, 'appFiles обязан содержать ' + required)
  }
  for (const forbidden of ['tests', 'scripts', 'docs', 'node_modules', 'dist', '.git', 'mcp-export/bridge/main.js']) {
    assert.equal(files.includes(forbidden), false, 'appFiles не должен содержать ' + forbidden)
  }
  for (const file of files) assert.equal(fs.existsSync(path.join(ROOT, file)), true, 'нет файла ' + file)
})

test('packaging: portable-сборка пишет маркер, манифест, sha256 и проверяет shell в smoke', () => {
  const source = read('scripts/package-portable.mjs')
  assert.match(source, /process\.platform !== 'win32' \|\| process\.arch !== 'x64'/, 'сборка ограничена win32-x64')
  assert.match(source, /writeFile\(path\.join\(appDir, 'portable\.json'\)/)
  assert.match(source, /JSON\.stringify\(\{ product: pkg\.productName, version \}/)
  assert.match(source, /BUILD-MANIFEST\.json/)
  assert.match(source, /platform: 'win32-x64'/)
  assert.match(source, /entry: 'ChatHub\.exe'/)
  assert.match(source, /appFiles/)
  assert.match(source, /sha256/)
  assert.match(source, /\.sha256/)
  assert.match(source, /expectedShellUrl/)
  assert.match(source, /index\.html/)
  assert.match(source, /smokePortable\(/)
  assert.match(source, /taskkill\.exe/)
  assert.match(source, /chathub\.exe/i)
})

test('index.html: CSP, только локальные ресурсы, все ссылки входят в portable appFiles', () => {
  const html = read('index.html')
  assert.match(html, /Content-Security-Policy/)
  assert.match(html, /default-src 'self'/)
  assert.match(html, /script-src 'self'/)
  assert.equal(/(?:src|href)="https?:\/\//i.test(html), false, 'внешних ресурсов в оболочке нет')
  const srcs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1])
  // P2-16 (этапы 2–4): оболочка грузит вынесенные модули renderer-core —
  // scheduler, guest-scripts, webview-lifecycle, а также чистые группы
  // вердикта/лимита/избранного.
  assert.deepEqual(srcs.sort(), [
    'renderer-core/connector-token.js',
    'renderer-core/favorites.js',
    'renderer-core/guest-scripts.js',
    'renderer-core/message-limit.js',
    'renderer-core/report-verdict.js',
    'renderer-core/scheduler.js',
    'renderer-core/webview-lifecycle.js',
    'renderer.js',
    'styles.css'
  ])
  // Каждый подключённый файл должен существовать И попадать в поставку:
  // appFiles перечисляет файлы и каталоги (renderer-core копируется целиком).
  const appFilesBlock = read('scripts/package-portable.mjs').match(/const appFiles = \[([\s\S]*?)\]/)
  assert.ok(appFilesBlock, 'в сборке есть список appFiles')
  const appFiles = [...appFilesBlock[1].matchAll(/'([^']+)'/g)].map(match => match[1])
  for (const file of srcs) {
    assert.equal(fs.existsSync(path.join(ROOT, file)), true, 'нет файла ' + file)
    const top = file.split('/')[0]
    assert.ok(appFiles.includes(file) || appFiles.includes(top), file + ' не входит в portable appFiles')
  }
})

test('launcher: npm start и postinstall ведут на брендированный launcher, цель — ChatHub.exe', () => {
  assert.match(pkg.scripts.start, /scripts\/start-branded\.mjs/)
  assert.match(pkg.scripts.postinstall, /scripts\/ensure-branded-launcher\.mjs/)
  const ensure = read('scripts/ensure-branded-launcher.mjs')
  assert.match(ensure, /ChatHub\.exe/)
  assert.match(ensure, /\.chathub-launcher\.json/)
  assert.match(ensure, /version: 3/)
  assert.match(ensure, /build', 'icon\.ico'/)
  const start = read('scripts/start-branded.mjs')
  assert.match(start, /launchArguments = args => \['\.', \.\.\.args\]/, 'лаунчер запускает приложение из корня')
  assert.equal(fs.existsSync(path.join(ROOT, 'build', 'icon.ico')), true)
})
