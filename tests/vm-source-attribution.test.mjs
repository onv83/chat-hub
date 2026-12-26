// E-03: vm-фрагменты должны указывать на реальный файл и исходную строку.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findAttribution } from './vm-source-attribution.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('vm attribution: полный core-файл и вырезанная функция получают имя и строку', () => {
  const guestPath = path.join(root, 'renderer-core', 'guest-scripts.js')
  const source = fs.readFileSync(guestPath, 'utf8')
  const full = findAttribution(source)
  assert.ok(full, 'полный guest-scripts.js атрибутирован')
  assert.equal(full.file, guestPath)
  assert.equal(full.line, 0)

  const marker = 'function __chatHubMmParseRoute(raw) {'
  const start = source.indexOf(marker)
  const end = source.indexOf('\n}', start) + 2
  const fragment = source.slice(start, end)
  const hit = findAttribution(fragment)
  assert.ok(hit, 'фрагмент найден в guest-scripts.js')
  assert.equal(hit.file, guestPath)
  assert.equal(hit.line + 1, source.slice(0, start).split('\n').length, 'строка функции в реальном файле, а не в склеенном стенде')
})

test('vm attribution: короткий синтетический код не получает чужой файл', () => {
  assert.equal(findAttribution('globalThis.__synthetic = 1'), null)
  assert.equal(findAttribution('const x = 1'), null)
})
