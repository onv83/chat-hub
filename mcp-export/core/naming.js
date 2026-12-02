'use strict'

// Имена файлов для чатов без проекта: файл называется по названию чата.
// Windows запрещает <>:"/\|?* и управляющие символы, поэтому заменяем их на '-',
// схлопываем пробелы, обрезаем до 80 символов, а пустое имя подменяем на chat-<pinId>.
// Коллизии разводим суффиксом -2, -3 перед расширением.

const { localDateStamp } = require('./markdown')

const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001F]/g

function sanitizeTitle(title) {
  const raw = String(title === null || title === undefined ? '' : title)
    .replace(FORBIDDEN, '-')
    .replace(/\s+/g, ' ')
    .trim()
  return raw.replace(/^[.\s-]+|[.\s-]+$/g, '').slice(0, 80).trim()
}

function fileNameFromTitle(title, date, options) {
  const settings = options && typeof options === 'object' ? options : {}
  const base = sanitizeTitle(title) || ('chat-' + String(settings.pinId || 'unknown'))
  const stamp = localDateStamp(date)
  const used = settings.used instanceof Set ? settings.used : null
  // В имени видно, из какого мессенджера чат: Telegram_/Mattermost_/MAX_/Yandex_.
  const services = { mm: 'Mattermost', tg: 'Telegram', max: 'MAX', ydx: 'Yandex' }
  const prefix = settings.service && services[settings.service] ? services[settings.service] + '_' : ''
  let name = prefix + base + '_' + stamp + '.md'
  if (used) {
    let index = 2
    while (used.has(name)) {
      name = prefix + base + '_' + stamp + '-' + index + '.md'
      index += 1
    }
    used.add(name)
  }
  return name
}

module.exports = { fileNameFromTitle, sanitizeTitle }
