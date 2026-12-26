import { copyFile, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const resolveNativeElectron = () => require('electron')
const defaultIconPath = path.join(root, 'build', 'icon.ico')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const defaultFsOps = { copyFile, readFile, rename, rm, stat, writeFile }

// rcedit 5.x — ESM-обёртка над одноимённым exe. В офлайн-окружении её
// транзитивная зависимость cross-spawn-windows-exe может отсутствовать; сам
// бинарник лежит в пакете. Тогда вызываем бинарник напрямую с теми же
// аргументами: проверки хешей после правки ресурсов не ослабляются.
function rceditArguments(target, options) {
  const args = [target]
  for (const name of ['version-string', 'resource-string']) {
    if (!options[name]) continue
    for (const [key, value] of Object.entries(options[name])) args.push(`--set-${name}`, key, value)
  }
  for (const name of ['file-version', 'product-version', 'icon', 'requested-execution-level']) {
    if (options[name]) args.push(`--set-${name}`, options[name])
  }
  if (options['application-manifest']) args.push('--application-manifest', options['application-manifest'])
  return args
}

async function editResourcesWithBinary(target, options) {
  const executable = path.join(root, 'node_modules', 'rcedit', 'bin', process.arch === 'x64' ? 'rcedit-x64.exe' : 'rcedit.exe')
  await stat(executable)
  const args = rceditArguments(target, options)
  await new Promise((resolve, reject) => {
    execFile(executable, args, { windowsHide: true }, (error, stdout, stderr) => {
      if (!error) { resolve(); return }
      const detail = String(stderr || stdout || error.message || '').trim().slice(0, 300)
      reject(new Error(`rcedit failed: ${detail || error.code || 'unknown error'}`))
    })
  })
}

const defaultEditResources = async (target, options) => {
  try {
    const { rcedit } = await import('rcedit')
    await rcedit(target, options)
  } catch (error) {
    const missingDependency = error && error.code === 'ERR_MODULE_NOT_FOUND' &&
      /cross-spawn-windows-exe/.test(String(error.message || ''))
    if (!missingDependency) throw error
    await editResourcesWithBinary(target, options)
  }
}

export async function ensureBrandedLauncher({
  platform = process.platform,
  resolveElectron = resolveNativeElectron,
  editResources = defaultEditResources,
  iconPath = defaultIconPath,
  fsOps = defaultFsOps,
  lockTimeoutMs = 30000,
  lockRetryMs = 100,
  lockStaleMs = 10 * 60 * 1000,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now()
} = {}) {
  const { copyFile, readFile, rename, rm, stat, writeFile } = fsOps
  const source = await Promise.resolve().then(resolveElectron)
  if (typeof source !== 'string' || !source) throw new Error('Electron resolver returned no executable path')
  if (platform !== 'win32') return source

  const sourceName = path.basename(source).toLowerCase()
  if (sourceName === 'chathub.exe') return source
  if (sourceName !== 'electron.exe') throw new Error(`Unexpected Windows Electron launcher: ${source}`)
  const sourceBytes = await readFile(source)
  const sourceHash = sha256(sourceBytes)
  // Локальный маркер кеша, а не происхождение. Совпадение sourceSha256 /
  // launcherSha256 / brandingSha256 значит только «этот файл создан из этого
  // electron.exe с этой иконкой на этой машине». Это не подпись и не
  // доказательство авторства: сведения о выпуске живут в
  // dist/RELEASE-ATTESTATION.json и проверяются отдельно.
  const versionStrings = {
    FileDescription: 'ChatHub',
    ProductName: 'ChatHub',
    InternalName: 'ChatHub',
    OriginalFilename: 'ChatHub.exe'
  }
  const iconHash = sha256(await readFile(iconPath))
  const brandingHash = sha256(JSON.stringify({ iconHash, versionStrings }))
  const directory = path.dirname(source)
  const target = path.join(directory, 'ChatHub.exe')
  const marker = path.join(directory, '.chathub-launcher.json')
  const lock = path.join(directory, '.chathub-launcher.lock')
  const lockToken = `${process.pid}:${now()}:${Math.random().toString(36).slice(2)}`

  const readCachedLauncher = async () => {
    try {
      const saved = JSON.parse(await readFile(marker, 'utf8'))
      const targetBytes = await readFile(target)
      if (saved?.sourceSha256 === sourceHash && saved?.launcherSha256 === sha256(targetBytes) && saved?.brandingSha256 === brandingHash && saved?.version === 3) return target
    } catch {}
    return null
  }

  // Single-flight: два процесса не должны одновременно двигать ChatHub.exe.
  // Lock создаётся атомарно (flag wx). Пока lock занят, ждём готовый кеш или
  // выходим без единого переименования.
  const tryAcquireLock = async () => {
    try {
      await writeFile(lock, JSON.stringify({ pid: process.pid, token: lockToken, createdAt: now() }) + '\n', { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      return false
    }
    // Подтверждаем владение: даже упрощённый fsOps без wx-семантики не даст
    // двум процессам одновременно пройти в критическую секцию.
    try {
      const saved = JSON.parse(await readFile(lock, 'utf8'))
      return saved?.token === lockToken
    } catch {
      return false
    }
  }
  const lockIsStale = async () => {
    try {
      let createdAt = 0
      try {
        const saved = JSON.parse(await readFile(lock, 'utf8'))
        createdAt = Number(saved?.createdAt) || 0
      } catch {}
      if (!createdAt) {
        const info = await stat(lock)
        createdAt = Number(info?.mtimeMs) || 0
      }
      return createdAt > 0 && now() - createdAt > lockStaleMs
    } catch {
      return false
    }
  }
  const releaseLock = async () => {
    try {
      const saved = JSON.parse(await readFile(lock, 'utf8'))
      if (saved?.token !== lockToken) return
    } catch {
      return
    }
    try { await rm(lock, { force: true }) } catch {}
  }
  const existingTarget = async () => {
    try {
      await stat(target)
      return target
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      return null
    }
  }

  const cached = await readCachedLauncher()
  if (cached) return cached

  let lockHeld = false
  try {
    const waitBudget = Math.max(0, Number(lockTimeoutMs) || 0)
    const retryDelay = Math.max(0, Number(lockRetryMs) || 0)
    const deadline = now() + waitBudget
    // Даже с подменёнными часами/сном ожидание ограничено числом итераций.
    const maxWaits = waitBudget === 0 ? 0 : Math.min(10000, Math.max(1, Math.ceil(waitBudget / Math.max(1, retryDelay))))
    let waits = 0
    while (!lockHeld) {
      lockHeld = await tryAcquireLock()
      if (lockHeld) break
      const ready = await readCachedLauncher()
      if (ready) return ready
      if (await lockIsStale()) {
        try { await rm(lock, { force: true }) } catch {}
        continue
      }
      if (now() >= deadline || waits >= maxWaits) {
        // Чужой процесс ещё брендирует: не трогаем target/backup/marker.
        return await existingTarget() || source
      }
      waits += 1
      await sleep(retryDelay)
    }
    // Пока ждали lock, другой процесс мог успешно завершить брендирование.
    const afterLock = await readCachedLauncher()
    if (afterLock) return afterLock

    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
    const markerTemporary = `${marker}.${process.pid}.${Date.now()}.tmp`
    const backup = `${target}.${process.pid}.${Date.now()}.bak`
    // Windows/антивирус может держать только что переименованный exe: снятие
    // бэкапа повторяем, иначе успешная замена обрывается на EPERM. Но если
    // target исчез, последний рабочий backup не удаляем.
    const removeBackup = async (attempts = 20) => {
      try {
        await stat(target)
      } catch (error) {
        if (error?.code === 'ENOENT') return
        throw error
      }
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          await rm(backup, { force: true })
          return
        } catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt === attempts - 1) throw error
          await sleep(250)
        }
      }
    }
    let restoreBackup = false
    try {
      await rm(temporary, { force: true })
      await rm(markerTemporary, { force: true })
      await rm(backup, { force: true })
      await copyFile(source, temporary)
      if (sha256(await readFile(temporary)) !== sourceHash) throw new Error('Branded launcher temporary copy verification failed')
      await editResources(temporary, {
        icon: iconPath,
        'version-string': versionStrings
      })
      const launcherHash = sha256(await readFile(temporary))
      // Новый маркер готовим ДО замены target. Старый маркер не удаляем:
      // rename ниже атомарно заменит его только после установки нового exe.
      await writeFile(markerTemporary, JSON.stringify({ version: 3, sourceSha256: sourceHash, launcherSha256: launcherHash, brandingSha256: brandingHash }) + '\n', 'utf8')
      // Кеш инвалидируется по локальным хешам. Это идентичность копии, не
      // авторство: хеш из того же источника не доказывает, кто выпустил файл.
      let hasTarget = false
      try {
        await stat(target)
        hasTarget = true
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      if (hasTarget) {
        await rename(target, backup)
        restoreBackup = true
      }
      try {
        await rename(temporary, target)
        restoreBackup = false
      } catch (error) {
        if (restoreBackup) {
          try {
            await rename(backup, target)
            restoreBackup = false
          } catch (rollbackError) {
            error.rollbackError = rollbackError
            try {
              await copyFile(backup, target)
              restoreBackup = false
            } catch (copyError) {
              error.rollbackCopyError = copyError
            }
          }
        }
        throw error
      }
      await rename(markerTemporary, marker)
      await removeBackup()
      return target
    } finally {
      if (restoreBackup) {
        try {
          await rename(backup, target)
          restoreBackup = false
        } catch {}
      }
      if (restoreBackup) {
        try {
          await copyFile(backup, target)
          restoreBackup = false
        } catch {}
      }
      await rm(temporary, { force: true }).catch(() => {})
      await rm(markerTemporary, { force: true }).catch(() => {})
      if (!restoreBackup) await removeBackup().catch(() => {})
    }
  } finally {
    if (lockHeld) await releaseLock()
  }
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  const launcher = await ensureBrandedLauncher()
  console.log(JSON.stringify({ launcher }))
}
