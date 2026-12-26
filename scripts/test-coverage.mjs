// Coverage-раннер: тот же список файлов, что и npm test, но с V8 coverage
// и атрибуцией vm-фрагментов к реальным исходникам. Нужен отдельный процесс:
// node --test нельзя вызвать изнутри уже запущенного node.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const testFiles = [...String(pkg.scripts.test).matchAll(/tests\/[^\s]+/g)].map(match => match[0])
if (!testFiles.length) {
  console.error('package.json scripts.test: тестовые файлы не найдены')
  process.exit(1)
}
const loader = pathToFileURL(path.join(root, 'tests', 'vm-source-attribution.mjs')).href
const dedupe = path.join(root, 'tests', 'coverage-dedupe.cjs')
const args = [
  '--test',
  '--experimental-test-coverage',
  '--expose-internals',
  '--enable-source-maps',
  '--require', dedupe,
  '--import', loader,
  '--test-coverage-exclude=tests/**',
  ...process.argv.slice(2),
  ...testFiles
]
const result = spawnSync(process.execPath, args, {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CHATHUB_COVERAGE_ATTRIBUTION: '1' }
})
if (result.error) {
  console.error(result.error)
  process.exit(1)
}
process.exit(result.status === null ? 1 : result.status)
