'use strict'
const nodeFs = require('fs')
const path = require('path')
const { createHash } = require('crypto')

const HEADER = 'chathub-notification-ledger-v2'
const DIGEST = /^[a-f0-9]{64}$/
// 64 hex + '\n'. Одна дозапись на событие — размер не зависит от истории.
const RECORD_BYTES = 65

// Single main-process writer, separate from config.json. Формат — append-only
// журнал: заголовок и по одной строке-дайджесту на уникальный ключ. Раньше
// каждый claim копировал весь набор и атомарно заменял файл; теперь пишется
// ровно одна строка с fsync, поэтому стоимость записи не растёт с историей.
// Уникальность ключа обеспечивает SHA-256 составного ключа; повторный claim
// того же ключа возвращает false. Оборванный хвост последней записи
// отбрасывается при открытии, полные записи не теряются.
function createFileLedger(file, { fs = nodeFs } = {}) {
  let seen = new Set()
  let needsSeparator = false
  try {
    const raw = fs.readFileSync(file, 'utf8')
    if (raw) {
      const firstEnd = raw.indexOf('\n')
      if (firstEnd < 0) {
        // Файл из одного заголовка без перевода строки: записей нет, считаем
        // его пустым и начинаем журнал заново.
        if (raw !== HEADER) throw Error('Invalid ledger')
        fs.truncateSync(file, 0)
      } else {
        if (raw.slice(0, firstEnd) !== HEADER) throw Error('Invalid ledger')
        const body = raw.slice(firstEnd + 1)
        let bodyEnd = body.length
        if (body.length && !raw.endsWith('\n')) {
          const tail = body.slice(body.lastIndexOf('\n') + 1)
          if (DIGEST.test(tail)) needsSeparator = true
          else {
            // Хвост прерванной записи: обрезаем до последнего целого перевода
            // строки. Следующая дозапись не склеится с мусором.
            bodyEnd = body.lastIndexOf('\n') + 1
            fs.truncateSync(file, firstEnd + 1 + bodyEnd)
          }
        }
        for (const line of body.slice(0, bodyEnd).split('\n')) {
          if (!line) continue
          if (!DIGEST.test(line)) throw Error('Invalid ledger')
          seen.add(line)
        }
      }
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error('Notification ledger unavailable')
  }
  return { claim(key) {
    if (typeof key !== 'string' || !key) throw TypeError('Invalid ledger key')
    const digest = createHash('sha256').update(key).digest('hex')
    if (seen.has(digest)) return false
    fs.mkdirSync(path.dirname(file), { recursive: true })
    let fd
    let startSize = null
    let written = false
    try {
      fd = fs.openSync(file, 'a+', 0o600)
      startSize = fs.fstatSync(fd).size
      const empty = startSize === 0
      const payload = (empty ? HEADER + '\n' : '') + (needsSeparator ? '\n' : '') + digest + '\n'
      fs.writeFileSync(fd, payload, 'utf8')
      written = true
      // Добавляем до fsync: если fsync упал, повтор того же ключа в этом
      // процессе не должен показать второе уведомление.
      seen.add(digest)
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      needsSeparator = false
      return true
    } catch (e) {
      if (written) seen.add(digest)
      if (fd !== undefined) { try { fs.closeSync(fd) } catch {}; fd = undefined }
      // Неудачная дозапись откатывается к исходному размеру: частичная
      // строка не должна отравить журнал для следующего запуска.
      if (!written && startSize !== null) try { fs.truncateSync(file, startSize) } catch {}
      throw new Error('Notification ledger unavailable')
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd) } catch {}
    }
  } }
}
module.exports = { HEADER, RECORD_BYTES, createFileLedger }
