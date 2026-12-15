'use strict'

// Планирование имени файла выгрузки: нормализация, шаблон кандидатов и
// проверка маркера владельца. Вынесено из runExportBatch, чтобы шаблон
// компилировался один раз на группу, а файл читался только префиксом.

const { readFilePrefixSync, DEFAULT_MARKER_PREFIX_BYTES } = require('./byte-stream')

// Имя сравнивается без регистра и в NFC: один и тот же чат на разных ФС.
function normalizeEntryName(name) {
  return String(name).normalize('NFC').toUpperCase()
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Шаблон имён-кандидатов для базового имени: одно составление на группу,
// а не на каждую запись каталога.
function ownedNamePattern(preferredName) {
  const base = normalizeEntryName(String(preferredName).slice(0, -3))
  return new RegExp('^' + escapeRegExp(base) + '(?:-[0-9]+)?\\.MD$')
}

// Каталог читается один раз на прогон: имена, занятые в этом прогоне, ведёт
// usedNames, поэтому повторный readdir на каждую группу не нужен.
function prepareEntries(names) {
  const prepared = []
  for (const name of Array.isArray(names) ? names : []) {
    prepared.push({ name, key: normalizeEntryName(name) })
  }
  return prepared
}

// Ищем уже принадлежащий нам файл среди подготовленных записей каталога.
// occupied проверяется первым: для занятого имени содержимое читать незачем.
function findOwnedName(prepared, preferredName, options = {}) {
  const isOwned = typeof options.isOwned === 'function' ? options.isOwned : () => false
  const occupied = typeof options.occupied === 'function' ? options.occupied : () => false
  const pattern = ownedNamePattern(preferredName)
  for (const entry of Array.isArray(prepared) ? prepared : []) {
    if (!pattern.test(entry.key)) continue
    if (!occupied(entry.name) && isOwned(entry.name)) return entry.name
  }
  return null
}

// Владелец файла — маркер в первых строках MD. Читаем только префикс:
// полный файл (прежняя выгрузка) для этой проверки не нужен.
function hasOwnerMarker(file, markers, options = {}) {
  const list = (Array.isArray(markers) ? markers : []).filter(marker => typeof marker === 'string' && marker)
  if (!list.length) return false
  const limit = options.maxBytes === undefined ? DEFAULT_MARKER_PREFIX_BYTES : options.maxBytes
  const prefix = readFilePrefixSync(file, limit).toString('utf8')
  return list.some(marker => prefix.startsWith(marker + '\n'))
}

module.exports = {
  normalizeEntryName,
  escapeRegExp,
  ownedNamePattern,
  prepareEntries,
  findOwnedName,
  hasOwnerMarker
}
