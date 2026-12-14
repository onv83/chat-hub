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

function validateName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.includes('/') || name.includes('\\') || name.includes('..') || path.isAbsolute(name) || path.win32.isAbsolute(name) || path.posix.isAbsolute(name)) {
    throw new Error('EXPORT_NAME_INVALID: имя файла должно быть простым относительным именем без «..»')
  }
}

function validateDirectory(dir) {
  let stat
  try {
    stat = fs.statSync(dir)
  } catch (error) {
    if (fsCode(error) === 'ENOENT' || fsCode(error) === 'ENOTDIR') {
      throw new Error(`EXPORT_DIR_MISSING: каталог экспорта не существует: ${dir}`)
    }
    if (fsCode(error) === 'EACCES' || fsCode(error) === 'EPERM') {
      throw new Error(`EXPORT_DIR_NOT_WRITABLE: нет доступа к каталогу экспорта: ${dir}`)
    }
    throw error
  }
  if (!stat.isDirectory()) throw new Error(`EXPORT_DIR_NOT_DIR: путь экспорта не является каталогом: ${dir}`)
  try {
    fs.accessSync(dir, fs.constants.W_OK)
  } catch {
    throw new Error(`EXPORT_DIR_NOT_WRITABLE: каталог экспорта недоступен на запись: ${dir}`)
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
      throw new Error(`EXPORT_DIR_NOT_WRITABLE: не удалось записать файл экспорта: ${target}`)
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

function writeFileAtomic(dir, name, content) {
  if (process.env.CHATHUB_DEV_DATA) return writeFileExclusiveForDev(dir, name, content)
  validateName(name)
  const directory = path.resolve(dir)
  validateDirectory(directory)
  // Перед перезаписью существующего файла сохраняем его копию: если новый
  // прогон окажется хуже (усечённый чат), у человека останется прежняя версия.
  let existing = null
  try {
    existing = fs.readFileSync(path.join(directory, name))
  } catch (error) {
    // Файла ещё нет — перезаписывать нечего, .prev не создаём.
    if (fsCode(error) !== 'ENOENT') throw error
  }
  if (existing === null) return atomicReplace(directory, name, content)
  const previous = previousName(name)
  const backupPath = path.join(directory, previous)
  let oldBackup = null
  try { oldBackup = fs.readFileSync(backupPath) } catch (error) {
    if (fsCode(error) !== 'ENOENT') throw error
  }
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
      try { fs.writeFileSync(fd, oldBackup); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    } catch (error) {
      // close may itself have failed before closing the descriptor.
      try { fs.closeSync(fd) } catch {}
      cleanupRecovery(error)
      throw error
    }
  }
  try {
    atomicReplace(directory, previous, existing)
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
