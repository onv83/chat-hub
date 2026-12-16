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
  fsOps = defaultFsOps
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
  try {
    const saved = JSON.parse(await readFile(marker, 'utf8'))
    const targetBytes = await readFile(target)
    if (saved?.sourceSha256 === sourceHash && saved?.launcherSha256 === sha256(targetBytes) && saved?.brandingSha256 === brandingHash && saved?.version === 3) return target
  } catch {}

  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  const markerTemporary = `${marker}.${process.pid}.${Date.now()}.tmp`
  const backup = `${target}.${process.pid}.${Date.now()}.bak`
  // Windows/антивирус может держать только что переименованный exe: снятие
  // бэкапа повторяем, иначе успешная замена обрывается на EPERM.
  const removeBackup = async (attempts = 20) => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        await rm(backup, { force: true })
        return
      } catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt === attempts - 1) throw error
        await new Promise(resolve => setTimeout(resolve, 250))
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
        }
      }
      throw error
    }
    await writeFile(markerTemporary, JSON.stringify({ version: 3, sourceSha256: sourceHash, launcherSha256: launcherHash, brandingSha256: brandingHash }) + '\n', 'utf8')
    await rm(marker, { force: true })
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
    await rm(temporary, { force: true }).catch(() => {})
    await rm(markerTemporary, { force: true }).catch(() => {})
    if (!restoreBackup) await removeBackup().catch(() => {})
  }
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  const launcher = await ensureBrandedLauncher()
  console.log(JSON.stringify({ launcher }))
}
