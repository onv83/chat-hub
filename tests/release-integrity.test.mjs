// P3-04: проверка поставки без внешних сервисов и честный отчёт о выпуске.
//
// Тесты намеренно разделяют два утверждения:
//   - целостность (хеши совпали с аттестацией);
//   - авторство (подпись проверена независимым ключом или Authenticode
//     действителен для заранее заданного издателя).
// Ни один тест не принимает совпадение локального хеша за авторство.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  canonicalJson,
  verifyRelease,
  writeReleaseAttestation
} from '../scripts/release-attestation.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const appRequire = createRequire(path.join(root, 'app-delivery-check.js'))
const delivery = appRequire('./app-delivery-check.js')
const scratch = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'hermes', 'cache', 'scratch')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const authenticodeNotSigned = async () => ({ checked: true, status: 'NotSigned', publisher: '' })

async function fixture(t) {
  await fs.mkdir(scratch, { recursive: true })
  const dir = await fs.mkdtemp(path.join(scratch, 'chathub-release-'))
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }) })
  const distDir = path.join(dir, 'dist')
  const rootDir = path.join(distDir, 'ChatHub-0.5.6-win64')
  const appDir = path.join(rootDir, 'resources', 'app')
  await fs.mkdir(appDir, { recursive: true })
  const launcherPath = path.join(rootDir, 'ChatHub.exe')
  await fs.writeFile(launcherPath, Buffer.from('branded-launcher-after-rcedit'))
  await fs.writeFile(path.join(appDir, 'package.json'), JSON.stringify({ name: 'chat-hub', version: '0.5.6' }) + '\n')
  await fs.writeFile(path.join(appDir, 'main.js'), '// packaged main\n')
  await fs.writeFile(path.join(appDir, 'preload.js'), '// packaged preload\n')
  await fs.mkdir(path.join(appDir, 'mcp-export'), { recursive: true })
  await fs.writeFile(path.join(appDir, 'mcp-export', 'report.js'), 'module.exports = {}\n')
  const archivePath = path.join(distDir, 'ChatHub-0.5.6-win64.zip')
  await fs.writeFile(archivePath, Buffer.from('portable-archive-bytes'))
  return { dir, distDir, rootDir, appDir, launcherPath, archivePath }
}

function attestationInput(f, overrides = {}) {
  return {
    distDir: f.distDir,
    rootDir: f.rootDir,
    archivePath: f.archivePath,
    launcherPath: f.launcherPath,
    appDir: f.appDir,
    product: 'ChatHub',
    version: '0.5.6',
    platform: 'win32-x64',
    build: { mode: 'manual', builder: 'test', node: process.version },
    readAuthenticodeImpl: authenticodeNotSigned,
    ...overrides
  }
}

function keyPair() {
  const pair = generateKeyPairSync('ed25519')
  return {
    privatePem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicPem: pair.publicKey.export({ type: 'spki', format: 'pem' })
  }
}

test('delivery check: version, module load and synthetic export with no external services', async () => {
  const result = delivery.runDeliveryCheck({ appRoot: root, version: '0.5.6' })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'DELIVERY_CHECK_OK')
  assert.equal(result.version, '0.5.6')
  assert.equal(result.scope, 'synthetic-local')
  assert.equal(result.externalServices, false)
  assert.equal(result.modules.count, delivery.MODULE_IDS.length)
  assert.ok(result.modules.ids.includes('core/plan'))
  assert.ok(result.modules.ids.includes('bridge/report'))
  assert.equal(result.export.messages, 3)
  assert.equal(result.export.rows, 3)
  assert.equal(result.export.integrityOk, true)
  assert.deepEqual(result.export.integrityCodes, [])
  assert.equal(result.export.reportOk, true)
  assert.equal(result.export.reportFiles, 1)
  assert.match(result.export.fileSha256, /^[0-9a-f]{64}$/)

  const source = await fs.readFile(path.join(root, 'app-delivery-check.js'), 'utf8')
  assert.doesNotMatch(source, /require\(['"]node:(http|https|net|tls|dgram)['"]\)/)
  assert.doesNotMatch(source, /\bfetch\s*\(/)

  const missing = delivery.runDeliveryCheck({ appRoot: path.join(scratch, 'missing-app-root-' + process.pid), version: '0.5.6' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'MODULE_LOAD_FAILED')
})

test('preload exposes the delivery check and main keeps it shell-only and gated', async () => {
  const preload = await fs.readFile(path.join(root, 'preload.js'), 'utf8')
  assert.match(preload, /deliveryCheck:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('app:delivery-check'\)/)
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8')
  assert.match(main, /ipcMain\.handle\('app:delivery-check'/)
  assert.match(main, /CHATHUB_DELIVERY_CHECK !== '1'/)
  assert.match(main, /requireShellSender\(event\)/)
  assert.match(main, /app\.getVersion\(\)/)
  assert.match(main, /require\('\.\/app-delivery-check'\)/)
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['package:portable'], 'node scripts/package-portable.mjs')
  // Автообновления нет: ни зависимости, ни раздела публикации, ни скрипта.
  assert.doesNotMatch(JSON.stringify(pkg), /electron-updater|autoUpdater|"publish"/)
  assert.doesNotMatch(main, /autoUpdater|auto-update/)
})

test('unsigned release proves integrity only and never claims authorship', async t => {
  const f = await fixture(t)
  const release = await writeReleaseAttestation(attestationInput(f))
  assert.equal(release.report.integrity.verified, true)
  assert.equal(release.report.integrity.checkedFiles, 1 + 1 + 4)
  assert.deepEqual(release.report.integrity.mismatches, [])
  assert.equal(release.report.signature.present, false)
  assert.equal(release.report.signature.status, 'absent')
  assert.equal(release.report.signature.reason, 'NO_SIGNING_INFRASTRUCTURE')
  assert.equal(release.report.provenance.authorshipProven, false)
  assert.equal(release.report.provenance.basis, 'local-build')
  assert.equal(release.report.authorization, 'not-claimed')
  assert.equal(release.report.manualRelease, true)
  assert.ok(release.report.manualProcess.length >= 3)
  assert.ok(release.report.provenance.limitations.some(line => /не доказывает авторство/.test(line)))
  assert.ok(release.report.provenance.limitations.some(line => /Инфраструктуры подписи нет/.test(line)))
  assert.equal(release.report.authenticode.checked, true)
  assert.equal(release.report.authenticode.status, 'NotSigned')

  const attestation = JSON.parse(await fs.readFile(release.attestationPath, 'utf8'))
  assert.equal(attestation.version, '0.5.6')
  assert.equal(attestation.artifacts.launcher.resourcesEdited, true)
  assert.equal(attestation.artifacts.launcher.sha256, sha256(Buffer.from('branded-launcher-after-rcedit')))
  assert.equal(attestation.artifacts.archive.sha256, sha256(Buffer.from('portable-archive-bytes')))
  assert.equal(attestation.artifacts.appFiles.length, 4)
  assert.equal(attestation.provenance.kind, 'local-build')
  const verificationText = await fs.readFile(release.reportPath, 'utf8')
  assert.match(verificationText, /"authorshipProven": false/)
  assert.match(verificationText, /"authorization": "not-claimed"/)
})

test('signature is checked cryptographically, authorship needs an independent key', async t => {
  const f = await fixture(t)
  const pair = keyPair()
  const release = await writeReleaseAttestation(attestationInput(f, { signingKeyPem: pair.privatePem }))
  assert.equal(release.report.signature.present, true)
  assert.equal(release.report.signature.status, 'verified')
  assert.equal(release.report.signature.keySource, 'local-derived')
  assert.equal(release.report.provenance.authorshipProven, false)
  assert.equal(release.report.authorization, 'not-claimed')
  assert.ok(release.report.provenance.limitations.some(line => /выведен из ключа подписи/.test(line)))

  const verified = await verifyRelease({
    attestationPath: release.attestationPath,
    rootDir: f.rootDir,
    publicKeyPem: pair.publicPem,
    readAuthenticodeImpl: authenticodeNotSigned
  })
  assert.equal(verified.signature.status, 'verified')
  assert.equal(verified.signature.keySource, 'verifier')
  assert.equal(verified.provenance.authorshipProven, true)
  assert.equal(verified.provenance.basis, 'attestation-signature-verified-with-verifier-key')
  assert.equal(verified.authorization, 'verified')
  assert.equal(verified.integrity.verified, true)
})

test('tampered launcher, app file or extra file breaks integrity', async t => {
  const f = await fixture(t)
  const release = await writeReleaseAttestation(attestationInput(f))

  await fs.writeFile(f.launcherPath, Buffer.from('tampered-launcher'))
  const launcher = await verifyRelease({ attestationPath: release.attestationPath, rootDir: f.rootDir, readAuthenticodeImpl: authenticodeNotSigned })
  assert.equal(launcher.integrity.verified, false)
  assert.equal(launcher.ok, false)
  assert.equal(launcher.provenance.authorshipProven, false)
  assert.ok(launcher.integrity.mismatches.some(item => item.path === 'ChatHub.exe'))
  assert.equal(launcher.checks.find(item => item.id === 'launcher-sha256-after-resource-edit').status, 'fail')

  const second = await fixture(t)
  const secondRelease = await writeReleaseAttestation(attestationInput(second))
  await fs.writeFile(path.join(second.appDir, 'injected.js'), '// injected\n')
  const extra = await verifyRelease({ attestationPath: secondRelease.attestationPath, rootDir: second.rootDir, readAuthenticodeImpl: authenticodeNotSigned })
  assert.equal(extra.integrity.verified, false)
  assert.deepEqual(extra.integrity.extraFiles, ['resources/app/injected.js'])
  assert.equal(extra.ok, false)
})

test('a different public key marks the signature invalid', async t => {
  const f = await fixture(t)
  const signer = keyPair()
  const stranger = keyPair()
  const release = await writeReleaseAttestation(attestationInput(f, { signingKeyPem: signer.privatePem }))
  const report = await verifyRelease({
    attestationPath: release.attestationPath,
    rootDir: f.rootDir,
    publicKeyPem: stranger.publicPem,
    readAuthenticodeImpl: authenticodeNotSigned
  })
  assert.equal(report.signature.status, 'invalid')
  assert.equal(report.signature.verified, false)
  assert.equal(report.ok, false)
  assert.equal(report.provenance.authorshipProven, false)
  assert.equal(report.authorization, 'not-claimed')
})

test('valid Authenticode proves authorship only for a pinned expected publisher', async t => {
  const f = await fixture(t)
  const signedByPublisher = async () => ({ checked: true, status: 'Valid', publisher: 'CN=ChatHub Release' })
  const release = await writeReleaseAttestation(attestationInput(f, { readAuthenticodeImpl: signedByPublisher }))
  assert.equal(release.report.integrity.verified, true)
  assert.equal(release.report.provenance.authorshipProven, false)
  assert.equal(release.report.provenance.basis, 'authenticode-valid-publisher-unpinned')
  assert.equal(release.report.authorization, 'not-claimed')

  const pinned = await verifyRelease({
    attestationPath: release.attestationPath,
    rootDir: f.rootDir,
    expectedPublisher: 'CN=ChatHub Release',
    readAuthenticodeImpl: signedByPublisher
  })
  assert.equal(pinned.provenance.authorshipProven, true)
  assert.equal(pinned.provenance.basis, 'authenticode-publisher-verified')
  assert.equal(pinned.authorization, 'verified')

  const wrongPublisher = await verifyRelease({
    attestationPath: release.attestationPath,
    rootDir: f.rootDir,
    expectedPublisher: 'CN=Somebody Else',
    readAuthenticodeImpl: signedByPublisher
  })
  assert.equal(wrongPublisher.provenance.authorshipProven, false)
  assert.equal(wrongPublisher.authorization, 'not-claimed')
})

test('canonical attestation form is stable regardless of key order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}')
  assert.equal(canonicalJson([{ z: 1, y: 2 }]), '[{"y":2,"z":1}]')
})

test('attestation paths cannot escape the delivery root', async t => {
  const f = await fixture(t)
  const release = await writeReleaseAttestation(attestationInput(f))
  const attestation = JSON.parse(await fs.readFile(release.attestationPath, 'utf8'))
  attestation.artifacts.appRoot = '../..'
  await fs.writeFile(release.attestationPath, JSON.stringify(attestation) + '\n')
  await assert.rejects(
    verifyRelease({ attestationPath: release.attestationPath, rootDir: f.rootDir, readAuthenticodeImpl: authenticodeNotSigned }),
    /RELEASE_APP_ROOT_INVALID/
  )
})
