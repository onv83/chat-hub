// ChatHub — все мессенджеры в одном окне + сборная вкладка с закреплёнными чатами
const { app, BrowserWindow, ipcMain, session, shell, webContents, Menu, nativeTheme, dialog } = require('electron')
try { app.commandLine.appendSwitch('autoplay-policy', 'user-gesture-required') } catch (e) {}
const path = require('path')
const { pathToFileURL } = require('url')
const fs = require('fs')
// MCP-экспорт: мост запускается дочерним процессом (Electron как Node), а
// manifest уходит ему в stdin (`--manifest -`): временный файл в os.tmpdir()
// не создаётся, поэтому план выгрузки не остаётся на диске после прогона.
const { spawn, execFile } = require('child_process')
const os = require('os')
const crypto = require('crypto')
const { installGuestNotificationPolicy } = require('./guest-notification-policy')
// Проверка прокси перед setProxy: мёртвый локальный порт не должен превращать
// загрузку сервиса в немой белый экран chrome-error.
const {
  DEFAULT_PROXY_PROBE_TIMEOUT_MS,
  probeProxyEndpoint,
  proxyDisplay,
  resolveProxyConfig
} = require('./service-proxy')
// A-13: единый владелец CDP-сессий webContents (вставка файла, trusted click,
// тема). Параллельные захваты делят одну attach-сессию, чужой отладчик не
// отсоединяется.
let createCdpSessionRegistry = null
let cdpSessions = null
// Ленивая инициализация: config-тесты грузят main.js в узком vm-стенде без
// нового модуля. До первого CDP-захвата зависимость не нужна.
function cdpSessionRegistry() {
  if (!cdpSessions) {
    if (!createCdpSessionRegistry) ({ createCdpSessionRegistry } = require('./cdp-session'))
    cdpSessions = createCdpSessionRegistry()
  }
  return cdpSessions
}
// Тема держит подключение живым для Emulation.setEmulatedMedia; это один
// долгоживущий захват на webContents, а не attach на каждый вызов.
const themeCdpReleases = new WeakMap()

// P2-12: общий с мостом потоковый декодер и пределы чтения. Модуль грузится
// лениво, как остальные mcp-export-модули: main.js должен загружаться и без него.
let mcpByteStreamCache = null
function mcpByteStreamModule() {
  if (!mcpByteStreamCache) mcpByteStreamCache = require('./mcp-export/core/byte-stream')
  return mcpByteStreamCache
}

// Корпоративные хосты не должны уходить в системный прокси, если он включён.
// Список задаётся локально через CHATHUB_PROXY_BYPASS (через запятую), шаблоны
// вроде *.example.com поддерживаются Electron; в публичном коде адресов нет.
const BYPASS_HOSTS = String(process.env.CHATHUB_PROXY_BYPASS || '')
  .split(',').map(s => s.trim()).filter(Boolean)
app.commandLine.appendSwitch(
  'proxy-bypass-list',
  ['<-loopback>', ...BYPASS_HOSTS, 'localhost', '127.0.0.1'].join(';')
)

function portableUserDataPath(resourcesPath, execPath, appDir = __dirname, hasMarker = false) {
  if (!hasMarker || typeof resourcesPath !== 'string' || !resourcesPath || typeof execPath !== 'string' || !execPath) return ''
  try {
    if (path.resolve(appDir) !== path.resolve(resourcesPath, 'app')) return ''
    return path.join(path.dirname(execPath), 'data')
  } catch (e) { return '' }
}

const PORTABLE_DATA = portableUserDataPath(
  process.resourcesPath,
  process.execPath,
  __dirname,
  fs.existsSync(path.join(__dirname, 'portable.json'))
)

// dev-копия: CHATHUB_DEV_DATA переносит userData (сессии, конфиг) в отдельную
// папку, чтобы версия для разработки не делила состояние с рабочей
if (process.env.CHATHUB_DEV_DATA) {
  app.setName('ChatHub DEV QA')
  app.setPath('userData', process.env.CHATHUB_DEV_DATA)
  app.setPath('sessionData', process.env.CHATHUB_DEV_DATA)
  process.env.CHATHUB_MCP_REGISTRY = path.join(process.env.CHATHUB_DEV_DATA, 'qa-mcp-registry.json')
  // отдельный AppUserModelID: иначе Windows склеивает окно dev-копии с
  // ярлыком стабильной версии в панели задач (клик по ярлыку открывал DEV)
  app.setAppUserModelId('ChatHub.Dev')
} else {
  // Portable build keeps logins and config inside its unpacked folder.
  if (PORTABLE_DATA) app.setPath('userData', PORTABLE_DATA)
  // стабильная версия: отдельный AUMID, чтобы панель задач и уведомления
  // не показывали «Electron»
  app.setAppUserModelId('ChatHub')
}
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json')
const TELEMOST_CONNECTION_LOG = path.join(app.getPath('userData'), 'telemost-connection.log')

function logTelemostConnection(payload) {
  const state = payload?.state
  const scope = payload?.scope
  if (!['retry-visible', 'retry-cleared'].includes(state) || !['pin', 'service'].includes(scope)) return false
  try {
    return appendLocalLog(TELEMOST_CONNECTION_LOG, '[' + new Date().toISOString() + '] ' + state + ' ' + scope + '\n')
  } catch { return false }
}

const DEFAULT_CONFIG = {
  cssDefaultsVersion: 6,
  tabIcons: false,
  pinBackgroundActive: false,
  svcNameVisible: true,
  serviceMemorySaver: false,
  // новые контроли памяти сервисов: строгие булевы значения, по умолчанию
  // выключены; legacy serviceMemorySaver не переносится ни на одну из них
  serviceBackgroundThrottling: false,
  serviceIdleUnload: false,
  serviceMemoryGuard: false,
  priorityPollingEnabled: false,
  priorityPollingCount: 50,
  // Параметры MCP-экспорта: каталог не выбран, глубина — одна неделя.
  mcpExportDir: '',
  mcpExportDepthDays: 7,
  mcpExportAll: false,
  // Предел сообщений на один чат при MCP-выгрузке: целое 10..1000.
  // Значение читается в момент запуска; отсутствие ключа = 200.
  mcpExportChatMessageLimit: 200,
  // Терпеливое открытие TG: сколько ждать hash+peer перед ошибкой. Это не
  // доказательство личности: совпадение по-прежнему проверяется атомарно
  // перед каждым чтением. Значение — целое 1000..120000 мс.
  mcpTgPeerReadyMs: 25000,
  favAvatarSize: 'large',
  favPreviewVisible: true,
  favPreviewLines: 2,
  favCommentVisible: true,
  favCommentStyle: 'muted',
  favCommentPlacement: 'right',
  // Отдельный бейдж @упоминаний рядом с красным счётчиком в строках избранного.
  // По умолчанию выключен: прежнее поведение — @N вместо числа непрочитанных.
  favoritesMentionBadge: false,
  services: [
    { id: 'mm',  name: 'Mattermost',             url: 'https://mattermost.example.com', partition: 'persist:mm' },
    { id: 'tg',  name: 'Telegram',               url: 'https://web.telegram.org/k/', partition: 'persist:tg', proxy: 'http://127.0.0.1:18888' },
    { id: 'max', name: 'MAX',                    url: 'https://web.max.ru/',         partition: 'persist:max' },
    { id: 'ydx', name: 'Яндекс Чат (Телемост)',  url: 'https://telemost.yandex.ru/', partition: 'persist:ydx' }
  ],
  // CSS применяется ТОЛЬКО к колонкам сборной вкладки (прячем боковые панели),
  // вкладки самих мессенджеров не трогаем.
  columnCss: {
    // MM: в пинах только лента чата. Скрыты: навигация слева, вся верхняя полоса
    // (#global-header: продукты, поиск, помощь), шапка канала (.channel-header:
    // кнопка Channel, избранное, участники, файлы) и полоса плагинов (.app-bar:
    // focalboard, playbooks, todo). Правая панель треда (RHS) НЕ скрывается —
    // треды по «N ответов» работают; открытая с прошлой сессии панель
    // закрывается один раз при загрузке пин-вьюхи (см. ensurePinView).
    mm: '#SidebarContainer,#sidebar-left,.sidebar--left,.team-sidebar{display:none!important}#global-header{display:none!important}.channel-header{display:none!important}.app-bar{display:none!important}',
    // TG: вместо фиксированного сдвига -202px (при сужении уводил чат за левый
    // край) — растяжка #column-center на контейнер (absolute: left/right 0).
    tg: '.sidebar,.right-column{display:none!important} #column-center{margin:0!important;left:0!important;right:0!important;width:auto!important;max-width:none!important;transform:none!important}',
    // MAX: без фиксированного -77px (та же болезнь при сужении). Навигацию MAX
    // и ширину ленты в пинах задаёт insertCSS в ensurePinView (там медиа-сдвиг);
    // в конфиге — только базовые правила.
    max: '.app>aside{display:none!important}.app{margin:0!important;width:100%!important;max-width:none!important;min-width:0!important;box-sizing:border-box!important}',
    // Yandex GlobalBar (64px: Алиса/Почта/Диск...) после обновления веба торчит
    // в пинах отдельно от колонки — скрываем его и там (в сервисной вкладке —
    // своим insertCSS).
    ydx: '.yamb-root__layout>.ui-layout_direction_column,.yamb-sidebar,[class^="GlobalBarRoot"]{display:none!important}'
  },
  zoom: { mm: 1, tg: 1, max: 1, ydx: 1 },
  favBadgeAlways: false,
  // P2-01: по умолчанию в activity хранятся только время и счётчики.
  // Текст превью и авторство — отдельная опция; при выключенной опции main
  // вычищает их из любой сохраняемой версии конфига.
  activityTextCache: false,
  pinned: []
}

// Локальный адрес Mattermost задаётся окружением, а не публичным кодом:
// CHATHUB_MM_URL=https://<host> перед запуском. Иначе — плейсхолдер выше.
if (process.env.CHATHUB_MM_URL) {
  const mmService = DEFAULT_CONFIG.services.find(s => s.id === 'mm')
  if (mmService) mmService.url = process.env.CHATHUB_MM_URL
}

let configTempSequence = 0
let configWriteBlocked = false
const configNotices = new Set()
const configObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// P3-01: пределы размеров конфигурации. Документ приходит и из файла (миграция
// старой версии), и из IPC, поэтому границы общие: без них рендерер мог
// прислать патч произвольного размера и получить его на диск. Значения взяты с
// запасом к реальным: 4 сервиса, до 500 пинов (столько же принимает выгрузка),
// activity — история по каждому пину. Таблица только для чтения в рантайме.
const CONFIG_LIMITS = {
  services: 32,           // записей в services
  pinned: 500,            // записей в pinned
  id: 200,                // символов в id сервиса/пина и в имени ключа
  url: 4096,              // символов в url
  label: 200,             // символов в name/title
  partition: 200,         // символов в partition
  proxy: 2048,            // символов в proxy
  pinKey: 512,            // символов в key пина
  cssMaps: 64,            // ключей в columnCss
  cssValue: 100000,       // символов в одном CSS-правиле
  zoomMaps: 64,           // ключей в zoom
  activityMaps: 64,       // карт в activity
  activityEntries: 5000,  // записей в одной карте activity
  activityText: 4096,     // символов в строковом значении activity
  configKeys: 256,        // верхнеуровневых ключей
  nodes: 50000,           // узлов во всём документе
  depth: 10,              // вложенность
  bytes: 2 * 1024 * 1024  // символов в JSON-документе
}

// Итеративный обход вместо рекурсии: специально собранный документ не должен
// уронить main переполнением стека. Циклы (structured clone их допускает)
// считаются один раз.
function configDocumentFits(value) {
  const seen = new Set()
  const stack = [{ node: value, depth: 0 }]
  let nodes = 0
  while (stack.length) {
    const current = stack.pop()
    nodes += 1
    if (nodes > CONFIG_LIMITS.nodes) return false
    if (current.depth > CONFIG_LIMITS.depth) return false
    const node = current.node
    if (node === null || typeof node !== 'object') continue
    if (seen.has(node)) continue
    seen.add(node)
    for (const key of Object.keys(node)) {
      if (key.length > CONFIG_LIMITS.id) return false
      stack.push({ node: node[key], depth: current.depth + 1 })
    }
  }
  return true
}

// Размер документа в символах. JSON.stringify здесь же отсекает циклы и
// BigInt: такой документ не сериализуется, значит и на диск не попадёт.
function configTextLength(value) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text.length : Infinity
  } catch { return Infinity }
}

function validateConfig(value) {
  const invalid = () => { throw new Error('Некорректный формат настроек; сохранение отменено.') }
  if (!configObject(value)) invalid()
  if (!configDocumentFits(value) || configTextLength(value) > CONFIG_LIMITS.bytes) invalid()
  if (Object.keys(value).length > CONFIG_LIMITS.configKeys) invalid()
  for (const key of ['services', 'pinned']) {
    if (!(key in value)) continue
    const limit = key === 'services' ? CONFIG_LIMITS.services : CONFIG_LIMITS.pinned
    if (!Array.isArray(value[key]) || value[key].length > limit) invalid()
    const ids = new Set()
    for (const item of value[key]) {
      if (!configObject(item) || typeof item.id !== 'string' || !item.id || item.id.length > CONFIG_LIMITS.id || ids.has(item.id)) invalid()
      ids.add(item.id)
      const required = key === 'services' ? ['url', 'partition'] : ['serviceId', 'url']
      for (const field of required) {
        if (typeof item[field] !== 'string' || !item[field] || item[field].length > CONFIG_LIMITS.url) invalid()
      }
      for (const field of ['name', 'title']) {
        if (field in item && (typeof item[field] !== 'string' || item[field].length > CONFIG_LIMITS.label)) invalid()
      }
      if ('partition' in item && (typeof item.partition !== 'string' || item.partition.length > CONFIG_LIMITS.partition)) invalid()
      if ('proxy' in item && (typeof item.proxy !== 'string' || item.proxy.length > CONFIG_LIMITS.proxy)) invalid()
      if ('key' in item && (typeof item.key !== 'string' || item.key.length > CONFIG_LIMITS.pinKey)) invalid()
      // Необязательные локальные поля пина (комментарий, проект MCP, провенанс
      // названия) в старых сборках могли сохраниться как null. Отсутствие
      // допустимо, поэтому null нормализуем — удаляем ключ, а не отвергаем весь
      // конфиг: иначе следующий запуск ушёл бы в обработку повреждённых настроек.
      if (key === 'pinned') {
        for (const field of ['annotation', 'mcpProject', 'titleCustom']) {
          if (field in item && item[field] === null) delete item[field]
        }
      }
      if (key === 'pinned' && 'annotation' in item && (typeof item.annotation !== 'string' || item.annotation.length > 80)) invalid()
      // mcpProject — локальная служебная привязка к проекту MCP: только строка
      // (пустая допустима; удаление ключа при очистке делает renderer).
      if (key === 'pinned' && 'mcpProject' in item && (typeof item.mcpProject !== 'string' || item.mcpProject.length > 80)) invalid()
      // titleCustom — провенанс локального названия: true значит «это имя задал
      // человек», и авто-переименование его не трогает. Отсутствие допустимо
      // (старые конфиги), всё кроме boolean — отказ.
      if (key === 'pinned' && 'titleCustom' in item && typeof item.titleCustom !== 'boolean') invalid()
    }
  }
  for (const key of ['columnCss', 'zoom', 'activity']) {
    if (key in value && !configObject(value[key])) invalid()
  }
  if (value.columnCss) {
    const rules = Object.values(value.columnCss)
    if (rules.length > CONFIG_LIMITS.cssMaps) invalid()
    for (const rule of rules) {
      if (typeof rule !== 'string' || rule.length > CONFIG_LIMITS.cssValue) invalid()
    }
  }
  if (value.zoom) {
    const levels = Object.values(value.zoom)
    if (levels.length > CONFIG_LIMITS.zoomMaps) invalid()
    if (levels.some(v => !Number.isFinite(v) || v <= 0)) invalid()
  }
  // activity — карты «pinId → значение» и служебные разделы сервисов. Границы
  // на число карт, записей и длину текста: иначе один патч мог раздуть файл.
  if (value.activity) {
    const maps = Object.values(value.activity)
    if (maps.length > CONFIG_LIMITS.activityMaps) invalid()
    for (const map of maps) {
      if (!configObject(map)) continue
      const entries = Object.values(map)
      if (entries.length > CONFIG_LIMITS.activityEntries) invalid()
      for (const item of entries) {
        if (typeof item === 'string' && item.length > CONFIG_LIMITS.activityText) invalid()
      }
    }
  }
  if ('favAvatarSize' in value && !['large', 'medium', 'small'].includes(value.favAvatarSize)) invalid()
  if ('favPreviewVisible' in value && typeof value.favPreviewVisible !== 'boolean') invalid()
  if ('favPreviewLines' in value && ![1, 2].includes(value.favPreviewLines)) invalid()
  if ('favCommentVisible' in value && typeof value.favCommentVisible !== 'boolean') invalid()
  if ('favCommentStyle' in value && !['muted', 'title'].includes(value.favCommentStyle)) invalid()
  if ('favCommentPlacement' in value && !['inline', 'right'].includes(value.favCommentPlacement)) invalid()
  if ('favoritesMentionBadge' in value && typeof value.favoritesMentionBadge !== 'boolean') invalid()
  if ('activityTextCache' in value && typeof value.activityTextCache !== 'boolean') invalid()
  // actResetN — одноразовые флаги миграций рендерера. Старые сборки могли
  // записать 0/1 вместо boolean: такое значение принимаем, чтобы не объявить
  // исправный конфиг повреждённым; IPC пишет только boolean.
  for (const key of ['actReset1', 'actReset2', 'actReset3', 'actReset4', 'actReset5', 'actReset6']) {
    if (key in value && typeof value[key] !== 'boolean' && value[key] !== 0 && value[key] !== 1) invalid()
  }
  if ('serviceMemorySaver' in value && typeof value.serviceMemorySaver !== 'boolean') invalid()
  if ('serviceBackgroundThrottling' in value && typeof value.serviceBackgroundThrottling !== 'boolean') invalid()
  if ('serviceIdleUnload' in value && typeof value.serviceIdleUnload !== 'boolean') invalid()
  if ('serviceMemoryGuard' in value && typeof value.serviceMemoryGuard !== 'boolean') invalid()
  if ('priorityPollingEnabled' in value && typeof value.priorityPollingEnabled !== 'boolean') invalid()
  if ('priorityPollingCount' in value && (!Number.isInteger(value.priorityPollingCount) || value.priorityPollingCount < 1 || value.priorityPollingCount > 500)) invalid()
  // Границы MCP-параметров проверяются тем же контрактом, что и остальные
  // настройки. Отсутствие ключей у старых конфигов допустимо: loadConfig
  // дополнит их значениями DEFAULT_CONFIG.
  if ('mcpExportChatMessageLimit' in value && (!Number.isInteger(value.mcpExportChatMessageLimit) ||
      value.mcpExportChatMessageLimit < 10 || value.mcpExportChatMessageLimit > 1000)) invalid()
  if ('mcpTgPeerReadyMs' in value && (!Number.isInteger(value.mcpTgPeerReadyMs) ||
      value.mcpTgPeerReadyMs < 1000 || value.mcpTgPeerReadyMs > 120000)) invalid()
  // Новые ключи не нормализуем: null и значения других типов отклоняем.
  if ('mcpExportDir' in value && (typeof value.mcpExportDir !== 'string' || value.mcpExportDir.length > 500 || /[\x00-\x1F]/.test(value.mcpExportDir))) invalid()
  // Legacy depth is retained verbatim but ignored by the v2 export.
  // На деле глубина участвует в окне экспорта (windowStartMs у MAX/Телемоста),
  // поэтому мусор отклоняем: иначе 1.5 молча превратится в дефолт 7 и окно
  // выгрузки изменится без ведома пользователя.
  if ('mcpExportDepthDays' in value && (!Number.isInteger(value.mcpExportDepthDays) ||
      value.mcpExportDepthDays < 1 || value.mcpExportDepthDays > 30)) invalid()
  if ('mcpExportAll' in value && typeof value.mcpExportAll !== 'boolean') invalid()
  if ('windowState' in value && value.windowState !== null) {
    if (!configObject(value.windowState)) invalid()
    for (const key of ['x', 'y', 'width', 'height']) {
      if (key in value.windowState && (!Number.isFinite(value.windowState[key]) || (['width', 'height'].includes(key) && value.windowState[key] <= 0))) invalid()
    }
    if ('maximized' in value.windowState && typeof value.windowState.maximized !== 'boolean') invalid()
  }
  // P3-01: неизвестные ключи сохраняются ТОЛЬКО при загрузке файла — это
  // миграция конфигурации старой (и задел под новую) версии. IPC-патч идёт
  // через configIpcPatch и такого права не имеет.
  return value
}

// P3-01: единственные верхнеуровневые разделы, которые рендерер может прислать
// в config:save. Патч собирается из текущего config, поэтому отброшенный ключ
// не теряет уже сохранённое значение — миграционные данные остаются в файле.
const CONFIG_IPC_KEYS = new Set([
  'actReset1', 'actReset2', 'actReset3', 'actReset4', 'actReset5', 'actReset6',
  'activity', 'activityTextCache', 'badgeVisible', 'columnCss', 'cssDefaultsVersion',
  'favAvatarSize', 'favBadgeAlways', 'favCommentPlacement', 'favCommentStyle',
  'favCommentVisible', 'favoritesMentionBadge', 'favPreviewLines', 'favPreviewVisible',
  'layout', 'listWidth', 'maxLiveViews', 'mcpExportAll', 'mcpExportChatMessageLimit',
  'mcpExportDepthDays', 'mcpExportDir', 'mcpTgPeerReadyMs', 'pinBackgroundActive',
  'pinned', 'priorityPollingCount', 'priorityPollingEnabled', 'selectedPinId',
  'serviceBackgroundThrottling', 'serviceIdleUnload', 'serviceMemoryGuard',
  'serviceMemorySaver', 'services', 'sidebarWidth', 'svcBadgeVisible', 'svcNameVisible',
  'tabIcons', 'theme', 'zoom'
])

// Разделение миграции и IPC: известные разделы копируются, неизвестные
// отбрасываются до валидации и слияния. Патч без единого известного ключа —
// ошибка формата, а не молчаливый no-op: рендерер и main разошлись.
function configIpcPatch(value) {
  const invalid = () => { throw new Error('Некорректный формат настроек; сохранение отменено.') }
  if (!configObject(value)) invalid()
  if (!configDocumentFits(value) || configTextLength(value) > CONFIG_LIMITS.bytes) invalid()
  const patch = {}
  for (const key of Object.keys(value)) {
    if (CONFIG_IPC_KEYS.has(key)) patch[key] = value[key]
  }
  if (!Object.keys(patch).length) invalid()
  return validateConfig(patch)
}

// P2-01: карты активности с ключом pinId. Сервисные карты (svcTabTotals,
// журналы сеансов) сюда не входят: их ключ — id мессенджера, а не записи.
const PIN_ACTIVITY_MAPS = [
  'lastMsgAt', 'lastMsgDayOnly', 'lastMsgText', 'lastMsgSource', 'lastMsgPreview',
  'msgAuth', 'liveAct', 'rankAct', 'prevUnread', 'lastUsed', 'tgPeerOf',
  'tgIdentityKeys', 'pinAvatars', 'unreadBaseC', 'unreadBaseM', 'unreadTotals',
  'unreadTotalsAt', 'unreadDots', 'mmPinCounts', '__prevLastMsgAt', 'maxRemoteTitle',
  'maxRemoteTitlePath'
]

// Удалённая запись не должна оставлять активность ни в одной версии конфига:
// при каждой записи main сверяет activity с итоговым списком избранного.
// Предыдущая версия (config:save мержит патч с текущим config) уже не может
// вернуть предпросмотр удалённого чата; текстовая часть хранится только при
// явно включённой опции activityTextCache.
function pruneActivityForLivePins(cfg) {
  if (!configObject(cfg)) return cfg
  const live = new Set((Array.isArray(cfg.pinned) ? cfg.pinned : [])
    .map(item => item && item.id).filter(id => typeof id === 'string' && id))
  const activity = cfg.activity
  if (!configObject(activity)) return cfg
  for (const key of PIN_ACTIVITY_MAPS) {
    const map = activity[key]
    if (!configObject(map)) continue
    for (const id of Object.keys(map)) if (!live.has(id)) delete map[id]
  }
  if (cfg.activityTextCache !== true) {
    delete activity.lastMsgPreview
    delete activity.msgAuth
  }
  return cfg
}

// Старые конфиги могли не хранить partition у известных сервисов. До строгой
// валидации достраиваем его из defaults по id — иначе обновление превратило бы
// рабочий профиль в «повреждённый». Чужие сервисы без partition не мигрируем:
// их безопасную сессию угадать нельзя, они отклоняются валидацией.
function migrateServicePartitions(value) {
  if (!configObject(value) || !Array.isArray(value.services)) return value
  for (const svc of value.services) {
    if (!configObject(svc)) continue
    if (typeof svc.partition === 'string' && svc.partition) continue
    const known = DEFAULT_CONFIG.services.find(item => item.id === svc.id)
    if (known && typeof known.partition === 'string' && known.partition) svc.partition = known.partition
  }
  return value
}

// Старые сборки не проверяли границы двух MCP-полей и могли оставить в файле
// любое число/тип. При загрузке не объявляем такой профиль повреждённым:
// конечное число приводим к ближайшей границе, остальное удаляем (действует
// DEFAULT_CONFIG). Через IPC эти значения по-прежнему строго валидируются.
function migrateConfigForLoad(value) {
  const migrated = migrateServicePartitions(value)
  if (!configObject(migrated)) return migrated
  const normalize = (key, min, max) => {
    if (!(key in migrated)) return
    const current = migrated[key]
    if (Number.isInteger(current) && current >= min && current <= max) return
    if (typeof current === 'number' && Number.isFinite(current)) {
      migrated[key] = Math.min(max, Math.max(min, Math.round(current)))
      return
    }
    delete migrated[key]
  }
  normalize('mcpExportChatMessageLimit', 10, 1000)
  normalize('mcpTgPeerReadyMs', 1000, 120000)
  return migrated
}

function loadConfig() {
  let saved, original, missing = false
  try {
    original = fs.readFileSync(CONFIG_PATH, 'utf8')
    saved = validateConfig(migrateConfigForLoad(JSON.parse(original)))
  } catch (error) {
    missing = error.code === 'ENOENT'
    let backupText
    try {
      backupText = fs.readFileSync(CONFIG_PATH + '.bak', 'utf8')
      saved = validateConfig(migrateConfigForLoad(JSON.parse(backupText)))
    } catch (backupError) {
      // Only a truly new profile may autosave defaults. Corruption/read errors
      // must never turn an automatic renderer/window save into a factory reset.
      configWriteBlocked = !(missing && backupError.code === 'ENOENT')
      if (configWriteBlocked) reportConfigProblem('Настройки не прочитаны. Исходные файлы не изменены; сохранение отключено. Восстановите config.json из исправной копии и перезапустите ChatHub.')
      return JSON.parse(JSON.stringify(DEFAULT_CONFIG))
    }
    try {
      if (!missing) {
        if (original === undefined) throw new Error('unreadable')
        // Exclusive archive: never replace an earlier recovery artifact.
        const archive = CONFIG_PATH + '.invalid-' + Date.now() + '-' + process.pid + '-' + (++configTempSequence)
        fs.copyFileSync(CONFIG_PATH, archive, fs.constants.COPYFILE_EXCL)
        const fd = fs.openSync(archive, 'r+')
        try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      }
      atomicConfigWriteSync(CONFIG_PATH, backupText)
      reportConfigProblem('Настройки восстановлены из config.json.bak. Повреждённый исходный файл, если он был доступен, сохранён отдельно как config.json.invalid-… .')
    } catch {
      configWriteBlocked = true
      reportConfigProblem('Загружена резервная копия настроек, но восстановить основной файл не удалось. Исходные файлы сохранены; запись отключена до исправления config.json и перезапуска ChatHub.')
    }
  }
  const base = JSON.parse(JSON.stringify(DEFAULT_CONFIG))
  const merged = { ...base, ...saved }
  // доревьём дефолтные поля (например, proxy) в сохранённые сервисы по id
  merged.services = (saved.services || base.services).map(s => {
    const d = base.services.find(x => x.id === s.id)
    return d ? { ...d, ...s } : s
  })
  // устаревшие дефолтные CSS-правила обновляем принудительно (управляется версией)
  if (saved.cssDefaultsVersion !== base.cssDefaultsVersion) {
    merged.columnCss = { ...merged.columnCss, ...base.columnCss }
    merged.cssDefaultsVersion = base.cssDefaultsVersion
  }
  // Старое согласие «читать открытое представление Telegram» больше не
  // настройка: запасной источник выбирается автоматически по видимости вьюхи
  // (скрытая — можно, открытая на экране — TG_ACTIVE_VIEW_BLOCKED). Значение
  // true/false из прежних сборок игнорируется и при следующей записи уходит
  // из файла, а не влияет на поведение.
  delete merged.mcpTgLiveFallback
  delete merged.mcpTgActiveFallback
  // Старая версия конфига могла хранить предпросмотр чатов, которых уже нет
  // в избранном (и текст при выключенной опции). В память не пускаем.
  return pruneActivityForLivePins(merged)
}

let config = loadConfig()
// DEV only: a fresh Telegram partition permits an independent sign-in without
// touching or copying either the old DEV partition or the production profile.
const devTelegramSession = process.env.CHATHUB_DEV_DATA
  ? config.services.find(service => service.id === 'tg') : null
const devTelegramOriginalPartition = devTelegramSession ? devTelegramSession.partition : null
const devTelegramFreshPartition = 'persist:chathub-dev-tg-reauth'
if (devTelegramSession) devTelegramSession.partition = devTelegramFreshPartition
// тема приложения → nativeTheme: webview-мессенджеры в «системной» теме
// должны подхватывать светлый/тёмный режим сразу при старте
try { nativeTheme.themeSource = config.theme === 'light' ? 'light' : 'dark' } catch {}

function reportConfigProblem(message) {
  // Never expose parser errors, paths, configuration values or OS error text.
  if (configNotices.has(message)) return
  configNotices.add(message)
  console.error('[ChatHub config] ' + message)
  try { dialog.showErrorBox('ChatHub — настройки', message) } catch {}
}

// M9-R2 D1: rename поверх файла, открытого другим процессом (Python без
// FILE_SHARE_DELETE), даёт EPERM. Повторяем только транзиентные коды.
const CONFIG_RENAME_RETRY_DELAYS = [25, 75, 150]
const CONFIG_RENAME_RETRY_CODES = ['EPERM', 'EACCES', 'EBUSY']

// Асинхронная пауза повтора: не блокирует главный процесс и не крутит цикл.
const configRetryDelay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function renameConfigFile(temp, target) {
  let retries = 0
  for (;;) {
    try {
      await fs.promises.rename(temp, target)
      return
    } catch (error) {
      const code = error && typeof error.code === 'string' ? error.code : ''
      if (!CONFIG_RENAME_RETRY_CODES.includes(code) || retries >= CONFIG_RENAME_RETRY_DELAYS.length) throw error
      await configRetryDelay(CONFIG_RENAME_RETRY_DELAYS[retries])
      retries += 1
    }
  }
}

// fs.promises не экспортирует fsync; callback-форма даёт тот же асинхронный
// ввод-вывод и позволяет тестам подменять отказ по имени метода.
const configFsync = fd => new Promise((resolve, reject) => {
  fs.fsync(fd, error => error ? reject(error) : resolve())
})

// Резервирование имени временного файла: open 'wx' не даёт двум записям
// использовать один temp. Атомарность — write + fsync + rename в том же каталоге.
async function atomicConfigWrite(target, text) {
  const temp = target + '.tmp-' + process.pid + '-' + (++configTempSequence)
  let fd
  try {
    fd = await fs.promises.open(temp, 'wx', 0o600)
    try {
      await fs.promises.writeFile(fd, text, 'utf8')
      await configFsync(fd.fd)
    } finally {
      const closing = fd
      fd = undefined
      await closing.close()
    }
    // Same-directory replacement: never unlink/truncate the committed file.
    await renameConfigFile(temp, target)
  } finally {
    if (fd !== undefined) { try { await fd.close() } catch {} }
    try { await fs.promises.unlink(temp) } catch {}
  }
}

// Только загрузка/восстановление при старте: окна ещё нет, ждать событий
// нельзя. Повторов нет — асинхронная очередь работает после app ready.
function atomicConfigWriteSync(target, text) {
  const temp = target + '.tmp-' + process.pid + '-' + (++configTempSequence)
  let fd
  try {
    fd = fs.openSync(temp, 'wx', 0o600)
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, target)
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
    try { fs.unlinkSync(temp) } catch {}
  }
}

async function persistConfig(next = config) {
  try {
    if (configWriteBlocked) throw new Error('read-only recovery')
    validateConfig(next)
    const persisted = devTelegramSession && Array.isArray(next.services)
      ? { ...next, services: next.services.map(service => service.id === 'tg' && service.partition === devTelegramFreshPartition
        ? { ...service, partition: devTelegramOriginalPartition } : service) }
      : next
    const text = JSON.stringify(persisted, null, 2)
    validateConfig(JSON.parse(text))
    await fs.promises.mkdir(path.dirname(CONFIG_PATH), { recursive: true })
    let previous
    try { previous = await fs.promises.readFile(CONFIG_PATH, 'utf8') } catch (e) { if (e.code !== 'ENOENT') throw e }
    if (previous !== undefined) {
      validateConfig(migrateConfigForLoad(JSON.parse(previous)))
      await atomicConfigWrite(CONFIG_PATH + '.bak', previous)
    }
    await atomicConfigWrite(CONFIG_PATH, text)
  } catch {
    const message = 'Не удалось сохранить настройки. Предыдущий файл сохранён; изменения не записаны.'
    reportConfigProblem(message)
    throw new Error(message)
  }
}

// P2-02: единственная последовательная очередь записей в main. Следующая
// задача стартует только после завершения предыдущей (включая отказ), поэтому
// параллельные config:save не переставляют версии файла. next строится в
// момент выполнения по актуальному config, а не по устаревшему снимку IPC.
let configSaveChain = Promise.resolve()
function enqueueConfigChange(buildNext) {
  const run = configSaveChain.then(async () => {
    const previous = config
    const previousTransport = snapshotServiceTransport(previous)
    // P2-01: activity чистится по ИТОГОВОМУ списку избранного, а не по патчу
    // рендерера. Поэтому удаление записи/сервиса не оставляет предпросмотр
    // даже если какой-то путь UI забыл очистить свою карту.
    const next = pruneActivityForLivePins(buildNext(previous))
    await persistConfig(next)
    config = next
    await applyServiceChanges(previousTransport, next)
    return true
  })
  configSaveChain = run.then(() => {}, () => {})
  return run
}

// MAX блокирует неофициальные клиенты (моды и сторонние приложения), а UA
// Electron выдаёт ChatHub: «ChatHub/0.5.7 Chrome/156 Electron/45.3.4». Гостевой
// сессии MAX представляемся обычным Chrome — версия берётся из фактического
// Chromium, чтобы отпечаток совпадал с браузером.
function maxGuestUserAgent() {
  const chrome = process.versions.chrome || '120.0.0.0'
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + chrome + ' Safari/537.36'
}

// Прокси на уровне сессии каждого мессенджера: например, Telegram
// недоступен с этой машины напрямую и ходит через локальный прокси.
//
// Мёртвый прокси (порт не слушает) раньше применялся вслепую, и webview
// оставался на белом chrome-error без объяснений. Теперь перед
// setProxy({proxyRules}) делаем короткую TCP-пробу. Недоступный прокси не
// применяем: сессия идёт напрямую, настройка остаётся в config, а оболочка
// получает заметное уведомление с кнопкой повтора.
const serviceProxyStates = new Map()   // serviceId -> состояние последней проверки
const serviceProxyApplySeq = new Map() // serviceId -> поколение применения (гонка проб)
const serviceLoadFailures = new Map()  // webContents.id -> последняя ошибка главного фрейма

function configuredServiceById(serviceId) {
  return (config.services || []).find(svc => svc && svc.id === serviceId) || null
}

function serviceDisplayName(serviceId) {
  const svc = configuredServiceById(serviceId)
  return String((svc && svc.name) || serviceId || 'Сервис')
}

// Уведомления уходят только в окна-оболочки, созданные createWindow. Гостям и
// произвольным BrowserWindow этот канал недоступен.
function shellServiceNoticeTargets() {
  const targets = []
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      const wc = win && win.webContents
      if (!wc || wc.isDestroyed?.()) continue
      if (!shellContents.has(wc)) continue
      targets.push(wc)
    }
  } catch {}
  return targets
}

function sendServiceNotice(payload) {
  for (const wc of shellServiceNoticeTargets()) {
    try { wc.send('service:notice', payload) } catch {}
  }
}

// CDP-fallback вставки файлов: renderer не смог положить File в input через
// DataTransfer. Main ставит файлы в уже найденный input гостя по абсолютному
// пути. Пути остаются в main; renderer передаёт только requestId и id webview.
async function setFileInputInGuest(request) {
  const paths = Array.isArray(request && request.paths) ? request.paths.filter(value => typeof value === 'string') : []
  const wcId = request && request.webContentsId
  if (!paths.length || !Number.isSafeInteger(wcId) || wcId <= 0) return { ok: false, error: 'BAD_REQUEST' }
  const guest = findWebContentsById(wcId)
  if (!guest || guest.isDestroyed?.() || guest.getType?.() !== 'webview') return { ok: false, error: 'NOT_FOUND' }
  if (!guestServiceIds.has(guest) || guestServiceIds.get(guest) !== request.service) {
    return { ok: false, error: 'NOT_ALLOWED' }
  }
  const host = guestHostContents.get(guest)
  if (!host || !shellContents.has(host) || host.id !== request.senderId) return { ok: false, error: 'NOT_ALLOWED' }
  let releaseCdp = null
  try {
    releaseCdp = cdpSessionRegistry().acquire(guest)
    await guest.debugger.sendCommand('DOM.enable')
    const doc = await guest.debugger.sendCommand('DOM.getDocument', { depth: 1 })
    const rootId = doc && doc.root && doc.root.nodeId
    if (!rootId) return { ok: false, error: 'SEND_FAILED' }
    const found = await guest.debugger.sendCommand('DOM.querySelector', {
      nodeId: rootId,
      selector: 'input[type="file"]'
    })
    if (!found || !found.nodeId) return { ok: false, error: 'NOT_FOUND' }
    await guest.debugger.sendCommand('DOM.setFileInputFiles', { nodeId: found.nodeId, files: paths })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: 'SEND_FAILED' }
  } finally {
    if (releaseCdp) releaseCdp()
  }
}

// Локальный HTTP API отправки. Модуль грузится лениво: main.js остаётся
// загружаемым без него, а старт происходит после загрузки окна-оболочки.
let sendApiRuntime = null
let sendApiStarting = null
function ensureSendApiStarted() {
  if (sendApiStarting) return sendApiStarting
  try {
    const { createSendApi } = require('./send-api')
    const runtime = createSendApi({
      userDataDir: app.getPath('userData'),
      version: app.getVersion(),
      env: process.env,
      getPinned: () => (Array.isArray(config.pinned) ? config.pinned : []),
      getShellContents: () => shellServiceNoticeTargets().find(wc => typeof wc.send === 'function') || null,
      setFileInput: setFileInputInGuest
    })
    sendApiRuntime = runtime
    sendApiStarting = runtime.start().catch(error => {
      if (sendApiRuntime === runtime) sendApiRuntime = null
      sendApiStarting = null
      throw error
    })
    return sendApiStarting
  } catch (error) {
    sendApiStarting = null
    return Promise.reject(error)
  }
}

// A-15: наружу уходит только origin сбоя. Полный validatedURL (query/hash
// могут содержать OAuth code и идентификаторы чата) остаётся в main и
// используется только для точного retry.
function publicLoadFailure(failure) {
  const source = failure && typeof failure === 'object' ? failure : {}
  const origin = safeOrigin(source.url)
  return {
    serviceId: typeof source.serviceId === 'string' ? source.serviceId : '',
    serviceName: typeof source.serviceName === 'string' ? source.serviceName : '',
    errorCode: Number(source.errorCode) || 0,
    errorDescription: typeof source.errorDescription === 'string' ? source.errorDescription : '',
    url: origin && origin !== 'null' ? origin : '',
    webContentsId: Number(source.webContentsId) || 0,
    failedAt: Number(source.failedAt) || 0
  }
}

function serviceNoticeSnapshot() {
  const notices = []
  // Несколько вьюх одного сервиса (служебная вкладка + пины) могут упасть
  // одновременно. В renderer уходит одно уведомление на сервис — последнее
  // по времени; точный webContentsId остаётся для «Повторить».
  const byService = new Map()
  for (const failure of serviceLoadFailures.values()) {
    if (!failure || typeof failure.serviceId !== 'string') continue
    const previous = byService.get(failure.serviceId)
    if (!previous || (Number(failure.failedAt) || 0) >= (Number(previous.failedAt) || 0)) {
      byService.set(failure.serviceId, failure)
    }
  }
  for (const failure of byService.values()) {
    notices.push({ type: 'load-error', ...publicLoadFailure(failure) })
  }
  for (const record of guestCrashNotices.values()) {
    if (!record || typeof record.serviceId !== 'string') continue
    notices.push({ type: 'render-gone', ...publicGuestCrashNotice(record) })
  }
  for (const [serviceId, state] of serviceProxyStates) {
    if (!state || state.proxyFallback !== true) continue
    notices.push({
      type: 'proxy-fallback',
      serviceId,
      serviceName: serviceDisplayName(serviceId),
      proxy: state.proxy,
      reason: state.reason || 'unreachable'
    })
  }
  return notices
}

function findWebContentsById(id) {
  try {
    if (typeof webContents.fromId === 'function') {
      const found = webContents.fromId(id)
      if (found) return found
    }
  } catch {}
  try {
    return (webContents.getAllWebContents() || []).find(wc => wc && Number(wc.id) === id) || null
  } catch {
    return null
  }
}

// Снимок нужен при старте: fallback мог сработать до того, как renderer
// подписался на service:notice (проверка прокси начинается до createWindow).
ipcMain.handle('service:notices', event => {
  requireShellSender(event)
  return serviceNoticeSnapshot()
})

// «Повторить» в уведомлении: заново проверяем прокси, применяем его (или
// fallback) и только потом перезагружаем именно ту гостевую вьюху.
ipcMain.handle('service:retry-load', async (event, payload) => {
  requireShellSender(event)
  const serviceId = typeof payload?.serviceId === 'string' ? payload.serviceId : ''
  const service = configuredServiceById(serviceId)
  if (!service) return { ok: false, error: 'unknown-service' }
  let applied = null
  try { applied = await applyServiceSettings(service) } catch {}
  const requestedId = Number(payload?.webContentsId)
  const requestedCrashId = Number.isInteger(requestedId) && requestedId > 0 ? requestedId : 0
  let target = requestedCrashId ? findWebContentsById(requestedCrashId) : null
  if (target && (target.getType?.() !== 'webview' || guestServiceIdOf(target) !== serviceId)) target = null
  if (!target) {
    try {
      target = (webContents.getAllWebContents() || []).find(wc => {
        if (!wc || wc.getType?.() !== 'webview') return false
        return guestServiceIdOf(wc) === serviceId
      }) || null
    } catch {}
  }
  // Упавший renderer не лечится reload(): main возвращает renderer'у команду
  // пересоздать именно эту вьюху (service — авто/вручную, pin — по кнопке).
  let crash = requestedCrashId ? guestRenderGone.get(requestedCrashId) : null
  if (crash && crash.serviceId !== serviceId) crash = null
  if (!crash && target) {
    const targetCrash = guestRenderGone.get(Number(target.id))
    if (targetCrash && targetCrash.serviceId === serviceId) crash = targetCrash
  }
  if (!crash && !target) {
    for (const record of guestCrashNotices.values()) {
      if (!record || record.serviceId !== serviceId || record.role === 'export') continue
      if (!crash || (Number(record.failedAt) || 0) >= (Number(crash.failedAt) || 0)) crash = record
    }
  }
  if (crash) {
    // Ручной повтор — новое явное действие: лимит авто-попыток снова доступен.
    resetGuestCrashRecovery(serviceId)
    return {
      ok: true,
      proxy: applied,
      recreate: {
        serviceId,
        webContentsId: Number(crash.webContentsId) || 0,
        role: crash.role === 'service' || crash.role === 'pin' ? crash.role : '',
        instance: typeof crash.instance === 'string' ? crash.instance : ''
      }
    }
  }
  if (!target) return { ok: false, error: 'view-not-found', proxy: applied }
  try {
    const currentUrl = typeof target.getURL === 'function' ? String(target.getURL() || '') : ''
    // Сбой принадлежит конкретной вьюхе: чужой failure того же сервиса не
    // должен подменять адрес повтора.
    const failure = serviceLoadFailures.get(Number(target.id))
    const failedUrl = failure && failure.serviceId === serviceId && /^https:\/\//i.test(failure.url)
      ? failure.url
      : ''
    if (failedUrl && typeof target.loadURL === 'function') {
      // Повторяем именно неудавшуюся навигацию, а не chrome-error поверх неё.
      await target.loadURL(failedUrl)
    } else if (/^https:\/\//i.test(currentUrl) && typeof target.reload === 'function') {
      target.reload()
    } else if (typeof target.loadURL === 'function') {
      await target.loadURL(service.url)
    } else if (typeof target.reload === 'function') {
      target.reload()
    }
  } catch {
    try { if (typeof target.loadURL === 'function') await target.loadURL(service.url) } catch {}
  }
  return { ok: true, proxy: applied }
})

async function trySetSessionProxy(ses, proxyConfig) {
  try {
    await ses.setProxy(proxyConfig)
    return true
  } catch {
    return false
  }
}

function proxyFailureState(proxy, reason, extra = {}) {
  return {
    proxy: proxyDisplay(proxy),
    reachable: false,
    proxyFallback: true,
    proxyUnreachable: true,
    unverified: true,
    reason: reason || 'unreachable',
    checkedAt: Date.now(),
    ...extra
  }
}

function sendProxyFallbackNotice(service, state) {
  sendServiceNotice({
    type: 'proxy-fallback',
    serviceId: service.id,
    serviceName: serviceDisplayName(service.id),
    proxy: state.proxy,
    reason: state.reason || 'unreachable'
  })
}

async function applyServiceProxy(service, ses) {
  const proxy = String(service.proxy || '').trim()
  const seq = (serviceProxyApplySeq.get(service.id) || 0) + 1
  serviceProxyApplySeq.set(service.id, seq)
  if (!proxy) {
    const applied = await trySetSessionProxy(ses, { mode: 'system' })
    if (serviceProxyApplySeq.get(service.id) !== seq) return { stale: true }
    const previous = serviceProxyStates.get(service.id)
    if (!applied) {
      // A-07: не делаем вид, что системный режим применился. Состояние и
      // уведомление честно показывают сбой применения, proxy-ok не шлём.
      const state = proxyFailureState('', 'proxy-apply-failed', { proxyApplyFailed: true })
      serviceProxyStates.set(service.id, state)
      sendProxyFallbackNotice(service, state)
      return { mode: 'system', proxyFallback: true, reason: state.reason }
    }
    serviceProxyStates.delete(service.id)
    if (previous && previous.proxyFallback) {
      sendServiceNotice({ type: 'proxy-ok', serviceId: service.id, serviceName: serviceDisplayName(service.id), proxy: previous.proxy || '' })
    }
    return { mode: 'system' }
  }
  const decision = await resolveProxyConfig(proxy, {
    probe: probeProxyEndpoint,
    timeoutMs: DEFAULT_PROXY_PROBE_TIMEOUT_MS
  })
  if (serviceProxyApplySeq.get(service.id) !== seq) return { stale: true }
  if (decision.proxyRules) {
    const applied = await trySetSessionProxy(ses, { proxyRules: decision.proxyRules })
    if (serviceProxyApplySeq.get(service.id) !== seq) return { stale: true }
    if (applied) {
      const previous = serviceProxyStates.get(service.id)
      serviceProxyStates.set(service.id, {
        proxy: proxyDisplay(proxy),
        reachable: true,
        proxyFallback: false,
        proxyUnreachable: false,
        unverified: false,
        reason: '',
        checkedAt: Date.now()
      })
      if (previous && previous.proxyFallback) {
        sendServiceNotice({ type: 'proxy-ok', serviceId: service.id, serviceName: serviceDisplayName(service.id), proxy: proxyDisplay(proxy) })
      }
      return { proxyRules: decision.proxyRules }
    }
  }
  // Прокси не отвечает, не разобран или не смог примениться: не даём Chromium
  // уйти в chrome-error через него и не сообщаем об успехе.
  const directApplied = await trySetSessionProxy(ses, { mode: 'system' })
  if (serviceProxyApplySeq.get(service.id) !== seq) return { stale: true }
  const failedToApply = !!decision.proxyRules || !directApplied
  const reason = failedToApply ? 'proxy-apply-failed' : (decision.reason || 'unreachable')
  const state = proxyFailureState(proxy, reason, {
    // Probe мог быть успешным, но фактическое применение — нет. Эти поля не
    // дают спутать «порт слушается» и «Chromium принял настройки».
    reachable: decision.reachable === true,
    proxyApplyFailed: failedToApply,
    directApplied,
    unverified: decision.unverified === true || failedToApply
  })
  serviceProxyStates.set(service.id, state)
  sendProxyFallbackNotice(service, state)
  return {
    mode: 'system',
    proxyFallback: true,
    reason,
    ...(failedToApply ? { proxyApplyFailed: true } : {}),
    directApplied
  }
}

function applyServiceProxies() {
  for (const svc of config.services) {
    try {
      const ses = session.fromPartition(svc.partition)
      if (svc.id === 'max') ses.setUserAgent(maxGuestUserAgent())
      // Проверки асинхронные и идут параллельно: старт окна не ждёт сеть.
      applyServiceProxy(svc, ses).catch(() => {})
    } catch {}
  }
}

// defaultSession и popup не принадлежат service partition. Для них достаточно
// одной установки deny-политики; service-сессии по-прежнему переустанавливают
// обработчики при смене транспорта (P2-02).
const shellPermissionPolicySessions = new WeakSet()
function installShellPermissionPolicy(ses) {
  try {
    if (!ses || (typeof ses !== 'object' && typeof ses !== 'function')) return false
    if (shellPermissionPolicySessions.has(ses)) return true
    installGuestNotificationPolicy(ses)
    shellPermissionPolicySessions.add(ses)
    return true
  } catch {
    return false
  }
}

function applyServiceNotificationPolicy() {
  // A-09: defaultSession используется оболочкой и нативными OAuth-popup.
  // Гостевые partition настраиваются ниже; default/popup не должны оставаться
  // с разрешающей политикой Electron по умолчанию.
  installShellPermissionPolicy(session.defaultSession)
  // Один битый сервис/partition не должен ронять всю стартовую цепочку:
  // политика остальных сессий и создание окна продолжаются.
  for (const svc of Array.isArray(config.services) ? config.services : []) {
    try {
      if (!svc || typeof svc.partition !== 'string' || !svc.partition) continue
      installGuestNotificationPolicy(session.fromPartition(svc.partition))
    } catch (e) {
      try { console.error('[notifications] policy failed for service:', String(svc && svc.id || '' )) } catch {}
    }
  }
}

// Политика уведомлений и прокси зависят только от partition/proxy сервиса.
// Повторная запись настроек без изменения этих полей не должна заново
// назначать обработчики всем сессиям (P2-02).
async function applyServiceSettings(service) {
  try { installGuestNotificationPolicy(session.fromPartition(service.partition)) } catch {}
  try {
    const ses = session.fromPartition(service.partition)
    if (service.id === 'max') ses.setUserAgent(maxGuestUserAgent())
    return await applyServiceProxy(service, ses)
  } catch {
    return null
  }
}

function serviceTransportChanged(previous, next) {
  if (!previous) return true
  if (String(previous.partition || '') !== String(next.partition || '')) return true
  return String(previous.proxy || '').trim() !== String(next.proxy || '').trim()
}

// Снимок транспорта до сборки next: cfg из IPC может ссылаться на те же
// объекты сервисов, что и текущий config, поэтому сравнивать post-factum нельзя.
function snapshotServiceTransport(cfg) {
  const map = new Map()
  for (const svc of (cfg && cfg.services) || []) {
    if (!svc || typeof svc.id !== 'string') continue
    map.set(svc.id, { partition: String(svc.partition || ''), proxy: String(svc.proxy || '').trim() })
  }
  return map
}

async function applyServiceChanges(previousServices, nextConfig) {
  const pending = []
  for (const svc of (nextConfig && nextConfig.services) || []) {
    if (!svc || typeof svc.id !== 'string') continue
    if (serviceTransportChanged(previousServices.get(svc.id), svc)) pending.push(applyServiceSettings(svc))
  }
  // config:save отвечает после применения транспорта: вызывающий (и тест)
  // видит уже установленный прокси/fallback, а не промежуточное состояние.
  await Promise.all(pending)
}

function isShellSender(event) {
  try {
    const sender = event && event.sender
    const frame = event && event.senderFrame
    const shellUrl = pathToFileURL(path.join(__dirname, 'index.html')).href
    // P3-01: окно должно быть именно окном оболочки, созданным createWindow.
    // Совпадения URL и типа мало: чужой BrowserWindow с той же страницей
    // (например, открытый из внешнего кода) получает IPC только если он в
    // коллекции shell-окон.
    return sender?.getType?.() === 'window' &&
      shellContents.has(sender) &&
      sender.getURL?.() === shellUrl &&
      sender.mainFrame === frame &&
      frame?.url === shellUrl
  } catch { return false }
}
function requireShellSender(event) {
  if (!isShellSender(event)) throw new Error('Unauthorized IPC sender')
}

ipcMain.handle('config:get', event => {
  requireShellSender(event)
  return config
})
ipcMain.handle('config:save', async (event, cfg) => {
  requireShellSender(event)
  // P3-01: IPC принимает только известные разделы (configIpcPatch). Патч
  // рендерера — это изменённые верхнеуровневые ключи, а не весь конфиг:
  // неизвестные поля не попадают ни в валидацию, ни в файл.
  let patch
  try { patch = configIpcPatch(cfg) } catch {
    const message = 'Некорректный формат настроек; сохранение отменено.'
    reportConfigProblem(message)
    throw new Error(message)
  }
  // состояние окна (windowState) управляется только main — не даём рендереру его затирать.
  // next собирается в очереди по актуальному config: параллельные сохранения
  // не должны затирать более свежие подтверждённые поля.
  try {
    return await enqueueConfigChange(current => ({ ...current, ...patch, windowState: current.windowState || null }))
  } catch (error) {
    throw error instanceof Error ? error : new Error('Не удалось сохранить настройки.')
  }
})
ipcMain.handle('config:path', event => { requireShellSender(event); return CONFIG_PATH })
ipcMain.handle('diagnostics:telemost-connection', (event, payload) => {
  requireShellSender(event)
  return logTelemostConnection(payload)
})
// Результат выполнения send-запроса renderer'ом. Только окно-оболочка; main
// дополнительно сверяет requestId и webContents, которому запрос отправлялся.
ipcMain.handle('send-api:result', (event, requestId, result) => {
  requireShellSender(event)
  if (!sendApiRuntime || typeof requestId !== 'string') return false
  return sendApiRuntime.acceptRendererResult(requestId, result, event.sender && event.sender.id)
})
// CDP-fallback вставки файла: renderer передаёт только requestId и id своего
// webview; пути main берёт из pending send-запроса, а не от renderer.
ipcMain.handle('send-api:set-file-input', async (event, payload) => {
  requireShellSender(event)
  if (!sendApiRuntime || !payload || typeof payload !== 'object') return { ok: false, error: 'BAD_REQUEST' }
  return sendApiRuntime.setFileInput(payload.requestId, payload.webContentsId, event.sender && event.sender.id)
})
// Заполнение нативного диалога «Открытие» (Windows) для MAX: renderer уже
// открыл диалог trusted-кликом; main берёт пути вложений из pending-запроса
// и передаёт их PowerShell-скрипту (UIA + WM_SETTEXT + BM_CLICK).
ipcMain.handle('send-api:fill-dialog', async (event, payload) => {
  requireShellSender(event)
  if (!sendApiRuntime || !payload || typeof payload !== 'object') return { ok: false, error: 'BAD_REQUEST' }
  const paths = sendApiRuntime.getRequestPaths(payload.requestId, event.sender && event.sender.id)
  if (!paths || !paths.length) return { ok: false, error: 'NOT_FOUND' }
  const scriptPath = path.join(__dirname, 'scripts', 'win-open-dialog-fill.ps1')
  const names = paths.map(item => '"' + path.win32.normalize(String(item)).replace(/"/g, '') + '"').join(' ')
  return await new Promise(resolve => {
    let out = ''
    let doneOnce = false
    const finish = res => { if (!doneOnce) { doneOnce = true; resolve(res) } }
    try {
      const { spawn } = require('child_process')
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Names', names], { windowsHide: true })
      child.stdout.on('data', chunk => { out += String(chunk) })
      child.stderr.on('data', () => {})
      const timer = setTimeout(() => { try { child.kill() } catch (e) {} ; finish({ ok: false, error: 'SEND_FAILED', detail: 'PS_TIMEOUT' }) }, 25000)
      child.on('error', () => { clearTimeout(timer); finish({ ok: false, error: 'SEND_FAILED', detail: 'PS_SPAWN_ERR' }) })
      child.on('close', () => {
        clearTimeout(timer)
        if (out.indexOf('SET_OK') !== -1 && out.indexOf('INVOKED') !== -1) { finish({ ok: true }); return }
        const safe = String(out || '').replace(/[^A-Za-z0-9_]+/g, '_').slice(0, 40)
        finish({ ok: false, error: 'SEND_FAILED', detail: 'PS_' + (safe || 'EMPTY') })
      })
    } catch (e) { finish({ ok: false, error: 'SEND_FAILED', detail: 'PS_EXC' }) }
  })
})
// Клик в гостя через CDP (trusted): системный диалог выбора файла MAX
// открывается только на такой клик, sendInputEvent его не показывает.
ipcMain.handle('send-api:cdp-click', async (event, payload) => {
  requireShellSender(event)
  if (!sendApiRuntime || !payload || typeof payload !== 'object') return { ok: false, error: 'BAD_REQUEST' }
  const wcId = payload.webContentsId
  const x = Number(payload.x)
  const y = Number(payload.y)
  if (!Number.isSafeInteger(wcId) || wcId <= 0 || !Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: 'BAD_REQUEST' }
  const allowed = sendApiRuntime.getRequestPaths(payload.requestId, event.sender && event.sender.id)
  if (!allowed || !allowed.length) return { ok: false, error: 'NOT_FOUND' }
  const guest = findWebContentsById(wcId)
  if (!guest || guest.isDestroyed?.() || guest.getType?.() !== 'webview') return { ok: false, error: 'NOT_FOUND' }
  if (!guestServiceIds.has(guest) || guestServiceIds.get(guest) !== 'max') return { ok: false, error: 'NOT_ALLOWED' }
  let releaseCdp = null
  try {
    releaseCdp = cdpSessionRegistry().acquire(guest)
    await guest.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await guest.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await guest.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    return { ok: true }
  } catch (e) {
    return { ok: false, error: 'SEND_FAILED' }
  } finally {
    if (releaseCdp) releaseCdp()
  }
})
ipcMain.handle('app:version', event => { requireShellSender(event); return app.getVersion() })
// P3-04: проверка поставки без внешних сервисов. Канал включается только на
// время проверки (CHATHUB_DELIVERY_CHECK=1), не принимает аргументов и пишет
// лишь во временный каталог. Версию отдаёт main (app.getVersion()), поэтому
// renderer не может выдать свою версию за версию поставки. Модуль грузится
// лениво: main.js должен подниматься и без проверки поставки.
ipcMain.handle('app:delivery-check', async event => {
  requireShellSender(event)
  if (process.env.CHATHUB_DELIVERY_CHECK !== '1') return { ok: false, code: 'DELIVERY_CHECK_DISABLED' }
  try {
    const { runDeliveryCheck } = require('./app-delivery-check')
    return await runDeliveryCheck({
      appRoot: __dirname,
      version: app.getVersion(),
      tempRoot: path.join(os.tmpdir(), 'chathub-delivery-check-' + process.pid + '-' + Date.now())
    })
  } catch (error) {
    return { ok: false, code: 'DELIVERY_CHECK_FAILED' }
  }
})
// тема мессенджеров в webview: нативный prefers-color-scheme до webview НЕ
// доезжает (Electron не наследует его внутрь <webview>), поэтому подменяем
// media query через CDP-эмуляцию ЖИВО, без перезагрузки страниц. Телемост
// (theme_auto) и Telegram-webk следуют системной теме и перекрашиваются
// мгновенно; MM держит тему в настройках аккаунта — его переключаем там
// Тема держит CDP-подключение на весь срок жизни webview: это один захват
// общего владельца, а не attach на каждый вызов. Повторный applyThemeToWC
// переиспользует его; операционные захваты (файл/клик) делят ту же сессию.
function retainThemeCdp(wc) {
  if (themeCdpReleases.has(wc)) return themeCdpReleases.get(wc)
  try {
    const release = cdpSessionRegistry().acquire(wc)
    themeCdpReleases.set(wc, release)
    return release
  } catch { return null }
}
function applyThemeToWC(wc, v) {
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return
  try {
    if (!retainThemeCdp(wc)) return
    ignoreRejection(wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: v }]
    }))
  } catch {}
}
function applyThemeToAllWebviews() {
  const v = config.theme === 'light' ? 'light' : 'dark'
  for (const wc of webContents.getAllWebContents()) applyThemeToWC(wc, v)
}
app.on('web-contents-created', (_e, wc) => {
  muteNewGuestDuringExport(wc)
  // каждая новая webview (вкладка сервиса / пин) сразу получает тему
  wc.once('dom-ready', () => applyThemeToWC(wc, config.theme === 'light' ? 'light' : 'dark'))
})
ipcMain.handle('theme:set-source', (event, src) => {
  requireShellSender(event)
  if (src === 'light') config.theme = 'light'
  else if (src === 'dark') config.theme = 'dark'
  try { nativeTheme.themeSource = src === 'light' ? 'light' : 'dark' } catch {}
  applyThemeToAllWebviews()
  return true
})
// настоящий фокус ОКНА приложения: document.hasFocus() в рендерере врёт,
// когда фокус уходит внутрь webview (клик в чат мессенджера), из-за чего
// фоновые проходы печатали в поиск Telegram при живом пользователе
ipcMain.handle('win:focused', event => {
  requireShellSender(event)
  return BrowserWindow.getAllWindows().some(w => w.isFocused())
})

// --- Диагностика памяти сервисов (только чтение) ---
// Привязка guest↔сервис возникает ТОЛЬКО на did-attach-webview по точному
// совпадению guest.session === session.fromPartition(service.partition)
// (см. блок SERVICE_HOSTS): отказанные, неприкреплённые и неизвестные guests
// в снимок не попадают. Дополнительно рендерер регистрирует РОЛЬ и ЭКЗЕМПЛЯР
// уже привязанного guest (service / pin / export): это подсказка для выбора
// жертвы, а не замена сервисной привязки. PID, URL и прочие данные гостя в
// ответ не попадают.
function selectMemoryKiB(record) {
  const memory = record.memory && typeof record.memory === 'object' ? record.memory : null
  if (!memory) return null
  // Electron MemoryInfo сообщает KiB: privateBytes предпочтительнее, ноль валиден
  if (Number.isFinite(memory.privateBytes) && memory.privateBytes >= 0) return memory.privateBytes
  if (Number.isFinite(memory.workingSetSize) && memory.workingSetSize >= 0) return memory.workingSetSize
  return null
}
function serviceMetricKiBByPid() {
  const kibByPid = new Map()
  let records = null
  try { records = app.getAppMetrics() } catch { records = null }
  if (!Array.isArray(records)) return kibByPid
  for (const record of records) {
    if (!record || typeof record !== 'object') continue
    const pid = record.pid
    if (!Number.isInteger(pid) || pid <= 0) continue
    if (kibByPid.has(pid)) continue // дубликат PID не суммируется и не задваивается
    const kib = selectMemoryKiB(record)
    if (kib === null) continue // мусорная запись не занимает PID и ничего не изобретает
    kibByPid.set(pid, kib)
  }
  return kibByPid
}
function serviceMemorySnapshot() {
  const kibByPid = serviceMetricKiBByPid()
  let totalKiB = 0
  for (const kib of kibByPid.values()) totalKiB += kib
  // Метрика привязана к конкретному экземпляру гостя, а не к «сервису
  // целиком»: у одного мессенджера одновременно живут вкладка-сборщик,
  // представления избранного и (во время выгрузки) короткоживущая копия.
  // Наибольшее значение среди них больше не выдаётся за сервис.
  const instances = []
  const configuredServices = new Set((config.services || []).map(service => service && service.id).filter(Boolean))
  let guests = null
  try { guests = webContents.getAllWebContents() } catch { guests = null }
  if (Array.isArray(guests)) {
    for (const guest of guests) {
      if (!guest || typeof guest !== 'object' || guest.isDestroyed?.()) continue
      if (guest.getType?.() !== 'webview') continue
      const serviceId = guestServiceIds.get(guest)
      if (!serviceId || !configuredServices.has(serviceId)) continue
      let pid = null
      try { pid = guest.getOSProcessId() } catch { continue }
      if (!Number.isInteger(pid) || pid <= 0) continue
      const kib = kibByPid.get(pid)
      if (typeof kib !== 'number') continue
      const meta = guestInstances.get(guest)
      const role = meta && (meta.role === 'service' || meta.role === 'pin' || meta.role === 'export') ? meta.role : 'unknown'
      const instance = meta && typeof meta.instance === 'string' ? meta.instance : ''
      instances.push({ id: serviceId, role, instance, memoryMiB: Math.floor(kib / 1024) })
    }
  }
  // Стабильный порядок: конфиг сервисов, затем роль и экземпляр. Так рендерер
  // и тесты видят один и тот же снимок без зависимости от порядка вложений.
  const serviceOrder = new Map()
  for (const service of config.services || []) serviceOrder.set(service.id, serviceOrder.size)
  instances.sort((a, b) => {
    const sa = serviceOrder.has(a.id) ? serviceOrder.get(a.id) : Number.MAX_SAFE_INTEGER
    const sb = serviceOrder.has(b.id) ? serviceOrder.get(b.id) : Number.MAX_SAFE_INTEGER
    if (sa !== sb) return sa - sb
    if (a.role !== b.role) return a.role < b.role ? -1 : 1
    if (a.instance !== b.instance) return a.instance < b.instance ? -1 : 1
    return a.memoryMiB - b.memoryMiB
  })
  // только санированный снимок: без порогов, cooldown, видимости и команд
  // жизненного цикла; totalMiB суммирует те же выбранные per-process KiB
  // по всему дереву метрик независимо от привязки
  return { instances, totalMiB: Math.floor(totalKiB / 1024) }
}
ipcMain.handle('service-memory:metrics', event => {
  requireShellSender(event)
  return serviceMemorySnapshot()
})

// Роль и экземпляр уже привязанного гостя. Регистрация принимается только от
// окна-оболочки, только для существующего webview, который main уже связал с
// настроенным сервисом и который вложен в эту же оболочку. Само описание
// (role/instance) — подсказка для вытеснения, а не доверие к рендереру:
// сервисную привязку по-прежнему определяет только совпадение сессии.
const GUEST_INSTANCE_ROLES = new Set(['service', 'pin', 'export'])
function sanitizeGuestInstance(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,95}$/.test(value) ? value : ''
}
ipcMain.handle('webview:register', (event, payload) => {
  requireShellSender(event)
  if (!payload || typeof payload !== 'object') return false
  const wcId = payload.webContentsId
  if (!Number.isInteger(wcId) || wcId <= 0) return false
  const role = GUEST_INSTANCE_ROLES.has(payload.role) ? payload.role : ''
  const instance = sanitizeGuestInstance(payload.instance)
  if (!role || !instance) return false
  let guest = null
  try { guest = webContents.fromId(wcId) } catch { guest = null }
  if (!guest || typeof guest !== 'object' || guest.isDestroyed?.()) return false
  if (guest.getType?.() !== 'webview') return false
  if (!guestServiceIds.has(guest)) return false
  const host = guestHostContents.get(guest)
  if (!host || !shellContents.has(host)) return false
  guestInstances.set(guest, { role, instance })
  return true
})

// --- MCP-экспорт: каналы IPC, manifest и запуск моста ---
// Renderer не передаёт ни путей, ни списка чатов: manifest собирает main из
// своего конфига, путь моста — от корня приложения. Все каналы под
// requireShellSender; прогресс уходит только в shell-окно.
const MCP_SERVICES = ['mm', 'max', 'ydx']
const MCP_EXPORT_TIMEOUT_MS = 10 * 60 * 1000
// Закрытие окна-владельца: отмена запрашивается сразу, но окно закрывается
// только после фактического завершения запуска или по этому таймауту.
const MCP_CLOSE_CANCEL_TIMEOUT_MS = 5000
// MAX читается из того же webview, где пользователь залогинен: окно 9333 больше
// не нужно. Сбор идёт в окне-оболочке, сбой сбора не мешает остальным каналам.
const MAX_COLLECT_TIMEOUT_MS = 10000
const TG_COLLECT_TIMEOUT_MS = 30 * 1000
// Копия-источник TG (P2-03) перед чтением законно ждёт полной инициализации
// webk: документ загружается отдельно от приложения. Бюджет старта кадра и
// внешний watchdog включают это ожидание, иначе host снимет кадр раньше, чем
// wire успеет перейти на представление пина.
const TG_COPY_READY_MAX_MS = 15000
// Потолок на весь сбор: должен покрывать 45 последовательных TG pin-ов по
// 30 секунд (22.5 минуты) и оставлять небольшой запас, но оставаться
// аварийно ограниченным; отмена всё равно доступна до запуска моста.
const MAX_PREFETCH_TOTAL_MS = 2 * 60 * 1000
const TG_PREFETCH_TOTAL_MS = 30 * 60 * 1000
// Бюджет одного TG-чата внутри общего сбора: зависший чат закрывается сам, уже
// прочитанные сообщения остаются в результате, остальные чаты продолжаются.
// Потолок нужен, чтобы первый прогон не приходилось отменять вручную.
const TG_CHAT_PREFETCH_MS = 180 * 1000
const TG_CHAT_PREFETCH_MAX_MS = 5 * 60 * 1000
let mcpExportState = null
let mcpExportActive = null
let exportAudioStates = null
function muteAllGuestsForExport() {
  const states = new Map()
  try {
    const { webContents } = require('electron')
    for (const wc of webContents.getAllWebContents()) {
      try {
        if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) continue
        states.set(wc.id, typeof wc.isAudioMuted === 'function' ? !!wc.isAudioMuted() : false)
        if (typeof wc.setAudioMuted === 'function') wc.setAudioMuted(true)
        if (typeof wc.executeJavaScript === 'function') {
          wc.executeJavaScript("(()=>{for(const m of document.querySelectorAll('video,audio')){try{m.pause();m.muted=true;m.volume=0}catch(e){}}})()").catch(()=>{})
        }
      } catch (e) {}
    }
  } catch (e) {}
  return states
}
function muteNewGuestDuringExport(wc) {
  if (!exportAudioStates || !wc) return
  try {
    if (!exportAudioStates.has(wc.id)) exportAudioStates.set(wc.id, typeof wc.isAudioMuted === 'function' ? !!wc.isAudioMuted() : false)
    if (typeof wc.setAudioMuted === 'function') wc.setAudioMuted(true)
  } catch (e) {}
}
function restoreGuestsAudio() {
  const states = exportAudioStates
  exportAudioStates = null
  if (!states) return
  try {
    const { webContents } = require('electron')
    for (const wc of webContents.getAllWebContents()) {
      try { if (states.has(wc.id) && typeof wc.setAudioMuted === 'function') wc.setAudioMuted(states.get(wc.id)) } catch (e) {}
    }
  } catch (e) {}
}

let mcpPrefetchCancel = null
// Учёт host-повторов префетча: pinId → { attempts, note, retryWarnings }.
// Живёт в пределах одного запуска экспорта и переносится на итоговую запись
// чата после ответа моста.
const mcpPrefetchRetryRecords = new Map()

// Префлайт-сбор с общим дедлайном и отменой. Возвращает статус, а не бросает:
// по нему экспорт решает, писать ли failure всем чатам сервиса.
function mcpPrefetchRun(promise, ms, onCancel) {
  return new Promise(resolve => {
    let done = false
    const finish = (status, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (mcpPrefetchCancel === cancel) mcpPrefetchCancel = null
      resolve({ status, value })
    }
    const cancel = () => {
      try { if (typeof onCancel === 'function') onCancel() } catch {}
      finish('cancelled')
    }
    const timer = setTimeout(() => {
      try { if (typeof onCancel === 'function') onCancel() } catch {}
      finish('timeout')
    }, Math.max(1000, Number(ms) || 1000))
    mcpPrefetchCancel = cancel
    Promise.resolve(promise).then(value => finish('ok', value), () => finish('error'))
  })
}

// Electron's executeJavaScript promise is not cancellable. The watchdog is
// deliberately outside the guest call: a never-settling guest call can remain
// pending in Electron, but it no longer owns the MAX batch or prevents the next
// pin from receiving a structured outcome.
function mcpHostExecuteJavaScript(sender, script, ms, control) {
  return new Promise(resolve => {
    let settled = false
    let timer = null
    const finish = result => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (control && control.cancel === cancel) control.cancel = null
      resolve(result)
    }
    const cancel = () => finish({ status: 'cancelled' })
    if (control && control.cancelled) {
      finish({ status: 'cancelled' })
      return
    }
    if (control) control.cancel = cancel
    timer = setTimeout(() => finish({ status: 'timeout' }), Math.max(1000, Number(ms) || 1000))
    let pending
    try {
      pending = sender.executeJavaScript(script)
    } catch (error) {
      finish({ status: 'error', error })
      return
    }
    Promise.resolve(pending).then(
      value => finish({ status: 'ok', value }),
      error => finish({ status: 'error', error })
    )
  })
}

// Ленивая загрузка: при обычном старте окна экспорт не нужен, а vm-харнессы
// старых тестов подменяют require белым списком.
function mcpModules() {
  return {
    plan: require('./mcp-export/core/plan'),
    registry: require('./mcp-export/bridge/registry')
  }
}

function mcpBridgePath() {
  return path.join(__dirname, 'mcp-export', 'bridge', 'main.js')
}

function mcpShellWindow() {
  try { return BrowserWindow.getAllWindows()[0] || null } catch { return null }
}

// P2-04: у запуска выгрузки ровно один владелец — проверенный event.sender,
// который его начал. Все события прогресса адресуются этому webContents, а не
// «первому окну»: отдельные окна входа (OAuth) не должны получать чужой
// прогресс, а второй экземпляр оболочки — тем более.
let mcpExportOwner = null
// Ожидающие закрытия окна: разрешаются, когда активный запуск действительно
// завершился (или истёк таймаут ожидания).
let mcpExportIdleWaiters = []

// Владелец сравнивается по идентичности webContents, а при наличии id — по id:
// у одного окна Electron может отдать разные обёртки, но id стабилен.
function mcpOwnerMatchesSender(sender) {
  const owner = mcpExportOwner
  if (!owner || !sender) return false
  if (sender === owner) return true
  const ownerId = Number.isInteger(owner.id) ? owner.id : null
  const senderId = Number.isInteger(sender.id) ? sender.id : null
  if (ownerId !== null && senderId !== null) return ownerId === senderId
  // Двойники без id (тестовые харнессы одного окна): владелец — единственная
  // оболочка, второго такого отправителя в живом приложении не бывает.
  return ownerId === null && senderId === null
}

function mcpOwnerIsSender(event) {
  return mcpOwnerMatchesSender(event && event.sender)
}

// Событие уходит только владельцу запуска. Событие другого запуска (запоздалое
// после отмены/нового старта) отбрасывается, а не переписывает прогресс.
function sendMcpProgress(event) {
  const owner = mcpExportOwner
  const active = mcpExportActive
  if (!owner || !active || !event || typeof event !== 'object') return false
  if (typeof owner.send !== 'function') return false
  try { if (typeof owner.isDestroyed === 'function' && owner.isDestroyed()) return false } catch { return false }
  if (event.runId !== undefined && event.runId !== active.runId) return false
  const payload = event.runId === undefined ? { ...event, runId: active.runId } : event
  try { owner.send('mcp:progress', payload); return true } catch { return false }
}

function mcpExportWaitIdle(active, timeoutMs) {
  return new Promise(resolve => {
    if (!mcpExportActive || (active && mcpExportActive !== active)) { resolve(); return }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      try { clearTimeout(timer) } catch {}
      resolve()
    }
    mcpExportIdleWaiters.push(finish)
    const timer = setTimeout(finish, Math.max(0, Number(timeoutMs) || 0))
  })
}

function notifyMcpExportIdle() {
  const waiters = mcpExportIdleWaiters
  mcpExportIdleWaiters = []
  for (const finish of waiters) { try { finish() } catch {} }
}

// A-04: renderer оболочки может умереть без события closed. Тогда владелец
// экспорта больше не способен ни видеть прогресс, ни отменить запуск, а
// mcpExportActive блокирует новые старты. Снимаем владельца и активный запуск
// сразу, не дожидаясь закрытия окна.
function logShellRenderGone(details) {
  if (process.env.CHATHUB_DEV_DATA) return
  try {
    const rawReason = details && typeof details.reason === 'string' ? details.reason : ''
    const reason = /^[a-z][a-z0-9-]{0,39}$/i.test(rawReason) ? rawReason : 'unknown'
    const exitCode = Number.isSafeInteger(details && details.exitCode) ? details.exitCode : 0
    // Только reason/exitCode: URL окна и его query в журнал не попадают.
    appendLocalLog(OPEN_LOG, '[' + new Date().toISOString() + '] shell-render-process-gone reason=' + reason + ' exitCode=' + exitCode + '\n')
  } catch {}
}

function offerShellReload(contents) {
  try {
    Promise.resolve(dialog.showMessageBox({
      type: 'error',
      buttons: ['Перезагрузить', 'Закрыть'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      message: 'Окно ChatHub перестало отвечать',
      detail: 'Активная выгрузка остановлена. Перезагрузите окно, чтобы продолжить работу.'
    })).then(result => {
      if (!result || result.response !== 0) return
      try {
        if (contents && typeof contents.reload === 'function' && !contents.isDestroyed?.()) contents.reload()
      } catch {}
    }).catch(() => {})
  } catch {}
}

function handleShellRenderProcessGone(contents, details) {
  if (!contents || !shellContents.has(contents)) return false
  const active = mcpExportActive
  if (active && mcpOwnerMatchesSender(contents)) {
    try { requestMcpExportCancel(active) } catch {}
    active.cancelled = true
    if (mcpExportActive === active) mcpExportActive = null
    if (mcpOwnerMatchesSender(contents)) mcpExportOwner = null
    notifyMcpExportIdle()
  } else if (mcpOwnerMatchesSender(contents)) {
    mcpExportOwner = null
  }
  logShellRenderGone(details)
  offerShellReload(contents)
  return true
}

// Встроенный префетч сообщает только счётчики. Main сверяет pinId с текущим
// manifest и берёт название из него, поэтому renderer не может подменить
// служебную строку произвольным текстом или передать содержимое сообщения.
function sanitizeMcpPrefetchProgress(active, payload) {
  if (!active || active.phase !== 'prefetch' || !payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const service = payload.service
  if (!['tg', 'max'].includes(service)) return null
  const pinId = typeof payload.pinId === 'string' ? payload.pinId.trim() : ''
  if (!pinId || pinId.length > 200 || /[\\x00-\\x1F\\x7F]/.test(pinId)) return null
  const chat = active.chats.find(item => item && String(item.pinId) === pinId) ||
    (Array.isArray(config.pinned) ? config.pinned.find(item => item && String(item.id) === pinId) : null)
  if (!chat) return null
  const integer = value => Number.isInteger(value) && Number.isSafeInteger(value) && value >= 0 ? value : null
  const done = integer(payload.done), total = integer(payload.total)
  const ok = integer(payload.ok), skipped = integer(payload.skipped), errors = integer(payload.errors)
  if (done === null || total === null || total < 1 || done < 1 || done > total ||
      ok === null || skipped === null || errors === null || ok + skipped + errors !== done) return null
  const rawTitle = typeof chat.title === 'string' ? chat.title : ''
  const current = rawTitle.replace(/[\\x00-\\x1F\\x7F]/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 120) || pinId
  return { event: 'prefetch_progress', service, done, total, ok, skipped, errors, current }
}

ipcMain.handle('mcp:prefetch-progress', (event, payload) => {
  requireShellSender(event)
  if (!mcpExportActive || mcpExportActive.phase !== 'prefetch' || mcpExportActive.cancelled || !payload || typeof payload !== 'object' || payload.runId !== mcpExportActive.runId) return false
  // Прогресс принимается только от окна-владельца запуска: второе окно и
  // отдельное окно входа не могут переписать счётчики чужой выгрузки.
  if (!mcpOwnerIsSender(event)) return false
  const service = payload.service
  const pinId = typeof payload.pinId === 'string' ? payload.pinId.trim() : ''
  if (!['tg', 'max'].includes(service) || !pinId) return false
  const chat = mcpExportActive.chats.find(item => item && String(item.pinId) === pinId)
  if (!chat) return false
  const values = ['done', 'total', 'ok', 'skipped', 'errors'].map(key => payload[key])
  if (!values.every(value => Number.isSafeInteger(value) && value >= 0)) return false
  if (values[1] < 1 || values[0] < 1 || values[0] > values[1] || values[2] + values[3] + values[4] !== values[0]) return false
  const current = String(chat.title || '').replace(/[\x00-\x1F\x7F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || pinId
  sendMcpProgress({ event: 'prefetch_progress', service, done: values[0], total: values[1], ok: values[2], skipped: values[3], errors: values[4], current })
  return true
})

// exportDir не должен лежать в профиле: отчёты и manifest там не место, а
// профиль — единственный каталог, который main знает точно. Кроме профиля
// запрещены установка ChatHub, системные каталоги, корень диска и сам домашний
// каталог; подкаталоги дома (Документы, Рабочий стол) писать можно.
function mcpExportDirIsForbidden(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return true
  const fold = value => process.platform === 'win32' ? value.toLowerCase() : value
  const target = fold(path.resolve(dir))
  const inside = base => target === base || target.startsWith(base + path.sep)
  // Профиль: config.json, реестр коннекторов и сессии.
  try { if (inside(fold(path.resolve(app.getPath('userData'))))) return true } catch {}
  // Установка приложения и системные каталоги — целиком.
  const subtrees = [__dirname, process.env.SystemRoot || process.env.windir, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData]
  for (const root of subtrees) {
    if (typeof root !== 'string' || !root.trim() || !path.isAbsolute(root)) continue
    if (inside(fold(path.resolve(root)))) return true
  }
  // Корень диска и домашний каталог — только точное совпадение.
  if (target === fold(path.parse(target).root)) return true
  const home = process.env.USERPROFILE || (process.env.HOMEDRIVE && process.env.HOMEPATH ? process.env.HOMEDRIVE + process.env.HOMEPATH : '')
  if (typeof home === 'string' && home.trim() && path.isAbsolute(home) && target === fold(path.resolve(home))) return true
  return false
}

// Канонический путь без требования существования листа: недосозданный каталог
// выгрузки проверяется по реальному родителю, чтобы ссылка в родителе не
// подменила место записи. null — канонизировать нечего (корень без realpath).
function canonicalExportPath(absolute) {
  const missing = []
  let current = absolute
  for (let depth = 0; depth < 64; depth++) {
    try {
      const real = fs.realpathSync(current)
      return missing.length ? path.join(real, ...missing.reverse()) : real
    } catch (error) {
      const code = error && typeof error.code === 'string' ? error.code : ''
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = path.dirname(current)
      if (parent === current) return null
      missing.push(path.basename(current))
      current = parent
    }
  }
  return null
}

// Единая проверка каталога выгрузки Markdown: диалог выбора, «Открыть папку»,
// выгрузка чатов и выгрузка избранного проходят только через неё. Путь обязан
// быть абсолютным и каноническим (realpath), каталог — существующим и вне
// запрещённых корней. Если проверить нельзя, ответ — отказ: молча писать «куда
// получилось» запрещено.
function resolveExportDir(raw, options = {}) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return { ok: false, code: 'EXPORT_DIR_MISSING' }
  // Длина и управляющие символы уже отсечены validateConfig, но вызов может
  // прийти и из диалога, поэтому проверяем здесь же.
  if (value.length > 500 || /[\x00-\x1F]/.test(value)) return { ok: false, code: 'EXPORT_DIR_FORBIDDEN' }
  if (!path.isAbsolute(value)) return { ok: false, code: 'EXPORT_DIR_FORBIDDEN' }
  const absolute = path.resolve(value)
  let canonical
  try {
    canonical = canonicalExportPath(absolute)
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : ''
    return { ok: false, code: code === 'ENOENT' || code === 'ENOTDIR' ? 'EXPORT_DIR_MISSING' : 'EXPORT_DIR_UNVERIFIED' }
  }
  if (canonical === null) return { ok: false, code: 'EXPORT_DIR_MISSING' }
  const fold = value => process.platform === 'win32' ? value.toLowerCase() : value
  // Каталог «изменился», если запрошенный путь и realpath — разные объекты:
  // ссылка, junction или короткое имя не должны уводить запись в сторону.
  if (fold(path.resolve(canonical)) !== fold(absolute)) return { ok: false, code: 'EXPORT_DIR_NOT_CANONICAL' }
  if (mcpExportDirIsForbidden(canonical)) return { ok: false, code: 'EXPORT_DIR_FORBIDDEN' }
  let stat = null
  try {
    stat = fs.lstatSync(canonical)
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // Запуску выгрузки чатов лист может ещё не существовать: место записи
      // проверит мост перед первой записью, а запреты уже проверены выше.
      if (options.mustExist === false) return { ok: true, path: canonical }
      if (options.create !== true) return { ok: false, code: 'EXPORT_DIR_MISSING' }
      try {
        fs.mkdirSync(canonical, { recursive: true })
      } catch (mkdirError) {
        const mkdirCode = mkdirError && typeof mkdirError.code === 'string' ? mkdirError.code : ''
        if (mkdirCode === 'EACCES' || mkdirCode === 'EPERM' || mkdirCode === 'EROFS') return { ok: false, code: 'EXPORT_DIR_NOT_WRITABLE' }
        return { ok: false, code: mkdirCode === 'EEXIST' ? 'EXPORT_DIR_NOT_DIR' : 'EXPORT_DIR_MISSING' }
      }
      try { stat = fs.lstatSync(canonical) } catch { return { ok: false, code: 'EXPORT_DIR_UNVERIFIED' } }
    } else if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, code: 'EXPORT_DIR_NOT_WRITABLE' }
    } else {
      return { ok: false, code: 'EXPORT_DIR_UNVERIFIED' }
    }
  }
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, code: 'EXPORT_DIR_NOT_DIR' }
  try {
    fs.accessSync(canonical, fs.constants.W_OK)
  } catch {
    return { ok: false, code: 'EXPORT_DIR_NOT_WRITABLE' }
  }
  return { ok: true, path: canonical }
}

function mcpDepthDays() {
  const value = config.mcpExportDepthDays
  if (!Number.isInteger(value)) return DEFAULT_CONFIG.mcpExportDepthDays
  return Math.min(30, Math.max(1, value))
}

// Бюджет готовности TG-peer: конфиг mcpTgPeerReadyMs, целое 1000..120000,
// по умолчанию 25 с. Значение уходит в TG-wire и не ослабляет identity guard.
function mcpTgPeerReadyMs() {
  const value = config.mcpTgPeerReadyMs
  if (!Number.isInteger(value)) return DEFAULT_CONFIG.mcpTgPeerReadyMs
  return Math.min(120000, Math.max(1000, value))
}

// Предел сообщений на один чат: ключ конфига mcpExportChatMessageLimit,
// целое 10..1000, по умолчанию 200. Явный параметр запуска
// (chatMessageLimit в запросе renderer'а) важнее конфига.
// Это UI/экспортная сторона общей схемы renderer-core/message-limit.js:
// диапазон намеренно уже мостового (1..10000 в mcp-export/core/chat-limit.js),
// потому что main подтверждает план пользователя и не пускает случайный ввод
// растянуть выгрузку. Числа ниже обязаны совпадать с UI_CHAT_MESSAGE_LIMIT;
// нормализация main отличается осознанно — она clamp'ит с предупреждением,
// а UI-функция возвращает прежнее допустимое значение.
// Недопустимое значение не проходит молча: оно нормализуется к ближайшей
// безопасной границе, а вызывающий получает безопасный код для отчёта.
// Строки, NaN и прочие типы не превращаются в число — это не параметр.
const MCP_CHAT_MESSAGE_LIMIT_MIN = 10
const MCP_CHAT_MESSAGE_LIMIT_MAX = 1000
const MCP_CHAT_MESSAGE_LIMIT_DEFAULT = 200

function mcpChatMessageLimit(explicit) {
  const hasExplicit = explicit !== undefined && explicit !== null
  const raw = hasExplicit ? explicit : config.mcpExportChatMessageLimit
  if (raw === undefined || raw === null) {
    return { value: MCP_CHAT_MESSAGE_LIMIT_DEFAULT, warning: null }
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return {
      value: MCP_CHAT_MESSAGE_LIMIT_DEFAULT,
      warning: 'MCP_CHAT_MESSAGE_LIMIT_INVALID: лимит сообщений на чат не число, применено ' + MCP_CHAT_MESSAGE_LIMIT_DEFAULT
    }
  }
  if (!Number.isInteger(raw)) {
    const rounded = Math.min(MCP_CHAT_MESSAGE_LIMIT_MAX, Math.max(MCP_CHAT_MESSAGE_LIMIT_MIN, Math.round(raw)))
    return {
      value: rounded,
      warning: 'MCP_CHAT_MESSAGE_LIMIT_ROUNDED: лимит сообщений на чат не целое, применено ' + rounded
    }
  }
  if (raw < MCP_CHAT_MESSAGE_LIMIT_MIN || raw > MCP_CHAT_MESSAGE_LIMIT_MAX) {
    const clamped = Math.min(MCP_CHAT_MESSAGE_LIMIT_MAX, Math.max(MCP_CHAT_MESSAGE_LIMIT_MIN, raw))
    return {
      value: clamped,
      warning: 'MCP_CHAT_MESSAGE_LIMIT_CLAMPED: лимит сообщений на чат вне 10..1000, применено ' + clamped
    }
  }
  return { value: raw, warning: null }
}

// Готовое число для путей, которым предупреждение не нужно: отсутствие
// ключа и недопустимое значение дают безопасный дефолт.
function mcpChatMessageLimitValue(explicit) {
  return mcpChatMessageLimit(explicit).value
}

// --- P1-02: main — владелец подтверждённых параметров выгрузки ---
// Renderer получает краткий план (каталог, режим, счётчики, лимит, ревизия) и
// возвращает только ревизию. Ревизия — короткий хеш подтверждённых настроек,
// поэтому формат config.json не меняется.
const MCP_EXPORT_REQUEST_KEYS = new Set(['mode', 'pinId', 'pinIds', 'chatMessageLimit', 'revision'])
// P3-01: режимы запуска, которые main принимает явно. Любое другое значение
// (включая режимы плана 'all'/'projects') — ошибка запроса, а не обычная ветка:
// опечатка в режиме не должна превращаться в выгрузку всего охвата.
const MCP_EXPORT_MODES = new Set(['one-tg', 'pins'])
const MCP_EXPORT_PIN_IDS_MAX = 500
const MCP_EXPORT_ID_MAX = 200

function mcpExportRevision(settings) {
  return crypto.createHash('sha256').update(JSON.stringify(settings)).digest('hex').slice(0, 12)
}

function mcpExportConfirmedParams() {
  const dir = typeof config.mcpExportDir === 'string' ? config.mcpExportDir.trim() : ''
  const exportAll = config.mcpExportAll === true
  const limit = mcpChatMessageLimitValue(undefined)
  // Глубина — такой же влияющий параметр запуска, как каталог и лимит: она
  // задаёт окно, из которого берутся сообщения. В отпечаток идёт именно число
  // дней, а не абсолютный windowStartMs: граница окна отсчитывается от cutoff
  // каждого запуска (Date.now), поэтому хеш абсолютного значения менялся бы
  // сам по себе и любой план становился бы устаревшим через миллисекунду.
  // Окно однозначно задаётся глубиной: windowStartMs = cutoffMs − depthDays·сутки.
  const depthDays = mcpDepthDays()
  const pins = (Array.isArray(config.pinned) ? config.pinned : []).map(pin => pin && ({
    id: String(pin.id || ''),
    serviceId: String(pin.serviceId || ''),
    url: String(pin.url || ''),
    title: typeof pin.title === 'string' ? pin.title : '',
    mcpProject: typeof pin.mcpProject === 'string' ? pin.mcpProject : '',
    annotation: typeof pin.annotation === 'string' ? pin.annotation : ''
  }))
  return { dir, exportAll, limit, depthDays, revision: mcpExportRevision({ dir, exportAll, limit, depthDays, pins }) }
}

// Единственный разбор запроса renderer'а: известные поля копируются, всё
// остальное (включая любые пути) не принимается и на план не влияет.
function mcpExportRequest(value) {
  if (value === undefined || value === null) return { ok: true, request: null }
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false, code: 'EXPORT_REQUEST_INVALID' }
  const request = {}
  for (const key of MCP_EXPORT_REQUEST_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) request[key] = value[key]
  }
  if ('mode' in request && !MCP_EXPORT_MODES.has(request.mode)) return { ok: false, code: 'EXPORT_REQUEST_INVALID' }
  if ('pinId' in request && (typeof request.pinId !== 'string' || !request.pinId.trim() || request.pinId.length > MCP_EXPORT_ID_MAX)) return { ok: false, code: 'EXPORT_REQUEST_INVALID' }
  if ('pinIds' in request) {
    const ids = request.pinIds
    if (!Array.isArray(ids) || ids.length > MCP_EXPORT_PIN_IDS_MAX) return { ok: false, code: 'EXPORT_REQUEST_INVALID' }
    if (ids.some(id => typeof id !== 'string' || !id.trim() || id.length > MCP_EXPORT_ID_MAX)) return { ok: false, code: 'EXPORT_REQUEST_INVALID' }
  }
  if ('revision' in request && (typeof request.revision !== 'string' || request.revision.length > 64)) return { ok: false, code: 'EXPORT_REQUEST_INVALID' }
  return { ok: true, request: Object.keys(request).length ? request : null }
}

// Краткий план выгрузки: всё, что main реально применит к следующему запуску.
// Ошибка плана не превращается в пустой успешный план — renderer увидит код.
function mcpExportPlan(request) {
  const confirmed = mcpExportConfirmedParams()
  // P3-01: неизвестный режим не идёт обычной веткой — план сразу отказывает.
  if (request && request.mode !== undefined && !MCP_EXPORT_MODES.has(request.mode)) {
    return { ok: false, code: 'EXPORT_REQUEST_INVALID', ...confirmed }
  }
  const pinsMode = !!request && request.mode === 'pins'
  const counts = { mm: 0, max: 0, tg: 0, ydx: 0 }
  let chats = []
  let skipped = 0
  try {
    const modules = mcpModules()
    let manifest = modules.plan.buildManifest(config.pinned || [], {
      exportDir: confirmed.dir,
      now: new Date(),
      schemaVersion: 2,
      scope: 'all_history',
      cutoffMs: Date.now(),
      runId: 'plan',
      depthDays: mcpDepthDays(),
      exportAll: confirmed.exportAll
    })
    if (pinsMode) {
      const selected = modules.plan.selectPins(manifest, request.pinIds)
      if (!selected.ok) return { ok: false, code: selected.code, ...confirmed }
      manifest = selected.manifest
    }
    chats = Array.isArray(manifest.chats) ? manifest.chats : []
    skipped = Array.isArray(manifest.skipped) ? manifest.skipped.length : 0
  } catch {
    return { ok: false, code: 'EXPORT_PLAN_FAILED', ...confirmed }
  }
  for (const chat of chats) {
    if (chat && Object.prototype.hasOwnProperty.call(counts, chat.service)) counts[chat.service] += 1
  }
  const total = chats.length
  // P2-03: точный состав плана по пинам. Renderer готовит DOM-источники только
  // для этих записей (и только для tg/max — MM и YDX читаются коннектором) и
  // больше не трогает представления вне подтверждённого плана.
  const pinIds = []
  for (const chat of chats) {
    const pinId = chat && typeof chat.pinId === 'string' ? chat.pinId.trim() : ''
    if (pinId && !pinIds.includes(pinId)) pinIds.push(pinId)
  }
  let blocked = null
  if (!confirmed.dir) blocked = 'EXPORT_DIR_MISSING'
  else {
    // Тот же canonical/realpath/тип/запрет-проверяющий путь, что у запуска и
    // диалога. Несуществующий лист допустим: экспорт создаст его после этих
    // проверок. Файл, symlink/junction и запрещённый корень блокируются здесь,
    // а не всплывают только при записи.
    const checkedDir = resolveExportDir(confirmed.dir, { mustExist: false })
    if (!checkedDir.ok) blocked = checkedDir.code
  }
  if (!blocked && !total) blocked = 'NO_PROJECTS'
  return {
    ok: true,
    dir: confirmed.dir,
    exportAll: confirmed.exportAll,
    mode: pinsMode ? 'pins' : (confirmed.exportAll ? 'all' : 'projects'),
    limit: confirmed.limit,
    // Глубина подтверждённого плана: по ней построена ревизия, её видит строка
    // плана в UI. Абсолютная граница окна у каждого запуска своя (cutoffMs), в
    // план её не выдаём — иначе строка плана «плыла» бы на каждом чтении.
    depthDays: confirmed.depthDays,
    revision: confirmed.revision,
    counts,
    total,
    pinIds,
    skipped,
    blocked
  }
}

// Отказ сохранения всегда несёт подтверждённый план: renderer возвращает в
// форму именно эти значения, а не то, что пользователь успел выбрать.
function mcpExportSettingsRefusal(code, message) {
  return { ok: false, code, message, plan: mcpExportPlan(null) }
}

// Токены коннекторов. Два источника, один порядок:
//   1) secrets.json профиля ChatHub (ввод в настройках выгрузки, шифрование
//      safeStorage/DPAPI либо файл 0600) — им управляет пользователь;
//   2) прежний SecretStore Windows для Яндекса (yandex-telemost-oauth-token) —
//      чтобы уже настроенная машина продолжила работать без повторного ввода.
// main передаёт токен мосту ровно одним способом — env дочернего процесса
// (CHATHUB_YDX_TOKEN / CHATHUB_MM_TOKEN). В manifest, отчёт, журнал, аргументы
// командной строки и реестр коннекторов он не попадает.
const YANDEX_SECRET_NAME = 'yandex-telemost-oauth-token'
const YANDEX_TOKEN_ENV = 'CHATHUB_YDX_TOKEN'
const MM_TOKEN_ENV = 'CHATHUB_MM_TOKEN'
const YANDEX_TOKEN_TIMEOUT_MS = 15000

function readYandexToken() {
  return new Promise(resolve => {
    let settled = false
    const done = value => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      const child = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command',
          'Import-Module Microsoft.PowerShell.SecretManagement -ErrorAction Stop; ' +
          'Get-Secret -Name ' + YANDEX_SECRET_NAME + ' -AsPlainText'],
        { windowsHide: true, timeout: YANDEX_TOKEN_TIMEOUT_MS, maxBuffer: 64 * 1024 },
        (error, stdout) => {
          if (error) { done(''); return }
          done(typeof stdout === 'string' ? stdout.trim() : '')
        }
      )
      if (child && typeof child.on === 'function') child.on('error', () => done(''))
    } catch {
      done('')
    }
  })
}

// Файл секретов коннекторов лежит в userData рядом с config.json. В реестр и
// config.json токены не пишутся — это проверяется тестами.
function connectorSecretsPath() {
  return path.join(app.getPath('userData'), 'secrets.json')
}

function connectorSecretsModule() {
  return require('./mcp-export/registry/secrets')
}

// Токен сервиса из secrets.json. Ошибка чтения = пустая строка: без токена
// коннектор просто попросит его ввести, панель не должна падать.
function storedConnectorToken(service) {
  if (service !== 'mm' && service !== 'ydx') return ''
  try {
    return connectorSecretsModule().tokenFor(connectorSecretsPath(), service) || ''
  } catch {
    return ''
  }
}

// Итоговый токен для запуска/проверки. Яндекс дополнительно смотрит в прежний
// SecretStore — только на Windows и только если в secrets.json пусто.
async function resolveConnectorToken(service) {
  const stored = storedConnectorToken(service)
  if (stored) return stored
  if (service === 'ydx' && process.platform === 'win32') {
    try {
      return await readYandexToken()
    } catch {
      return ''
    }
  }
  return ''
}

// Сервисы, у которых есть токен в настройках выгрузки. Имена переменных
// окружения живут в mcp-export/registry/token-env.js — там же, где подстановка.
const TOKEN_SERVICES = Object.freeze(['mm', 'ydx'])

// Запись для probe/запуска: токен живёт только в этом объекте и в env
// коннектора, в реестр он не записывается.
function mcpConnectorEntryWithToken(service, entry, token) {
  // Ленивый require: main не тянет модуль при загрузке, а стенды, которые
  // подменяют require для проверки конфига, не натыкаются на лишний модуль.
  return require('./mcp-export/registry/token-env').withToken(service, entry, token)
}

// Обратная совместимость: прежнее имя использовалось только для Яндекса.
function mcpConnectorEntryForYandex(service, entry, token) {
  if (service !== 'ydx') return entry
  return mcpConnectorEntryWithToken(service, entry, token)
}

// P2-05: издатель пакета, если система умеет проверить Authenticode. Это
// дополнительная улика к SHA-256 (хеш — основной якорь и проверяется всегда).
// Любая ошибка/недоступность провайдера не мешает установке: trust всё равно
// фиксирует хеш файла.
const AUTHENTICODE_TIMEOUT_MS = 15000
function readAuthenticodeSignature(filePath) {
  return new Promise(resolve => {
    const target = typeof filePath === 'string' ? filePath : ''
    if (!target || /[\x00-\x1f\x7f]/.test(target)) {
      resolve(null)
      return
    }
    const literal = target.replace(/'/g, "''")
    const script = "$ErrorActionPreference='SilentlyContinue'; " +
      "$s=Get-AuthenticodeSignature -LiteralPath '" + literal + "'; " +
      "if ($s) { [pscustomobject]@{ Status=[string]$s.Status; " +
      "Subject=if ($s.SignerCertificate) { [string]$s.SignerCertificate.Subject } else { '' } } | ConvertTo-Json -Compress }"
    try {
      const child = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: AUTHENTICODE_TIMEOUT_MS, maxBuffer: 64 * 1024 },
        (error, stdout) => {
          if (error) { resolve(null); return }
          let parsed
          try { parsed = JSON.parse(String(stdout || '').trim()) } catch { resolve(null); return }
          const subject = parsed && typeof parsed.Subject === 'string' ? parsed.Subject.trim() : ''
          const status = parsed && typeof parsed.Status === 'string' ? parsed.Status : ''
          if (!subject && status !== 'Valid') { resolve(null); return }
          resolve({ publisher: subject, signed: status === 'Valid' })
        }
      )
      if (child && typeof child.on === 'function') child.on('error', () => resolve(null))
    } catch {
      resolve(null)
    }
  })
}

// MAX: запрос сбора в окно-оболочку. Только pinId/url/title — ничего лишнего
// из manifest в renderer не уходит. windowStartMs — граница глубины (те же
// depthDays из конфига, что у моста): по ней сборщик отмечает покрытие 'full',
// когда собранная лента дошла до окна выгрузки.
function maxPrefetchedRequest(chats, options = {}) {
  return {
    chats: chats.map(chat => ({ pinId: chat.pinId, url: chat.url, title: chat.title })),
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: Number.isSafeInteger(options.cutoffMs) ? options.cutoffMs : null,
    // Нижняя граница окна глубины: те же depthDays, что у TG и моста. По ней
    // сборщик отличает дошедшую до глубины ленту от просто последнего окна.
    windowStartMs: Number.isSafeInteger(options.windowStartMs) ? options.windowStartMs
      : (Number.isSafeInteger(options.cutoffMs) ? options.cutoffMs - mcpDepthDays() * 24 * 60 * 60 * 1000 : null),
    runId: typeof options.runId === 'string' ? options.runId : '',
    generation: typeof options.generation === 'string' ? options.generation : '',
    timeoutMs: 65000,
    chatTimeoutMs: 60000,
    // Предел сообщений на чат: тот же параметр запуска, что у TG/bridge,
    // чтобы сборщик мог остановиться на пределе и честно сообщить limited.
    chatMessageLimit: mcpChatMessageLimitValue(options.chatMessageLimit),
    // Main publishes progress at the host boundary; renderer telemetry would
    // otherwise report a misleading 1/1 for every isolated pin call.
    hostBatch: options.hostBatch === true
  }
}

function maxPrefetchedFailure() {
  return { messages: [], coverage: 'truncated', truncated: true, status: 'error', code: 'MAX_COLLECT_FAILED',
    acquisition: 'error', eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' }, reasons: ['MAX_COLLECT_FAILED'] }
}

// Строки сборщика (сессия, рабочий webview, «собрано …», трасса скроллера):
// только непустые строки, без повторов. В чат они не попадают — живут отдельным
// полем manifest, чтобы не дублироваться по каждому MAX-чату.
function maxCollectorNotes(value) {
  const notes = []
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string') continue
    const line = item.trim()
    if (!line || notes.includes(line)) continue
    notes.push(line)
  }
  return notes
}

// Сбор MAX через window.__chatHubCollectMaxHistory в окне-оболочке. Каждый
// вызов получает один pin: host watchdog должен отделять зависший guest от
// следующего pin, а не ждать общий Promise batch.
// Возвращает { prefetched: Map(pinId → запись), notes: string[] }.
// Incremental MAX host boundary: each returned window is retained locally
// before its sequence is acknowledged. An unresponsive cancel cannot stop a
// native guest promise, but cannot erase an already acknowledged window.
async function collectMaxPrefetchedOne(sender, chats, control) {
  const result = new Map(), notes = [], messages = [], windows = [], overlapEvidence = []
  let unsupportedFieldsSeen = false
  let afterCutoffObserved = false
  const chat = chats.length === 1 ? chats[0] : null
  const done = (acquisition, code, extra = {}) => {
    const reasons = Array.isArray(extra.reasons) ? extra.reasons.slice() : [code || 'MAX_OVERLAP_UNPROVEN']
    if (unsupportedFieldsSeen && !reasons.includes('MAX_UNSUPPORTED_FIELDS')) reasons.push('MAX_UNSUPPORTED_FIELDS')
    if (afterCutoffObserved && !reasons.includes('MAX_AFTER_CUTOFF_EXCLUDED')) reasons.push('MAX_AFTER_CUTOFF_EXCLUDED')
    if (chat) result.set(chat.pinId, {
      messages, overlapEvidence,
      observationJournal: { schemaVersion: 1, identity: 'unproven', cutoffMs: control && control.cutoffMs,
        cutoffFiltered: true, excludedCountsAreObservations: true, windows },
      status: messages.length || windows.length ? 'ok' : 'error', coverage: 'truncated', truncated: true,
      scope: 'all_history', runId: control && control.runId, cutoffMs: control && control.cutoffMs,
      acquisition, code,
      eof: { proven: false, method: 'unverified_dom', contractVersion: null },
      snapshot: { proven: false, method: 'unverified_dom' },
      dimensions: { messages: 'unknown', threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' },
      ...extra, reasons
    })
    return { prefetched: result, notes, cancelled: acquisition === 'cancelled' }
  }
  const normalizeWireRecord = (value, presentation) => {
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { record: null, unsupported: true }
      const proto = Object.getPrototypeOf(value)
      let unsupported = proto !== null && Object.getPrototypeOf(proto) !== null
      const descriptors = Object.getOwnPropertyDescriptors(value)
      const allowed = presentation ? ['service', 'chatId', 'messageId', 'author', 'timestamp', 'dayOnly', 'text', 'links']
        : ['text', 'author', 'date', 'time', 'dayOnly']
      const record = Object.create(null)
      for (const key of Reflect.ownKeys(descriptors)) {
        if (typeof key !== 'string' || !allowed.includes(key)) { unsupported = true; continue }
        const descriptor = descriptors[key]
        if (!Object.hasOwn(descriptor, 'value')) { unsupported = true; continue }
        const item = descriptor.value
        if (key === 'links') {
          if (!Array.isArray(item)) { unsupported = true; continue }
          const lengthDescriptor = Object.getOwnPropertyDescriptor(item, 'length')
          const length = lengthDescriptor && lengthDescriptor.value
          if (!Number.isSafeInteger(length) || length < 0 || length > 256) { unsupported = true; continue }
          const entries = Object.getOwnPropertyDescriptors(item), links = []
          if (Reflect.ownKeys(entries).some(key => key !== 'length' &&
              (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length))) unsupported = true
          for (let index = 0; index < length; index += 1) {
            const entry = Object.hasOwn(entries, String(index)) ? entries[String(index)] : null
            if (!entry || !Object.hasOwn(entry, 'value') || typeof entry.value !== 'string') { unsupported = true; continue }
            links.push(entry.value)
          }
          record[key] = links
          continue
        }
        const valid = key === 'dayOnly' ? typeof item === 'boolean' :
          (typeof item === 'string' || (['date', 'time', 'timestamp'].includes(key) && item === null))
        if (!valid) { unsupported = true; continue }
        record[key] = item
      }
      for (const key of allowed) if (!Object.hasOwn(record, key)) unsupported = true
      return { record, unsupported }
    } catch (e) { return { record: null, unsupported: true } }
  }
  const wireData = (value, key) => {
    try {
      if (!value || typeof value !== 'object') return undefined
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
    } catch (e) { return undefined }
  }
  const wireArray = (value, max) => {
    try {
      if (!Array.isArray(value)) return null
      const length = wireData(value, 'length')
      if (!Number.isSafeInteger(length) || length < 0 || length > max) return null
      const descriptors = Object.getOwnPropertyDescriptors(value), items = []
      if (Reflect.ownKeys(descriptors).some(key => key !== 'length' &&
          (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length))) unsupportedFieldsSeen = true
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.hasOwn(descriptors, String(index)) ? descriptors[String(index)] : null
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) { unsupportedFieldsSeen = true; continue }
        items.push(descriptor.value)
      }
      return items
    } catch (e) { return null }
  }
  const rawTime = item => {
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof item.date === 'string' ? item.date : '')
    if (!day) return NaN
    let time = '00:00'
    if (item.dayOnly !== true) {
      const clock = /^(\d{1,2}):(\d{2})$/.exec(typeof item.time === 'string' ? item.time : '')
      if (!clock || Number(clock[1]) > 23 || Number(clock[2]) > 59) return NaN
      time = String(clock[1]).padStart(2, '0') + ':' + clock[2]
    }
    return Date.parse(day[1] + '-' + day[2] + '-' + day[3] + 'T' + time + ':00+07:00')
  }
  const wireRecords = (value, presentation) => {
    const source = wireArray(value, 2048)
    if (!source) return null
    const records = []
    let excluded = 0
    for (const raw of source) {
      const normalized = normalizeWireRecord(raw, presentation)
      if (normalized.unsupported) unsupportedFieldsSeen = true
      if (!normalized.record) continue
      const item = normalized.record
      const timestamp = presentation ? (typeof item.timestamp === 'string' ? Date.parse(item.timestamp) : NaN) : rawTime(item)
      if (Number.isFinite(timestamp) && timestamp > control.cutoffMs) { excluded += 1; afterCutoffObserved = true; continue }
      records.push(item)
    }
    return { records, excluded }
  }
  if (!chat || !control || !Number.isSafeInteger(control.cutoffMs) || typeof control.runId !== 'string' || !control.runId) return done('error', 'MAX_CUTOFF_REQUIRED')
  if (!sender || typeof sender.executeJavaScript !== 'function') return done('error', 'MAX_COLLECT_FAILED')
  const request = maxPrefetchedRequest(chats, { hostBatch: true, cutoffMs: control.cutoffMs, runId: control.runId,
    windowStartMs: control.windowStartMs, generation: crypto.randomBytes(16).toString('hex'), chatMessageLimit: control.chatMessageLimit })
  const script = value => 'window.__chatHubCollectMaxHistory(' + JSON.stringify(value) + ')'
  const cancelGuest = () => {
    try { Promise.resolve(sender.executeJavaScript(script({ ...request, action: 'cancel' }))).catch(() => {}) } catch (e) {}
  }
  let ack = 0, action = 'start'
  for (;;) {
    if (control.cancelled) { cancelGuest(); return done('cancelled', 'MAX_CANCELLED') }
    const host = await mcpHostExecuteJavaScript(sender, script({ ...request, action, ack }), request.timeoutMs, control)
    if (host.status !== 'ok') {
      cancelGuest()
      if (host.status === 'cancelled') { control.cancelled = true; return done('cancelled', 'MAX_CANCELLED') }
      return done(windows.length ? 'partial' : 'error', host.status === 'timeout' ? 'MAX_HOST_TIMEOUT' : 'MAX_COLLECT_FAILED',
        host.status === 'timeout' ? { detail: { phase: 'host_execute' } } : {})
    }
    let payload = null
    try { payload = typeof host.value === 'string' ? JSON.parse(host.value) : host.value } catch (e) {}
    if (!payload || wireData(payload, 'runId') !== request.runId || wireData(payload, 'generation') !== request.generation ||
        (wireData(payload, 'cutoffMs') !== undefined && wireData(payload, 'cutoffMs') !== request.cutoffMs)) {
      cancelGuest(); return done(windows.length ? 'partial' : 'error', 'MAX_WIRE_INVALID')
    }
    const payloadError = wireData(payload, 'error')
    const payloadBatch = wireData(payload, 'batch')
    const payloadResult = wireData(payload, 'result')
    if (payloadError) {
      const code = ['MAX_REQUEST_INVALID', 'MAX_RUN_MISMATCH', 'MAX_PREVIOUS_GUEST_PENDING'].includes(payloadError) ? payloadError : 'MAX_WIRE_INVALID'
      cancelGuest(); return done(windows.length ? 'partial' : 'error', code)
    }
    if (payloadBatch) {
      const batch = payloadBatch, observation = wireData(batch, 'observationWindow')
      const seq = wireData(batch, 'seq'), index = wireData(observation, 'index')
      const cleanMessages = wireRecords(wireData(batch, 'messages'), true)
      const cleanObservations = wireRecords(wireData(observation, 'messages'), false)
      const evidenceWindows = wireArray(wireData(batch, 'overlapEvidence'), 2048)
      if (!Number.isSafeInteger(seq) || seq !== ack + 1 || index !== windows.length ||
          !cleanMessages || !cleanObservations || !evidenceWindows) {
        cancelGuest(); return done(windows.length ? 'partial' : 'error', 'MAX_WIRE_SEQUENCE')
      }
      if (windows.length >= 100000 || messages.length + cleanMessages.records.length > 100000) {
        cancelGuest(); return done(windows.length ? 'partial' : 'error', 'MAX_RESOURCE_LIMIT', { reasons: ['MAX_RESOURCE_LIMIT'] })
      }
      const cleanEvidence = []
      for (const evidenceWindow of evidenceWindows) {
        const normalized = wireRecords(evidenceWindow, false)
        if (!normalized) { cancelGuest(); return done(windows.length ? 'partial' : 'error', 'MAX_WIRE_SEQUENCE') }
        cleanEvidence.push(normalized.records)
      }
      try {
        const allowed = ['index', 'position', 'positionKind', 'messages', 'excludedAfterCutoff', 'originalOrderingIncomplete', 'unsupportedFields']
        if (Reflect.ownKeys(Object.getOwnPropertyDescriptors(observation)).some(key => typeof key !== 'string' || !allowed.includes(key))) unsupportedFieldsSeen = true
      } catch (e) { cancelGuest(); return done(windows.length ? 'partial' : 'error', 'MAX_WIRE_INVALID') }
      const positionValue = wireData(observation, 'position'), positionKind = wireData(observation, 'positionKind')
      const position = typeof positionValue === 'number' && Number.isFinite(positionValue) ? positionValue : null
      if (positionValue !== null && position === null) unsupportedFieldsSeen = true
      const priorExcluded = wireData(observation, 'excludedAfterCutoff')
      const excluded = Number.isSafeInteger(priorExcluded) && priorExcluded >= 0 && priorExcluded <= 100000 ? priorExcluded : 0
      if (priorExcluded !== undefined && priorExcluded !== excluded) unsupportedFieldsSeen = true
      if (excluded > 0) afterCutoffObserved = true
      if (wireData(observation, 'unsupportedFields') === true) unsupportedFieldsSeen = true
      const safeWindow = { index, position, positionKind: position !== null && positionKind === 'scroll_reply' ? 'scroll_reply' : 'unknown',
        messages: cleanObservations.records, excludedAfterCutoff: excluded + cleanObservations.excluded,
        originalOrderingIncomplete: wireData(observation, 'originalOrderingIncomplete') === true || cleanObservations.excluded > 0,
        unsupportedFields: unsupportedFieldsSeen }
      messages.push(...cleanMessages.records)
      windows.push(safeWindow)
      overlapEvidence.push(...cleanEvidence)
      ack = seq
      if (typeof control.capture === 'function') {
        // Checkpoint only sanitized presentation messages, never the sensitive
        // observation journal or overlap evidence destined for the manifest.
        control.capture(chat, { messages: messages.slice(), status: messages.length ? 'ok' : 'error',
          scope: 'all_history', runId: control.runId, cutoffMs: control.cutoffMs,
          acquisition: 'partial', coverage: 'truncated', truncated: true, code: 'MAX_HOST_TIMEOUT',
          reasons: ['MAX_OVERLAP_UNPROVEN', 'MAX_JOURNAL_NOT_PERSISTED'].concat(unsupportedFieldsSeen ? ['MAX_UNSUPPORTED_FIELDS'] : [], afterCutoffObserved ? ['MAX_AFTER_CUTOFF_EXCLUDED'] : []) })
      }
    } else if (payloadResult) {
      const item = payloadResult
      const reportedAcquisition = wireData(item, 'acquisition'), reportedCode = wireData(item, 'code')
      const acquisition = ['unknown', 'partial', 'error', 'cancelled', 'limited', 'complete'].includes(reportedAcquisition) ? reportedAcquisition : 'unknown'
      const allowedCodes = ['MAX_CHAT_TIMEOUT', 'MAX_REQUEST_INVALID', 'MAX_VIEW_MISSING', 'MAX_SESSION_LOST',
        'MAX_IDENTITY_CHANGED', 'CHAT_NOT_FOUND', 'MULTIPLE_CHATS', 'SWITCH_TIMEOUT', 'HISTORY_ROOT_MISSING',
        'MAX_WINDOW_UNAVAILABLE', 'MAX_RESOURCE_LIMIT', 'MAX_METRICS_UNAVAILABLE', 'MAX_SCROLL_STALLED',
        'MAX_SCROLL_CYCLE', 'HISTORY_EMPTY', 'MALFORMED_DOM', 'MAX_COLLECT_FAILED']
      const safeCode = typeof reportedCode === 'string' && allowedCodes.includes(reportedCode) ? reportedCode
        : (reportedCode != null || acquisition === 'error' ? 'MAX_COLLECT_FAILED' : null)
      const reportedReasons = wireArray(wireData(item, 'reasons'), 128)
      const reportedStatus = wireData(item, 'status')
      const safeStatus = ['ok', 'error', 'skipped'].includes(reportedStatus) ? reportedStatus : null
      const reportedCoverage = wireData(item, 'coverage')
      const safeCoverage = ['full', 'truncated', 'window', 'empty'].includes(reportedCoverage) ? reportedCoverage : null
      const safeReasons = reportedReasons ? reportedReasons.filter(reason => [
        'MAX_SOURCE_COMPLETENESS_UNPROVEN', 'MAX_OVERLAP_UNPROVEN', 'MAX_OVERLAP_AMBIGUOUS', 'MAX_UNSUPPORTED_FIELDS',
        'MAX_TIMESTAMP_UNCERTAIN', 'MAX_IDENTITY_CHANGED', 'MAX_WINDOW_UNAVAILABLE',
        'MAX_RESOURCE_LIMIT', 'MAX_METRICS_UNAVAILABLE', 'MAX_SCROLL_STALLED', 'MAX_SCROLL_CYCLE', 'MAX_CHAT_TIMEOUT',
        'MAX_WINDOW_UNSTABLE', 'MAX_FEED_NOT_READY', 'MAX_LIVE_VIEW_MERGED', 'MAX_LIVE_VIEW_FALLBACK'
      ].includes(reason)) : ['MAX_OVERLAP_UNPROVEN']
      const safeCounts = {}, reportedCounts = wireData(item, 'counts')
      for (const key of ['saved', 'excludedAfterCutoff', 'uncertainTimestamp']) {
        const value = wireData(reportedCounts, key)
        if (Number.isSafeInteger(value) && value >= 0) safeCounts[key] = value
      }
      if (safeCounts.excludedAfterCutoff > 0) afterCutoffObserved = true
      // Строки сборщика и DOM-диагностика — наблюдение, а не доказательство.
      // Строки фильтруются и дедуплицируются, диагностика остаётся объектом:
      // отчёт нормализует её до известных полей.
      const reportedNotes = wireArray(wireData(item, 'notes'), 100)
      if (reportedNotes) notes.push(...maxCollectorNotes(reportedNotes).slice(0, 100))
      const rawDiag = wireData(item, 'diag')
      const diag = rawDiag && typeof rawDiag === 'object' && !Array.isArray(rawDiag) ? rawDiag : null
      // Диагностика переключения: только короткие строки и фаза, без текста чата.
      const rawDetail = wireData(item, 'detail')
      const detail = {}
      if (rawDetail && typeof rawDetail === 'object' && !Array.isArray(rawDetail)) {
        for (const key of ['expected', 'actual', 'phase']) {
          const value = wireData(rawDetail, key)
          if (typeof value === 'string' && value) detail[key] = value.slice(0, 200)
        }
      }
      return done(acquisition, safeCode, { reasons: safeReasons, counts: safeCounts,
        ...(safeStatus ? { status: safeStatus } : {}),
        ...(safeCoverage ? { coverage: safeCoverage, truncated: safeCoverage === 'truncated' } : {}),
        ...(wireData(item, 'emptyWindowConfirmed') === true ? { emptyWindowConfirmed: true } : {}),
        ...(diag ? { diag } : {}), ...(Object.keys(detail).length ? { detail } : {}) })
    } else if (wireData(payload, 'pending') !== true) {
      cancelGuest(); return done(windows.length ? 'partial' : 'error', 'MAX_WIRE_INVALID')
    }
    action = 'poll'
  }
}

async function collectMaxPrefetchedOneLegacy(sender, chats, control) {
  const result = new Map()
  const notes = []
  const done = () => ({ prefetched: result, notes: notes, cancelled: !!(control && control.cancelled) })
  for (const chat of chats) result.set(chat.pinId, maxPrefetchedFailure())
  if (!control || !Number.isSafeInteger(control.cutoffMs) || typeof control.runId !== 'string' || !control.runId) {
    for (const chat of chats) result.set(chat.pinId, { ...maxPrefetchedFailure(), code: 'MAX_CUTOFF_REQUIRED', reasons: ['MAX_CUTOFF_REQUIRED'] })
    return done()
  }
  if (!sender || typeof sender.executeJavaScript !== 'function') return done()
  const request = maxPrefetchedRequest(chats, { hostBatch: true, cutoffMs: control.cutoffMs, runId: control.runId,
    windowStartMs: control.windowStartMs, generation: crypto.randomBytes(16).toString('hex'), chatMessageLimit: control.chatMessageLimit })
  const script = 'window.__chatHubCollectMaxHistory(' + JSON.stringify(request) + ')'
  const host = await mcpHostExecuteJavaScript(sender, script, request.timeoutMs, control)
  if (host.status === 'cancelled' || host.status === 'timeout') {
    if (host.status === 'cancelled' && control) control.cancelled = true
    // Snapshot and fence exactly this run+generation, best effort only.
    // An already issued guest executeJavaScript promise is not cancelled.
    const fenceScript = '(() => { const s=window.chathubMaxRunState; if (!s || s.runId !== ' + JSON.stringify(request.runId) +
      ' || s.generation !== ' + JSON.stringify(request.generation) + ') return null; s.active=false; let p=null; try { if (typeof s.readPrefix === "function") p=s.readPrefix() } finally { s.readPrefix=null; if (window.chathubMaxRunState === s) window.chathubMaxRunState=null } return p })()'
    const saved = await mcpHostExecuteJavaScript(sender, fenceScript, 1000, null)
    const prefix = saved.status === 'ok' && saved.value && typeof saved.value === 'object' ? saved.value : null
    if (prefix && result.has(prefix.pinId) && Array.isArray(prefix.messages) && prefix.messages.length <= 100000) {
      result.set(prefix.pinId, {
        messages: prefix.messages, overlapEvidence: Array.isArray(prefix.overlapEvidence) ? prefix.overlapEvidence : [],
        observationJournal: prefix.observationJournal && typeof prefix.observationJournal === 'object' ? prefix.observationJournal : null,
        coverage: 'truncated', truncated: true, status: 'ok', code: null,
        acquisition: host.status === 'cancelled' ? 'cancelled' : 'partial',
        eof: { proven: false, method: 'unverified_dom', contractVersion: null },
        snapshot: { proven: false, method: 'unverified_dom' },
        reasons: [host.status === 'cancelled' ? 'MAX_CANCELLED' : 'MAX_HOST_TIMEOUT', 'MAX_OVERLAP_UNPROVEN']
          .concat(Array.isArray(prefix.reasons) && prefix.reasons.includes('MAX_OVERLAP_AMBIGUOUS') ? ['MAX_OVERLAP_AMBIGUOUS'] : [])
      })
    } else {
      for (const chat of chats) result.set(chat.pinId, { ...maxPrefetchedFailure(),
        code: host.status === 'cancelled' ? 'MAX_CANCELLED' : 'MAX_CHAT_TIMEOUT',
        acquisition: host.status === 'cancelled' ? 'cancelled' : 'error',
        reasons: [host.status === 'cancelled' ? 'MAX_CANCELLED' : 'MAX_HOST_TIMEOUT'] })
    }
    return done()
  }
  if (host.status !== 'ok') {
    notes.push('MAX: host executeJavaScript завершился ошибкой')
    return done()
  }
  let payload = null
  try {
    payload = typeof host.value === 'string' ? JSON.parse(host.value) : host.value
  } catch {
    notes.push('MAX: ответ сборщика не распознан (некорректный JSON)')
    return done()
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.chats) || payload.runId !== request.runId || payload.generation !== request.generation) {
    notes.push('MAX: ответ сборщика не распознан или не относится к запуску')
    return done()
  }
  // Строки сборщика читаются до разбора чатов: даже при странной записи чата
  // диагностика окна остаётся в отчёте.
  notes.push(...maxCollectorNotes(payload.notes))
  for (const item of payload.chats) {
    if (!item || typeof item !== 'object' || !result.has(item.pinId)) continue
    const status = item.status === 'ok' || item.status === 'skipped' || item.status === 'error' ? item.status : 'error'
    const code = typeof item.code === 'string' && item.code
      ? item.code
      : (status === 'error' ? 'MAX_COLLECT_FAILED' : null)
    const entry = {
      messages: Array.isArray(item.messages) ? item.messages : [],
      overlapEvidence: Array.isArray(item.overlapEvidence) ? item.overlapEvidence : [],
      observationJournal: item.observationJournal && typeof item.observationJournal === 'object' ? item.observationJournal : null,
      // A MAX DOM edge cannot prove EOF or snapshot consistency.
      coverage: 'truncated',
      truncated: true,
      ...(item.emptyWindowConfirmed === true ? { emptyWindowConfirmed: true } : {}),
      acquisition: ['unknown', 'partial', 'error', 'cancelled', 'limited', 'complete'].includes(item.acquisition) ? item.acquisition : (status === 'error' ? 'error' : 'unknown'),
      eof: { proven: false, method: 'unverified_dom', contractVersion: null },
      snapshot: { proven: false, method: 'unverified_dom' },
      dimensions: { messages: 'unknown', threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' },
      reasons: Array.isArray(item.reasons) ? item.reasons.filter(reason => [
        'MAX_SOURCE_COMPLETENESS_UNPROVEN', 'MAX_OVERLAP_UNPROVEN', 'MAX_OVERLAP_AMBIGUOUS', 'MAX_CUTOFF_UNAVAILABLE',
        'MAX_TIMESTAMP_UNCERTAIN', 'MAX_IDENTITY_CHANGED', 'MAX_WINDOW_UNAVAILABLE',
        'MAX_RESOURCE_LIMIT', 'MAX_METRICS_UNAVAILABLE', 'MAX_SCROLL_STALLED', 'MAX_SCROLL_CYCLE', 'MAX_CHAT_TIMEOUT',
        'MAX_WINDOW_UNSTABLE', 'MAX_FEED_NOT_READY', 'MAX_LIVE_VIEW_MERGED', 'MAX_LIVE_VIEW_FALLBACK'
      ].includes(reason)) : ['MAX_SOURCE_COMPLETENESS_UNPROVEN'],
      counts: item.counts && typeof item.counts === 'object' ? {
        saved: Number.isSafeInteger(item.counts.saved) && item.counts.saved >= 0 ? item.counts.saved : 0,
        excludedAfterCutoff: Number.isSafeInteger(item.counts.excludedAfterCutoff) && item.counts.excludedAfterCutoff >= 0 ? item.counts.excludedAfterCutoff : 0,
        uncertainTimestamp: Number.isSafeInteger(item.counts.uncertainTimestamp) && item.counts.uncertainTimestamp >= 0 ? item.counts.uncertainTimestamp : 0
      } : null,
      status,
      code
    }
    // Диагностика переключения (expected/actual/phase) едет с чатом до моста,
    // чтобы ошибка MAX оставалась разбираемой, а не превращалась в ok.
    if (item.detail && typeof item.detail === 'object') {
      entry.detail = {
        expected: typeof item.detail.expected === 'string' ? item.detail.expected : '',
        actual: typeof item.detail.actual === 'string' ? item.detail.actual : ''
      }
      if (typeof item.detail.phase === 'string' && item.detail.phase) entry.detail.phase = item.detail.phase
    }
    // DOM-диагностика чтения MAX (капсулы/мета) — только у первого чата; едет
    // до моста, чтобы отчёт выгрузки показывал фактические селекторы, а не догадку.
    if (item.diag && typeof item.diag === 'object') entry.diag = item.diag
    result.set(item.pinId, entry)
  }
  return done()
}

async function collectMaxPrefetched(sender, chats, control, onChat) {
  const result = new Map()
  const notes = []
  if (control) {
    if (typeof control.runId !== 'string' || !control.runId) control.runId = crypto.randomBytes(16).toString('hex')
  }
  if (!control || !Number.isSafeInteger(control.cutoffMs)) {
    for (const chat of chats) result.set(chat.pinId, { ...maxPrefetchedFailure(), code: 'MAX_CUTOFF_REQUIRED', reasons: ['MAX_CUTOFF_REQUIRED'] })
    return { prefetched: result, notes: ['MAX: отсутствует общий cutoff запуска'], cancelled: false }
  }
  for (const chat of chats) {
    if (control && control.cancelled) break
    if (control) control.currentPin = chat.pinId
    const one = await collectMaxPrefetchedOne(sender, [chat], control)
    for (const [pinId, entry] of one.prefetched) {
      result.set(pinId, entry)
      if (!one.cancelled && control && typeof control.capture === 'function') control.capture(chat, entry)
      if (!one.cancelled && typeof onChat === 'function') onChat(chat, entry)
    }
    notes.push(...one.notes)
    if (one.cancelled) break
  }
  return { prefetched: result, notes: notes, cancelled: !!(control && control.cancelled) }
}

function maxPrefetchControl(active) {
  if (!active.maxControl) active.maxControl = { cancelled: false, cancel: null }
  return active.maxControl
}

function mcpPrefetchProgress(active, chats, service) {
  const key = service + 'Progress'
  if (!active[key]) active[key] = { done: 0, ok: 0, skipped: 0, errors: 0 }
  return (chat, prefetched) => {
    if (mcpExportActive !== active || active.cancelled || active.phase !== 'prefetch' || active.service !== service) return
    const stats = active[key]
    stats.done += 1
    if (prefetched && prefetched.status === 'ok') stats.ok += 1
    else if (prefetched && prefetched.status === 'skipped') stats.skipped += 1
    else stats.errors += 1
    const payload = sanitizeMcpPrefetchProgress(active, {
      service, pinId: String(chat.pinId), done: stats.done, total: chats.length,
      ok: stats.ok, skipped: stats.skipped, errors: stats.errors
    }) || {
      event: 'prefetch_progress', service, pinId: String(chat.pinId),
      done: stats.done, total: chats.length, ok: stats.ok, skipped: stats.skipped,
      errors: stats.errors, current: String(chat.title || '').trim().slice(0, 120) || String(chat.pinId)
    }
    sendMcpProgress(payload)
  }
}

function maxPrefetchProgress(active, chats) {
  return mcpPrefetchProgress(active, chats, 'max')
}

function tgPrefetchProgress(active, chats) {
  return mcpPrefetchProgress(active, chats, 'tg')
}

// Сбор Telegram через window.__chatHubCollectTelegramHistory: MTProto-коннектор
// требует api_id/api_hash, поэтому читаем вкладку ChatHub, где сессия уже есть.
// Каждый host-вызов получает ровно один pin и тот же watchdog, что MAX.
function telegramPrefetchedRequest(chat, chatMessageLimit) {
  const messageLimit = mcpChatMessageLimitValue(chatMessageLimit)
  return {
    chats: [{ pinId: chat.pinId, url: chat.url, title: chat.title }],
    timeoutMs: TG_COLLECT_TIMEOUT_MS,
    chatTimeoutMs: TG_COLLECT_TIMEOUT_MS,
    windowStartMs: Date.now() - mcpDepthDays() * 24 * 60 * 60 * 1000,
    // Main owns aggregate progress when calls are isolated per pin.
    hostBatch: true,
    chatMessageLimit: messageLimit,
    messageLimit
  }
}

function telegramPrefetchedFailure(code = 'TG_COLLECT_FAILED', detail) {
  return {
    messages: [], coverage: 'window', status: 'error', code,
    ...(detail && typeof detail === 'object' ? { detail } : {})
  }
}

function telegramPrefetchedDetail(value) {
  if (!value || typeof value !== 'object') return undefined
  const detail = {}
  if (typeof value.phase === 'string' && value.phase) detail.phase = value.phase.slice(0, 80)
  return Object.keys(detail).length ? detail : undefined
}

// --- Один host-повтор префетч-чата ---
// TG/MAX собирает окно-оболочка (main), и мост получает уже готовый prefetched-
// результат: ретрай моста сюда не доходит и помечает RETRY_SKIPPED_PREFETCHED.
// Поэтому ровно один повтор плавающего сбоя делает host — новым вызовом
// сборщика для того же пина, а не перечитыванием сломанного состояния.
const HOST_RETRY_MAX_ATTEMPTS = 2
const HOST_RETRY_DELAY_MS = 1500
const HOST_RETRYABLE_PREFETCH_CODES = new Set([
  'TG_PEER_NOT_READY',
  'TG_READ_FAILED',
  'MAX_IDENTITY_CHANGED',
  'TG_FEED_OWNER_MISMATCH'
])
// Осознанно НЕ повторяются: EMPTY_CONFIRMED и CHAT_MESSAGE_LIMIT — не сбой, а
// подтверждённый пустой чат и метка лимита; отмена — решение пользователя;
// ошибки записи повтор чтения источника не исправляет; TG_IDENTITY_MISMATCH —
// жёсткий отказ identity guard, повтор обходил бы его.
const HOST_RETRY_ONCE_NOTE = 'RETRIED_ONCE'
const HOST_RETRY_FAILED_TWICE_NOTE = 'RETRY_FAILED_TWICE'
const HOST_RETRY_SKIPPED_BUDGET_NOTE = 'RETRY_SKIPPED_BUDGET'
// Минимальный остаток бюджета прогона, при котором повтор ещё имеет смысл.
const HOST_RETRY_MIN_REMAINING_MS = 5000
// Watchdog повтора ограничен одним шагом сбора: 65 с — timeoutMs запроса
// MAX-сборщика, +5 с запаса. Второй вызов не должен удваивать бюджет прогона.
const HOST_RETRY_MAX_STEP_MS = 65000 + 5000

// Таймаут одной повторной попытки не выходит за остаток общего дедлайна
// прогона. Возвращаем 0, если бюджет исчерпан: mcpPrefetchRun всё равно
// применит свой минимальный watchdog, но вызывающий код не продлит прогон.
function hostRetryStepBudget(deadlineMs, stepMs, nowMs) {
  const cap = Number.isFinite(stepMs) && stepMs > 0 ? Math.floor(stepMs) : 1000
  if (!Number.isFinite(deadlineMs)) return cap
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()
  return Math.max(0, Math.min(cap, Math.floor(deadlineMs - now)))
}

// Код, при котором host вправе повторить сборку этого чата, или ''.
// count=0 — только пустая запись: частичный сбой с уже прочитанными
// сообщениями не повторяется, иначе повтор мог бы потерять принятый префикс.
function hostRetryablePrefetchedCode(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return ''
  if (entry.status !== 'error' || entry.acquisition === 'cancelled') return ''
  const messages = Array.isArray(entry.messages) ? entry.messages : []
  if (messages.length !== 0) return ''
  if (entry.count !== undefined && Number(entry.count) !== 0) return ''
  const code = typeof entry.code === 'string' ? entry.code : ''
  return HOST_RETRYABLE_PREFETCH_CODES.has(code) ? code : ''
}

// Ровно одна повторная попытка. collect() обязан заново открыть и перечитать
// чат. Возвращает запись результата вместе с учётом попыток; исходный код
// сбоя сохраняется отдельным списком предупреждений, а не подменяет итог.
async function hostRetryPrefetchedOnce(entry, collect, options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  let attempts = Number.isSafeInteger(options.attempts) ? options.attempts : 1
  const sourceCode = hostRetryablePrefetchedCode(entry)
  if (!sourceCode) return { entry, attempts, note: '', retryWarnings: [] }
  if (options.cancelled === true) return { entry, attempts, note: '', retryWarnings: [] }
  const deadlineMs = Number.isFinite(options.deadlineMs) ? options.deadlineMs : null
  const maxAttempts = Number.isSafeInteger(options.maxAttempts)
    ? Math.min(Math.max(options.maxAttempts, 2), 4)
    : HOST_RETRY_MAX_ATTEMPTS
  const warnings = [sourceCode]
  let last = entry
  let lastCode = sourceCode
  while (attempts < maxAttempts) {
    if (options.cancelled === true) break
    if (deadlineMs !== null && deadlineMs - now() < HOST_RETRY_MIN_REMAINING_MS) {
      return { entry: last, attempts, note: HOST_RETRY_SKIPPED_BUDGET_NOTE, retryWarnings: warnings }
    }
    if (attempts > 1) await new Promise(resolve => setTimeout(resolve, HOST_RETRY_DELAY_MS))
    let next = null
    try { next = await collect() } catch { next = null }
    attempts += 1
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      last = { ...(last || {}), code: lastCode }
      continue
    }
    if (next.acquisition === 'cancelled' || ['TG_CANCELLED', 'MAX_CANCELLED', 'EXPORT_CANCELLED'].includes(next.code)) {
      return { entry: next, attempts, note: '', retryWarnings: [], cancelled: true }
    }
    if (next.status === 'ok') {
      return { entry: next, attempts, note: HOST_RETRY_ONCE_NOTE, retryWarnings: warnings }
    }
    lastCode = typeof next.code === 'string' && next.code ? next.code : sourceCode
    last = { ...next, code: lastCode }
    if (!HOST_RETRYABLE_PREFETCH_CODES.has(lastCode)) break
  }
  return { entry: last, attempts, note: HOST_RETRY_FAILED_TWICE_NOTE, retryWarnings: warnings }
}

// attempts/note/retryWarnings доходят до отчёта через запись чата: мост для
// prefetched-чата их не знает, поэтому host переносит их на итоговый entry.
function applyHostRetryRecords(result, records) {
  if (!result || !Array.isArray(result.chats) || !records || typeof records.get !== 'function' || !records.size) return result
  for (const chat of result.chats) {
    const record = records.get(String(chat && chat.pinId))
    if (!record || typeof record !== 'object') continue
    if (Number.isSafeInteger(record.attempts) && record.attempts >= 1) chat.attempts = record.attempts
    if (typeof record.note === 'string' && record.note) chat.note = record.note
    if (Array.isArray(record.retryWarnings) && record.retryWarnings.length) chat.retryWarnings = record.retryWarnings.slice()
  }
  return result
}

// Свежий control повтора: тот же запуск (runId/cutoff/лимит), но без capture и
// прогресса — уведомления и файл остаются однократными.
function hostRetryPrefetchControl(control) {
  const windowStartMs = Number.isSafeInteger(control.windowStartMs) ? control.windowStartMs : null
  const depthDays = Number.isSafeInteger(control.depthDays) ? control.depthDays : null
  return {
    schemaVersion: 2,
    scope: 'all_history',
    cutoffMs: control.cutoffMs,
    runId: control.runId,
    chatMessageLimit: control.chatMessageLimit,
    ...(windowStartMs !== null ? { windowStartMs } : {}),
    ...(depthDays !== null ? { depthDays } : {}),
    exportRequest: {
      schemaVersion: 2,
      scope: 'all_history',
      cutoffMs: control.cutoffMs,
      runId: control.runId,
      chatMessageLimit: control.chatMessageLimit,
      ...(windowStartMs !== null ? { windowStartMs } : {}),
      ...(depthDays !== null ? { depthDays } : {})
    },
    cancelled: false,
    cancel: null
  }
}

function hostRetryCancelledEntry() {
  return { messages: [], coverage: 'truncated', truncated: true, status: 'error', acquisition: 'cancelled',
    code: 'EXPORT_CANCELLED', reasons: ['SOURCE_CANCELLED'] }
}

// Only these fixed diagnostic identifiers may cross the TG host boundary.
// A code is a label, not proof of origin; identity/owner checks stay atomic.
const TG_PREFETCH_CODES = new Set([
  'TG_INVALID_REQUEST', 'TG_CANCELLED', 'TG_TIMEOUT', 'TG_READ_FAILED',
  'TG_IDENTITY_MISMATCH', 'TG_INITIAL_EMPTY_GRACE_EXHAUSTED', 'TG_INVALID_MESSAGE',
  'TG_ID_VERSION_CONFLICT', 'TG_ID_MISSING', 'TG_NO_PROGRESS', 'TG_SCROLL_FAILED',
  'TG_DRIVER_FAILED', 'TG_ENGINE_FAILED', 'TG_PREVIOUS_SCROLL_PENDING',
  'TG_VIEW_NOT_READY', 'TG_RUN_MISMATCH', 'TG_WIRE_FAILED', 'TG_HOST_TIMEOUT',
  'TG_HOST_FAILED', 'TG_WIRE_INVALID', 'TG_WIRE_SEQUENCE', 'TG_MESSAGE_LIMIT',
  // Real TG outcomes seen live: a specific cause must survive the host boundary
  // instead of collapsing to TG_WIRE_FAILED / SOURCE_ERROR.
  'TG_FEED_OWNER_MISMATCH', 'TG_FEED_CONTENT_CHANGED', 'TG_PEER_NOT_READY',
  'TG_CHAT_EMPTY_DEACTIVATED', 'TG_CHAT_UNAVAILABLE',
  // P2-03 × TG: копия-источник не подняла webk, открытое представление
  // запрещено согласием панели, либо копия оказалась на странице входа.
  'TG_WEBK_NOT_READY', 'TG_ACTIVE_VIEW_BLOCKED', 'TG_SESSION_AUTH',
  // Верх загруженной ленты — штатное завершение, а не сбой канала.
  'TG_TOP_REACHED',
  // Потолок времени одного чата: сбор закрылся сам, данные сохранены.
  'TG_CHAT_DEADLINE',
  'SOURCE_PARTIAL', 'HISTORY_EMPTY'
])
function telegramPrefetchedSafeReasons(value) {
  try {
    const input = value && value.reasons
    if (!Array.isArray(input) || input.length === 0) return ['TG_WIRE_FAILED']
    const result = []
    let unexpected = input.length > 32
    for (let i = 0; i < Math.min(input.length, 32); i += 1) {
      const reason = input[i]
      if (typeof reason === 'string' && TG_PREFETCH_CODES.has(reason)) {
        if (!result.includes(reason)) result.push(reason)
      } else unexpected = true
    }
    if (unexpected && !result.includes('TG_WIRE_FAILED')) result.push('TG_WIRE_FAILED')
    return result.length ? result : ['TG_WIRE_FAILED']
  } catch (e) { return ['TG_WIRE_FAILED'] }
}
function telegramPrefetchedSafeCounts(value) {
  const result = {}
  try {
    const counts = value && value.counts
    if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return result
    for (const name of ['emitted', 'undated', 'excludedAfterCutoff', 'unidentifiedObservations', 'omittedOverLimit', 'omittedInWindow']) {
      const n = counts[name]
      if (Number.isSafeInteger(n) && n >= 0) result[name] = n
    }
  } catch (e) { return {} }
  return result
}
function telegramPrefetchedSafeDimensions(value) {
  const result = { messages: 'unknown', threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' }
  try {
    const dimensions = value && value.dimensions
    if (!dimensions || typeof dimensions !== 'object' || Array.isArray(dimensions)) return result
    for (const name of Object.keys(result)) {
      const item = dimensions[name]
      if (['unknown', 'partial', 'unsupported', 'not_collected'].includes(item)) result[name] = item
    }
  } catch (e) { return { messages: 'unknown', threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' } }
  return result
}

async function telegramPrefetchedAllHistory(sender, chat, control) {
  const spec = control && control.exportRequest
  const messages = []
  const map = new Map()
  const notes = []
  const pinId = chat.pinId
  const entry = (acquisition, code, extra = {}) => ({
    // Complete read with zero messages is a proven empty history, not an error.
    messages, status: messages.length || acquisition === 'complete' ? 'ok' : 'error', coverage: 'truncated', truncated: true,
    acquisition, code, scope: 'all_history', runId: spec && spec.runId, cutoffMs: spec && spec.cutoffMs,
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' }, ...extra
  })
  const done = (acquisition, code, extra = {}) => {
    const safeCode = typeof code === 'string' && TG_PREFETCH_CODES.has(code) ? code : 'TG_WIRE_FAILED'
    map.set(pinId, entry(acquisition, safeCode, { reasons: [safeCode], ...extra }))
    return { prefetched: map, notes, cancelled: acquisition === 'cancelled' }
  }
  if (!sender || typeof sender.executeJavaScript !== 'function' || !spec || spec.schemaVersion !== 2 ||
      spec.scope !== 'all_history' || !Number.isSafeInteger(spec.cutoffMs) || typeof spec.runId !== 'string' || !spec.runId) {
    return done('error', 'TG_INVALID_REQUEST')
  }
  const messageLimit = mcpChatMessageLimitValue(spec.chatMessageLimit)
  const base = { schemaVersion: 2, scope: 'all_history', cutoffMs: spec.cutoffMs, runId: spec.runId,
    windowStartMs: spec.windowStartMs,
    chats: [{ pinId, url: chat.url, title: chat.title }], hostBatch: true,
    // Терпеливое открытие peer: бюджет по умолчанию 25 с, конфигурируется.
    peerReadyMs: mcpTgPeerReadyMs(),
    // chatMessageLimit — параметр запуска; messageLimit — имя поля в TG-wire.
    chatMessageLimit: messageLimit, messageLimit }
  const script = value => 'window.__chatHubCollectTelegramHistory(' + JSON.stringify(value) + ')'
  const cancelGuest = () => {
    try { Promise.resolve(sender.executeJavaScript(script({ ...base, action: 'cancel' }))).catch(() => {}) } catch (e) {}
  }
  let ack = 0
  let action = 'start'
  // Бюджет одного чата: сбор не может длиться бесконечно даже при живом wire.
  const chatBudgetMs = Number.isSafeInteger(control && control.chatBudgetMs) && control.chatBudgetMs > 0
    ? Math.min(control.chatBudgetMs, TG_CHAT_PREFETCH_MAX_MS) : TG_CHAT_PREFETCH_MS
  const chatDeadline = Date.now() + chatBudgetMs
  for (;;) {
    if (control && control.cancelled) { cancelGuest(); return done('cancelled', 'TG_CANCELLED') }
    if (Date.now() >= chatDeadline) {
      // Чат закрывается сам: уже принятый префикс сохраняется, следующий чат
      // прогона продолжается. Это не отмена пользователя и не сбой источника.
      cancelGuest()
      return done(messages.length ? 'partial' : 'error', 'TG_CHAT_DEADLINE')
    }
    // Start may legitimately wait for a slow peer and for webk to come up in the
    // P2-03 copy; the host watchdog must cover both instead of cutting them at
    // the base timeout.
    const hostBudget = action === 'start'
      ? TG_COLLECT_TIMEOUT_MS + mcpTgPeerReadyMs() + TG_COPY_READY_MAX_MS
      : TG_COLLECT_TIMEOUT_MS
    const host = await mcpHostExecuteJavaScript(sender, script({ ...base, action, ack }), hostBudget, control)
    if (host.status !== 'ok') {
      cancelGuest()
      if (host.status === 'cancelled') { if (control) control.cancelled = true; return done('cancelled', 'TG_CANCELLED') }
      return done(messages.length ? 'partial' : 'error', host.status === 'timeout' ? 'TG_HOST_TIMEOUT' : 'TG_HOST_FAILED',
        host.status === 'timeout' ? { detail: { phase: 'host_execute' } } : {})
    }
    let payload
    try { payload = typeof host.value === 'string' ? JSON.parse(host.value) : host.value } catch (e) { payload = null }
    try {
      if (!payload || payload.runId !== spec.runId || (payload.cutoffMs !== undefined && payload.cutoffMs !== spec.cutoffMs)) {
        cancelGuest(); return done(messages.length ? 'partial' : 'error', 'TG_WIRE_INVALID')
      }
      const wireError = payload.error
      if (wireError) {
        // The wire may name any fixed TG diagnostic; unknown text still collapses.
        const code = typeof wireError === 'string' && TG_PREFETCH_CODES.has(wireError) ? wireError : 'TG_WIRE_FAILED'
        cancelGuest(); return done(messages.length ? 'partial' : 'error', code)
      }
      // Подтверждённый пустой чат: сервер вернул деактивированную группу без
      // сообщений. Это не ошибка и не файл — отдельная запись ok/empty.
      if (payload.empty && payload.empty.code === 'TG_CHAT_EMPTY_DEACTIVATED') {
        const emptyCode = 'TG_CHAT_EMPTY_DEACTIVATED'
        map.set(pinId, {
          messages: [], status: 'ok', count: 0, coverage: 'empty', empty: true, code: emptyCode,
          acquisition: 'unknown', counts: { emitted: 0, undated: 0 },
          dimensions: telegramPrefetchedSafeDimensions(null),
          scope: 'all_history', runId: spec.runId, cutoffMs: spec.cutoffMs,
          eof: { proven: false, method: 'unverified_dom', contractVersion: null },
          snapshot: { proven: false, method: 'unverified_dom' }
        })
        return { prefetched: map, notes, cancelled: false }
      }
      const batch = payload.batch
      if (batch) {
        const seq = batch.seq
        const rawMessages = batch.messages
        if (!Number.isSafeInteger(seq) || !Array.isArray(rawMessages) || seq !== ack + 1) {
          cancelGuest(); return done(messages.length ? 'partial' : 'error', 'TG_WIRE_SEQUENCE')
        }
        // Non-JSON synthetic objects can contain getters or cycles. Clone before
        // accepting the batch so an invalid later batch cannot corrupt the prefix.
        const incoming = typeof host.value === 'string' ? rawMessages : JSON.parse(JSON.stringify(rawMessages))
        if (!Array.isArray(incoming) || incoming.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
          cancelGuest(); return done(messages.length ? 'partial' : 'error', 'TG_WIRE_INVALID')
        }
        for (const message of incoming) messages.push(message)
        ack = seq
        if (control && typeof control.capture === 'function') {
          control.capture(chat, entry('partial', 'TG_HOST_TIMEOUT', { reasons: ['TG_HOST_TIMEOUT'], messages: messages.slice() }))
        }
      } else if (payload.result) {
        const value = payload.result
        const requestedAcquisition = value.acquisition
        const acquisition = ['unknown', 'partial', 'error', 'cancelled', 'limited', 'complete'].includes(requestedAcquisition) ? requestedAcquisition : 'unknown'
        const reasons = telegramPrefetchedSafeReasons(value)
        const counts = telegramPrefetchedSafeCounts(value)
        // omittedInWindow — число отсечённых лимитом сообщений внутри окна
        // глубины. Старый renderer его не присылал: тогда остаётся общий
        // omittedOverLimit, а при его отсутствии мост использует readCount.
        const omitted = Number.isSafeInteger(counts.omittedInWindow) ? counts.omittedInWindow
          : (Number.isSafeInteger(counts.omittedOverLimit) ? counts.omittedOverLimit : null)
        return done(acquisition, reasons[0], {
          counts, reasons, dimensions: telegramPrefetchedSafeDimensions(value),
          ...(acquisition === 'limited'
            ? { limited: true, messageLimit, ...(omitted !== null ? { omitted } : {}) }
            : {}),
          // Движок доказал пустое окно глубины при лимите: скан шёл снизу вверх
          // и все наблюдения старше окна. Мост пишет EMPTY_CONFIRMED, а не skip.
          ...(value.emptyWindowConfirmed === true ? { emptyWindowConfirmed: true } : {}),
          eof: { proven: false, method: 'unverified_dom', contractVersion: null }, snapshot: { proven: false, method: 'unverified_dom' }
        })
      } else if (!payload.pending) {
        cancelGuest(); return done(messages.length ? 'partial' : 'error', 'TG_WIRE_INVALID')
      }
    } catch (e) {
      cancelGuest(); return done(messages.length ? 'partial' : 'error', 'TG_WIRE_INVALID')
    }
    action = 'poll'
  }
}

async function collectTelegramPrefetchedOne(sender, chat, control) {
  return telegramPrefetchedAllHistory(sender, chat, control)
}

async function collectTelegramPrefetchedOneLegacy(sender, chat, control) {
  const result = new Map([[chat.pinId, telegramPrefetchedFailure()]])
  const notes = []
  const done = () => ({ prefetched: result, notes, cancelled: !!(control && control.cancelled) })
  if (!sender || typeof sender.executeJavaScript !== 'function') return done()
  const request = telegramPrefetchedRequest(chat, control && control.chatMessageLimit)
  const script = 'window.__chatHubCollectTelegramHistory(' + JSON.stringify(request) + ')'
  const host = await mcpHostExecuteJavaScript(sender, script, TG_COLLECT_TIMEOUT_MS, control)
  if (host.status === 'cancelled') {
    if (control) control.cancelled = true
    return done()
  }
  if (host.status === 'timeout') {
    result.set(chat.pinId, telegramPrefetchedFailure('TG_CHAT_TIMEOUT', { phase: 'host_execute' }))
    return done()
  }
  if (host.status !== 'ok') {
    result.set(chat.pinId, telegramPrefetchedFailure('TG_COLLECT_FAILED', { phase: 'host_execute' }))
    notes.push('TG: host executeJavaScript завершился ошибкой')
    return done()
  }
  let payload = null
  try { payload = typeof host.value === 'string' ? JSON.parse(host.value) : host.value } catch {
    notes.push('TG: ответ сборщика не распознан (некорректный JSON)')
    return done()
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.chats)) {
    notes.push('TG: ответ сборщика не распознан (нет payload.chats)')
    return done()
  }
  notes.push(...maxCollectorNotes(payload.notes))
  const item = payload.chats.find(value => value && typeof value === 'object' && String(value.pinId) === String(chat.pinId))
  if (!item) return done()
  const status = item.status === 'ok' || item.status === 'skipped' || item.status === 'error' ? item.status : 'error'
  const code = typeof item.code === 'string' && item.code
    ? item.code
    : (status === 'error' ? 'TG_COLLECT_FAILED' : null)
  const entry = {
    messages: Array.isArray(item.messages) ? item.messages : [],
    coverage: item.coverage === 'full' || item.coverage === 'truncated' ? item.coverage : 'window',
    status,
    code
  }
  const detail = telegramPrefetchedDetail(item.detail)
  if (detail) entry.detail = detail
  result.set(chat.pinId, entry)
  return done()
}

async function collectTelegramPrefetched(sender, chats, control, onChat) {
  const result = new Map()
  const notes = []
  for (const chat of chats) {
    if (control && control.cancelled) break
    if (control) control.currentPin = chat.pinId
    const one = await collectTelegramPrefetchedOne(sender, chat, control)
    for (const [pinId, entry] of one.prefetched) {
      result.set(pinId, entry)
      if (!one.cancelled && control && typeof control.capture === 'function') control.capture(chat, entry)
      if (!one.cancelled && typeof onChat === 'function') onChat(chat, entry)
    }
    notes.push(...one.notes)
    if (one.cancelled) break
  }
  return { prefetched: result, notes, cancelled: !!(control && control.cancelled) }
}

function tgPrefetchControl(active) {
  if (!active.tgControl) active.tgControl = { cancelled: false, cancel: null }
  return active.tgControl
}



// последняя непустая строка stdout — отчёт моста; мусор в stdout разбор не ломает
function parseMcpReport(stdout) {
  const lines = String(stdout || '').split('\n').map(line => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index])
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {}
  }
  return null
}

// Коннектор может писать одну и ту же диагностическую строку десятки раз подряд
// (живой прогон: 40 копий одной строки Mattermost). Копим серию одинаковых строк
// одного сервиса и отдаём одно событие со счётчиком repeat; сама строка остаётся
// в событии. Ошибки с code/error не копим — их текст должен быть виден сразу.
let mcpProgressPending = null

function mcpProgressSignature(event) {
  if (!event || event.event !== 'connector_stderr') return ''
  if (event.code || event.error) return ''
  return String(event.service || '') + '\u0000' + String(event.line || '')
}

function flushMcpProgressPending() {
  const pending = mcpProgressPending
  mcpProgressPending = null
  if (!pending) return
  // Одиночная строка уходит как раньше, без поля repeat.
  sendMcpProgress(pending.repeat > 1 ? { ...pending.event, repeat: pending.repeat } : pending.event)
}

function emitMcpProgressLine(line) {
  let event = null
  try { event = JSON.parse(line) } catch { event = null }
  // битая строка stderr не должна ломать отчёт — отдаём её отдельным событием
  if (!event || typeof event !== 'object' || Array.isArray(event)) event = { event: 'connector_stderr', line }
  const signature = mcpProgressSignature(event)
  // Не диагностика (или ошибка с кодом) — сначала сбрасываем накопленную серию,
  // затем отдаём событие как есть: текст ошибки не должен схлопнуться в счётчик.
  if (!signature) {
    flushMcpProgressPending()
    sendMcpProgress(event)
    return
  }
  if (mcpProgressPending && mcpProgressPending.signature === signature) {
    mcpProgressPending.repeat += 1
    return
  }
  flushMcpProgressPending()
  // Идентификатор запуска фиксируется вместе со строкой: серия, накопленная
  // прошлым запуском, не должна приклеиться к следующему.
  const runId = mcpExportActive && typeof mcpExportActive.runId === 'string' ? mcpExportActive.runId : ''
  mcpProgressPending = { signature: signature, event: runId ? { ...event, runId } : event, repeat: 1 }
}

function killMcpTree(child) {
  if (!child || typeof child !== 'object') return false
  let killed = false
  // M9-R2 D6: сначала дерево целиком через taskkill /T, child.kill — fallback.
  try {
    if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      // taskkill может отсутствовать: без обработчика это unhandled 'error'.
      if (killer && typeof killer.on === 'function') killer.on('error', () => {})
      try { if (killer && typeof killer.unref === 'function') killer.unref() } catch {}
      killed = true
    }
  } catch {}
  try {
    if (!child.killed) { child.kill(); killed = true }
  } catch {}
  return killed
}

// P2-05: мосту — только необходимое окружение, а не весь process.env main.
// Системные пути нужны Node/коннекторам, CHATHUB_* — только диагностические
// пределы; произвольные переменные (токены, креды, NODE_OPTIONS) не наследуются.
const MCP_BRIDGE_ENV_KEYS = Object.freeze([
  'PATH', 'PATHEXT', 'SYSTEMDRIVE', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
  'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'LANG',
  'PYTHONIOENCODING', 'NUMBER_OF_PROCESSORS',
  'CHATHUB_DEV_DATA', 'CHATHUB_DEV_EXPORT_OK', 'CHATHUB_RUN_BUDGET_MS', 'CHATHUB_YDX_TOKEN_TTL_MS',
  'CHATHUB_MANIFEST_MAX_BYTES', 'CHATHUB_BRIDGE_STDOUT_MAX_BYTES'
])

function mcpBridgeEnv(ydxToken, effectiveLimit, mmToken) {
  const env = {}
  for (const key of MCP_BRIDGE_ENV_KEYS) {
    const value = process.env[key]
    if (typeof value === 'string') env[key] = value
  }
  env.ELECTRON_RUN_AS_NODE = '1'
  env.CHATHUB_CHAT_MESSAGE_LIMIT = String(effectiveLimit)
  // Токены — единственные секреты моста; в аргументы и manifest они не попадают.
  if (typeof ydxToken === 'string' && ydxToken !== '') env[YANDEX_TOKEN_ENV] = ydxToken
  // Mattermost: токен сессии нужен только когда ChatHub его хранит. Без него
  // коннектор работает со своим хранилищем ОС (прежнее поведение).
  if (typeof mmToken === 'string' && mmToken !== '') env[MM_TOKEN_ENV] = mmToken
  return env
}

function runMcpBridge(manifest, exportDir, registryPath, ydxToken, chatMessageLimit, mmToken) {
  const generation = mcpExportActive
  // Явный параметр запуска главнее manifest/конфига; мост получает и
  // --chat-limit (приоритет у CLI), и env-дубль для совместимости.
  const effectiveLimit = Number.isSafeInteger(chatMessageLimit) && chatMessageLimit >= MCP_CHAT_MESSAGE_LIMIT_MIN && chatMessageLimit <= MCP_CHAT_MESSAGE_LIMIT_MAX
    ? chatMessageLimit
    : mcpChatMessageLimitValue(manifest && manifest.chatMessageLimit)
  // Модуль нужен до spawn: ошибка загрузки не должна оставить живой child.
  const stream = mcpByteStreamModule()
  return new Promise(resolve => {
    let child
    try {
      // Токены коннекторов — только в env дочернего моста; в аргументах их нет.
      const env = mcpBridgeEnv(ydxToken, effectiveLimit, mmToken)
      child = spawn(process.execPath, [
        mcpBridgePath(),
        '--manifest', '-',
        '--out', exportDir,
        '--registry', registryPath,
        '--chat-limit', String(effectiveLimit)
      ], {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch {
      resolve({ ok: false, code: 'EXPORT_FAILED' })
      return
    }
    const state = { child, finished: false, cancelled: false, timer: null, stderr: '' }
    mcpExportState = state
    // P2-12: stdout декодируется потоково и ограничен по байтам. Отчёт — JSON
    // целиком в памяти, поэтому предел обязателен, а код отказа — явный.
    const stdoutLimit = stream.limitFromEnv('CHATHUB_BRIDGE_STDOUT_MAX_BYTES', stream.DEFAULT_MAX_OUTPUT_BYTES)
    const stdout = stream.createUtf8Collector({ maxBytes: stdoutLimit, code: 'EXPORT_OUTPUT_LIMIT' })
    const stderrDecoder = stream.createUtf8Decoder()
    const finish = report => {
      if (state.finished) return
      state.finished = true
      // Накопленная серия диагностических строк закрывается вместе с процессом.
      flushMcpProgressPending()
      if (state.timer !== null) { try { clearTimeout(state.timer) } catch {} }
      if (mcpExportState === state) mcpExportState = null
      resolve(state.cancelled ? { ok: false, code: 'EXPORT_CANCELLED' } : report)
    }
    state.timer = setTimeout(() => {
      killMcpTree(child)
      finish({ ok: false, code: 'EXPORT_TIMEOUT' })
    }, MCP_EXPORT_TIMEOUT_MS)
    const drainStderr = () => {
      let index
      while ((index = state.stderr.indexOf('\n')) >= 0) {
        let line = state.stderr.slice(0, index).trim()
        state.stderr = state.stderr.slice(index + 1)
        // Одна гигантская строка не должна раздувать событие прогресса.
        if (line.length > stream.DEFAULT_MAX_LINE_CHARS) line = line.slice(0, stream.DEFAULT_MAX_LINE_CHARS) + '…'
        if (line) emitMcpProgressLine(line)
      }
      // Хвост без перевода строки ограничен: причина сбоя — в конце строки,
      // поэтому сохраняем последние символы, а не первые.
      if (state.stderr.length > stream.DEFAULT_MAX_LINE_CHARS) {
        state.stderr = state.stderr.slice(-stream.DEFAULT_MAX_LINE_CHARS)
      }
    }
    child.stdout.on('data', chunk => {
      if (state.finished || mcpExportActive !== generation) return
      if (stdout.push(chunk)) return
      // Предел превышен: читать дальше некуда, отчёт не станет валидным.
      killMcpTree(child)
      finish({ ok: false, code: 'EXPORT_OUTPUT_LIMIT' })
    })
    child.stderr.on('data', chunk => {
      if (state.finished || mcpExportActive !== generation) return
      state.stderr += stderrDecoder.write(chunk)
      drainStderr()
    })
    child.on('error', () => finish({ ok: false, code: 'EXPORT_FAILED' }))
    child.stdin.on('error', () => { if (!state.finished) { killMcpTree(child); finish({ ok: false, code: 'EXPORT_FAILED' }) } })
    try { child.stdin.end(JSON.stringify(manifest)) } catch { killMcpTree(child); finish({ ok: false, code: 'EXPORT_FAILED' }) }
    child.on('close', () => {
      if (state.finished || mcpExportActive !== generation) return
      state.stderr += stderrDecoder.end()
      drainStderr()
      const rest = state.stderr.trim()
      if (rest) emitMcpProgressLine(rest.length > stream.DEFAULT_MAX_LINE_CHARS ? rest.slice(0, stream.DEFAULT_MAX_LINE_CHARS) + '…' : rest)
      finish(parseMcpReport(stdout.result().text) || { ok: false, code: 'EXPORT_FAILED' })
    })
  })
}

// Автоматическая DEV-приёмка: CHATHUB_DEV_DATA переносит профиль в отдельную
// папку, но сам по себе выгрузку не открывает. Экспорт, выбор папки,
// коннекторы и «Избранное» в DEV-профиле разрешены только при явном
// CHATHUB_DEV_EXPORT_OK=1 — тогда работают обычные прод-пути. В прод-режиме
// (без CHATHUB_DEV_DATA) флаг не читается: он не может ни разрешить, ни
// запретить выгрузку.
const CHATHUB_DEV_EXPORT_OK = 'CHATHUB_DEV_EXPORT_OK'

function qaDevExportAllowed() {
  return !!process.env.CHATHUB_DEV_DATA && process.env[CHATHUB_DEV_EXPORT_OK] === '1'
}

// DEV-профиль без явного разрешения: канал отвечает QA_DISABLED, как раньше.
function qaDevExportBlocked() {
  return !!process.env.CHATHUB_DEV_DATA && !qaDevExportAllowed()
}

ipcMain.handle('mcp:choose-dir', async event => {
  requireShellSender(event)
  if (qaDevExportBlocked()) return { ok: false, code: 'QA_DISABLED' }
  const options = { properties: ['openDirectory', 'createDirectory'] }
  let result
  try {
    const win = mcpShellWindow()
    result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  } catch {
    return { canceled: true, path: '' }
  }
  const chosen = result && !result.canceled && Array.isArray(result.filePaths) && typeof result.filePaths[0] === 'string'
    ? result.filePaths[0]
    : ''
  if (!chosen) return { canceled: true, path: '' }
  // Выбор закрепляется за main: renderer получает только канонический путь,
  // прошедший ту же проверку, что и обе записи Markdown. Недопустимый или
  // непроверяемый выбор не отдаём вовсе — иначе его сохранили бы как есть.
  const checked = resolveExportDir(chosen, { create: true })
  if (!checked.ok) return { canceled: false, path: '', ok: false, code: checked.code }
  return { canceled: false, path: checked.path, ok: true }
})

ipcMain.handle('mcp:open-dir', async event => {
  requireShellSender(event)
  if (qaDevExportBlocked()) return { ok: false, code: 'QA_DISABLED' }
  // Путь renderer не передаёт: открываем только сохранённую папку выгрузки.
  // Не создаём её и не открываем профиль — при отсутствии честно говорим код.
  const configuredDir = typeof config.mcpExportDir === 'string' ? config.mcpExportDir.trim() : ''
  if (!configuredDir) return { ok: false, code: 'EXPORT_DIR_MISSING' }
  const checked = resolveExportDir(configuredDir)
  if (!checked.ok) {
    // Для проводника «нет каталога» и «это не каталог» — одно и то же.
    const code = checked.code === 'EXPORT_DIR_MISSING' || checked.code === 'EXPORT_DIR_NOT_DIR' ? 'EXPORT_DIR_NOT_FOUND' : checked.code
    return { ok: false, code }
  }
  try {
    const failure = await shell.openPath(checked.path)
    if (failure) return { ok: false, code: 'OPEN_DIR_FAILED' }
  } catch {
    return { ok: false, code: 'OPEN_DIR_FAILED' }
  }
  return { ok: true }
})

ipcMain.handle('mcp:connector-status', (event, service) => {
  requireShellSender(event)
  if (!MCP_SERVICES.includes(service)) {
    return { service: null, installed: false, path: null, mode: null, tools: [], code: 'INVALID_SERVICE' }
  }
  const none = { service, installed: false, path: null, mode: null, tools: [] }
  let modules
  try { modules = mcpModules() } catch { return none }
  let registry
  try {
    registry = modules.registry.loadRegistry(modules.registry.defaultRegistryPath())
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : ''
    // отсутствующий реестр — это «коннектор не установлен», а не ошибка канала
    if (code === 'REGISTRY_MISSING') return none
    return { ...none, code: code || 'REGISTRY_INVALID' }
  }
  const entry = registry && registry.connectors ? registry.connectors[service] : null
  if (!entry) return none
  return { service, installed: true, path: entry.command, mode: entry.mode, tools: entry.tools.slice() }
})

// --- Установка, подключение и проверка коннекторов (пакет M7) ---
// Renderer передаёт только имя сервиса: каталог выбирается диалогом, путь
// реестра знает main. Модули реестра грузятся лениво, как и остальные MCP-модули.
const MCP_CONNECTOR_TIMEOUT_MS = 45000

function mcpConnectorModules() {
  return {
    ...mcpModules(),
    seed: require('./mcp-export/registry/seed'),
    install: require('./mcp-export/registry/install')
  }
}

function mcpFailure(error, fallback) {
  const code = error && typeof error.code === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(error.code)
    ? error.code
    : fallback
  const message = error && error.message ? String(error.message) : ''
  return message ? { ok: false, code, message } : { ok: false, code }
}

ipcMain.handle('mcp:connector-install', async (event, service) => {
  requireShellSender(event)
  if (qaDevExportBlocked()) return { ok: false, code: 'QA_DISABLED' }
  if (!MCP_SERVICES.includes(service)) return { ok: false, code: 'INVALID_SERVICE' }
  // Токен берём из secrets.json (ввод в настройках) либо из прежнего SecretStore.
  // Без токена установка всё равно фиксирует коннектор в реестре (warning
  // TOKEN_REQUIRED), иначе «Подключить» некуда вставить токен.
  const token = await resolveConnectorToken(service)
  let modules
  try { modules = mcpConnectorModules() } catch { return { ok: false, code: 'CONNECTOR_INSTALL_FAILED' } }
  const probe = typeof token === 'string' && token
    ? (name, entry, options) => modules.install.probeConnector(name, mcpConnectorEntryWithToken(name, entry, token), options)
    : undefined
  try {
    const result = await modules.install.installConnector(service, {
      registryPath: modules.registry.defaultRegistryPath(),
      // Коннектор MM читает config.json именно этого профиля (portable/dev/обычный).
      chatHubConfig: CONFIG_PATH,
      // P2-05: издатель фиксируется вместе с хешем, если Authenticode доступен.
      signature: readAuthenticodeSignature,
      // Токен подмешивается только в запись probe; в реестр он не попадает.
      probe,
      probeOptions: { timeoutMs: MCP_CONNECTOR_TIMEOUT_MS }
    })
    if (result && result.code === 'CONNECTOR_NOT_FOUND' && process.platform !== 'win32') {
      // Linux: готового пакета нет — ставим из <repo>/mcp-connectors/<service>
      // (venv + pip install -e .). Windows-раскладка .exe здесь не работает.
      return await modules.install.installFromSource(service, {
        packageDir: modules.seed.sourcePackageDir(service),
        registryPath: modules.registry.defaultRegistryPath(),
        chatHubConfig: CONFIG_PATH,
        signature: readAuthenticodeSignature,
        probe,
        probeOptions: { timeoutMs: MCP_CONNECTOR_TIMEOUT_MS }
      })
    }
    return result
  } catch (error) {
    return mcpFailure(error, 'CONNECTOR_INSTALL_FAILED')
  }
})

ipcMain.handle('mcp:connector-connect', async (event, service) => {
  requireShellSender(event)
  if (qaDevExportBlocked()) return { ok: false, code: 'QA_DISABLED' }
  if (!MCP_SERVICES.includes(service)) return { ok: false, code: 'INVALID_SERVICE' }
  const token = await resolveConnectorToken(service)
  if (service === 'ydx' && !token) return { ok: false, code: 'TOKEN_MISSING' }
  let modules
  try { modules = mcpConnectorModules() } catch { return { ok: false, code: 'CONNECT_FAILED' } }
  let picked
  try {
    const win = mcpShellWindow()
    // Windows: выбирается каталог распакованного пакета (.venv/Scripts).
    // Linux/macOS: выбирается сам исполняемый файл .venv/bin/<имя> — там нет
    // привычной Windows-раскладки, и угадывать её не нужно.
    const options = process.platform === 'win32'
      ? { properties: ['openDirectory'] }
      : { properties: ['openFile'] }
    picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  } catch {
    return { ok: false, code: 'CANCELLED' }
  }
  const chosen = picked && !picked.canceled && Array.isArray(picked.filePaths) && typeof picked.filePaths[0] === 'string'
    ? picked.filePaths[0].trim()
    : ''
  if (!chosen) return { ok: false, code: 'CANCELLED' }
  // Windows: в выбранном каталоге ищем '<dir>/.venv/Scripts/<exe>' из seed.
  // Linux: выбранный файл и есть коннектор.
  const exePath = process.platform === 'win32' ? modules.seed.executableIn(service, chosen) : chosen
  if (!exePath) return { ok: false, code: 'CONNECTOR_NOT_FOUND' }
  const baseDir = process.platform === 'win32'
    ? path.dirname(chosen)
    // <pkg>/.venv/bin/<exe> → три уровня вверх до каталога пакета.
    : path.dirname(path.dirname(path.dirname(chosen)))
  try {
    return await modules.install.connectExisting(service, {
      exePath,
      // Исходный max-mcp.config.json лежит в каталоге пакета, а не в ~/mcp.
      baseDir,
      registryPath: modules.registry.defaultRegistryPath(),
      chatHubConfig: CONFIG_PATH,
      // P2-05: издатель фиксируется вместе с хешем, если Authenticode доступен.
      signature: readAuthenticodeSignature,
      // Токен нужен только для probe и в реестр не записывается.
      probe: typeof token === 'string' && token
        ? (name, entry, options) => modules.install.probeConnector(name, mcpConnectorEntryWithToken(name, entry, token), options)
        : undefined,
      probeOptions: { timeoutMs: MCP_CONNECTOR_TIMEOUT_MS }
    })
  } catch (error) {
    return mcpFailure(error, 'CONNECT_FAILED')
  }
})

ipcMain.handle('mcp:probe', async (event, service) => {
  requireShellSender(event)
  if (qaDevExportBlocked()) return { ok: false, code: 'QA_DISABLED' }
  if (!MCP_SERVICES.includes(service)) return { ok: false, code: 'INVALID_SERVICE' }
  let modules
  try { modules = mcpConnectorModules() } catch { return { ok: false, code: 'PROBE_FAILED' } }
  let registry
  try {
    registry = modules.registry.loadRegistry(modules.registry.defaultRegistryPath())
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : ''
    if (code === 'REGISTRY_MISSING') return { ok: false, code: 'NOT_INSTALLED' }
    return mcpFailure(error, 'REGISTRY_INVALID')
  }
  const entry = registry && registry.connectors ? registry.connectors[service] : null
  if (!entry) return { ok: false, code: 'NOT_INSTALLED' }
  // Яндекс без токена не проверяем: коннектор не запускаем. Mattermost без
  // токена проверяется своим хранилищем (прежнее поведение).
  const token = await resolveConnectorToken(service)
  if (service === 'ydx' && !token) return { ok: false, code: 'TOKEN_MISSING' }
  try {
    // P2-05: проверку доверия к записи делает probeConnector. Её пропускает
    // только явная DEV-приёмка (CHATHUB_DEV_EXPORT_OK=1); причина видна в
    // результате (trustSkipped), чтобы отчёт не выглядел проверенным.
    const devTrustSkip = qaDevExportAllowed()
    const probe = await modules.install.probeConnector(service, mcpConnectorEntryWithToken(service, entry, token), {
      timeoutMs: MCP_CONNECTOR_TIMEOUT_MS,
      ...(devTrustSkip ? { trustChecked: true } : {})
    })
    return devTrustSkip && probe && typeof probe === 'object' ? { ...probe, trustSkipped: 'CHATHUB_DEV_EXPORT_OK' } : probe
  } catch (error) {
    return mcpFailure(error, 'PROBE_FAILED')
  }
})

// --- Токены коннекторов: статус, ввод с проверкой, удаление ---
// Секрет не покидает main: renderer присылает значение, получает только
// результат (пользователь/предупреждение), а сам токен пишется в secrets.json.

function connectorTokenService(service) {
  return TOKEN_SERVICES.includes(service) ? service : ''
}

ipcMain.handle('mcp:connector-token-status', (event, service) => {
  requireShellSender(event)
  if (!connectorTokenService(service)) return { ok: false, code: 'INVALID_SERVICE' }
  try {
    const status = connectorSecretsModule().tokenStatus(connectorSecretsPath(), service)
    return { ok: true, ...status }
  } catch {
    return { ok: false, code: 'SECRETS_READ_FAILED' }
  }
})

ipcMain.handle('mcp:connector-token-set', async (event, service, rawToken) => {
  requireShellSender(event)
  if (qaDevExportBlocked()) return { ok: false, code: 'QA_DISABLED' }
  if (!connectorTokenService(service)) return { ok: false, code: 'INVALID_SERVICE' }
  let secrets
  try { secrets = connectorSecretsModule() } catch { return { ok: false, code: 'SECRETS_WRITE_FAILED' } }
  const checked = secrets.normalizeToken(rawToken)
  // Пустое/битое значение не доходит до коннектора и до файла.
  if (!checked.ok) return { ok: false, code: checked.code }
  let modules
  try { modules = mcpConnectorModules() } catch { return { ok: false, code: 'PROBE_FAILED' } }
  let registry
  try {
    registry = modules.registry.loadRegistry(modules.registry.defaultRegistryPath())
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : ''
    if (code === 'REGISTRY_MISSING') return { ok: false, code: 'CONNECTOR_MISSING' }
    return mcpFailure(error, 'REGISTRY_INVALID')
  }
  const entry = registry && registry.connectors ? registry.connectors[service] : null
  // Токен некуда подставить: сначала установка коннектора.
  if (!entry) return { ok: false, code: 'CONNECTOR_MISSING' }
  let verdict
  try {
    const devTrustSkip = qaDevExportAllowed()
    const probe = await modules.install.probeConnector(
      service,
      mcpConnectorEntryWithToken(service, entry, checked.token),
      { timeoutMs: MCP_CONNECTOR_TIMEOUT_MS, ...(devTrustSkip ? { trustChecked: true } : {}) }
    )
    verdict = require('./mcp-export/registry/token-check').classifyTokenProbe(probe)
  } catch (error) {
    return mcpFailure(error, 'PROBE_FAILED')
  }
  // Сохранение — только после успешной проверки: иначе в файле остался бы
  // заведомо нерабочий токен, а чип показывал бы «Подключён».
  if (!verdict.ok) return verdict
  const saved = secrets.saveToken(connectorSecretsPath(), service, checked.token)
  if (!saved.ok) return saved
  const user = typeof verdict.user === 'string' ? verdict.user : ''
  const identity = secrets.saveIdentity(connectorSecretsPath(), service, { user })
  // A-14: whitelist ответа preload/renderer — только user, без полного identity.
  return {
    ok: true,
    protection: saved.protection,
    warning: saved.warning,
    user: identity && identity.ok ? identity.user : user
  }
})

ipcMain.handle('mcp:connector-token-clear', (event, service) => {
  requireShellSender(event)
  if (qaDevExportBlocked()) return { ok: false, code: 'QA_DISABLED' }
  if (!connectorTokenService(service)) return { ok: false, code: 'INVALID_SERVICE' }
  try {
    return connectorSecretsModule().clearToken(connectorSecretsPath(), service)
  } catch {
    return { ok: false, code: 'SECRETS_WRITE_FAILED' }
  }
})

// A-16: временный DEV-модуль one-tg в поставке отсутствует, поэтому
// успешная ветка выбора одного Telegram-чата больше не имитируется. Режим
// остаётся распознаваемым только для безопасного отказа; обычные all/pins-
// выгрузки не затронуты.
function qaVisibleTgManifest() {
  return { ok: false, code: 'QA_SCOPE_BLOCKED' }
}

ipcMain.handle('mcp:qa-tg-plan', (event, request) => {
  requireShellSender(event)
  // P3-01: план QA принимает только явный режим one-tg с pinId. Прежний код
  // передавал запрос как есть, и любой другой набор полей молча шёл обычной
  // веткой QA-плана.
  const parsed = mcpExportRequest(request)
  if (!parsed.ok || !parsed.request || parsed.request.mode !== 'one-tg') return { ok: false, code: 'EXPORT_REQUEST_INVALID' }
  if (mcpExportState || mcpExportActive) return { ok: false, code: 'QA_SCOPE_BUSY' }
  const checked = qaVisibleTgManifest(parsed.request, '', Date.now(), 'qa-preview')
  if (!checked.ok) return { ok: false, code: checked.code }
  const chats = checked.manifest.chats
  return { ok: true, total: chats.length, counts: Object.fromEntries(['mm', 'max', 'ydx', 'tg'].map(s => [s, chats.filter(c => c.service === s).length])) }
})

function qaSelectExportBatch(manifest, service, indices) {
  if (!['mm', 'ydx', 'max', 'tg'].includes(service) || !/^(0|[1-9]\d*)(,(0|[1-9]\d*))*$/.test(indices || '')) throw new Error('QA_BATCH_INVALID')
  const selected = indices.split(',').map(Number)
  const candidates = manifest.chats.filter(chat => chat && chat.service === service)
  if (new Set(selected).size !== selected.length || selected.some(i => !Number.isSafeInteger(i) || i >= candidates.length)) throw new Error('QA_BATCH_INVALID')
  const chats = selected.map(i => candidates[i])
  return { ...manifest, chats, selectedChats: chats.map(chat => ({ pinId: chat.pinId, service: chat.service })), skipped: [] }
}

// P1-02: краткий план до запуска. Путь и охват renderer не передаёт — main
// берёт их из своего конфига; запрос лишь уточняет режим (ALL/проекты/повтор).
ipcMain.handle('mcp:export-plan', (event, rawRequest) => {
  requireShellSender(event)
  const parsed = mcpExportRequest(rawRequest)
  if (!parsed.ok) return { ok: false, code: parsed.code }
  return mcpExportPlan(parsed.request)
})

// P1-02: сохранение пути и охвата — только через main. Отказ возвращает
// подтверждённые значения (plan), чтобы renderer откатил форму, а не жил с
// расхождением. Формат config.json не меняется: те же ключи и persistConfig.
ipcMain.handle('mcp:export-settings', async (event, patch) => {
  requireShellSender(event)
  if (mcpExportState || mcpExportActive) {
    return mcpExportSettingsRefusal('EXPORT_BUSY', 'Выгрузка уже идёт: параметры не изменены.')
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return mcpExportSettingsRefusal('EXPORT_SETTINGS_INVALID', 'Некорректные параметры выгрузки.')
  }
  const keys = Object.keys(patch)
  if (!keys.length || keys.some(key => !['mcpExportDir', 'mcpExportAll'].includes(key))) {
    return mcpExportSettingsRefusal('EXPORT_SETTINGS_INVALID', 'Некорректные параметры выгрузки.')
  }
  const next = { ...config }
  if ('mcpExportDir' in patch) {
    if (typeof patch.mcpExportDir !== 'string' || patch.mcpExportDir.length > 500 || /[\x00-\x1F]/.test(patch.mcpExportDir)) {
      return mcpExportSettingsRefusal('EXPORT_SETTINGS_INVALID', 'Некорректный путь выгрузки.')
    }
    const dir = patch.mcpExportDir.trim()
    if (dir) {
      const checkedDir = resolveExportDir(dir, { mustExist: false })
      if (!checkedDir.ok) {
        return mcpExportSettingsRefusal(checkedDir.code, 'Эта папка внутри профиля ChatHub, не является каталогом или путь не абсолютный.')
      }
    }
    next.mcpExportDir = dir
  }
  if ('mcpExportAll' in patch) {
    if (typeof patch.mcpExportAll !== 'boolean') {
      return mcpExportSettingsRefusal('EXPORT_SETTINGS_INVALID', 'Некорректный режим охвата.')
    }
    next.mcpExportAll = patch.mcpExportAll
  }
  // Сужение «все → только проекты» не должно молча оставить пустую выгрузку.
  // Расширение и смена каталога проверяются только собственными правилами.
  if (config.mcpExportAll === true && next.mcpExportAll !== true) {
    try {
      const manifest = mcpModules().plan.buildManifest(config.pinned || [], {
        exportDir: next.mcpExportDir,
        now: new Date(),
        schemaVersion: 2,
        scope: 'all_history',
        cutoffMs: Date.now(),
        runId: 'settings',
        depthDays: mcpDepthDays(),
        exportAll: false
      })
      if (!Array.isArray(manifest.chats) || !manifest.chats.length) {
        return mcpExportSettingsRefusal('EXPORT_SCOPE_EMPTY', 'Нельзя сузить охват: в избранном нет чатов с проектом.')
      }
    } catch {
      return mcpExportSettingsRefusal('EXPORT_PLAN_FAILED', 'Не удалось проверить план выгрузки.')
    }
  }
  try {
    validateConfig(next)
    await enqueueConfigChange(current => {
      const merged = { ...current }
      if ('mcpExportDir' in patch) merged.mcpExportDir = next.mcpExportDir
      if ('mcpExportAll' in patch) merged.mcpExportAll = next.mcpExportAll
      return merged
    })
  } catch {
    return mcpExportSettingsRefusal('EXPORT_SETTINGS_WRITE_FAILED', 'Не удалось сохранить настройки; изменения не записаны.')
  }
  return { ok: true, plan: mcpExportPlan(null) }
})

ipcMain.handle('mcp:export', async (event, qaScope) => {
  requireShellSender(event)
  // Второй аргумент IPC — параметры запуска renderer'а. QA-precheck одного
  // Telegram-чата остаётся только у mode='one-tg'; повтор ошибок
  // (mode='pins' + pinIds) — обычная выгрузка по подмножеству плана.
  // Пути и прочие неизвестные поля не принимаются вовсе.
  const parsedRequest = mcpExportRequest(qaScope)
  if (!parsedRequest.ok) return { ok: false, code: parsedRequest.code }
  const exportRequest = parsedRequest.request
  // P3-01: разбор уже отклонил чужой mode; здесь дополнительная страховка для
  // внутренних вызовов — неизвестный режим не должен доходить до ветвления.
  if (exportRequest && exportRequest.mode !== undefined && !MCP_EXPORT_MODES.has(exportRequest.mode)) {
    return { ok: false, code: 'EXPORT_REQUEST_INVALID' }
  }
  const qaRequest = exportRequest && exportRequest.mode === 'one-tg' ? exportRequest : null
  // DEV-профиль без явного CHATHUB_DEV_EXPORT_OK=1 выгрузку не получает;
  // с флагом дальше идёт обычный прод-путь: каталог из конфига, диалог,
  // штатная запись с .prev. Отдельных DEV-каталогов больше нет.
  if (qaDevExportBlocked()) return { ok: false, code: 'QA_DISABLED' }
  // аргументы renderer'а (пути, глубина, список чатов) не читаются вовсе;
  // из запроса берётся только явный chatMessageLimit.
  if (mcpExportState || mcpExportActive) return { ok: false, code: 'EXPORT_BUSY' }
  if (qaRequest) {
    const precheck = qaVisibleTgManifest(qaRequest, '', Date.now(), 'qa-precheck')
    if (!precheck.ok) return { ok: false, code: precheck.code }
  }
  let exportDir = typeof config.mcpExportDir === 'string' ? config.mcpExportDir.trim() : ''
  if (!exportDir) return { ok: false, code: 'EXPORT_DIR_MISSING' }
  // P1-04: та же проверка каталога, что у диалога, плана и «Избранного».
  // После проверок отсутствующий лист создаётся (mkdir recursive), чтобы
  // write.js не падал EXPORT_DIR_MISSING на каталоге, который план принял.
  const checkedExportDir = resolveExportDir(exportDir, { create: true })
  if (!checkedExportDir.ok) return { ok: false, code: checkedExportDir.code }
  exportDir = checkedExportDir.path
  // P1-02: ревизия и лимит подтверждаются main. Renderer присылает ревизию из
  // плана; смена ревизии означает, что параметры изменились после просмотра, —
  // запуск останавливается до повторного подтверждения.
  const confirmedParams = mcpExportConfirmedParams()
  if (exportRequest && typeof exportRequest.revision === 'string' && exportRequest.revision !== confirmedParams.revision) {
    return { ok: false, code: 'EXPORT_PLAN_STALE', plan: mcpExportPlan(exportRequest) }
  }
  // Явный chatMessageLimit принимается только совпадающим с подтверждённым:
  // расхождение — устаревший UI, а не повод тихо выгрузить другим лимитом.
  let chatMessageLimitInfo
  if (exportRequest && Object.prototype.hasOwnProperty.call(exportRequest, 'chatMessageLimit')) {
    const explicitLimit = mcpChatMessageLimit(exportRequest.chatMessageLimit)
    if (explicitLimit.value !== confirmedParams.limit) {
      return { ok: false, code: 'EXPORT_PLAN_STALE', plan: mcpExportPlan(exportRequest) }
    }
    chatMessageLimitInfo = explicitLimit
  } else {
    chatMessageLimitInfo = mcpChatMessageLimit(undefined)
  }
  const chatMessageLimit = chatMessageLimitInfo.value
  let modules
  try { modules = mcpModules() } catch { return { ok: false, code: 'EXPORT_FAILED' } }
  // Повтор только упавших чатов: mode='pins' сужает уже проверенный план.
  // Пустой или мусорный список — безопасный отказ без запуска моста; обычный
  // запуск (mode отсутствует) и ALL идут прежним путём.
  const pinsMode = !!exportRequest && exportRequest.mode === 'pins'
  const pinsWanted = pinsMode ? modules.plan.normalizePinIds(exportRequest.pinIds) : []
  if (pinsMode && !pinsWanted.length) return { ok: false, code: 'PINS_EMPTY' }
  const cutoffMs = Date.now()
  const runId = crypto.randomBytes(16).toString('hex')
  // Глубина и лимит — два независимых бюджета запуска. Обе границы считаются
  // один раз здесь, чтобы MAX/TG-сборщик и мост отсекали по одному окну.
  const depthDays = mcpDepthDays()
  const windowStartMs = cutoffMs - depthDays * 24 * 60 * 60 * 1000
  let manifest = modules.plan.buildManifest(config.pinned || [], { exportDir, now: new Date(cutoffMs), schemaVersion: 2, scope: 'all_history', cutoffMs, runId, depthDays, exportAll: config.mcpExportAll === true })
  if (pinsMode) {
    const selected = modules.plan.selectPins(manifest, pinsWanted)
    if (!selected.ok) return { ok: false, code: selected.code }
    manifest = selected.manifest
  }
  // Temporary, visibly labelled two-chat DEV verification only; removed after the test.
  if (qaRequest) {
    const checked = qaVisibleTgManifest(qaRequest, exportDir, cutoffMs, runId)
    if (!checked.ok) return { ok: false, code: checked.code }
    manifest = checked.manifest
  }
  // Предел сообщений на чат — часть контракта запуска: уходит в мост,
  // в TG/MAX-запросы и остаётся в manifest для prefetched/report-пути.
  manifest.chatMessageLimit = chatMessageLimit
  if (process.env.CHATHUB_QA_EXPLICIT_MM_TEST === '1') {
    if (!qaDevExportAllowed() || config.mcpExportAll !== true) return { ok: false, code: 'QA_BATCH_INVALID' }
    manifest = qaSelectExportBatch(manifest, 'mm', '1,7')
  }
  // User export always uses the visible selection, never QA batch variables.
  if (!manifest.chats.length) return { ok: false, code: 'NO_PROJECTS', skipped: manifest.skipped }
  if (!fs.existsSync(mcpBridgePath())) return { ok: false, code: 'BRIDGE_MISSING' }
  // MAX/TG-префетч идёт в том же shell renderer, который вызвал экспорт.
  // Активность фиксируем до первого executeJavaScript, чтобы IPC-событие нельзя
  // было принять вне запуска и чтобы второй экспорт не пересёкся с первым.
  // Владелец запуска — проверенный event.sender: ему адресуются все события и
  // только его отмена/статус относятся к этому запуску.
  const active = { phase: 'prefetch', service: '', chats: manifest.chats, runId, cutoffMs, depthDays, windowStartMs, scope: 'all_history', chatMessageLimit, startedAt: Date.now(), reattached: false }
  mcpExportActive = active
  mcpExportOwner = event.sender
  exportAudioStates = muteAllGuestsForExport()
  mcpPrefetchRetryRecords.clear()
  // Итог запуска нужен и после return: по нему закрывается ожидающее окно.
  let outcome = { ok: false, code: 'EXPORT_FAILED' }
  sendMcpProgress({ event: 'export_started', runId, cutoffMs })
  const selectedChats = manifest.chats.slice()
  const plannerSkipped = Array.isArray(manifest.skipped) ? manifest.skipped.slice() : []
  const aggregate = { files: [], chats: [], errors: [], notes: [], fileOutcomes: [], warnings: [] }
  // Недопустимый лимит не приводится молча: отчёт получает безопасный код.
  if (chatMessageLimitInfo.warning) aggregate.warnings.push(chatMessageLimitInfo.warning)
  const batchError = (chat, code) => {
    aggregate.chats.push({ pinId: chat.pinId, title: chat.title || '', service: chat.service, status: 'error', code, count: 0, undated: 0, coverage: 'truncated', acquisition: code === 'EXPORT_CANCELLED' ? 'cancelled' : 'error', complete: false })
    aggregate.errors.push({ code, message: 'Чат не обработан' })
  }
  const acceptBatch = (chat, result) => {
    if (result && Array.isArray(result.files)) aggregate.files.push(...result.files)
    if (result && Array.isArray(result.fileOutcomes)) aggregate.fileOutcomes.push(...result.fileOutcomes)
    if (result && Array.isArray(result.warnings)) aggregate.warnings.push(...result.warnings)
    if (result && Array.isArray(result.notes)) aggregate.notes.push(...result.notes)
    if (result && Array.isArray(result.errors)) aggregate.errors.push(...result.errors)
    const entries = result && Array.isArray(result.chats) ? result.chats : []
    if (entries.length === 1 && String(entries[0].pinId) === String(chat.pinId) && entries[0].service === chat.service) aggregate.chats.push(entries[0])
    else batchError(chat, result && ['EXPORT_TIMEOUT', 'EXPORT_CANCELLED', 'EXPORT_FAILED', 'EXPORT_OUTPUT_LIMIT'].includes(result.code) ? result.code : 'EXPORT_BATCH_FAILED')
  }
  try {
    // Основа manifest на одну запись: копируем общие поля один раз, дальше
    // меняются только chats/selectedChats/batchStart. Сам чат передаётся
    // ссылкой — второй копии объекта (с prefetched-сообщениями) нет.
    const batchManifestBase = { ...manifest, skipped: [], maxNotes: [] }
    for (let batchIndex = 0; batchIndex < selectedChats.length; batchIndex++) {
      const selected = selectedChats[batchIndex]
      if (active.cancelled) { batchError(selected, 'EXPORT_CANCELLED'); continue }
      manifest = modules.plan.singleChatManifest(batchManifestBase, selected, batchIndex + 1)
      active.phase = 'prefetch'
      active.service = ''
      try {
    // MAX собирается в том же окне, где пользователь залогинен. Сбой сбора не
    // отменяет выгрузку: MAX-чаты получают error, MM идёт своим коннектором.
    const maxChats = manifest.chats.filter(chat => chat && chat.service === 'max')
    if (maxChats.length) {
      active.service = 'max'
      const control = maxPrefetchControl(active)
      const checkpoint = new Map()
      Object.assign(control, { schemaVersion: 2, scope: 'all_history', cutoffMs, runId, depthDays, windowStartMs, chatMessageLimit, exportRequest: { schemaVersion: 2, scope: 'all_history', cutoffMs, runId, depthDays, windowStartMs, chatMessageLimit } })
      // Дедлайн прогона для host-повтора: остаток бюджета проверяется перед
      // вторым вызовом сборщика.
      const maxRetryDeadlineMs = Date.now() + MAX_PREFETCH_TOTAL_MS
      const maxPublicEntry = entry => {
        const source = entry && typeof entry === 'object' ? entry : maxPrefetchedFailure()
        const safeReasons = ['MAX_SOURCE_COMPLETENESS_UNPROVEN', 'MAX_OVERLAP_UNPROVEN', 'MAX_OVERLAP_AMBIGUOUS', 'MAX_UNSUPPORTED_FIELDS', 'MAX_TIMESTAMP_UNCERTAIN', 'MAX_IDENTITY_CHANGED', 'MAX_WINDOW_UNAVAILABLE', 'MAX_RESOURCE_LIMIT', 'MAX_METRICS_UNAVAILABLE', 'MAX_SCROLL_STALLED', 'MAX_SCROLL_CYCLE', 'MAX_CHAT_TIMEOUT', 'MAX_WINDOW_UNSTABLE', 'MAX_FEED_NOT_READY', 'MAX_LIVE_VIEW_MERGED', 'MAX_LIVE_VIEW_FALLBACK', 'MAX_HOST_TIMEOUT', 'MAX_HOST_FAILED', 'MAX_CANCELLED', 'MAX_CUTOFF_REQUIRED', 'MAX_JOURNAL_NOT_PERSISTED', 'MAX_AFTER_CUTOFF_EXCLUDED', 'MAX_REQUEST_INVALID', 'MAX_VIEW_MISSING', 'MAX_SESSION_LOST', 'MAX_PREVIOUS_GUEST_PENDING', 'MAX_RUN_MISMATCH', 'MAX_WIRE_INVALID', 'MAX_WIRE_SEQUENCE', 'MAX_COLLECT_FAILED', 'CHAT_NOT_FOUND', 'MULTIPLE_CHATS', 'SWITCH_TIMEOUT', 'HISTORY_ROOT_MISSING', 'HISTORY_EMPTY', 'MALFORMED_DOM']
        const reasons = [...new Set((Array.isArray(source.reasons) ? source.reasons : []).filter(value => safeReasons.includes(value)).concat('MAX_JOURNAL_NOT_PERSISTED'))]
        const safeCode = typeof source.code === 'string' && safeReasons.includes(source.code) ? source.code : (source.status === 'error' ? 'MAX_COLLECT_FAILED' : null)
        return { messages: Array.isArray(source.messages) ? source.messages.slice() : [], status: ['ok', 'error', 'skipped'].includes(source.status) ? source.status : 'error',
          acquisition: ['unknown', 'partial', 'error', 'cancelled', 'limited', 'complete'].includes(source.acquisition) ? source.acquisition : 'unknown',
          ...(source.acquisition === 'limited' ? { limited: true, messageLimit: chatMessageLimit } : {}),
          coverage: ['full', 'truncated', 'window', 'empty'].includes(source.coverage) ? source.coverage : 'truncated',
          truncated: source.coverage === 'full' ? false
            : (source.coverage === 'window' || source.coverage === 'empty' ? source.truncated === true : true),
          scope: 'all_history', cutoffMs, runId, code: safeCode, reasons,
          ...(source.emptyWindowConfirmed === true ? { emptyWindowConfirmed: true } : {}),
          ...(source.diag && typeof source.diag === 'object' && !Array.isArray(source.diag) ? { diag: source.diag } : {}),
          ...(source.detail && typeof source.detail === 'object' && !Array.isArray(source.detail) ? { detail: {
            ...(typeof source.detail.expected === 'string' ? { expected: source.detail.expected.slice(0, 200) } : {}),
            ...(typeof source.detail.actual === 'string' ? { actual: source.detail.actual.slice(0, 200) } : {}),
            ...(typeof source.detail.phase === 'string' ? { phase: source.detail.phase.slice(0, 80) } : {})
          } } : {}),
          eof: { proven: false, method: 'unverified_dom', contractVersion: null }, snapshot: { proven: false, method: 'unverified_dom' } }
      }
      control.capture = (chat, entry) => {
        if (mcpExportActive !== active || active.cancelled || control.cancelled || active.service !== 'max') return
        checkpoint.set(chat.pinId, maxPublicEntry(entry))
      }
      const run = await mcpPrefetchRun(collectMaxPrefetched(event.sender, maxChats, control, maxPrefetchProgress(active, selectedChats.filter(chat => chat.service === 'max'))), MAX_PREFETCH_TOTAL_MS, () => { control.cancelled = true; if (typeof control.cancel === 'function') control.cancel() })
      if (run.status !== 'ok' && checkpoint.has(control.currentPin)) {
        const saved = checkpoint.get(control.currentPin)
        const code = run.status === 'cancelled' ? 'MAX_CANCELLED' : (run.status === 'timeout' ? 'MAX_HOST_TIMEOUT' : 'MAX_HOST_FAILED')
        checkpoint.set(control.currentPin, { ...saved, messages: saved.messages.slice(), acquisition: run.status === 'cancelled' ? 'cancelled' : 'partial', code, reasons: [...new Set(saved.reasons.concat(code))] })
      }
      const collected = run.status === 'ok' && run.value
        ? run.value
        : { prefetched: checkpoint, notes: [run.status === 'cancelled' ? 'MAX: EXPORT_CANCELLED' : (run.status === 'timeout' ? 'MAX: MAX_HOST_TIMEOUT' : 'MAX: MAX_HOST_FAILED')] }
      // Записи checkpoint уже прошли maxPublicEntry (санитизация и копия
      // сообщений) — второй копии того же массива здесь не делаем. Не
      // попавшие в checkpoint (отмена) санитизируются как раньше.
      for (const chat of maxChats) {
        chat.prefetched = checkpoint.get(chat.pinId)
          || maxPublicEntry(collected.prefetched.get(chat.pinId) || maxPrefetchedFailure())
      }
      // Один host-повтор для MAX: новый сбор того же пина со свежим control,
      // без checkpoint и прогресса — файл и уведомления остаются однократными.
      for (const chat of maxChats) {
        if (active.cancelled) break
        if (!hostRetryablePrefetchedCode(chat.prefetched)) continue
        const retryControl = hostRetryPrefetchControl(control)
        const collectRetry = async () => {
          const retryRun = await mcpPrefetchRun(
            collectMaxPrefetchedOne(event.sender, [chat], retryControl),
            hostRetryStepBudget(maxRetryDeadlineMs, HOST_RETRY_MAX_STEP_MS),
            () => { retryControl.cancelled = true; if (typeof retryControl.cancel === 'function') retryControl.cancel() }
          )
          if (retryRun.status === 'cancelled' || active.cancelled) return hostRetryCancelledEntry()
          if (retryRun.status !== 'ok' || !retryRun.value) return null
          return maxPublicEntry(retryRun.value.prefetched.get(chat.pinId) || maxPrefetchedFailure())
        }
        const record = await hostRetryPrefetchedOnce(chat.prefetched, collectRetry, { deadlineMs: maxRetryDeadlineMs, cancelled: active.cancelled })
        chat.prefetched = record.entry
        if (record.note || record.attempts > 1) mcpPrefetchRetryRecords.set(String(chat.pinId), record)
        if (record.cancelled) { active.cancelled = true; break }
      }
      if (collected.notes.length) manifest.maxNotes = collected.notes
      for (const chat of maxChats) {
        const detail = chat.prefetched && chat.prefetched.detail
        if (chat.prefetched && chat.prefetched.status === 'error' && detail && detail.phase) {
          const title = String(chat.title || '').replace(/[\x00-\x1F\x7F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || String(chat.pinId)
          manifest.maxNotes = (manifest.maxNotes || []).concat('MAX: пин «' + title + '»: ' + String(chat.prefetched.code || 'MAX_ERROR') + ' (phase ' + String(detail.phase).slice(0, 40) + ')')
        }
      }
    }
    // Telegram собирается так же — из вкладки, где пользователь уже вошёл.
    const tgChats = manifest.chats.filter(chat => chat && chat.service === 'tg')
    if (tgChats.length && !active.cancelled) {
      active.service = 'tg'
      const control = tgPrefetchControl(active)
      const checkpoint = new Map()
      Object.assign(control, { schemaVersion: 2, scope: 'all_history', cutoffMs, runId, depthDays, windowStartMs, chatMessageLimit, exportRequest: { schemaVersion: 2, scope: 'all_history', cutoffMs, runId, depthDays, windowStartMs, chatMessageLimit } })
      // Дедлайн прогона TG для host-повтора: < 5 с остатка — без второго вызова.
      const tgRetryDeadlineMs = Date.now() + TG_PREFETCH_TOTAL_MS
      control.capture = (chat, entry) => {
        if (mcpExportActive !== active || active.cancelled || control.cancelled || active.service !== 'tg') return
        checkpoint.set(chat.pinId, { ...entry, messages: Array.isArray(entry.messages) ? entry.messages.slice() : [] })
      }
      const progress = tgPrefetchProgress(active, selectedChats.filter(chat => chat.service === 'tg'))
      const run = await mcpPrefetchRun(
        collectTelegramPrefetched(event.sender, tgChats, control, progress),
        TG_PREFETCH_TOTAL_MS,
        () => {
          control.cancelled = true
          if (typeof control.cancel === 'function') control.cancel()
        }
      )
      if (run.status !== 'ok' && checkpoint.has(control.currentPin)) {
        const saved = checkpoint.get(control.currentPin)
        const code = run.status === 'cancelled' ? 'TG_CANCELLED' : (run.status === 'timeout' ? 'TG_HOST_TIMEOUT' : 'TG_HOST_FAILED')
        checkpoint.set(control.currentPin, { ...saved, messages: saved.messages.slice(), acquisition: run.status === 'cancelled' ? 'cancelled' : 'partial', code, reasons: [code], coverage: 'truncated', truncated: true })
      }
      const collected = run.status === 'ok' && run.value
        ? run.value
        : { prefetched: checkpoint, notes: [run.status === 'cancelled' ? 'TG: TG_CANCELLED' : (run.status === 'timeout' ? 'TG: TG_HOST_TIMEOUT' : 'TG: TG_HOST_FAILED')] }
      for (const chat of tgChats) {
        chat.prefetched = collected.prefetched.get(chat.pinId)
          || { messages: [], coverage: 'window', status: 'error', code: 'TG_COLLECT_FAILED' }
      }
      // Один host-повтор для TG: тот же пин перечитывается заново, свежим
      // control'ом, без capture и прогресса.
      for (const chat of tgChats) {
        if (active.cancelled) break
        if (!hostRetryablePrefetchedCode(chat.prefetched)) continue
        const retryControl = hostRetryPrefetchControl(control)
        const collectRetry = async () => {
          const retryRun = await mcpPrefetchRun(
            collectTelegramPrefetchedOne(event.sender, chat, retryControl),
            hostRetryStepBudget(tgRetryDeadlineMs, TG_COLLECT_TIMEOUT_MS + mcpTgPeerReadyMs() + TG_COPY_READY_MAX_MS + 5000),
            () => { retryControl.cancelled = true; if (typeof retryControl.cancel === 'function') retryControl.cancel() }
          )
          if (retryRun.status === 'cancelled' || active.cancelled) return hostRetryCancelledEntry()
          if (retryRun.status !== 'ok' || !retryRun.value) return null
          return retryRun.value.prefetched.get(chat.pinId) || null
        }
        const record = await hostRetryPrefetchedOnce(chat.prefetched, collectRetry, { deadlineMs: tgRetryDeadlineMs, cancelled: active.cancelled })
        chat.prefetched = record.entry
        if (record.note || record.attempts > 1) mcpPrefetchRetryRecords.set(String(chat.pinId), record)
        if (record.cancelled) { active.cancelled = true; break }
      }
      if (collected.notes.length) manifest.maxNotes = (manifest.maxNotes || []).concat(collected.notes)
      for (const chat of tgChats) {
        const detail = chat.prefetched && chat.prefetched.detail
        if (chat.prefetched && chat.prefetched.status === 'error' && detail && detail.phase) {
          const title = String(chat.title || '').replace(/[\x00-\x1F\x7F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || String(chat.pinId)
          manifest.maxNotes = (manifest.maxNotes || []).concat('TG: пин «' + title + '»: ' + String(chat.prefetched.code || 'TG_ERROR') + ' (phase ' + String(detail.phase).slice(0, 40) + ')')
        }
      }
    }
    active.phase = 'bridge'
    active.service = ''
    // Токен Яндекса нужен только при наличии ydx-чатов. Ошибка чтения не
    // блокирует выгрузку: MM/MAX идут как обычно, ydx-чаты получат TOKEN_MISSING.
    let ydxToken = ''
    if (!active.cancelled && manifest.chats.some(chat => chat && chat.service === 'ydx')) {
      ydxToken = await resolveConnectorToken('ydx')
    }
    // Mattermost: токен нужен, только если пользователь ввёл его в настройках
    // (или он лежит в secrets.json); иначе коннектор идёт со своим хранилищем.
    // Читаем синхронно: между проверкой отмены и spawn не должно быть лишних
    // ожиданий, иначе запуск «сдвигается» на микрозадачу.
    let mmToken = ''
    if (!active.cancelled && manifest.chats.some(chat => chat && chat.service === 'mm')) {
      mmToken = storedConnectorToken('mm')
    }
    if (mcpExportActive !== active) return { ok: false, code: 'EXPORT_CANCELLED', runId }
    if (active.cancelled) {
      // Do not start another source after cancellation. Publish only already
      // accepted prefixes; all remaining chats carry an explicit cancellation.
      ydxToken = ''
      for (const chat of manifest.chats) {
        if (!chat.prefetched || !Array.isArray(chat.prefetched.messages) || !chat.prefetched.messages.length) {
          chat.prefetched = { messages: [], status: 'error', acquisition: 'cancelled', coverage: 'truncated', code: 'EXPORT_CANCELLED', reasons: ['SOURCE_CANCELLED'], scope: 'all_history', cutoffMs, runId }
        }
      }
    }
    let registryPath = ''
    try { registryPath = modules.registry.defaultRegistryPath() } catch { registryPath = '' }
    try {
      const result = await runMcpBridge(manifest, exportDir, registryPath, ydxToken, chatMessageLimit, mmToken)
      acceptBatch(selected, applyHostRetryRecords(result, mcpPrefetchRetryRecords))
    } catch {
      batchError(selected, active.cancelled ? 'EXPORT_CANCELLED' : 'EXPORT_FAILED')
    }
      } catch {
        batchError(selected, active.cancelled ? 'EXPORT_CANCELLED' : 'EXPORT_FAILED')
      } finally {
        delete selected.prefetched
      }
    }
    for (const skipped of plannerSkipped) aggregate.chats.push({ ...skipped, status: 'skipped', count: 0, undated: 0 })
    const { buildReport } = require('./mcp-export/bridge/report')
    const report = buildReport({ exportedAt: manifest.exportedAt, files: aggregate.files, chats: aggregate.chats, errors: aggregate.errors, notes: [...new Set(aggregate.notes)] })
    const complete = !active.cancelled && report.chats.length > 0 && report.errors.length === 0 && report.chats.every(chat => chat.status === 'ok' && chat.complete === true) && report.files.length > 0 && aggregate.fileOutcomes.length === report.files.length && aggregate.fileOutcomes.every(file => file.readback === 'verified')
    Object.assign(report, { schemaVersion: 2, scope: 'all_history', runId, cutoffMs, depthDays, fileOutcomes: aggregate.fileOutcomes, complete, truncated: !complete })
    if (aggregate.warnings.length) report.warnings = aggregate.warnings
    if (active.cancelled) Object.assign(report, { ok: false, code: 'EXPORT_CANCELLED', cancelled: true })
    outcome = { ok: report.ok === true, code: typeof report.code === 'string' ? report.code : '' }
    return report
  } finally {
    restoreGuestsAudio()
    // Окно, восстановившее статус после перезагрузки, не получит ответ IPC:
    // ему уходит явное завершение, чтобы «Выгрузка идёт…» не осталось навсегда.
    if (active.reattached === true) sendMcpProgress({ event: 'export_finished', runId, ok: outcome.ok, code: outcome.code })
    if (mcpExportActive === active) mcpExportActive = null
    if (mcpOwnerMatchesSender(event.sender)) mcpExportOwner = null
    // Закрытие окна ждёт именно фактического завершения, а не отправки отмены.
    notifyMcpExportIdle()
  }
})

// Отмена активного запуска. Возвращает true, только если запрос принят и
// отмена действительно запрошена: false означает «отменять нечего/уже поздно»,
// и UI обязан показать это честно, а не «Отмена запрошена».
function requestMcpExportCancel(active) {
  const target = active || mcpExportActive
  if (!target) return false
  target.cancelled = true
  // Фаза сбора MAX/TG идёт до запуска моста: ребёнка ещё нет, но отмена должна
  // срабатывать и здесь, иначе «Выгрузка идёт…» нельзя остановить.
  if (mcpPrefetchCancel) {
    try { mcpPrefetchCancel() } catch {}
    return true
  }
  const state = mcpExportState
  if (!state) return true
  if (state.cancelled || state.finished) return false
  if (!killMcpTree(state.child)) return false
  state.cancelled = true
  return true
}

ipcMain.handle('mcp:export-status', event => {
  requireShellSender(event)
  const active = mcpExportActive
  if (!active) return { ok: true, active: false }
  const owner = mcpOwnerIsSender(event)
  // Владелец спрашивает статус только после перезагрузки документа: иначе
  // рендерер не теряет состояние запуска. По этому признаку ему отправится
  // export_finished, когда запуск закончится.
  if (owner) active.reattached = true
  const status = {
    ok: true, active: true, owner,
    phase: typeof active.phase === 'string' ? active.phase : '',
    service: typeof active.service === 'string' ? active.service : '',
    startedAt: Number.isFinite(active.startedAt) ? active.startedAt : 0,
    chats: Array.isArray(active.chats) ? active.chats.length : 0
  }
  // runId — capability: второму окну он не выдаётся, поэтому отменить или
  // подписаться на чужой запуск нельзя.
  if (owner) status.runId = active.runId
  return status
})

ipcMain.handle('mcp:cancel', (event, runId) => {
  requireShellSender(event)
  const active = mcpExportActive
  if (!active) return false
  // Явный runId сверяется с активным: отменить «какой-нибудь» запуск нельзя.
  if (runId !== undefined && (typeof runId !== 'string' || runId !== active.runId)) return false
  // Отмена принадлежит владельцу запуска, как и прогресс.
  if (!mcpOwnerIsSender(event)) return false
  return requestMcpExportCancel(active)
})

// Коды записи файла избранного: ошибки writeFileAtomic и единой проверки
// каталога несут префикс кода, остальное — общий EXPORT_FAILED.
const FAVORITES_EXPORT_CODES = [
  'EXPORT_DIR_MISSING', 'EXPORT_DIR_NOT_DIR', 'EXPORT_DIR_NOT_WRITABLE', 'EXPORT_DIR_FORBIDDEN',
  'EXPORT_DIR_NOT_CANONICAL', 'EXPORT_DIR_UNVERIFIED', 'EXPORT_NAME_INVALID',
  'EXPORT_TARGET_NOT_FILE', 'EXPORT_TARGET_FOREIGN', 'EXPORT_PREV_FOREIGN', 'EXPORT_NAME_CONFLICT'
]
function favoritesExportErrorCode(error) {
  let message = ''
  try { message = error && typeof error.message === 'string' ? error.message : '' } catch {}
  for (const code of FAVORITES_EXPORT_CODES) {
    if (message.startsWith(code)) return code
  }
  return 'EXPORT_FAILED'
}

function favoritesReadback(target, content) {
  try {
    const expected = crypto.createHash('sha256').update(content, 'utf8').digest('hex')
    const actual = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex')
    return expected === actual ? { readback: 'verified', sha256: actual } : { readback: 'failed' }
  } catch { return { readback: 'failed' } }
}

// «Избранное» → Markdown: выгружается только локальный список (config.pinned),
// аргументы renderer'а не читаются, мессенджеры не опрашиваются. Папка — из
// настроек MCP-выгрузки; если не задана, путь выбирается диалогом сохранения.
ipcMain.handle('favorites:export', async event => {
  requireShellSender(event)
  if (qaDevExportBlocked()) return { ok: false, code: 'QA_DISABLED' }
  let favoritesCore, writeCore
  try {
    favoritesCore = require('./mcp-export/core/favorites')
    writeCore = require('./mcp-export/core/write')
  } catch {
    return { ok: false, code: 'EXPORT_FAILED' }
  }
  const pins = Array.isArray(config.pinned) ? config.pinned : []
  const now = new Date()
  const content = favoritesCore.renderFavoritesMarkdown(pins, { exportedAt: now.toISOString() })
  const defaultName = favoritesCore.fileName(now)
  const exportDir = typeof config.mcpExportDir === 'string' ? config.mcpExportDir.trim() : ''

  let directory = ''
  let name = defaultName
  if (exportDir) {
    // Та же проверка, что у диалога выбора и выгрузки чатов: без диалога в
    // невалидный, относительный или подменённый каталог не пишем вовсе.
    const checked = resolveExportDir(exportDir)
    if (!checked.ok) return { ok: false, code: checked.code }
    directory = checked.path
  } else {
    const options = {
      title: 'Выгрузить избранное в Markdown',
      defaultPath: defaultName,
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    }
    let picked
    try {
      const win = mcpShellWindow()
      picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    } catch {
      return { ok: false, code: 'EXPORT_FAILED' }
    }
    // Отмена диалога — не ошибка записи: renderer показывает «отменено».
    if (!picked || picked.canceled || typeof picked.filePath !== 'string' || !picked.filePath) {
      return { ok: false, code: 'CANCELLED' }
    }
    // Подтверждённый диалогом путь проходит ту же проверку: профиль, ссылка
    // или недоступный каталог — отказ до записи, имя файла берём из диалога.
    const checked = resolveExportDir(path.dirname(picked.filePath))
    if (!checked.ok) return { ok: false, code: checked.code }
    directory = checked.path
    name = path.basename(picked.filePath)
  }
  try {
    // Чужой одноимённый Markdown (и его .prev) не перезаписываем: выгрузка
    // уходит рядом свободным суффиксом, а проверка чтением подтверждает файл.
    const written = writeCore.writeFileAtomic(directory, name, content, {
      isOwn: favoritesCore.isFavoritesMarkdown,
      onConflict: 'suffix'
    })
    const conflict = path.basename(written) !== name
    return {
      ok: true,
      path: written,
      count: pins.length,
      ...(conflict ? { conflict: true, requested: path.join(directory, name) } : {}),
      ...favoritesReadback(written, content)
    }
  } catch (error) {
    const detail = writeCore.describeWriteError(error)
    if (detail && detail.code === 'EXPORT_RECOVERY_CLEANUP_FAILED' && detail.committed === true && typeof detail.path === 'string' && typeof detail.recoveryPath === 'string') {
      return { ok: true, path: detail.path, count: pins.length, ...favoritesReadback(detail.path, content), warning: { code: detail.code, recoveryPath: detail.recoveryPath, cleanupCode: detail.cleanupCode } }
    }
    if (detail) {
      return { ok: false, code: detail.code, detail: detail.message }
    }
    return { ok: false, code: favoritesExportErrorCode(error) }
  }
})

const shellContents = new WeakSet()
const shellDocumentUrl = pathToFileURL(path.join(__dirname, 'index.html')).href
function isShellDocumentUrl(raw) {
  try { return new URL(raw).href === shellDocumentUrl } catch { return false }
}
// Раздел сервиса определяется ровно одним partition. Дубликат partition —
// неоднозначная привязка: такому разделу guest не подключается вовсе, иначе
// один и тот же guest мог бы «оказаться» в чужом сервисе.
function configuredServicesForPartition(partition) {
  if (typeof partition !== 'string' || !partition) return []
  return (config.services || []).filter(svc => svc && svc.partition === partition)
}
function configuredServiceForPartition(partition) {
  const matches = configuredServicesForPartition(partition)
  return matches.length === 1 ? matches[0] : null
}

// Сервисы, которым принадлежит HTTPS-origin. Для обработки данных origin
// обязан давать РОВНО один настроенный сервис: общий origin двух разделов —
// тоже неоднозначность и обрабатываться не должен.
function configuredServicesForUrl(raw) {
  try {
    const target = new URL(raw)
    if (target.protocol !== 'https:') return []
    return (config.services || []).filter(svc => {
      try {
        const base = new URL(svc.url)
        return base.protocol === 'https:' && base.origin === target.origin
      } catch { return false }
    })
  } catch { return [] }
}
function configuredServiceForUrl(raw) {
  const matches = configuredServicesForUrl(raw)
  return matches.length === 1 ? matches[0] : null
}

function isConfiguredGuestAttachment(params) {
  const src = String(params?.src || 'about:blank')
  const partition = String(params?.partition || '')
  const service = configuredServiceForPartition(partition)
  if (!service) return false
  if (src === 'about:blank') return true
  try {
    const target = new URL(src), base = new URL(service.url)
    return target.protocol === 'https:' && base.protocol === 'https:' && target.origin === base.origin
  } catch { return false }
}

function createWindow() {
  // webk (Telegram) прячет список диалогов при viewport < ~1320px, поэтому
  // окно должно открываться большим: запоминаем размеры и «развёрнутость»
  const saved = config.windowState || null
  const win = new BrowserWindow({
    width: saved && saved.width ? saved.width : 1600,
    height: saved && saved.height ? saved.height : 1000,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#1e1f22',
    title: 'ChatHub — все чаты в одном окне',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // P3-01: оболочка тоже в песочнице. preload использует только
      // contextBridge и ipcRenderer, Node в рендерере оболочки не нужен;
      // гостям sandbox задаётся отдельно в will-attach-webview.
      sandbox: true,
      webviewTag: true
    }
  })
  if (qaDevExportAllowed()) {
    const devTitle = process.env.CHATHUB_QA_EXPLICIT_MM_TEST === '1' ? 'ChatHub DEV — тестирование · ТОЛЬКО 2 MM' : 'ChatHub DEV — тестирование'
    win.setTitle(devTitle)
    win.on('page-title-updated', event => { event.preventDefault(); win.setTitle(devTitle) })
  }
  shellContents.add(win.webContents)
  // A-04: падение renderer не обязано сопровождаться closed. Сразу отменяем
  // экспорт и освобождаем владельца, иначе новый запуск заблокирован.
  try {
    win.webContents.on('render-process-gone', (_event, details) => {
      handleShellRenderProcessGone(win.webContents, details)
    })
  } catch (e) {}
  // Windows taskbar overlays belong to a window, not app.setBadgeCount().
  // Clear a stale overlay left from an earlier notification at each launch.
  if (process.platform === 'win32' && typeof win.setOverlayIcon === 'function') {
    try { win.setOverlayIcon(null, '') } catch (e) {}
  }
  try {
    if (saved && saved.x !== undefined && saved.y !== undefined) win.setBounds({ x: saved.x, y: saved.y, width: saved.width, height: saved.height })
    if (saved && saved.maximized) win.maximize()
  } catch (e) {}
  let saveTid = null
  const saveState = () => {
    clearTimeout(saveTid)
    saveTid = setTimeout(() => {
      try {
        const b = win.isMaximized() ? win.getNormalBounds() : win.getBounds()
        // next собирается в очереди: не затираем параллельную запись настроек.
        enqueueConfigChange(current => ({ ...current, windowState: { ...current.windowState, x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() } }))
          .catch(() => {})
      } catch (e) {}
    }, 400)
  }
  win.on('resize', saveState)
  win.on('move', saveState)
  win.on('maximize', saveState)
  win.on('unmaximize', saveState)
  win.on('close', saveState)
  // P2-04: если окно закрывается во время СВОЕЙ выгрузки, она сначала
  // отменяется, и окно ждёт фактического завершения (или таймаута). Иначе
  // мост продолжает писать файлы без UI, а отчёт теряется вместе с окном.
  win.on('close', event => {
    if (!mcpExportActive) return
    if (!mcpOwnerMatchesSender(win.webContents)) return
    if (win.__chathubCloseCommitted === true) return
    try { if (event && typeof event.preventDefault === 'function') event.preventDefault() } catch {}
    if (win.__chathubClosePending === true) return
    win.__chathubClosePending = true
    const active = mcpExportActive
    requestMcpExportCancel(active)
    mcpExportWaitIdle(active, MCP_CLOSE_CANCEL_TIMEOUT_MS).then(() => {
      win.__chathubCloseCommitted = true
      try { win.close() } catch {}
    })
  })
  // Окно могло быть уничтожено без штатного close (сбой рендерера): запуск
  // без получателя событий прекращается, чтобы не плодить отчёты без UI.
  win.on('closed', () => {
    if (!mcpExportActive) return
    if (!mcpOwnerMatchesSender(win.webContents)) return
    requestMcpExportCancel(mcpExportActive)
  })
  ignoreRejection(win.loadFile('index.html'))
  // Локальный API поднимаем после загрузки оболочки: к этому моменту preload
  // уже подписан на send-запросы, а config/pinned доступны renderer'у.
  try {
    const contents = win.webContents
    if (contents && typeof contents.once === 'function') {
      contents.once('did-finish-load', () => { ensureSendApiStarted().catch(() => {}) })
    }
  } catch (e) {}
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) ignoreRejection(shell.openExternal(url))
    return { action: 'deny' }
  })
}

// window.open внутри webview мессенджеров НЕ должен открывать отдельные окна
// Electron (Яндекс Телемост так открывает чаты и звонки — получалось второе окно).
// Политика: ссылки наших сервисов — в том же webview; логин-страницы OAuth —
// всплывающим окном (флоу требует дочернее окно); прочее — системный браузер.
// Only the actual messenger origins stay in their webview. Links from chat
// messages to Jira/LIFE/Bitbucket and other external sites use the external
// browser instead of reusing the messenger's Electron guest.
const MESSENGER_HOSTS = ['web.telegram.org', 'web.max.ru', 'telemost.yandex.ru']
const CONFIGURED_HOSTS = (config.services || []).map(svc => {
  try { return new URL(svc.url).hostname } catch { return '' }
}).filter(Boolean)
const SERVICE_HOSTS = [...new Set([...CONFIGURED_HOSTS, ...MESSENGER_HOSTS])]
const AUTH_HOSTS = ['passport.yandex.ru', 'passport.yandex.com', 'accounts.google.com', 'login.microsoftonline.com', 'oauth.telegram.org', 'connect.login.ru', 'login.max.ru']
// «Разрешено показывать» и «разрешено обрабатывать как сервис» — разные
// проверки. Показ/навигация допускают любой настроенный origin и страницы
// входа; обработка данных — только HTTPS-origin ТОГО сервиса, которому
// принадлежит guest (привязка по уникальной сессии/partition).
function isConfiguredServiceUrl(raw) {
  return configuredServicesForUrl(raw).length > 0
}
function isAuthUrl(raw) {
  try {
    const target = new URL(raw)
    return target.protocol === 'https:' && AUTH_HOSTS.includes(target.hostname)
  } catch { return false }
}
function isAllowedGuestUrl(raw) {
  return isConfiguredServiceUrl(raw) || isAuthUrl(raw)
}
function guestServiceIdOf(contents) {
  const bound = guestServiceIds.get(contents)
  if (bound) return bound
  return serviceIdForGuestSession(contents) || ''
}
function isServiceProcessingUrl(contents, raw) {
  const service = configuredServiceForUrl(raw)
  if (!service) return false
  return service.id === guestServiceIdOf(contents)
}

// Привязка guest↔сервис для диагностики памяти. will-attach-webview
// валидирует shell-хост и настроенный partition, но ничего не запоминает:
// на did-attach-webview guest связывается с сервисом ТОЛЬКО через точное
// совпадение его сессии с session.fromPartition(service.partition)
// настроенного сервиса. Ровно одно совпадение — привязка; отсутствие,
// неоднозначность или несовпадение сессии — guest остаётся без привязки.
// URL, порядок вложений, время, заголовок guest, идентичность от рендерера,
// PID и «заявления» сервисов никогда не используются — брошенное вложение
// не может отравить следующего guest.
const guestServiceIds = new WeakMap()       // guest webContents -> id настроенного сервиса
// guest webContents -> { role, instance } из регистрации рендерера. Роль
// описывает назначение экземпляра (сборщик / избранное / копия выгрузки),
// а instance — конкретную вьюху, чтобы устаревший снимок не попал в новую.
const guestInstances = new WeakMap()
// guest webContents -> webContents окна-оболочки, в который он вложен.
// Нужен для передачи ссылки в чужой раздел, если hostWebContents недоступен.
const guestHostContents = new WeakMap()
function serviceIdForGuestSession(guest) {
  let ses = null
  try { ses = guest && typeof guest === 'object' ? guest.session : null } catch { return null }
  if (!ses) return null
  let matched = null
  for (const service of config.services || []) {
    if (typeof service.partition !== 'string' || !service.partition) continue
    let candidate = null
    try { candidate = session.fromPartition(service.partition) } catch { continue }
    if (candidate !== ses) continue
    if (matched !== null) return null // неоднозначно: сессия делится несколькими сервисами
    matched = service.id
  }
  return matched
}
const guestAuthOrigins = new WeakMap()
const guestPendingServiceOrigins = new WeakMap()
function rememberConfiguredServiceNavigation(contents, raw) {
  try {
    const target = new URL(raw)
    // Запоминаем переход только по СВОЕМУ сервису guest, а не по любому
    // настроенному origin: иначе чужой раздел открыл бы окно входа.
    if (!isServiceProcessingUrl(contents, target.toString())) return false
    guestPendingServiceOrigins.set(contents, { origin: target.origin, expiresAt: Date.now() + 60 * 1000 })
    return true
  } catch { return false }
}
function hasPendingConfiguredServiceNavigation(contents) {
  const state = guestPendingServiceOrigins.get(contents)
  if (!state || state.expiresAt < Date.now()) {
    guestPendingServiceOrigins.delete(contents)
    return false
  }
  return true
}
function temporaryAuthState(contents, create = false) {
  let state = guestAuthOrigins.get(contents)
  if (state && state.expiresAt < Date.now()) {
    guestAuthOrigins.delete(contents)
    state = null
  }
  if (!state && create) {
    state = { expiresAt: 0, origins: new Set() }
    guestAuthOrigins.set(contents, state)
  }
  return state
}
function isTemporaryAuthUrl(contents, raw) {
  try {
    const target = new URL(raw)
    const state = temporaryAuthState(contents)
    return target.protocol === 'https:' && !!state?.origins.has(target.origin)
  } catch { return false }
}
function grantRedirectedAuthOrigin(contents, raw) {
  try {
    const target = new URL(raw)
    if (target.protocol !== 'https:') return false
    const current = contents.getURL()
    // A custom identity provider is never admitted automatically and cannot
    // chain arbitrary origins. It must be granted explicitly from the
    // configured messenger page, then stays scoped to this one guest view.
    if (!isServiceProcessingUrl(contents, current) && !hasPendingConfiguredServiceNavigation(contents)) return false
    const state = temporaryAuthState(contents, true)
    if (state.origins.size && !state.origins.has(target.origin)) return false
    state.expiresAt = Date.now() + 10 * 60 * 1000
    state.origins.add(target.origin)
    return true
  } catch { return false }
}
function requestRedirectedAuthOrigin(contents, raw) {
  let target
  try {
    target = new URL(raw)
    if (target.protocol !== 'https:' || (!isServiceProcessingUrl(contents, contents.getURL()) && !hasPendingConfiguredServiceNavigation(contents))) return
  } catch { return }
  Promise.resolve(dialog.showMessageBox({
    type: 'question',
    buttons: ['Открыть для входа', 'Отмена'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: 'Переход для входа',
    detail: 'Мессенджер перенаправляет на ' + target.origin + '. Открыть эту страницу в ChatHub?'
  })).then(result => {
    if (result?.response !== 0 || !grantRedirectedAuthOrigin(contents, target.toString())) return
    try {
      const pending = contents.loadURL(target.toString())
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
    } catch {}
  }).catch(() => {})
}
function isPermittedGuestUrl(contents, raw) {
  return isAllowedGuestUrl(raw) || isTemporaryAuthUrl(contents, raw)
}
// журнал решений по window.open — чтобы понять, откуда берутся лишние окна
// (жалоба: «Яндекс Телемост опять открылся отдельным окном»)
const OPEN_LOG = path.join(app.getPath('userData'), 'window-open.log')
// A-18: локальные журналы не должны расти бесконечно. Один активный файл +
// один предыдущий; размер по умолчанию 256 КиБ. Ротация синхронная, как и
// прежняя запись, чтобы не терять диагностику при завершении процесса.
const LOCAL_LOG_MAX_BYTES = 256 * 1024
const LOCAL_LOG_BACKUPS = 1
function appendLocalLog(file, line, options = {}) {
  try {
    const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : LOCAL_LOG_MAX_BYTES
    const keep = Number.isSafeInteger(options.backups) && options.backups >= 0
      ? Math.min(options.backups, 5)
      : LOCAL_LOG_BACKUPS
    const text = String(line)
    const lineBytes = typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function'
      ? Buffer.byteLength(text, 'utf8')
      : text.length
    // В некоторых тестовых/усечённых fs нет stat/rename: тогда сохраняем
    // прежнюю безопасную запись без ротации, но не роняем основной поток.
    if (typeof fs.statSync === 'function' && typeof fs.renameSync === 'function') {
      let size = 0
      try {
        const stat = fs.statSync(file)
        size = Number(stat && stat.size) || 0
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error
      }
      if (size > 0 && size + lineBytes > maxBytes) {
        if (keep === 0) {
          try { fs.unlinkSync(file) } catch (error) {
            if (!error || error.code !== 'ENOENT') throw error
          }
        } else {
          for (let index = keep; index >= 1; index -= 1) {
            const target = file + '.' + index
            const source = index === 1 ? file : file + '.' + (index - 1)
            try { if (fs.existsSync(target)) fs.unlinkSync(target) } catch (error) {
              if (!error || error.code !== 'ENOENT') throw error
            }
            if (fs.existsSync(source)) fs.renameSync(source, target)
          }
        }
      }
    }
    fs.appendFileSync(file, text, { encoding: 'utf8', mode: 0o600 })
    return true
  } catch {
    return false
  }
}
// Fire-and-forget вызовы Electron (навигация, openExternal, CDP) обязаны иметь
// обработчик отказа: иначе reject становится unhandledRejection в main.
function ignoreRejection(value) {
  try { Promise.resolve(value).catch(() => {}) } catch {}
}

function safeOrigin(raw) {
  try { return new URL(raw).origin } catch { return '' }
}
function logOpen(kind, targetUrl, sourceUrl) {
  if (process.env.CHATHUB_DEV_DATA) return
  try {
    const target = safeOrigin(targetUrl)
    const source = safeOrigin(sourceUrl)
    const line = String(kind || '') + (target ? ' ' + target : '') + (source ? ' <- ' + source : '')
    appendLocalLog(OPEN_LOG, '[' + new Date().toISOString() + '] ' + line + '\n')
  } catch (e) {}
}
// Ссылка на ДРУГОЙ настроенный сервис не открывается в текущем webview:
// она уходит в свой раздел (его partition/сессия), иначе Mattermost-гость
// показывал бы Telegram и наоборот. Канал — только значение origin/URL,
// без сообщений и данных чатов.
function openServiceInOwnTab(contents, raw) {
  const service = configuredServiceForUrl(raw)
  if (!service) return false
  let host = null
  try { host = contents.hostWebContents || guestHostContents.get(contents) || null } catch { host = guestHostContents.get(contents) || null }
  if (!host || typeof host.send !== 'function') return false
  try { host.send('service:open', { id: service.id, url: String(raw) }) } catch { return false }
  let from = ''
  try { from = contents.getURL() } catch {}
  logOpen('service-tab', raw, from)
  return true
}
// Главный фрейм guest не должен уходить в ДРУГОЙ сервис: такая ссылка
// открывается в собственном разделе целевого сервиса, а текущая навигация
// отменяется. Неоднозначный origin (два раздела) не открывается нигде.
function routeForeignServiceNavigation(contents, event, url) {
  try {
    if (contents.getType?.() !== 'webview') return false
    const matches = configuredServicesForUrl(url)
    if (!matches.length) return false
    if (matches.length > 1) { try { event.preventDefault() } catch {} ; return true }
    if (matches[0].id === guestServiceIdOf(contents)) return false
    try { event.preventDefault() } catch {}
    openServiceInOwnTab(contents, url)
    return true
  } catch { return false }
}
// --- Восстановление гостевых webview после render-process-gone ---
// Гость может умереть без did-fail-load: остаётся пустой/зависший webview.
// Main видит смерть процесса, пишет безопасный код причины и просит renderer
// пересоздать ровно ту вьюху. Сервисная вкладка восстанавливается автоматически
// с backoff и лимитом; пин — по «Повторить». Бесконечных попыток нет.
const GUEST_CRASH_AUTO_LIMIT = 3
const GUEST_CRASH_WINDOW_MS = 5 * 60 * 1000
const GUEST_CRASH_BACKOFF_MS = Object.freeze([1000, 3000, 7000])
// webContents.id -> последняя смерть renderer гостя. URL/query здесь нет.
const guestRenderGone = new Map()
// service:serviceId / pin:instance -> последнее уведомление о падении.
const guestCrashNotices = new Map()
// serviceId -> { attempts, timer, exhausted, generation } для авто-восстановления.
const guestCrashRecoveries = new Map()
// Гость получает обработчик render-process-gone ровно один раз.
const guestCrashHooked = new WeakSet()

function safeGuestCrashReason(details) {
  const raw = details && typeof details.reason === 'string' ? details.reason : ''
  return /^[a-z][a-z0-9-]{0,39}$/i.test(raw) ? raw : 'unknown'
}

function safeGuestCrashExitCode(details) {
  const value = details && details.exitCode
  return Number.isSafeInteger(value) ? value : 0
}

function guestCrashNoticeKey(record) {
  return record.role === 'pin'
    ? 'pin:' + (record.instance || record.webContentsId)
    : 'service:' + record.serviceId
}

// Наружу уходит только безопасный снимок: reason/exitCode/роль/экземпляр.
// URL, query и текст страницы в уведомление и журнал не попадают.
function publicGuestCrashNotice(record) {
  const source = record && typeof record === 'object' ? record : {}
  return {
    serviceId: typeof source.serviceId === 'string' ? source.serviceId : '',
    serviceName: typeof source.serviceName === 'string' ? source.serviceName : '',
    reason: safeGuestCrashReason(source),
    exitCode: Number.isSafeInteger(source.exitCode) ? source.exitCode : 0,
    role: source.role === 'service' || source.role === 'pin' ? source.role : '',
    instance: typeof source.instance === 'string' ? source.instance : '',
    webContentsId: Number(source.webContentsId) || 0,
    failedAt: Number(source.failedAt) || 0,
    autoRetry: source.autoRetry === true,
    exhausted: source.exhausted === true,
    attempt: Number(source.attempt) || 0,
    maxAttempts: Number(source.maxAttempts) || GUEST_CRASH_AUTO_LIMIT,
    retryInMs: Number(source.retryInMs) || 0
  }
}

function logGuestRenderGone(record) {
  if (process.env.CHATHUB_DEV_DATA) return
  try {
    const service = String(record.serviceId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'unknown'
    const role = record.role === 'service' || record.role === 'pin' || record.role === 'export' ? record.role : 'unknown'
    appendLocalLog(OPEN_LOG, '[' + new Date().toISOString() + '] guest-render-process-gone service=' + service + ' role=' + role + ' reason=' + safeGuestCrashReason(record) + ' exitCode=' + (Number.isSafeInteger(record.exitCode) ? record.exitCode : 0) + '\n')
  } catch {}
}

function sendGuestCrashNotice(record) {
  sendServiceNotice({ type: 'render-gone', ...publicGuestCrashNotice(record) })
}

// После снятия одного баннера renderer не должен потерять остальные активные
// причины того же сервиса: сначала load-ok очищает запись, затем main повторяет
// актуальные сбои/прокси.
function sendCurrentServiceNotices(serviceId) {
  const serviceName = serviceDisplayName(serviceId)
  sendServiceNotice({ type: 'load-ok', serviceId, serviceName })
  let latestFailure = null
  for (const failure of serviceLoadFailures.values()) {
    if (!failure || failure.serviceId !== serviceId) continue
    if (!latestFailure || (Number(failure.failedAt) || 0) >= (Number(latestFailure.failedAt) || 0)) latestFailure = failure
  }
  if (latestFailure) sendServiceNotice({ type: 'load-error', ...publicLoadFailure(latestFailure) })
  for (const record of guestCrashNotices.values()) {
    if (!record || record.serviceId !== serviceId) continue
    sendGuestCrashNotice(record)
  }
  const proxy = serviceProxyStates.get(serviceId)
  if (proxy && proxy.proxyFallback === true) {
    sendServiceNotice({
      type: 'proxy-fallback',
      serviceId,
      serviceName,
      proxy: proxy.proxy,
      reason: proxy.reason || 'unreachable'
    })
  }
}

function clearGuestCrashNotices(serviceId, predicate) {
  let removed = false
  for (const [key, record] of [...guestCrashNotices]) {
    if (!record || record.serviceId !== serviceId) continue
    if (predicate && !predicate(record)) continue
    guestCrashNotices.delete(key)
    removed = true
  }
  return removed
}

function resetGuestCrashRecovery(serviceId) {
  const state = guestCrashRecoveries.get(serviceId)
  if (!state) return
  if (state.timer) {
    try { clearTimeout(state.timer) } catch {}
    state.timer = null
  }
  state.attempts = []
  state.exhausted = false
  state.generation += 1
}

function sendGuestRecoveryCommand(guest, record) {
  const host = guestHostContents.get(guest)
  if (!host || host.isDestroyed?.() || !shellContents.has(host) || typeof host.send !== 'function') return false
  try {
    host.send('service:recover-view', {
      type: 'recover-view',
      serviceId: record.serviceId,
      webContentsId: record.webContentsId,
      role: record.role,
      instance: record.instance,
      attempt: record.attempt,
      auto: true
    })
    return true
  } catch { return false }
}

function scheduleGuestCrashRecovery(guest, record, state, delay) {
  if (state.timer) {
    try { clearTimeout(state.timer) } catch {}
    state.timer = null
  }
  state.generation += 1
  const generation = state.generation
  state.timer = setTimeout(() => {
    state.timer = null
    if (state.exhausted || state.generation !== generation) return
    if (guestRenderGone.get(record.webContentsId) !== record) return
    sendGuestRecoveryCommand(guest, record)
  }, delay)
}

function handleGuestRenderProcessGone(guest, details) {
  try {
    if (!guest || guest.getType?.() !== 'webview') return false
    const serviceId = guestServiceIdOf(guest)
    if (!serviceId) return false
    const meta = guestInstances.get(guest) || {}
    const role = meta.role === 'service' || meta.role === 'pin' || meta.role === 'export' ? meta.role : ''
    const instance = typeof meta.instance === 'string' ? meta.instance : ''
    const record = {
      serviceId,
      serviceName: serviceDisplayName(serviceId),
      role,
      instance,
      reason: safeGuestCrashReason(details),
      exitCode: safeGuestCrashExitCode(details),
      webContentsId: Number(guest.id) || 0,
      failedAt: Date.now(),
      autoRetry: false,
      exhausted: false,
      attempt: 0,
      maxAttempts: GUEST_CRASH_AUTO_LIMIT,
      retryInMs: 0
    }
    guestRenderGone.set(record.webContentsId, record)
    logGuestRenderGone(record)
    // Копия выгрузки живёт своим жизненным циклом: её падение не должно
    // пересоздавать сервисную вкладку или пин.
    if (role === 'export') return true
    if (role === 'pin') {
      guestCrashNotices.set(guestCrashNoticeKey(record), record)
      sendGuestCrashNotice(record)
      return true
    }
    const state = guestCrashRecoveries.get(serviceId) || { attempts: [], timer: null, exhausted: false, generation: 0 }
    guestCrashRecoveries.set(serviceId, state)
    if (state.exhausted) return true
    const now = Date.now()
    state.attempts = state.attempts.filter(ts => now - ts < GUEST_CRASH_WINDOW_MS)
    if (state.attempts.length >= GUEST_CRASH_AUTO_LIMIT) {
      state.exhausted = true
      state.generation += 1
      if (state.timer) {
        try { clearTimeout(state.timer) } catch {}
        state.timer = null
      }
      record.exhausted = true
      record.attempt = state.attempts.length
      guestCrashNotices.set(guestCrashNoticeKey(record), record)
      sendGuestCrashNotice(record)
      return true
    }
    const attempt = state.attempts.length + 1
    state.attempts.push(now)
    const delay = GUEST_CRASH_BACKOFF_MS[Math.min(attempt - 1, GUEST_CRASH_BACKOFF_MS.length - 1)]
    record.autoRetry = true
    record.attempt = attempt
    record.retryInMs = delay
    guestCrashNotices.set(guestCrashNoticeKey(record), record)
    sendGuestCrashNotice(record)
    scheduleGuestCrashRecovery(guest, record, state, delay)
    return true
  } catch { return false }
}

function handleGuestDidFinishLoad(contents) {
  try {
    if (!contents || contents.getType?.() !== 'webview') return
    const serviceId = guestServiceIdOf(contents)
    if (!serviceId) return
    const id = Number(contents.id) || 0
    const meta = guestInstances.get(contents) || {}
    const role = meta.role === 'service' || meta.role === 'pin' || meta.role === 'export' ? meta.role : ''
    const instance = typeof meta.instance === 'string' ? meta.instance : ''
    // Успешная загрузка pin-вьюхи не снимает ошибку другой вьюхи того же
    // сервиса: чистим только запись этого webContents.
    const hadFailure = serviceLoadFailures.delete(id)
    let remaining = null
    for (const failure of serviceLoadFailures.values()) {
      if (!failure || failure.serviceId !== serviceId) continue
      if (!remaining || (Number(failure.failedAt) || 0) >= (Number(remaining.failedAt) || 0)) remaining = failure
    }
    let crashRemoved = false
    if (role === 'service') {
      resetGuestCrashRecovery(serviceId)
      for (const [goneId, record] of [...guestRenderGone]) {
        if (record && record.serviceId === serviceId && record.role !== 'pin') guestRenderGone.delete(goneId)
      }
      crashRemoved = clearGuestCrashNotices(serviceId, record => record.role !== 'pin')
    } else if (role === 'pin') {
      for (const [goneId, record] of [...guestRenderGone]) {
        if (!record || record.serviceId !== serviceId) continue
        if (record.webContentsId === id || (instance && record.instance === instance)) guestRenderGone.delete(goneId)
      }
      crashRemoved = clearGuestCrashNotices(serviceId, record => record.role === 'pin' &&
        (record.webContentsId === id || (instance && record.instance === instance)))
    } else {
      const record = guestRenderGone.get(id)
      if (record && record.serviceId === serviceId) {
        guestRenderGone.delete(id)
        crashRemoved = clearGuestCrashNotices(serviceId, item => item.webContentsId === id)
      }
    }
    const hasCrashNotice = [...guestCrashNotices.values()].some(record => record && record.serviceId === serviceId)
    if (crashRemoved || (hadFailure && hasCrashNotice)) {
      sendCurrentServiceNotices(serviceId)
      return
    }
    if (!hadFailure) return
    if (remaining) {
      sendServiceNotice({ type: 'load-error', ...publicLoadFailure(remaining) })
      return
    }
    // Ошибок сервиса больше нет — снимаем баннер, включая сообщение о
    // временном fallback на прямое соединение.
    sendServiceNotice({
      type: 'load-ok',
      serviceId,
      serviceName: serviceDisplayName(serviceId),
      webContentsId: id
    })
  } catch {}
}

app.on('web-contents-created', (_e, contents) => {
  // A-09: окно-оболочка и нативные OAuth-popup живут вне service partition.
  // Ставим им deny-политику до загрузки документа, как и гостевым сессиям.
  try {
    if (contents.getType?.() === 'window') installShellPermissionPolicy(contents.session)
  } catch {}
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    const partition = String(params?.partition || '')
    const service = configuredServiceForPartition(partition)
    if (!shellContents.has(contents) || !service || !isConfiguredGuestAttachment(params)) {
      event.preventDefault()
      return
    }
    delete webPreferences.preload
    webPreferences.partition = service.partition
    webPreferences.nodeIntegration = false
    webPreferences.nodeIntegrationInWorker = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.webSecurity = true
    webPreferences.allowRunningInsecureContent = false
  })
  contents.on('did-attach-webview', (_event, guest) => {
      // привязка существует только при единственном точном совпадении сессии
      // guest с session.fromPartition(service.partition); guests без сессии,
      // с неоднозначной или несовпадающей сессией остаются без привязки
      const serviceId = serviceIdForGuestSession(guest)
      if (serviceId) {
        guestServiceIds.set(guest, serviceId)
        guestHostContents.set(guest, contents)
        // Смерть renderer гостя не даёт did-fail-load: без этого обработчика
        // сервисная вьюха остаётся пустой до перезапуска приложения.
        if (!guestCrashHooked.has(guest)) {
          guestCrashHooked.add(guest)
          try {
            guest.on('render-process-gone', (_goneEvent, details) => {
              handleGuestRenderProcessGone(guest, details)
            })
          } catch {}
        }
      }
    })
    // Белый экран вместо мессенджера: did-fail-load главного фрейма гостя.
    // ERR_ABORTED (-3) — штатная отмена навигации (редирект/следующий переход),
    // а не сбой; подфреймы и чужие webview не трогаем.
    contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      try {
        if (contents.getType?.() !== 'webview') return
        if (isMainFrame === false) return
        if (errorCode === -3 || Number(errorCode) === -3 || errorDescription === 'ERR_ABORTED') return
        const serviceId = guestServiceIdOf(contents)
        if (!serviceId) return
        const failure = {
          serviceId,
          serviceName: serviceDisplayName(serviceId),
          errorCode: Number(errorCode) || 0,
          errorDescription: String(errorDescription || ''),
          url: String(validatedURL || ''),
          webContentsId: Number(contents.id) || 0,
          failedAt: Date.now()
        }
        serviceLoadFailures.set(Number(contents.id) || 0, failure)
        sendServiceNotice({ type: 'load-error', ...publicLoadFailure(failure) })
      } catch {}
    })
    contents.on('did-finish-load', () => {
      handleGuestDidFinishLoad(contents)
    })
  contents.on('will-navigate', (event, url, _inPlace, isMainFrame) => {
    if (isMainFrame === false) return
    if (shellContents.has(contents) && contents.getType?.() === 'window') {
      if (!isShellDocumentUrl(url)) { try { event.preventDefault() } catch {} }
      return
    }
    if (contents.getType?.() !== 'webview') return
    if (routeForeignServiceNavigation(contents, event, url)) return
    if (isPermittedGuestUrl(contents, url)) return
    try { event.preventDefault() } catch {}
    try {
      const target = new URL(url)
      if (target.protocol === 'https:') ignoreRejection(shell.openExternal(target.toString()))
    } catch {}
  })
  contents.on('did-start-navigation', (_event, url, _inPlace, isMainFrame) => {
    if (contents.getType?.() === 'webview' && isMainFrame !== false) rememberConfiguredServiceNavigation(contents, url)
  })
  contents.on('will-redirect', (event, url, _inPlace, isMainFrame) => {
    if (isMainFrame === false) return
    if (shellContents.has(contents) && contents.getType?.() === 'window') {
      if (!isShellDocumentUrl(url)) { try { event.preventDefault() } catch {} }
      return
    }
    if (contents.getType?.() !== 'webview') return
    if (routeForeignServiceNavigation(contents, event, url)) return
    if (isPermittedGuestUrl(contents, url)) return
    try { event.preventDefault() } catch {}
    requestRedirectedAuthOrigin(contents, url)
  })
  contents.on('did-navigate', (_event, url, _inPlace, isMainFrame) => {
    if (contents.getType?.() === 'webview' && isMainFrame !== false && isServiceProcessingUrl(contents, url)) {
      guestAuthOrigins.delete(contents)
      guestPendingServiceOrigins.delete(contents)
    }
  })
  contents.setWindowOpenHandler(({ url }) => {
    let from = ''
    try { from = contents.getURL() } catch (e) {}
    try {
      const matches = configuredServicesForUrl(url)
      if (matches.length > 1) {
        // Два раздела делят origin — непонятно, чей это документ. Не открываем.
        logOpen('deny', url, from)
        return { action: 'deny' }
      }
      if (matches.length === 1) {
        const own = contents.getType?.() === 'webview' ? guestServiceIdOf(contents) : ''
        if (contents.getType?.() === 'webview' && matches[0].id !== own) {
          // Чужой сервис — только в его собственной вкладке; если передать
          // ссылку некому, текущий guest не навигируем.
          if (openServiceInOwnTab(contents, url)) return { action: 'deny' }
          logOpen('deny', url, from)
          return { action: 'deny' }
        }
        // открываем в том же webview, отдельное окно не создаём
        logOpen('in-view', url, from)
        setImmediate(() => { try { ignoreRejection(contents.loadURL(url)) } catch (e) {} })
        return { action: 'deny' }
      }
      if (isAuthUrl(url)) {
        // Логин-страницы OAuth у гостевых вьюх открываем в ТОМ ЖЕ webview:
        // отдельное всплывающее окно Electron в части окружений (Hyper-V/WHPX,
        // программный рендеринг) отрисовывается, но не принимает ввод — войти
        // в Яндекс/другой сервис из «Избранного» становится невозможно.
        // Навигация в текущей вьюхе сохраняет сессию того же partition.
        if (contents.getType?.() === 'webview') {
          logOpen('in-view-auth', url, from)
          setImmediate(() => { try { ignoreRejection(contents.loadURL(url)) } catch (e) {} })
          return { action: 'deny' }
        }
        logOpen('popup', url, from)
        return {
          action: 'allow',
          overrideBrowserWindowOptions: { autoHideMenuBar: true, backgroundColor: '#1e1f22' }
        }
      }
      if (/^https?:/i.test(url)) {
        logOpen('browser', url, from)
        ignoreRejection(shell.openExternal(url))
      } else {
        logOpen('deny', url, from)
      }
    } catch (e) { logOpen('error', url, from) }
    return { action: 'deny' }
  })
})

// Запасной барьер против окон Телемоста, созданных НЕ через обычный
// window.open (service worker clients.openWindow, всплывшие после reload):
// такие окна не должны существовать вовсе — чат остаётся в webview ChatHub.
app.on('browser-window-created', (_e, win) => {
  const wc = win.webContents
  // A-09: native OAuth-popup создаётся вне настроенных partition, поэтому
  // явно применяем ту же deny-политику к его фактической сессии.
  try { installShellPermissionPolicy(wc && wc.session) } catch {}
  // An auth window owns its callback for its entire lifetime. Subframes
  // cannot classify (or destroy) the containing native window.
  let authFlow = false
  const allowedAuthPopupUrl = url => isAuthUrl(url) || isConfiguredServiceUrl(url)
  const normalizeNavigation = (urlOrDetails, legacyMainFrame) => {
    if (urlOrDetails && typeof urlOrDetails === 'object') {
      return {
        url: String(urlOrDetails.url || ''),
        isMainFrame: urlOrDetails.isMainFrame === true,
        initiator: safeOrigin(urlOrDetails.initiator?.url || '')
      }
    }
    return { url: String(urlOrDetails || ''), isMainFrame: legacyMainFrame === true, initiator: '' }
  }
  // Record native-window lifecycle boundaries with origins only. This is
  // diagnostic evidence for a future unexpected Telemost window, not a policy change.
  logOpen('native-window-created', wc.getURL())
  const blockForeignAuthPopupNavigation = (url, event) => {
    if (!authFlow || allowedAuthPopupUrl(url)) return false
    try { if (event && typeof event.preventDefault === 'function') event.preventDefault() } catch {}
    return true
  }
  const inspectMainFrame = (url, event) => {
    try {
      const parsed = new URL(url || '')
      if (parsed.protocol !== 'https:') return
      const host = parsed.hostname
      if (AUTH_HOSTS.includes(host)) authFlow = true
      if (!authFlow && /(^|\.)telemost\.yandex\.ru$/i.test(host)) {
        // Never persist OAuth codes, query strings or chat identifiers.
        logOpen('block-telemost-window', parsed.origin)
        try { if (event && typeof event.preventDefault === 'function') event.preventDefault() } catch (e) {}
        try { win.destroy() } catch (e) {}
      }
    } catch (e) {}
  }
  inspectMainFrame(wc.getURL())
  // A popup can be created as about:blank and receive its target before the
  // navigation listeners observe it (for example from a service worker).
  // Recheck once on the next turn so such a direct Telemost window cannot stay.
  setImmediate(() => inspectMainFrame(wc.getURL()))
  const onWillNavigate = (event, urlOrDetails, _inPlace, isMainFrame) => {
    const nav = normalizeNavigation(urlOrDetails, isMainFrame)
    if (!nav.isMainFrame) return
    inspectMainFrame(nav.url, event)
    blockForeignAuthPopupNavigation(nav.url, event)
  }
  const onWillRedirect = (event, urlOrDetails, _inPlace, isMainFrame) => {
    const nav = normalizeNavigation(urlOrDetails, isMainFrame)
    if (!nav.isMainFrame) return
    inspectMainFrame(nav.url, event)
    blockForeignAuthPopupNavigation(nav.url, event)
  }
  const onNavigation = (_ev, urlOrDetails, _inPlace, isMainFrame) => {
    const nav = normalizeNavigation(urlOrDetails, isMainFrame)
    if (!nav.isMainFrame) return
    logOpen('native-window-navigation', nav.url, nav.initiator)
    inspectMainFrame(nav.url)
  }
  wc.on('will-navigate', onWillNavigate)
  wc.on('will-redirect', onWillRedirect)
  wc.on('did-start-navigation', onNavigation)
  wc.on('did-redirect-navigation', onNavigation)
})

if (!process.env.CHATHUB_DEV_DATA && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  if (!process.env.CHATHUB_DEV_DATA) app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  app.whenReady().then(() => {
    if (process.env.CHATHUB_DEV_DATA) {
      // DEV-диагностика не должна ронять запуск: каталог/диск могут быть
      // недоступны, а окно и экспорт при этом обязаны подняться.
      try {
        fs.writeFileSync(path.join(app.getPath('userData'), 'qa-runtime.json'), JSON.stringify({pid: process.pid, appName: app.getName(), userData: app.getPath('userData'), sessionData: app.getPath('sessionData'), appPath: app.getAppPath(), version: app.getVersion(), electron: process.versions.electron, registry: process.env.CHATHUB_MCP_REGISTRY}))
      } catch (e) {
        try { console.error('[startup] qa-runtime write failed') } catch {}
      }
    }
    // скрываем штатное меню Electron (File/Edit/View…) — окно полностью наше
    Menu.setApplicationMenu(null)
    // Temporary containment: ALL guest toasts (favorites too) are blocked.
    // Only configured ChatHub service sessions; no account setting changes.
    // Trusted favorite message-event adapters are not yet connected.
    applyServiceNotificationPolicy()
    applyServiceProxies()
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  }).catch(error => {
    // Любой сбой стартовой цепочки не должен оставаться unhandled rejection:
    // фиксируем безопасную причину и показываем ошибку без URL/query.
    try {
      const message = error && error.message ? String(error.message).slice(0, 200) : 'unknown'
      console.error('[startup] initialization failed:', message)
    } catch {}
    try { dialog.showErrorBox('ChatHub', 'Не удалось запустить ChatHub. Подробности — в журнале.') } catch {}
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
