#!/usr/bin/env node
// P3-04: проверка опубликованной поставки по аттестации.
//
//   node scripts/verify-release.mjs --attestation dist/RELEASE-ATTESTATION.json \
//     --root dist/ChatHub-0.5.6-win64 [--public-key <PEM>] [--expected-publisher <subject>]
//
// Коды выхода:
//   0 — хеши совпали; подписи нет (ручной выпуск) или подпись проверена;
//   1 — целостность не подтверждена;
//   2 — подпись недействительна;
//   3 — подпись есть, но публичный ключ не передан: авторство не проверено.
//
// Отчёт печатается в stdout (или в --report) и содержит только измеренные
// факты. Отсутствие подписи не превращается в «подписано».

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { verifyRelease } from './release-attestation.mjs'

function argument(name, fallback = '') {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  return typeof value === 'string' && !value.startsWith('--') ? value : fallback
}

async function main() {
  const attestationPath = path.resolve(argument('--attestation', path.join('dist', 'RELEASE-ATTESTATION.json')))
  let rootDir = argument('--root', '')
  if (!rootDir) {
    const attestation = JSON.parse(await readFile(attestationPath, 'utf8'))
    const archive = attestation && attestation.artifacts && attestation.artifacts.archive
      ? String(attestation.artifacts.archive.path || '') : ''
    if (!archive) throw new Error('Не указан --root и в аттестации нет имени архива')
    rootDir = path.join(path.dirname(attestationPath), archive.replace(/\.zip$/i, ''))
  }
  const publicKeyPath = argument('--public-key', '')
  const publicKeyPem = publicKeyPath ? await readFile(path.resolve(publicKeyPath), 'utf8') : ''
  const expectedPublisher = argument('--expected-publisher', '')
  const report = await verifyRelease({
    attestationPath,
    rootDir: path.resolve(rootDir),
    publicKeyPem,
    publicKeyTrust: 'verifier',
    expectedPublisher
  })
  const text = JSON.stringify(report, null, 2) + '\n'
  const reportPath = argument('--report', '')
  if (reportPath) await writeFile(path.resolve(reportPath), text, 'utf8')
  process.stdout.write(text)
  if (!report.integrity.verified) process.exitCode = 1
  else if (report.signature.status === 'invalid') process.exitCode = 2
  else if (report.signature.status === 'not-checked') process.exitCode = 3
  else process.exitCode = 0
}

main().catch(error => {
  process.stderr.write('ОШИБКА проверки поставки: ' + String(error && error.message || error) + '\n')
  process.exitCode = 1
})
