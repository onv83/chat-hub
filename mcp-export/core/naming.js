'use strict'

// Имя файла выгрузки:
//   <Сервис>_<Проект(ы) MCP>_<название чата>_<Комментарий>_<дата>.md
// Сегменты необязательны, кроме названия чата: его в имени видно всегда.
// Проекты берутся из поля пина mcpProject как есть: несколько проектов через
// запятую выводятся в исходном порядке и склеиваются подчёркиванием
// (15006, 15887 → 15006_15887); ничего не выбрасывается и не сортируется.
// Комментарий (annotation) идёт после названия чата.
// Windows запрещает <>:"/\|?* и управляющие символы, поэтому заменяем их на '-',
// схлопываем пробелы. Серия точек — тот же путь, но на уровень выше: «..» в
// названии чата, метке проекта или комментарии сжимается до одной точки, иначе
// имя проходит генератор, а отказ приходит уже на записи, после сбора данных.
// База (имя без .md и без суффикса -N) не длиннее 120 символов: сначала режется
// комментарий, затем название чата; список проектов не режется, а при
// экстремальной длине сокращается по целым элементам с многоточием, сохраняя
// первый проект. Коллизии разводим суффиксом -2, -3.

const path = require('node:path')
const { localDateStamp } = require('./markdown')

const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001F]/g
// Последовательность из двух и более точек внутри сегмента.
const DOT_RUN = /\.{2,}/g
const MAX_BASE = 120
const MAX_TITLE = 80
const ELLIPSIS = '…'
const SERVICES = { mm: 'Mattermost', tg: 'Telegram', max: 'MAX', ydx: 'Yandex' }

// Один сегмент имени: запрещённые символы → '-', пробелы схлопнуты, серия
// внутренних точек сжата до одной, края из точек/пробелов/дефисов убраны.
// Длина здесь не режется — бюджет общий.
function cleanSegment(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(FORBIDDEN, '-')
    .replace(/\s+/g, ' ')
    .replace(DOT_RUN, '.')
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
}

function sanitizeTitle(title) {
  // После обрезки по пределу хвост из точек/пробелов/дефисов снова убираем:
  // срез мог прийтись ровно на такой символ.
  return cleanSegment(title).slice(0, MAX_TITLE).replace(/[.\s-]+$/g, '')
}

// Итоговое имя проверяется тем же контрактом, что и на границе записи
// (write.js, validateName): простое относительное имя без разделителей
// каталогов и без «..». Проверка нужна до сбора данных, поэтому живёт рядом с
// генератором, но строгую проверку при записи не заменяет.
function isSafeFileName(name) {
  if (typeof name !== 'string' || name.length === 0) return false
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false
  return !path.isAbsolute(name) && !path.win32.isAbsolute(name) && !path.posix.isAbsolute(name)
}

// Список проектов пина: запятая — единственный разделитель, порядок исходный.
// Пустые элементы (висячие запятые) не создают сегментов.
function projectTokens(raw) {
  if (raw === null || raw === undefined) return []
  const text = typeof raw === 'string' ? raw : String(raw)
  if (text.trim() === '') return []
  return text.split(',').map(cleanSegment).filter(Boolean)
}

// Урезаем сегмент слева направо: хвост из точек/пробелов/дефисов не оставляем.
function truncateSegment(text, limit) {
  if (!(limit > 0)) return ''
  const cut = text.slice(0, limit).replace(/[.\s-]+$/g, '')
  return cut || text.slice(0, limit)
}

const joinSegments = list => list.filter(Boolean).join('_')

// Экстремальный случай: список проектов не влезает даже без названия. Режем по
// целым элементам, первый сохраняем всегда и помечаем хвост многоточием.
function trimProjectTokens(tokens, room) {
  if (!tokens.length || !(room > 0)) return []
  const kept = []
  let used = 0
  for (const token of tokens) {
    const extra = (kept.length ? 1 : 0) + token.length
    if (used + extra > room) break
    kept.push(token)
    used += extra
  }
  if (!kept.length) {
    const cut = room > 1 ? room - 1 : room
    return [(tokens[0].slice(0, cut) + ELLIPSIS).slice(0, room)]
  }
  if (kept.length < tokens.length && used + ELLIPSIS.length <= room) kept[kept.length - 1] += ELLIPSIS
  return kept
}

function fileNameFromTitle(title, date, options) {
  const settings = options && typeof options === 'object' ? options : {}
  const pinId = settings.pinId || 'unknown'
  const serviceName = settings.service && SERVICES[settings.service] ? SERVICES[settings.service] : ''
  const stamp = localDateStamp(date)
  // Бюджет общий на всё имя без .md и без -N: сервис, проекты, чат, комментарий.
  const budget = MAX_BASE - stamp.length - 1
  const tokens = projectTokens(settings.mcpProject)
  let projects = tokens.join('_')
  let comment = cleanSegment(settings.annotation)
  let heading = sanitizeTitle(title) || cleanSegment('chat-' + String(pinId)) || 'chat-data'
  const compose = (projectList, chatTitle, chatComment) => joinSegments([serviceName, projectList, chatTitle, chatComment])

  // 1) комментарий — первым под нож; нулевой остаток убирает сегмент целиком.
  if (compose(projects, heading, comment).length > budget && comment) {
    const room = budget - compose(projects, heading, '').length - 1
    comment = truncateSegment(comment, room)
  }
  // 2) затем название чата: оно обязано остаться, хотя бы один символ.
  if (compose(projects, heading, comment).length > budget) {
    const room = budget - compose(projects, '', comment).length - 1
    heading = truncateSegment(heading, room) || heading.slice(0, 1)
  }
  // 3) проекты: только при экстремальной длине, по целым элементам.
  if (compose(projects, heading, comment).length > budget) {
    comment = ''
    heading = heading.slice(0, 1)
    const room = budget - compose('', heading, '').length - 1
    projects = trimProjectTokens(tokens, room).join('_')
  }

  const base = compose(projects, heading, comment)
  const used = settings.used instanceof Set ? settings.used : null
  let name = base + '_' + stamp + '.md'
  if (used) {
    let index = 2
    while (used.has(name)) {
      name = base + '_' + stamp + '-' + index + '.md'
      index += 1
    }
  }
  // Генератор не отдаёт имя, которое всё равно отвергнет граница записи:
  // явный отказ здесь лучше «успешного» сбора, после которого файл некуда
  // записать. В обычном пути сюда не попадают — сегменты уже очищены.
  if (!isSafeFileName(name)) {
    throw new Error('EXPORT_NAME_INVALID: сгенерированное имя не прошло проверку пути')
  }
  if (used) used.add(name)
  return name
}

module.exports = { fileNameFromTitle, sanitizeTitle, projectTokens, isSafeFileName, MAX_BASE }
