// P3-04: сведения о выпуске (версия и хеши) и их проверка.
//
// Важно различать два разных утверждения:
//   1) целостность — файлы совпадают с опубликованной аттестацией;
//   2) авторство — аттестацию подписал владелец ключа, которому доверяет
//      проверяющий.
// SHA-256 сам по себе доказывает только (1). Если хеш и артефакт созданы одной
// сборкой, сравнение с этим хешем не доказывает, кто выпустил файлы. Поэтому
// отчёт отдельно фиксирует `authorshipProven` и никогда не называет локальный
// хеш «подписью издателя».
//
// Подпись (когда есть инфраструктура): Ed25519, отдельный файл
// RELEASE-ATTESTATION.json.sig. Для доказательства авторства публичный ключ
// должен быть получен проверяющим вне поставки (--public-key) — ключ,
// выведенный из того же приватного ключа при сборке, помечается как
// `local-derived` и авторства не доказывает.
//
// Authenticode проверяется после изменения ресурсов exe: rcedit меняет PE-файл
// и делает прежнюю подпись Electron недействительной, поэтому статус
// фиксируется у итогового ChatHub.exe. Без собственного сертификата статус
// будет NotSigned — это честный результат, а не «подписано».

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const ATTESTATION_SCHEMA = 1
export const SIGNATURE_SCHEMA = 1

export const MANUAL_PROCESS = Object.freeze([
  'Собрать архив вручную: npm run package:portable (автообновления и публикации из сборки нет).',
  'Опубликовать рядом с архивом RELEASE-ATTESTATION.json, RELEASE-VERIFICATION.json и <архив>.sha256; при наличии ключа — ещё RELEASE-ATTESTATION.json.sig.',
  'Передать отпечаток публичного ключа (SHA-256 SPKI) по независимому от поставки каналу: без этого подпись не доказывает авторство.',
  'Проверить копию: node scripts/verify-release.mjs --attestation dist/RELEASE-ATTESTATION.json --root dist/ChatHub-<версия>-win64 [--public-key <путь>].'
])

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

// Детерминированная сериализация: ключи объектов сортируются, массивы
// сохраняют порядок (он задан сборкой). Подпись считается по этой форме,
// поэтому переформатирование JSON не ломает проверку.
export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalize(value[key])
    return sorted
  }
  return value
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value))
}

export async function hashFile(filePath) {
  const bytes = await readFile(filePath)
  return { sha256: sha256Bytes(bytes), bytes: bytes.length }
}

// Обход каталога приложения: только обычные файлы и каталоги, отсортировано.
// Символическая ссылка внутри поставки — ошибка: она делает состав неявным.
export async function collectTree(rootDir) {
  const files = []
  const walk = async (dir, prefix) => {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(absolute, relative)
      else if (entry.isFile()) {
        const hashed = await hashFile(absolute)
        files.push({ path: relative, sha256: hashed.sha256, bytes: hashed.bytes })
      } else {
        throw new Error(`RELEASE_TREE_UNSUPPORTED: не файл и не каталог: ${relative}`)
      }
    }
  }
  await walk(rootDir, '')
  return files
}

export function signCanonical(canonical, privateKeyPem) {
  const privateKey = createPrivateKey(privateKeyPem)
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('RELEASE_SIGNING_KEY_NOT_ED25519')
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64')
  const publicKey = createPublicKey(privateKey)
  const der = publicKey.export({ type: 'spki', format: 'der' })
  return { algorithm: 'ed25519', signature, publicKeySha256: sha256Bytes(der) }
}

export function publicKeyFingerprint(publicKeyPem) {
  const key = createPublicKey(publicKeyPem)
  return sha256Bytes(key.export({ type: 'spki', format: 'der' }))
}

export function verifyCanonical(canonical, signatureBase64, publicKeyPem) {
  const publicKey = createPublicKey(publicKeyPem)
  const der = publicKey.export({ type: 'spki', format: 'der' })
  let valid = false
  try {
    valid = verify(null, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(signatureBase64, 'base64'))
  } catch {
    valid = false
  }
  return { valid, publicKeySha256: sha256Bytes(der) }
}

// Authenticode итогового exe. Ошибка/недоступность PowerShell — это
// `checked: false`, а не «подписано»: отчёт не должен додумывать статус.
export function readAuthenticode(filePath, { execFileImpl = execFile } = {}) {
  return new Promise(resolve => {
    const target = typeof filePath === 'string' ? filePath : ''
    if (process.platform !== 'win32') {
      resolve({ checked: false, status: 'Unsupported', publisher: '' })
      return
    }
    if (!target || /[\x00-\x1f\x7f]/.test(target)) {
      resolve({ checked: false, status: 'InvalidPath', publisher: '' })
      return
    }
    const literal = target.replace(/'/g, "''")
    const script = "$ErrorActionPreference='SilentlyContinue'; " +
      "$s=Get-AuthenticodeSignature -LiteralPath '" + literal + "'; " +
      "if ($s) { [pscustomobject]@{ Status=[string]$s.Status; " +
      "Subject=if ($s.SignerCertificate) { [string]$s.SignerCertificate.Subject } else { '' } } | ConvertTo-Json -Compress }"
    try {
      const child = execFileImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024 },
        (error, stdout) => {
          if (error) {
            resolve({ checked: false, status: 'Unavailable', publisher: '' })
            return
          }
          let parsed
          try { parsed = JSON.parse(String(stdout || '').trim()) } catch { parsed = null }
          if (!parsed) {
            resolve({ checked: false, status: 'Unavailable', publisher: '' })
            return
          }
          const status = typeof parsed.Status === 'string' && parsed.Status ? parsed.Status : 'Unknown'
          const publisher = typeof parsed.Subject === 'string' ? parsed.Subject.trim() : ''
          resolve({ checked: true, status, publisher })
        }
      )
      if (child && typeof child.on === 'function') child.on('error', () => resolve({ checked: false, status: 'Unavailable', publisher: '' }))
    } catch {
      resolve({ checked: false, status: 'Unavailable', publisher: '' })
    }
  })
}

function uniqueList(items) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    if (typeof item !== 'string' || !item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

// Пути из аттестации не должны выводить проверку за пределы поставки:
// только относительные имена с прямыми слэшами, без «..».
function attestationRelative(value, code) {
  if (typeof value !== 'string' || !value || value.includes('\x00') || value.includes('\\') ||
      path.posix.isAbsolute(value) || path.win32.isAbsolute(value) ||
      value.split('/').some(part => part === '..' || part === '')) {
    throw new Error(code)
  }
  return value
}

function attestationBaseName(value, code) {
  const name = attestationRelative(value, code)
  if (name.includes('/')) throw new Error(code)
  return name
}

function buildLimitations({ integrityVerified, signatureStatus, signatureKeySource, authenticode, expectedPublisher }) {
  const limits = [
    'SHA-256 подтверждает только совпадение файлов с этой аттестацией. Совпадение хешей из одного источника не доказывает авторство.',
    'Аттестация не является инструкцией доверия: её нужно получить по каналу, которому доверяет проверяющий.'
  ]
  if (!integrityVerified) limits.push('Целостность не подтверждена: хотя бы один файл не совпал с аттестацией.')
  if (signatureStatus === 'absent') limits.push('Инфраструктуры подписи нет: аттестация не подписана, авторизация не заявляется, выпуск ручной.')
  if (signatureStatus === 'not-checked') limits.push('Подпись присутствует, но публичный ключ не передан проверяющим — проверить авторство нельзя.')
  if (signatureStatus === 'invalid') limits.push('Подпись недействительна: аттестация изменена или подписана другим ключом.')
  if (signatureStatus === 'verified' && signatureKeySource === 'local-derived') limits.push('Публичный ключ выведен из ключа подписи в этой же сборке: для авторства нужен независимо полученный ключ.')
  if (authenticode && authenticode.checked && authenticode.status !== 'Valid') limits.push(`Authenticode итогового exe: ${authenticode.status || 'Unknown'}; подпись издателя не подтверждена.`)
  if (authenticode && authenticode.checked && authenticode.status === 'Valid' && !expectedPublisher) limits.push('Authenticode действителен, но ожидаемый издатель не задан — издатель не подтверждён.')
  if (authenticode && authenticode.checked && authenticode.status === 'Valid' && expectedPublisher && !authenticode.publisherMatches) limits.push('Authenticode действителен, но издатель не совпал с ожидаемым.')
  return uniqueList(limits)
}

// Проверка уже опубликованной аттестации. Ничего не пишет; возвращает отчёт,
// в котором каждое поле — измеренный факт или явная причина отсутствия проверки.
export async function verifyRelease({
  attestationPath,
  rootDir,
  publicKeyPem = '',
  publicKeyTrust = 'verifier',
  expectedPublisher = '',
  runtimeChecks = [],
  readAuthenticodeImpl = readAuthenticode,
  verifiedAt = new Date().toISOString()
} = {}) {
  const resolvedAttestation = path.resolve(String(attestationPath || ''))
  const resolvedRoot = path.resolve(String(rootDir || ''))
  if (!attestationPath || !rootDir) throw new Error('RELEASE_VERIFY_INPUT_MISSING')
  const attestationBytes = await readFile(resolvedAttestation)
  const attestation = JSON.parse(attestationBytes.toString('utf8'))
  if (!attestation || typeof attestation !== 'object') throw new Error('RELEASE_ATTESTATION_INVALID')
  if (attestation.schemaVersion !== ATTESTATION_SCHEMA) throw new Error('RELEASE_ATTESTATION_SCHEMA_UNSUPPORTED')
  const canonical = canonicalJson(attestation)
  const artifacts = attestation.artifacts || {}
  const appRoot = attestationRelative(artifacts.appRoot && typeof artifacts.appRoot === 'string' ? artifacts.appRoot : 'resources/app', 'RELEASE_APP_ROOT_INVALID')
  const checks = []
  const mismatches = []
  const missingFiles = []
  const extraFiles = []

  const compareFile = async (id, filePath, expected, extra = {}) => {
    const record = { id, status: 'fail', path: extra.path || path.basename(filePath), expected: expected && expected.sha256, ...extra }
    let actual = null
    try { actual = await hashFile(filePath) } catch { actual = null }
    record.actual = actual ? actual.sha256 : null
    if (actual && expected && actual.sha256 === expected.sha256 && actual.bytes === expected.bytes) {
      record.status = 'pass'
    } else if (!actual) {
      missingFiles.push(record.path)
    } else {
      mismatches.push({ path: record.path, expected: record.expected, actual: record.actual })
    }
    checks.push(record)
    return record
  }

  if (artifacts.archive && artifacts.archive.path) {
    const archiveName = attestationBaseName(artifacts.archive.path, 'RELEASE_ARCHIVE_PATH_INVALID')
    const archivePath = path.resolve(path.dirname(resolvedAttestation), archiveName)
    await compareFile('archive-sha256', archivePath, artifacts.archive, { path: archiveName })
  } else {
    checks.push({ id: 'archive-sha256', status: 'fail', path: '', expected: null, actual: null })
    missingFiles.push('archive')
  }

  if (artifacts.launcher && artifacts.launcher.path) {
    const launcherName = attestationBaseName(artifacts.launcher.path, 'RELEASE_LAUNCHER_PATH_INVALID')
    await compareFile('launcher-sha256-after-resource-edit', path.join(resolvedRoot, launcherName), artifacts.launcher, {
      path: launcherName,
      resourcesEdited: artifacts.launcher.resourcesEdited === true
    })
  } else {
    checks.push({ id: 'launcher-sha256-after-resource-edit', status: 'fail', path: 'ChatHub.exe', expected: null, actual: null })
    missingFiles.push('launcher')
  }

  const expectedApp = new Map((Array.isArray(artifacts.appFiles) ? artifacts.appFiles : [])
    .filter(item => item && typeof item.path === 'string')
    .map(item => [attestationRelative(item.path, 'RELEASE_APP_FILE_PATH_INVALID'), item]))
  let actualApp = []
  try {
    actualApp = await collectTree(path.join(resolvedRoot, appRoot))
  } catch {
    actualApp = []
  }
  const actualAppMap = new Map(actualApp.map(item => [item.path, item]))
  for (const [relative, expected] of expectedApp) {
    const actual = actualAppMap.get(relative)
    if (!actual) {
      missingFiles.push(`${appRoot}/${relative}`)
      mismatches.push({ path: `${appRoot}/${relative}`, expected: expected.sha256, actual: null })
    } else if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) {
      mismatches.push({ path: `${appRoot}/${relative}`, expected: expected.sha256, actual: actual.sha256 })
    }
  }
  for (const relative of actualAppMap.keys()) {
    if (!expectedApp.has(relative)) extraFiles.push(`${appRoot}/${relative}`)
  }
  const appFilesOk = mismatches.length === 0 && missingFiles.length === 0 && extraFiles.length === 0
  checks.push({
    id: 'app-files-sha256',
    status: appFilesOk ? 'pass' : 'fail',
    files: expectedApp.size,
    checked: actualAppMap.size,
    mismatches: mismatches.length,
    missing: missingFiles.length,
    extra: extraFiles.length
  })

  const normalizedRuntimeChecks = (Array.isArray(runtimeChecks) ? runtimeChecks : [])
    .filter(item => item && typeof item === 'object' && typeof item.id === 'string')
    .map(item => ({ ...item }))
  for (const item of normalizedRuntimeChecks) checks.push(item)

  const integrityVerified = appFilesOk && checks.every(item => item.status !== 'fail')

  let signature = {
    present: false,
    status: 'absent',
    verified: null,
    algorithm: null,
    publicKeySha256: null,
    keySource: null,
    reason: 'NO_SIGNING_INFRASTRUCTURE'
  }
  const signaturePath = `${resolvedAttestation}.sig`
  let signatureBytes = null
  try {
    signatureBytes = await readFile(signaturePath)
  } catch {
    signatureBytes = null
  }
  if (signatureBytes) {
    signature.present = true
    let header = null
    try {
      header = JSON.parse(signatureBytes.toString('utf8'))
    } catch {
      header = null
    }
    if (!header || typeof header.signature !== 'string' || header.algorithm !== 'ed25519') {
      signature.status = 'invalid'
      signature.verified = false
      signature.reason = 'SIGNATURE_UNREADABLE'
    } else {
      signature.algorithm = header.algorithm
      signature.publicKeySha256 = typeof header.publicKeySha256 === 'string' ? header.publicKeySha256 : null
      if (!publicKeyPem) {
        signature.status = 'not-checked'
        signature.reason = 'PUBLIC_KEY_NOT_PROVIDED'
      } else {
        const outcome = verifyCanonical(canonical, header.signature, publicKeyPem)
        const keyMatches = !signature.publicKeySha256 || signature.publicKeySha256 === outcome.publicKeySha256
        signature.verified = outcome.valid === true && keyMatches
        signature.status = signature.verified ? 'verified' : 'invalid'
        signature.keySource = publicKeyTrust === 'local-derived' ? 'local-derived' : 'verifier'
        signature.reason = signature.verified ? 'SIGNATURE_VALID' : (keyMatches ? 'SIGNATURE_INVALID' : 'PUBLIC_KEY_MISMATCH')
      }
    }
  }

  const launcherRecord = checks.find(item => item.id === 'launcher-sha256-after-resource-edit')
  const authenticodePath = launcherRecord && artifacts.launcher && artifacts.launcher.path
    ? path.join(resolvedRoot, artifacts.launcher.path)
    : ''
  const authenticodeRaw = authenticodePath
    ? await readAuthenticodeImpl(authenticodePath)
    : { checked: false, status: 'NotChecked', publisher: '' }
  const authenticode = {
    checked: authenticodeRaw.checked === true,
    status: authenticodeRaw.status || 'Unknown',
    publisher: authenticodeRaw.checked === true ? String(authenticodeRaw.publisher || '') : '',
    publisherPinned: Boolean(expectedPublisher),
    publisherMatches: authenticodeRaw.checked === true && Boolean(expectedPublisher)
      ? String(authenticodeRaw.publisher || '') === expectedPublisher
      : null
  }

  let authorshipProven = false
  let basis = 'local-build'
  if (integrityVerified && signature.status === 'verified' && signature.keySource === 'verifier') {
    authorshipProven = true
    basis = 'attestation-signature-verified-with-verifier-key'
  } else if (integrityVerified && authenticode.checked && authenticode.status === 'Valid' && expectedPublisher && authenticode.publisherMatches === true) {
    authorshipProven = true
    basis = 'authenticode-publisher-verified'
  } else if (signature.status === 'verified') {
    basis = 'attestation-signature-checked-with-derived-key'
  } else if (signature.status === 'invalid') {
    basis = 'signature-invalid'
  } else if (signature.status === 'not-checked') {
    basis = 'signature-not-checked'
  } else if (authenticode.checked && authenticode.status === 'Valid') {
    basis = 'authenticode-valid-publisher-unpinned'
  }

  const report = {
    schemaVersion: 1,
    report: 'release-verification',
    verifiedAt,
    product: String(attestation.product || ''),
    version: String(attestation.version || ''),
    platform: String(attestation.platform || ''),
    releaseMode: String(attestation.build && attestation.build.mode ? attestation.build.mode : 'manual'),
    attestation: {
      path: path.basename(resolvedAttestation),
      sha256: sha256Bytes(attestationBytes)
    },
    artifact: artifacts.archive
      ? { archive: String(artifacts.archive.path || ''), sha256: String(artifacts.archive.sha256 || ''), bytes: Number(artifacts.archive.bytes) || 0 }
      : null,
    checks,
    integrity: {
      verified: integrityVerified,
      checkedFiles: 1 + 1 + expectedApp.size,
      mismatches,
      missingFiles: uniqueList(missingFiles),
      extraFiles: uniqueList(extraFiles)
    },
    signature,
    authenticode,
    provenance: {
      kind: String(attestation.provenance && attestation.provenance.kind ? attestation.provenance.kind : 'local-build'),
      authorshipProven,
      basis,
      claims: integrityVerified
        ? ['версия и SHA-256 файлов совпадают с опубликованной аттестацией']
        : ['совпадение версии и хешей с аттестацией не подтверждено'],
      limitations: buildLimitations({
        integrityVerified,
        signatureStatus: signature.status,
        signatureKeySource: signature.keySource,
        authenticode,
        expectedPublisher
      })
    },
    authorization: authorshipProven ? 'verified' : 'not-claimed',
    manualRelease: !(attestation.build && attestation.build.mode === 'automated'),
    manualProcess: MANUAL_PROCESS.slice(),
    ok: integrityVerified && signature.status !== 'invalid' && normalizedRuntimeChecks.every(item => item.status !== 'fail')
  }
  return report
}

// Сборка + подпись + немедленная проверка записанного результата. Подпись
// считается по итоговому launcherSha256 (после rcedit) и хешам архива/файлов.
// Отчёт пишется всегда, даже если проверка не прошла: это улика, а не GUI.
export async function writeReleaseAttestation({
  distDir,
  rootDir,
  archivePath,
  launcherPath,
  appDir,
  appRoot = 'resources/app',
  product,
  version,
  platform,
  build = {},
  runtimeChecks = [],
  signingKeyPem = '',
  trustedPublicKeyPem = '',
  expectedPublisher = '',
  createdAt = new Date().toISOString(),
  readAuthenticodeImpl = readAuthenticode
} = {}) {
  for (const [name, value] of Object.entries({ distDir, rootDir, archivePath, launcherPath, appDir, product, version, platform })) {
    if (typeof value !== 'string' || !value) throw new Error(`RELEASE_ATTESTATION_INPUT_MISSING: ${name}`)
  }
  const archive = await hashFile(archivePath)
  const launcher = await hashFile(launcherPath)
  const appFiles = await collectTree(appDir)
  const attestation = {
    schemaVersion: ATTESTATION_SCHEMA,
    product,
    version,
    platform,
    createdAt,
    build: {
      mode: build.mode === 'automated' ? 'automated' : 'manual',
      builder: typeof build.builder === 'string' ? build.builder : '',
      node: typeof build.node === 'string' ? build.node : process.version,
      electron: typeof build.electron === 'string' ? build.electron : ''
    },
    artifacts: {
      archive: { path: path.basename(archivePath), sha256: archive.sha256, bytes: archive.bytes },
      launcher: { path: path.basename(launcherPath), sha256: launcher.sha256, bytes: launcher.bytes, resourcesEdited: true },
      appRoot,
      appFiles
    },
    provenance: {
      kind: 'local-build',
      note: 'SHA-256 описывает состав этой сборки. Аттестация не доказывает авторство без подписи независимым ключом; локальный хеш не является подписью издателя.'
    }
  }
  const canonical = canonicalJson(attestation)
  const attestationPath = path.join(distDir, 'RELEASE-ATTESTATION.json')
  const signaturePath = `${attestationPath}.sig`
  let signatureHeader = null
  if (signingKeyPem) {
    signatureHeader = signCanonical(canonical, signingKeyPem)
    await writeFile(signaturePath, JSON.stringify({
      schemaVersion: SIGNATURE_SCHEMA,
      algorithm: signatureHeader.algorithm,
      publicKeySha256: signatureHeader.publicKeySha256,
      signature: signatureHeader.signature
    }, null, 2) + '\n', 'utf8')
  } else {
    // Старая подпись от прошлой сборки не должна пережить пересборку без ключа.
    await rm(signaturePath, { force: true })
  }
  await writeFile(attestationPath, JSON.stringify(attestation, null, 2) + '\n', 'utf8')

  // Проверяем именно записанные файлы: подпись и хеши должны сходиться после
  // изменения ресурсов exe, а не только в памяти сборщика.
  let verificationKey = trustedPublicKeyPem
  let keyTrust = 'verifier'
  if (!verificationKey && signingKeyPem) {
    // Немедленная самопроверка: публичная часть выведена из того же ключа.
    // Это ловит повреждение записи, но авторства не доказывает.
    verificationKey = createPublicKey(createPrivateKey(signingKeyPem)).export({ type: 'spki', format: 'pem' })
    keyTrust = 'local-derived'
  }
  const report = await verifyRelease({
    attestationPath,
    rootDir,
    publicKeyPem: verificationKey,
    publicKeyTrust: keyTrust,
    expectedPublisher,
    runtimeChecks,
    readAuthenticodeImpl
  })
  const reportPath = path.join(distDir, 'RELEASE-VERIFICATION.json')
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  return { attestationPath, signaturePath: signatureHeader ? signaturePath : '', reportPath, report }
}
