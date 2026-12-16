'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

// OS errors are normally Error instances, but synthetic fault injectors (or
// adapters) may throw any value, including objects with throwing getters.
const FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS', 'EIO', 'ENOSYS', 'EINVAL', 'ENOSPC', 'EEXIST', 'EMFILE', 'EBUSY'])
const internal = new WeakMap()
function fsCode(error) {
  try { const code = error?.code; return typeof code === 'string' && FS_CODES.has(code) ? code : 'UNKNOWN' } catch { return 'UNKNOWN' }
}
function shownPath(value) {
  return value.replace(/[\u0000-\u001f\u007f<>\u0026]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}
function internalPaths(error) {
  try { return (error && (typeof error === 'object' || typeof error === 'function')) ? (internal.get(error)?.fields || {}) : {} } catch { return {} }
}
function describeWriteError(error) {
  try { const value = internal.get(error); return value ? { ...value, ...value.fields } : null } catch { return null }
}
function failure(code, fields, cause, cleanup) {
  const parts = Object.entries(fields).map(([key, value]) => `${key}=${shownPath(value)}`)
  const error = new Error(`${code}: ${parts.join('; ')}; original=${fsCode(cause)}; cleanup=${fsCode(cleanup)}`)
  error.code = code
  Object.assign(error, fields)
  internal.set(error, { code, fields, message: error.message, committed: false })
  return error
}

// Аналог failure() для каталожных отказов (каталог и имя проверяются до
// записи): причина и cleanup тут не применимы, поэтому сообщение остаётся
// читаемым, а точный code уходит в отчёт через describeWriteError — иначе мост
// показал бы общий EXPORT_WRITE_FAILED и потерял код, по которому UI выбирает
// подсказку.
function refusal(code, note, fields, cause) {
  const suffix = cause === undefined ? '' : `; original=${fsCode(cause)}`
  const error = new Error(`${code}: ${note}${suffix}`)
  error.code = code
  Object.assign(error, fields)
  internal.set(error, { code, fields, message: error.message, committed: false })
  return error
}

function validateName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.includes('/') || name.includes('\\') || name.includes('..') || path.isAbsolute(name) || path.win32.isAbsolute(name) || path.posix.isAbsolute(name)) {
    throw refusal('EXPORT_NAME_INVALID', 'имя файла должно быть простым относительным именем без «..»', { path: typeof name === 'string' ? name : String(name) })
  }
}

function validateDirectory(dir) {
  let stat
  try {
    stat = fs.statSync(dir)
  } catch (error) {
    if (fsCode(error) === 'ENOENT' || fsCode(error) === 'ENOTDIR') {
      throw refusal('EXPORT_DIR_MISSING', `каталог экспорта не существует: ${dir}`, { path: dir }, error)
    }
    if (fsCode(error) === 'EACCES' || fsCode(error) === 'EPERM') {
      throw refusal('EXPORT_DIR_NOT_WRITABLE', `нет доступа к каталогу экспорта: ${dir}`, { path: dir }, error)
    }
    throw error
  }
  if (!stat.isDirectory()) throw refusal('EXPORT_DIR_NOT_DIR', `путь экспорта не является каталогом: ${dir}`, { path: dir })
  try {
    fs.accessSync(dir, fs.constants.W_OK)
  } catch (error) {
    throw refusal('EXPORT_DIR_NOT_WRITABLE', `каталог экспорта недоступен на запись: ${dir}`, { path: dir }, error)
  }
  // Канонический путь: подменённый каталог (ссылка или junction) увёл бы
  // запись в чужое место. Невозможность проверить — отказ, а не «наверное, всё
  // в порядке»: без realpath нельзя доказать, что пишем именно в этот каталог.
  let canonical
  try {
    canonical = fs.realpathSync(dir)
  } catch (error) {
    throw refusal('EXPORT_DIR_UNVERIFIED', `не удалось проверить каталог экспорта: ${dir}`, { path: dir }, error)
  }
  const fold = value => process.platform === 'win32' ? value.toLowerCase() : value
  if (fold(path.resolve(canonical)) !== fold(path.resolve(dir))) {
    throw refusal('EXPORT_DIR_NOT_CANONICAL', `путь каталога экспорта изменился: ${dir}`, { path: dir })
  }
}

// Копия предыдущей версии: 14544_01012027.md → 14544_01012027.prev.md.
// Одно поколение: при следующей перезаписи prev заменяется, а не копится.
function previousName(name) {
  return name.toLowerCase().endsWith('.md') ? `${name.slice(0, -3)}.prev.md` : `${name}.prev.md`
}

// Одна атомарная замена: временный файл рядом с целью, fsync и rename.
function atomicReplace(directory, name, content) {
  const target = path.join(directory, name)
  const suffix = crypto.randomBytes(6).toString('hex')
  const temporary = path.join(directory, `${name}.tmp-${process.pid}-${suffix}`)
  let descriptor
  let created = false
  try {
    descriptor = fs.openSync(temporary, 'wx')
    created = true
    fs.writeFileSync(descriptor, content)
    try {
      fs.fsyncSync(descriptor)
    } catch (error) {
      if (fsCode(error) !== 'ENOSYS' && fsCode(error) !== 'EINVAL') throw error
    }
    fs.closeSync(descriptor)
    descriptor = undefined
    fs.renameSync(temporary, target)
    return target
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor) } catch {}
    }
    if (created) {
      try { fs.rmSync(temporary, { force: true }) } catch (cleanup) {
        const wrapped = failure('EXPORT_TEMP_CLEANUP_FAILED', { tempPath: temporary }, error, cleanup)
        wrapped.cleanupCode = fsCode(cleanup)
        wrapped.committed = false
        throw wrapped
      }
    }
    if (fsCode(error) === 'EACCES' || fsCode(error) === 'EPERM' || fsCode(error) === 'EROFS') {
      throw refusal('EXPORT_DIR_NOT_WRITABLE', `не удалось записать файл экспорта: ${target}`, { path: target }, error)
    }
    throw error
  }
}

function writeFileExclusiveForDev(dir, name, content) {
  validateName(name)
  const directory = path.resolve(dir)
  validateDirectory(directory)
  const target = path.join(directory, name)
  let fd
  try {
    fd = fs.openSync(target, 'wx')
    fs.writeFileSync(fd, content)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    return target
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
    throw failure('EXPORT_WRITE_FAILED', { path: target }, error, null)
  }
}

// Обычный файл на месте цели. Ссылка, каталог или устройство «нашей прошлой
// выгрузкой» считаться не могут: такой объект не читаем как версию и не
// заменяем — вызывающий решает, писать ли рядом.
function readRegularFile(target) {
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch (error) {
    if (fsCode(error) === 'ENOENT' || fsCode(error) === 'ENOTDIR') return null
    throw error
  }
  if (!stat.isFile()) throw failure('EXPORT_TARGET_NOT_FILE', { path: target }, null, null)
  try {
    return { content: fs.readFileSync(target) }
  } catch (error) {
    if (fsCode(error) === 'ENOENT') return null
    throw error
  }
}

// Свободное имя рядом с занятым: favorites_15122026.md → favorites_15122026-2.md.
// Формат имени, который формирует вызывающий, не меняется — суффикс получает
// только конфликтная копия.
function suffixedName(name, index) {
  const dot = name.toLowerCase().endsWith('.md') ? name.length - 3 : name.length
  return `${name.slice(0, dot)}-${index}${name.slice(dot)}`
}

// Исключительная публикация: временный файл (wx + fsync) и жёсткая ссылка на
// целевое имя. linkSync сам падает EEXIST, поэтому существующий файл не
// перезаписывается даже при гонке; если ФС не умеет жёсткие ссылки — открытие
// цели с флагом wx. В обоих случаях чужое имя остаётся нетронутым.
function publishExclusive(temporary, target, content) {
  try {
    fs.linkSync(temporary, target)
    return
  } catch (error) {
    if (fsCode(error) === 'EEXIST') throw error
  }
  let descriptor
  let made = false
  try {
    descriptor = fs.openSync(target, 'wx')
    made = true
    fs.writeFileSync(descriptor, content)
    try {
      fs.fsyncSync(descriptor)
    } catch (error) {
      if (fsCode(error) !== 'ENOSYS' && fsCode(error) !== 'EINVAL') throw error
    }
    fs.closeSync(descriptor)
    descriptor = undefined
  } catch (error) {
    if (descriptor !== undefined) { try { fs.closeSync(descriptor) } catch {} }
    if (made) { try { fs.rmSync(target, { force: true }) } catch {} }
    throw error
  }
}

function atomicCreate(directory, name, content) {
  const target = path.join(directory, name)
  const suffix = crypto.randomBytes(6).toString('hex')
  const temporary = path.join(directory, `${name}.tmp-${process.pid}-${suffix}`)
  let descriptor
  try {
    descriptor = fs.openSync(temporary, 'wx')
    fs.writeFileSync(descriptor, content)
    try {
      fs.fsyncSync(descriptor)
    } catch (error) {
      if (fsCode(error) !== 'ENOSYS' && fsCode(error) !== 'EINVAL') throw error
    }
    fs.closeSync(descriptor)
    descriptor = undefined
    publishExclusive(temporary, target, content)
    return target
  } catch (error) {
    if (descriptor !== undefined) { try { fs.closeSync(descriptor) } catch {} }
    if (fsCode(error) === 'EACCES' || fsCode(error) === 'EPERM' || fsCode(error) === 'EROFS') {
      throw refusal('EXPORT_DIR_NOT_WRITABLE', `не удалось записать файл экспорта: ${target}`, { path: target }, error)
    }
    throw error
  } finally {
    try { fs.rmSync(temporary, { force: true }) } catch {}
  }
}

// Чужой одноимённый файл не перезаписываем: пишем рядом первым свободным
// суффиксом. Ни цель, ни её .prev при этом не читаются как наши версии и не
// изменяются.
function writeBeside(directory, name, content) {
  for (let index = 2; index <= 100; index++) {
    const candidate = suffixedName(name, index)
    try {
      return atomicCreate(directory, candidate, content)
    } catch (error) {
      if (fsCode(error) === 'EEXIST') continue
      throw error
    }
  }
  throw failure('EXPORT_NAME_CONFLICT', { path: path.join(directory, name) }, null, null)
}

function refuseForeign(directory, name, content, onConflict, code) {
  if (onConflict === 'suffix') return writeBeside(directory, name, content)
  throw failure(code, { path: path.join(directory, name) }, null, null)
}

function writeFileAtomic(dir, name, content, options = {}) {
  if (process.env.CHATHUB_DEV_DATA) return writeFileExclusiveForDev(dir, name, content)
  validateName(name)
  const directory = path.resolve(dir)
  validateDirectory(directory)
  // options.isOwn — предикат «это файл нашей выгрузки». Без него поведение
  // прежнее: перезапись с сохранением .prev. Для «Избранного» предикат задан,
  // а onConflict='suffix' запрещает затирать чужой одноимённый файл.
  const isOwn = options && typeof options.isOwn === 'function' ? options.isOwn : null
  const onConflict = options && options.onConflict === 'suffix' ? 'suffix' : 'error'
  const owned = state => !isOwn || isOwn(state.content.toString('utf8'))
  // Конечный объект проверяем ДО чтения предыдущей версии: только обычный
  // файл (не ссылка и не каталог) может считаться нашей прошлой выгрузкой.
  const existing = readRegularFile(path.join(directory, name))
  // Файла ещё нет — перезаписывать нечего, .prev не создаём.
  if (existing === null) return atomicReplace(directory, name, content)
  if (!owned(existing)) return refuseForeign(directory, name, content, onConflict, 'EXPORT_TARGET_FOREIGN')
  const previous = previousName(name)
  const backupPath = path.join(directory, previous)
  const oldBackup = readRegularFile(backupPath)
  // Чужой .prev тоже не трогаем: его содержимое не наша прошлая версия.
  if (oldBackup !== null && !owned(oldBackup)) return refuseForeign(directory, name, content, onConflict, 'EXPORT_PREV_FOREIGN')
  // Preserve the old generation independently before changing .prev. If rollback
  // fails, keep the recovery file and report both failures and its exact path.
  const recoveryName = `${previous}.recovery-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const recoveryPath = path.join(directory, recoveryName)
  const cleanupRecovery = error => {
    try { fs.rmSync(recoveryPath, { force: true }) } catch (cleanup) {
      const wrapped = failure('EXPORT_RECOVERY_CLEANUP_FAILED', { ...internalPaths(error), recoveryPath }, error, cleanup)
      wrapped.committed = false
      throw wrapped
    }
  }
  if (oldBackup !== null) {
    const fd = fs.openSync(recoveryPath, 'wx')
    try {
      try { fs.writeFileSync(fd, oldBackup.content); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    } catch (error) {
      // close may itself have failed before closing the descriptor.
      try { fs.closeSync(fd) } catch {}
      cleanupRecovery(error)
      throw error
    }
  }
  try {
    atomicReplace(directory, previous, existing.content)
  } catch (error) {
    if (oldBackup !== null) cleanupRecovery(error)
    throw error
  }
  let result
  try {
    result = atomicReplace(directory, name, content)
  } catch (error) {
    try {
      if (oldBackup === null) fs.rmSync(backupPath, { force: true })
      else fs.renameSync(recoveryPath, backupPath)
    } catch (rollback) {
      const wrapped = failure('EXPORT_ROLLBACK_FAILED', { ...internalPaths(error), ...(oldBackup === null ? {} : { recoveryPath }) }, error, rollback)
      wrapped.committed = false
      throw wrapped
    }
    throw error
  }
  if (oldBackup !== null) {
    try { fs.rmSync(recoveryPath, { force: true }) } catch (error) {
      const warning = failure('EXPORT_RECOVERY_CLEANUP_FAILED', { path: result, recoveryPath }, null, error)
      warning.committed = true
      warning.path = result
      warning.recoveryPath = recoveryPath
      warning.cleanupCode = fsCode(error)
      internal.set(warning, { ...internal.get(warning), committed: true, cleanupCode: warning.cleanupCode })
      throw warning
    }
  }
  return result
}

module.exports = { writeFileAtomic, previousName, describeWriteError }
