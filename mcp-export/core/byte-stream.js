'use strict'

// Потоковое чтение текста с жёстким пределом байт.
// Одна точка на оба конца моста: CLI читает manifest из stdin, main копит
// stdout/stderr дочернего процесса. Общий инвариант — граница чанка не рвёт
// многобайтный символ, а превышение предела даёт понятный код, а не OOM.

const fs = require('node:fs')
const { StringDecoder } = require('node:string_decoder')

// 64 МиБ: manifest одного чата и JSON-отчёт целиком живут в памяти. С запасом
// покрывает 10 000 сообщений на чат, но не позволяет потоку расти бесконечно.
const DEFAULT_MAX_MANIFEST_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024
// Строка stderr — диагностика: её начало не ценнее хвоста с причиной сбоя.
const DEFAULT_MAX_LINE_CHARS = 8 * 1024
// Маркер владельца MD стоит в самых первых строках файла.
const DEFAULT_MARKER_PREFIX_BYTES = 256

function positiveInteger(value, fallback) {
  const numeric = Number(value)
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : fallback
}

// Предел можно сузить снаружи (диагностика/тесты), но не расширить: верхняя
// граница всегда равна fallback. Иначе переменная окружения могла бы снять
// защиту от OOM, установленную вызывающим кодом.
function limitFromEnv(name, fallback) {
  try {
    const ceiling = positiveInteger(fallback, Number.MAX_SAFE_INTEGER)
    return Math.min(positiveInteger(process.env[name], ceiling), ceiling)
  } catch {
    return fallback
  }
}

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8')
  try { return Buffer.from(chunk) } catch { return Buffer.alloc(0) }
}

// Декодер строки: держит недособранный хвост между чанками. Отдельная
// функция нужна там, где текст копится построчно (stderr моста).
function createUtf8Decoder() {
  return new StringDecoder('utf8')
}

// Сборщик UTF-8. StringDecoder держит недособранный хвост между чанками:
// «ё», разрезанная границей буфера, остаётся «ё», а не U+FFFD.
function createUtf8Collector(options = {}) {
  const maxBytes = positiveInteger(options.maxBytes, DEFAULT_MAX_MANIFEST_BYTES)
  const code = typeof options.code === 'string' && options.code ? options.code : 'STREAM_LIMIT_EXCEEDED'
  const decoder = new StringDecoder('utf8')
  let text = ''
  let bytes = 0
  let overflow = false
  return {
    get overflow() { return overflow },
    get bytes() { return bytes },
    push(chunk) {
      if (overflow) return false
      const buffer = toBuffer(chunk)
      bytes += buffer.length
      // Байты считаем до декодирования: предел — про память, а не про символы.
      if (bytes > maxBytes) { overflow = true; text = ''; return false }
      text += decoder.write(buffer)
      return true
    },
    result() {
      if (overflow) return { ok: false, code, bytes, text: '' }
      return { ok: true, code: null, bytes, text: text + decoder.end() }
    }
  }
}

// Читает поток до конца или до превышения предела. На превышении поток
// останавливается: дальше читать некуда, а вызывающий уже знает код отказа.
function readUtf8Stream(stream, options = {}) {
  return new Promise((resolve, reject) => {
    const collector = createUtf8Collector(options)
    let settled = false
    const cleanup = () => {
      try { stream.removeListener('data', onData) } catch {}
      try { stream.removeListener('end', onEnd) } catch {}
      try { stream.removeListener('error', onError) } catch {}
      if (typeof stream.pause === 'function') { try { stream.pause() } catch {} }
    }
    const settle = value => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const fail = error => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onData = chunk => { if (!collector.push(chunk)) settle(collector.result()) }
    const onEnd = () => settle(collector.result())
    const onError = error => fail(error)
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
  })
}

// Префикс файла без чтения всего содержимого: по нему проверяется маркер
// владельца. Ошибки открытия/чтения пробрасываются — вызывающий решает,
// считать ли файл чужим.
function readFilePrefixSync(file, maxBytes = DEFAULT_MARKER_PREFIX_BYTES) {
  const limit = positiveInteger(maxBytes, DEFAULT_MARKER_PREFIX_BYTES)
  let descriptor = null
  try {
    descriptor = fs.openSync(file, 'r')
    const buffer = Buffer.allocUnsafe(limit)
    const read = fs.readSync(descriptor, buffer, 0, limit, 0)
    return buffer.subarray(0, read)
  } finally {
    if (descriptor !== null) { try { fs.closeSync(descriptor) } catch {} }
  }
}

module.exports = {
  DEFAULT_MAX_MANIFEST_BYTES,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_LINE_CHARS,
  DEFAULT_MARKER_PREFIX_BYTES,
  positiveInteger,
  limitFromEnv,
  createUtf8Decoder,
  createUtf8Collector,
  readUtf8Stream,
  readFilePrefixSync
}
