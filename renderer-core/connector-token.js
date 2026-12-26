'use strict'

// renderer-core/connector-token.js — чистые правила панели «Ввести токен».
//
// Модуль не читает DOM, сеть и state: на вход приходят ответы main, на выходе
// строка чипа, текст подсказки и расшифровка ошибки. Те же имена выставляются
// глобально, поэтому renderer.js вызывает их напрямую, а node-тесты требуют
// модуль без Electron.

;(function (root) {
const TOKEN_SERVICES = Object.freeze(['mm', 'ydx'])
const SERVICE_TITLES = Object.freeze({ mm: 'Mattermost', max: 'MAX', tg: 'Telegram', ydx: 'Яндекс Телемост' })

function serviceTitle(service) {
  return SERVICE_TITLES[service] || (service ? 'Сервис ' + service : 'Сервис')
}

function requiresToken(service) {
  return TOKEN_SERVICES.includes(service)
}

// Чип состояния строки сервиса. Уровни совпадают с классами CSS:
// ok — работает, warn — нужен токен, err — ошибка, off — не установлен.
function connectorTokenChip(service, status, token) {
  if (service === 'tg' || service === 'max') {
    return {
      text: 'Встроенное чтение',
      level: 'ok',
      title: 'История читается из вкладки ' + serviceTitle(service) + ' в ChatHub; отдельный коннектор и токен не нужны'
    }
  }
  const code = status && typeof status.code === 'string' ? status.code : ''
  if (code && code !== 'REGISTRY_MISSING' && status.installed !== true) {
    return { text: 'Ошибка: ' + code, level: 'err', title: connectorTokenErrorText({ code }) }
  }
  if (!status || status.installed !== true) {
    return {
      text: 'Не установлен',
      level: 'off',
      title: 'Коннектор ещё не установлен: нажмите «Установить/Обновить»'
    }
  }
  const state = token && typeof token === 'object' ? token : {}
  if (requiresToken(service) && state.present !== true) {
    return {
      text: 'Нужен токен',
      level: 'warn',
      title: 'Без токена коннектор не подключится: нажмите «Ввести токен»'
    }
  }
  if (!Array.isArray(status.tools) || !status.tools.length) {
    return { text: 'Не настроен', level: 'off', title: 'В записи коннектора нет инструментов — переустановите его' }
  }
  const user = state.user && typeof state.user === 'string' ? state.user.trim() : ''
  return {
    text: user ? 'Подключён: ' + user : 'Подключён',
    level: 'ok',
    title: state.warning === 'SECRETS_PLAINTEXT'
      ? 'Токен сохранён в файле с правами 0600 (шифрование ОС недоступно)'
      : 'Токен сохранён и проверен'
  }
}

// Расшифровка отказа: код + текст коннектора. Порядок — от точного к общему,
// чтобы 401 не превращался в «действие не выполнено».
function connectorTokenErrorText(result) {
  const code = result && typeof result.code === 'string' ? result.code : ''
  const message = result && typeof result.message === 'string' ? result.message : ''
  const both = (code + ' ' + message).toLowerCase()
  if (/\b(401|403)\b/.test(message) || /unauthorized|forbidden|token_invalid|invalid_token|token_rejected|auth_failed/.test(both)) {
    return 'Токен не принят (401/403): он истёк или скопирован не полностью. Возьмите новый и повторите.'
  }
  if (/econnrefused|enotfound|etimedout|eai_again|econnreset|eproto|socket hang up|network|fetch failed/.test(both)) {
    return 'Сеть недоступна: проверьте VPN или прокси и адрес сервера, затем повторите проверку.'
  }
  switch (code) {
    case 'CONNECTOR_MISSING':
    case 'NOT_INSTALLED': return 'Коннектор не установлен: сначала нажмите «Установить/Обновить», потом вводите токен.'
    case 'CONNECTOR_PACKAGE_MISSING': return 'Исходники коннектора не найдены в mcp-connectors/<service>. Положите пакет туда и нажмите «Установить/Обновить».'
    case 'CONNECTOR_NOT_FOUND': return 'Файл коннектора не найден: установите пакет или выберите существующий файл.'
    case 'CONNECTOR_INSTALL_FAILED': return 'Установка коннектора не завершилась: проверьте python3/pip и повторите.'
    case 'TOKEN_EMPTY': return 'Поле пустое: вставьте токен.'
    case 'TOKEN_INVALID': return 'В токене есть недопустимые символы (переносы строк). Вставьте его одной строкой.'
    case 'TOKEN_TOO_LONG': return 'Значение слишком длинное: это не токен.'
    case 'TOKEN_MISSING': return 'Токен не найден. Введите его в «Ввести токен» и повторите проверку.'
    case 'TOKEN_EXPIRED': return 'Срок жизни токена истёк. Введите новый.'
    case 'PROBE_TIMEOUT': return 'Коннектор не ответил за 45 секунд: проверьте его настройки и сеть.'
    case 'PROBE_FAILED': return 'Проверка не удалась. Подробности — в журнале панели.'
    case 'TOOLS_MISMATCH': return 'Коннектор отвечает, но нужных инструментов нет: похоже, это другая версия.'
    case 'SECRETS_WRITE_FAILED': return 'Не удалось сохранить токен: проверьте права на файл секретов.'
    case 'SECRETS_ENCRYPT_FAILED': return 'Не удалось зашифровать токен средствами ОС. Повторите или перезапустите приложение.'
    case 'SECRETS_INVALID': return 'Файл секретов повреждён. Удалите secrets.json в профиле ChatHub и введите токен заново.'
    case 'INVALID_SERVICE': return 'Неизвестный сервис.'
    case 'CANCELLED': return 'Выбор файла отменён.'
    case '': return message ? message.slice(0, 200) : 'Действие не выполнено.'
    default: return 'Код: ' + code + (message ? '. ' + message.slice(0, 160) : '.')
  }
}

// Три шага «где взять токен». Каждый шаг — части текста: {text} и {code},
// чтобы renderer собрал <code> без innerHTML.
function connectorTokenSteps(service) {
  if (service === 'mm') {
    return [
      [{ text: 'Откройте ' }, { code: 'https://mattermost.example.com' }, { text: ' в браузере и войдите под своей учётной записью.' }],
      [{ text: 'Нажмите F12 → вкладка ' }, { text: 'Application' }, { text: ' → ' }, { text: 'Cookies' }, { text: ' → ' }, { code: 'mattermost.example.com' }, { text: '.' }],
      [{ text: 'Скопируйте значение cookie ' }, { code: 'MMAUTHTOKEN' }, { text: ' и вставьте его ниже.' }]
    ]
  }
  if (service === 'ydx') {
    return [
      [{ text: 'На Windows токен уже может лежать в хранилище: PowerShell → ' }, { code: 'Get-Secret -Name yandex-telemost-oauth-token -AsPlainText' }, { text: '.' }],
      [{ text: 'Иначе возьмите OAuth-токен из браузера, где открыт Телемост под вашей учётной записью (тот же токен, что использует коннектор).' }],
      [{ text: 'Вставьте токен ниже — он сохранится отдельно от настроек и проверится до записи.' }]
    ]
  }
  return []
}

// Одна подсказка под карточкой: зачем токен и где он НЕ лежит.
function connectorTokenHint(service) {
  if (service === 'mm') {
    return 'Токен сессии Mattermost (MMAUTHTOKEN) нужен коннектору для чтения каналов. Хранится отдельно от настроек: в файл конфигурации и реестр коннекторов он не попадает.'
  }
  if (service === 'ydx') {
    return 'OAuth-токен Яндекса нужен коннектору для чтения избранных чатов Телемоста. Хранится отдельно от настроек и в файл конфигурации не попадает.'
  }
  return ''
}

// Предупреждение о способе хранения: показывается после сохранения и в модалке.
function connectorTokenStorageNote(protection, warning) {
  if (warning === 'SECRETS_PLAINTEXT' || protection === 'file') {
    return 'Шифрование ОС недоступно: токен лежит в secrets.json с правами 0600 (только ваш пользователь).'
  }
  return 'Токен зашифрован средствами ОС (DPAPI) и лежит отдельно от файла настроек.'
}

const api = {
  TOKEN_SERVICES,
  connectorTokenChip,
  connectorTokenErrorText,
  connectorTokenHint,
  connectorTokenSteps,
  connectorTokenStorageNote,
  requiresToken,
  serviceTitle
}
if (typeof module === 'object' && module.exports) module.exports = api
else {
  Object.assign(root, api)
  root.ChatHubConnectorToken = api
}
})(typeof globalThis !== 'undefined' ? globalThis : this)
