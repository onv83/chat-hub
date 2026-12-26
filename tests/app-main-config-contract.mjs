import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadMain, makeTempDir } from './app-main-harness.mjs'

const plain = value => JSON.parse(JSON.stringify(value))
const good = { services: [], pinned: [] }

test('config: свежий профиль отдаёт полный DEFAULT_CONFIG и ничего не пишет на диск', t => {
  const f = loadMain(t)
  const config = f.config()
  assert.equal(config.cssDefaultsVersion, 6)
  assert.equal(config.tabIcons, false)
  assert.equal(config.svcNameVisible, true)
  assert.equal(config.priorityPollingEnabled, false)
  assert.equal(config.priorityPollingCount, 50)
  assert.equal(config.mcpExportDir, '')
  assert.equal(config.mcpExportDepthDays, 7)
  assert.equal(config.mcpExportAll, false)
  assert.equal(config.mcpExportChatMessageLimit, 200)
  assert.equal(config.mcpTgPeerReadyMs, 25000)
  assert.equal(config.favoritesMentionBadge, false)
  assert.deepEqual(plain(config.pinned), [])
  assert.deepEqual(plain(config.services.map(service => service.partition)), ['persist:mm', 'persist:tg', 'persist:max', 'persist:ydx'])
  assert.equal(fs.existsSync(f.configPath), false, 'config:get не создаёт файл')
})

test('config:save — частичный патч: переданные поля меняются, остальные сохраняются', async t => {
  // P2-02: config:save стал асинхронным (очередь сохранений), значение — Promise<true>.
  const f = loadMain(t, { config: good })
  assert.equal(await f.invoke('config:save', { tabIcons: true }), true)
  assert.equal(f.config().tabIcons, true)
  assert.equal(f.config().svcNameVisible, true, 'не переданное поле не сброшено')
  assert.equal(f.config().priorityPollingCount, 50)
  const saved = f.savedConfig()
  assert.equal(saved.tabIcons, true)
  assert.equal(saved.cssDefaultsVersion, 6, 'патч сохраняет полный конфиг, а не только присланные ключи')
})

test('config:save — renderer не может задать windowState (поле принадлежит main)', async t => {
  // P3-01: windowState нет в CONFIG_IPC_KEYS, поэтому патч из одного этого поля —
  // расхождение контракта и отвергается; значение окна остаётся прежним.
  const f = loadMain(t, { config: good })
  await assert.rejects(
    f.invoke('config:save', { windowState: { x: 1, y: 2, width: 800, height: 600, maximized: false } }),
    /Некорректный формат настроек/
  )
  assert.ok(f.config().windowState == null, 'состояние окна не задано рендерером')
  assert.ok(f.savedConfig().windowState == null, 'в файл состояние окна не попало')

  const g = loadMain(t, { config: { ...good, windowState: { x: 5, y: 6, width: 900, height: 700, maximized: true } } })
  await assert.rejects(
    g.invoke('config:save', { windowState: { x: 9, y: 9, width: 300, height: 300 } }),
    /Некорректный формат настроек/
  )
  assert.deepEqual(plain(g.config().windowState), { x: 5, y: 6, width: 900, height: 700, maximized: true })
  assert.deepEqual(plain(g.savedConfig().windowState), { x: 5, y: 6, width: 900, height: 700, maximized: true })
  // windowState по-прежнему меняется только через main (debounce 400 мс).
  assert.equal(await g.invoke('config:save', { tabIcons: true }), true)
  assert.deepEqual(plain(g.savedConfig().windowState), { x: 5, y: 6, width: 900, height: 700, maximized: true })
})

test('config: неизвестные поля верхнего уровня и вложенность переживают save и перезагрузку', async t => {
  // P3-01: IPC принимает только известные разделы (CONFIG_IPC_KEYS). Неизвестное
  // поле из патча не перезаписывается, но и не теряется: оно остаётся в файле
  // таким, каким было загружено. Патч из одних неизвестных ключей — отказ.
  const f = loadMain(t, { config: { services: [], pinned: [], futureFlag: { nested: ['keep', 1] }, theme: 'light' } })
  await assert.rejects(
    f.invoke('config:save', { futureFlag: { nested: ['keep', 2] } }),
    /Некорректный формат настроек/,
    'патч без известных ключей — расхождение контракта'
  )
  assert.equal(await f.invoke('config:save', { tabIcons: false, futureFlag: { nested: ['keep', 2] } }), true)
  const saved = f.savedConfig()
  assert.deepEqual(saved.futureFlag, { nested: ['keep', 1] }, 'значение неизвестного поля не подменяется из IPC')
  assert.equal(saved.theme, 'light')

  const g = loadMain(t, { config: saved })
  assert.deepEqual(plain(g.config().futureFlag), { nested: ['keep', 1] })
  assert.equal(g.config().theme, 'light')
})

test('config: миграция — отсутствующие ключи заполняются дефолтами, службы достраиваются по id', t => {
  const old = {
    services: [
      { id: 'mm', url: 'https://mattermost.example.com' },
      { id: 'tg', url: 'https://web.telegram.org/k/' },
      { id: 'custom', url: 'https://example.test/', partition: 'persist:custom' }
    ],
    pinned: []
  }
  const f = loadMain(t, { config: old })
  const config = f.config()
  assert.equal(config.tabIcons, false)
  assert.equal(config.priorityPollingCount, 50)
  assert.equal(config.favoritesMentionBadge, false)
  const mm = config.services.find(service => service.id === 'mm')
  assert.equal(mm.name, 'Mattermost')
  assert.equal(mm.partition, 'persist:mm')
  const tg = config.services.find(service => service.id === 'tg')
  assert.equal(tg.proxy, 'http://127.0.0.1:18888')
  assert.equal(tg.partition, 'persist:tg')
  assert.deepEqual(plain(config.services.find(service => service.id === 'custom')), { id: 'custom', url: 'https://example.test/', partition: 'persist:custom' }, 'чужая служба не получает дефолтов')
})

test('config: миграция CSS — старая версия принудительно обновляет дефолтные правила, лишние ключи остаются', t => {
  for (const legacy of [
    { services: [], pinned: [], columnCss: { mm: 'CUSTOM', extra: 'KEEP' }, cssDefaultsVersion: 5 },
    { services: [], pinned: [], columnCss: { mm: 'CUSTOM', extra: 'KEEP' } }
  ]) {
    const f = loadMain(t, { config: legacy })
    const config = f.config()
    assert.equal(config.cssDefaultsVersion, 6)
    assert.equal(config.columnCss.mm.includes('SidebarContainer'), true, 'устаревшее правило mm заменено дефолтным')
    assert.equal(config.columnCss.extra, 'KEEP', 'незнакомый ключ CSS сохранён')
    assert.equal(config.columnCss.tg.includes('#column-center'), true, 'дефолтные правила добавлены')
  }
})

test('config: актуальная версия CSS не перетирает пользовательские правила', t => {
  const f = loadMain(t, { config: { services: [], pinned: [], columnCss: { mm: 'MY-RULE' }, cssDefaultsVersion: 6 } })
  assert.equal(f.config().columnCss.mm, 'MY-RULE')
})

test('config: валидация отвергает битые формы services/pinned и не меняет файл', async t => {
  // P2-02: config:save асинхронный — отказ приходит отклонённым Promise.
  const f = loadMain(t, { config: good })
  const before = fs.readFileSync(f.configPath, 'utf8')
  const bads = [
    { services: {} },
    { services: [null] },
    { services: [{ id: '', url: 'https://x.test/' }] },
    { services: [{ id: 'mm', url: '' }] },
    { services: [{ id: 'mm' }] },
    { services: [{ id: 'mm', url: 'https://x.test/' }, { id: 'mm', url: 'https://y.test/' }] },
    { pinned: {} },
    { pinned: [{ id: 'p1', url: 'https://x.test/' }] },
    { pinned: [{ id: 'p1', serviceId: 'mm' }] },
    { pinned: [{ id: 'p1', serviceId: 'mm', url: 'https://x.test/', title: 42 }] },
    { pinned: [{ id: 'p1', serviceId: 'mm', url: 'https://x.test/', titleCustom: 'yes' }] }
  ]
  for (const bad of bads) {
    await assert.rejects(f.invoke('config:save', { ...plain(f.config()), ...bad }), /Некорректный формат настроек/, JSON.stringify(bad))
  }
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), before)
})

test('config: валидация колонок CSS, zoom, избранного и окна', async t => {
  const f = loadMain(t, { config: good })
  const base = () => plain(f.config())
  const bads = [
    { columnCss: [] },
    { columnCss: { mm: 42 } },
    { zoom: 'x' },
    { zoom: { mm: 0 } },
    { zoom: { mm: -1 } },
    { zoom: { mm: Number.POSITIVE_INFINITY } },
    { favAvatarSize: 'huge' },
    { favPreviewVisible: 1 },
    { favPreviewLines: 3 },
    { favCommentVisible: 'true' },
    { favCommentStyle: 'fancy' },
    { favCommentPlacement: 'left' },
    { favoritesMentionBadge: 1 },
    { serviceMemorySaver: 'true' },
    { serviceBackgroundThrottling: null },
    { serviceIdleUnload: 0 },
    { serviceMemoryGuard: {} },
    { priorityPollingEnabled: 1 }
  ]
  for (const bad of bads) {
    await assert.rejects(f.invoke('config:save', { ...base(), ...bad }), /Некорректный формат настроек/, JSON.stringify(bad))
  }
  // P3-01: windowState не входит в CONFIG_IPC_KEYS — любая его форма из IPC
  // игнорируется и никогда не становится состоянием окна.
  for (const ignored of ['maximized', { width: 0 }, { height: -5 }, { x: '10' }, { maximized: 'yes' }, null]) {
    assert.equal(await f.invoke('config:save', { tabIcons: false, windowState: ignored }), true, JSON.stringify(ignored))
    assert.equal(f.config().windowState, null, 'windowState не принят из IPC')
  }
  assert.equal(await f.invoke('config:save', { ...base(), favAvatarSize: 'small', favPreviewLines: 1, favCommentPlacement: 'inline', windowState: null }), true)
  assert.equal(f.config().favAvatarSize, 'small')
  assert.equal(f.config().favPreviewLines, 1)
  assert.equal(f.config().favCommentPlacement, 'inline')
})

test('config: legacy null в необязательных полях пина удаляется при загрузке и не возвращается', async t => {
  const legacy = {
    services: [],
    pinned: [{ id: 'p1', serviceId: 'mm', url: 'https://mattermost.example.com/x', annotation: null, mcpProject: null, titleCustom: null }]
  }
  const f = loadMain(t, { config: legacy })
  const pin = f.config().pinned[0]
  assert.equal('annotation' in pin, false)
  assert.equal('mcpProject' in pin, false)
  assert.equal('titleCustom' in pin, false)
  assert.equal(await f.invoke('config:save', { tabIcons: true }), true)
  const savedPin = f.savedConfig().pinned[0]
  assert.equal('annotation' in savedPin, false)
  assert.equal('mcpProject' in savedPin, false)
})

test('config: устаревшее согласие TG live-fallback игнорируется и уходит из файла', async t => {
  // Галочка «читать открытое представление Telegram» удалена: запасной
  // источник выбирается автоматически по видимости вьюхи. Булево значение из
  // старой сборки не должно ни влиять, ни ломать загрузку конфига.
  const f = loadMain(t, { config: { services: [], pinned: [], mcpTgLiveFallback: true, mcpTgActiveFallback: false } })
  const config = f.config()
  assert.equal('mcpTgLiveFallback' in config, false, 'true из старой сборки игнорируется')
  assert.equal('mcpTgActiveFallback' in config, false, 'false из старой сборки игнорируется')
  assert.equal(await f.invoke('config:save', { tabIcons: true }), true)
  const saved = f.savedConfig()
  assert.equal('mcpTgLiveFallback' in saved, false, 'после записи ключ больше не хранится')
  assert.equal('mcpTgActiveFallback' in saved, false)
})

test('config: отклонённое сохранение не меняет ни память, ни файл и не раскрывает деталей', async t => {
  const f = loadMain(t, { config: good })
  const before = fs.readFileSync(f.configPath, 'utf8')
  const snapshot = JSON.stringify(plain(f.config()))
  // P2-02: отказ асинхронного сохранения — отклонённый Promise.
  let error
  try { await f.invoke('config:save', { ...plain(f.config()), priorityPollingCount: 501 }) } catch (caught) { error = caught }
  assert.ok(error)
  assert.match(error.message, /Некорректный формат настроек/)
  assert.equal(error.message.includes(f.configPath), false, 'путь не утекает')
  assert.equal(error.message.includes('501'), false, 'значение не утекает')
  assert.equal(JSON.stringify(plain(f.config())), snapshot)
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), before)
  assert.ok(f.dialogs.some(args => args[0] === 'ChatHub — настройки'), 'пользователь уведомлён')
})

test('config: .bak содержит байт-в-байт предыдущий файл перед перезаписью', async t => {
  const f = loadMain(t, { config: good })
  const before = fs.readFileSync(f.configPath, 'utf8')
  assert.equal(await f.invoke('config:save', { tabIcons: true }), true)
  assert.equal(fs.readFileSync(f.configPath + '.bak', 'utf8'), before)
  assert.equal(f.savedConfig().tabIcons, true)
})

test('config: отсутствующий основной файл при годном .bak восстанавливается при старте', t => {
  const root = makeTempDir(t, 'app-main-bak-')
  const dir = path.join(root, 'profile')
  fs.mkdirSync(dir, { recursive: true })
  const backup = JSON.stringify({ services: [], pinned: [], tabIcons: true })
  fs.writeFileSync(path.join(dir, 'config.json.bak'), backup)
  const f = loadMain(t, { configDir: dir })
  assert.equal(f.config().tabIcons, true, 'конфиг прочитан из .bak')
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), backup, 'основной файл восстановлен из копии')
  assert.equal(f.dialogs.some(args => args[0] === 'ChatHub — настройки'), true, 'восстановление не молчит')
})
