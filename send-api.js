// ChatHub — локальный HTTP API отправки сообщений.
// Слушает ТОЛЬКО 127.0.0.1. Токен и порт публикуются в userData/send-api.json
// (0600) после успешного старта. В журнале аудита нет текста сообщений,
// токенов, URL, путей и имён файлов: только сервис, цель, длина, число и
// размер вложений, статус и код.
'use strict'

const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const SERVICES = Object.freeze(['mm', 'tg', 'max', 'ydx'])
const DEFAULT_PORT = 62287
const DEFAULT_RATE_LIMIT = 30
const RATE_WINDOW_MS = 60 * 1000
const MAX_TEXT = 4000
const MAX_BODY_BYTES = 64 * 1024
const MAX_ID = 200
const MAX_CHAT_ID = 512
const MAX_FILES = 5
const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_TOTAL_FILE_BYTES = 50 * 1024 * 1024
const DEFAULT_MESSAGES_LIMIT = 20
const MAX_MESSAGES_LIMIT = 200
const DEFAULT_SEND_TIMEOUT_MS = 45000
// A-18: границы локальных журналов и кэша идемпотентности.
const DEFAULT_AUDIT_MAX_BYTES = 1024 * 1024
const DEFAULT_AUDIT_BACKUPS = 1
const DEFAULT_IDEMPOTENT_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_IDEMPOTENT_MAX_ENTRIES = 1000
const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime'
})
const ERROR_STATUS = Object.freeze({
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  NOT_ALLOWED: 403,
  NOT_FOUND: 404,
  UNSUPPORTED_SERVICE: 400,
  SEND_FAILED: 502,
  TIMEOUT: 504,
  RATE_LIMITED: 429
})
const SAFE_DETAIL = /^[A-Z0-9_:-]{1,80}$/

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function normalizeText(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > MAX_TEXT) return null
  return text
}

// Текст стал необязательным при наличии файлов, но пустой/нестроковый
// «текст» без вложений по-прежнему не считается сообщением.
function normalizeTextInput(value) {
  if (value === undefined || value === null) return { ok: true, text: '' }
  if (typeof value !== 'string') return { ok: false }
  const text = value.trim()
  if (text.length > MAX_TEXT) return { ok: false }
  return { ok: true, text }
}

function mimeTypeFor(name) {
  const ext = path.extname(String(name || '')).toLowerCase()
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

// Проверка путей и чтение вложений. Наружу (в renderer) уходит только
// {name,mime,base64}: абсолютные пути остаются в main. Ошибки содержат лишь
// машинный код — ни путей, ни имён, ни содержимого.
function validateFiles(raw) {
  if (raw === undefined || raw === null) return { ok: true, files: [], totalBytes: 0 }
  if (!Array.isArray(raw)) return { ok: false, detail: 'FILES_INVALID' }
  if (raw.length === 0) return { ok: true, files: [], totalBytes: 0 }
  if (raw.length > MAX_FILES) return { ok: false, detail: 'TOO_MANY_FILES' }
  const checked = []
  let totalBytes = 0
  for (const value of raw) {
    if (typeof value !== 'string' || !value || !path.isAbsolute(value)) {
      return { ok: false, detail: 'FILE_PATH_INVALID' }
    }
    let stat
    try { stat = fs.statSync(value) } catch { return { ok: false, detail: 'FILE_NOT_FOUND' } }
    if (!stat || !stat.isFile()) return { ok: false, detail: 'NOT_A_FILE' }
    if (!Number.isSafeInteger(stat.size) || stat.size < 0) return { ok: false, detail: 'FILE_NOT_READABLE' }
    if (stat.size > MAX_FILE_BYTES) return { ok: false, detail: 'FILE_TOO_LARGE' }
    totalBytes += stat.size
    if (totalBytes > MAX_TOTAL_FILE_BYTES) return { ok: false, detail: 'FILES_TOO_LARGE' }
    checked.push({ path: value, size: stat.size })
  }
  const files = []
  for (const item of checked) {
    let data
    try { data = fs.readFileSync(item.path) } catch { return { ok: false, detail: 'FILE_NOT_READABLE' } }
    if (!Buffer.isBuffer(data) || data.length !== item.size) return { ok: false, detail: 'FILE_NOT_READABLE' }
    files.push({
      path: item.path,
      name: path.basename(item.path),
      mime: mimeTypeFor(item.path),
      base64: data.toString('base64'),
      bytes: data.length
    })
  }
  return { ok: true, files, totalBytes }
}

// Публичная форма файла для renderer/гостя: без абсолютного пути.
function publicFile(file) {
  return { name: file.name, mime: file.mime, base64: file.base64 }
}

function parseLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_MESSAGES_LIMIT
  if (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_MESSAGES_LIMIT ? value : null
}

function validId(value, max = MAX_ID) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1F\x7F]/.test(value)
}

function safeDetail(value) {
  return typeof value === 'string' && SAFE_DETAIL.test(value) ? value : undefined
}

// A-18: append-only журнал с ротацией. Активный файл не превышает maxBytes
// (плюс одна строка), предыдущие поколения ограничены backups.
function appendRotatingFile(file, line, maxBytes, backups = 1) {
  try {
    const text = String(line)
    let size = 0
    try {
      const stat = fs.statSync(file)
      size = Number(stat && stat.size) || 0
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }
    const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_AUDIT_MAX_BYTES
    const keep = Number.isSafeInteger(backups) ? Math.min(Math.max(backups, 0), 5) : DEFAULT_AUDIT_BACKUPS
    if (size > 0 && size + Buffer.byteLength(text, 'utf8') > limit) {
      if (keep === 0) {
        try { fs.unlinkSync(file) } catch (error) { if (!error || error.code !== 'ENOENT') throw error }
      } else {
        for (let index = keep; index >= 1; index -= 1) {
          const source = index === 1 ? file : file + '.' + (index - 1)
          const target = file + '.' + index
          try { fs.unlinkSync(target) } catch (error) { if (!error || error.code !== 'ENOENT') throw error }
          if (fs.existsSync(source)) fs.renameSync(source, target)
        }
      }
    }
    fs.appendFileSync(file, text, { encoding: 'utf8', mode: 0o600 })
    return true
  } catch {
    return false
  }
}

function parsePort(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_PORT
  const value = Number(raw)
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : DEFAULT_PORT
}

function authorized(header, token) {
  if (typeof header !== 'string' || !token) return false
  const match = /^Bearer ([A-Za-z0-9]+)$/.exec(header.trim())
  if (!match) return false
  const actual = Buffer.from(match[1])
  const expected = Buffer.from(token)
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

function createSendApi(options = {}) {
  const env = options.env || process.env
  const userDataDir = String(options.userDataDir || options.userData || '')
  if (!userDataDir) throw new Error('send-api: userDataDir обязателен')
  const version = String(options.version || '')
  const getPinned = typeof options.getPinned === 'function' ? options.getPinned : () => []
  const getShellContents = typeof options.getShellContents === 'function' ? options.getShellContents : () => null
  const now = typeof options.now === 'function' ? options.now : Date.now
  const sendTimeoutMs = Number.isSafeInteger(options.sendTimeoutMs) && options.sendTimeoutMs > 0
    ? options.sendTimeoutMs
    : DEFAULT_SEND_TIMEOUT_MS
  const rate = isObject(options.rateLimit) ? options.rateLimit : {}
  const rateMax = Number.isSafeInteger(rate.limit) && rate.limit > 0 ? rate.limit : DEFAULT_RATE_LIMIT
  const rateWindowMs = Number.isSafeInteger(rate.windowMs) && rate.windowMs > 0 ? rate.windowMs : RATE_WINDOW_MS
  const allowNonPinned = () => String(env.CHATHUB_SEND_ALLOW_NONPINNED || '') === '1'
  const infoPath = path.join(userDataDir, 'send-api.json')
  const auditPath = options.auditPath || path.join(userDataDir, 'send-api-audit.jsonl')
  const auditMaxBytes = Number.isSafeInteger(options.auditMaxBytes) && options.auditMaxBytes > 0
    ? options.auditMaxBytes
    : DEFAULT_AUDIT_MAX_BYTES
  const auditBackups = Number.isSafeInteger(options.auditBackups)
    ? Math.min(Math.max(options.auditBackups, 0), 5)
    : DEFAULT_AUDIT_BACKUPS
  const idempotentTtlMs = Number.isSafeInteger(options.idempotencyTtlMs) && options.idempotencyTtlMs > 0
    ? options.idempotencyTtlMs
    : DEFAULT_IDEMPOTENT_TTL_MS
  const idempotentMaxEntries = Number.isSafeInteger(options.idempotencyMaxEntries) && options.idempotencyMaxEntries > 0
    ? options.idempotencyMaxEntries
    : DEFAULT_IDEMPOTENT_MAX_ENTRIES

  let server = null
  let started = false
  let starting = null
  let port = 0
  let token = ''
  let pid = process.pid
  const pending = new Map()
  const idempotent = new Map()
  const sendTimes = []

  // A-18: запись кэша имеет TTL, а Map работает как LRU. In-flight Promise не
  // вытесняем: параллельный повтор не должен превратиться во вторую отправку.
  function pruneIdempotent() {
    const current = now()
    for (const [key, entry] of idempotent) {
      if (!entry || entry.pending === true) continue
      if (current - entry.storedAt >= idempotentTtlMs) idempotent.delete(key)
    }
    while (idempotent.size > idempotentMaxEntries) {
      let evicted = false
      for (const [key, entry] of idempotent) {
        if (entry && entry.pending === true) continue
        idempotent.delete(key)
        evicted = true
        break
      }
      if (!evicted) break
    }
  }

  function readIdempotent(key) {
    const entry = idempotent.get(key)
    if (!entry) return null
    if (entry.pending !== true && now() - entry.storedAt >= idempotentTtlMs) {
      idempotent.delete(key)
      return null
    }
    // LRU: повторный запрос делает запись самой свежей.
    idempotent.delete(key)
    idempotent.set(key, entry)
    return entry
  }

  function writeIdempotent(key, entry) {
    const stored = { ...entry, storedAt: now() }
    if (idempotent.has(key)) idempotent.delete(key)
    idempotent.set(key, stored)
    pruneIdempotent()
    return stored
  }

  function info() {
    return { port, token, pid, path: infoPath }
  }

  function audit(target, chars, status, code, filesCount = 0, totalBytes = 0) {
    const entry = { ts: new Date(now()).toISOString(), service: target.service }
    if (target.pinId !== undefined) entry.pinId = target.pinId
    else if (target.chatId !== undefined) entry.chatId = target.chatId
    entry.chars = chars
    entry.filesCount = filesCount
    entry.totalBytes = totalBytes
    entry.status = status
    entry.code = code
    try {
      fs.mkdirSync(userDataDir, { recursive: true })
      appendRotatingFile(auditPath, JSON.stringify(entry) + '\n', auditMaxBytes, auditBackups)
    } catch {}
  }

  function json(res, status, body) {
    if (res.headersSent || res.destroyed) return
    const data = Buffer.from(JSON.stringify(body))
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    })
    res.end(data)
  }

  function failure(res, status, code, detail) {
    const body = { ok: false, error: code }
    const safe = safeDetail(detail)
    if (safe) body.detail = safe
    json(res, status, body)
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let length = 0
      let tooLarge = false
      req.on('data', chunk => {
        length += chunk.length
        if (length > MAX_BODY_BYTES) { tooLarge = true; return }
        if (!tooLarge) chunks.push(chunk)
      })
      req.on('end', () => {
        if (tooLarge) return reject(new Error('BODY_TOO_LARGE'))
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new Error('BAD_JSON')) }
      })
      req.on('error', reject)
    })
  }

  function chatList(service) {
    const result = []
    let pins = []
    try { pins = getPinned() } catch { pins = [] }
    if (!Array.isArray(pins)) return result
    for (const pin of pins) {
      if (!isObject(pin)) continue
      if (typeof pin.id !== 'string' || !pin.id) continue
      if (typeof pin.serviceId !== 'string' || !SERVICES.includes(pin.serviceId)) continue
      if (service && pin.serviceId !== service) continue
      result.push({
        pinId: pin.id,
        service: pin.serviceId,
        title: typeof pin.title === 'string' ? pin.title : ''
      })
    }
    return result
  }

  function resolveTarget(body) {
    const hasPin = body.pinId !== undefined
    const hasChat = body.chatId !== undefined || body.service !== undefined
    if (hasPin && body.chatId !== undefined) return { error: 'BAD_REQUEST' }
    if (hasPin) {
      if (!validId(body.pinId)) return { error: 'BAD_REQUEST' }
      let pins = []
      try { pins = getPinned() } catch { pins = [] }
      const pin = (Array.isArray(pins) ? pins : []).find(item => isObject(item) && item.id === body.pinId)
      if (!pin) return { error: 'NOT_FOUND' }
      if (typeof pin.serviceId !== 'string' || !SERVICES.includes(pin.serviceId)) return { error: 'UNSUPPORTED_SERVICE' }
      return {
        service: pin.serviceId,
        pinId: pin.id,
        title: typeof pin.title === 'string' ? pin.title : '',
        payload: { pinId: pin.id, service: pin.serviceId }
      }
    }
    if (!hasChat) return { error: 'BAD_REQUEST' }
    if (typeof body.service !== 'string' || !body.service) return { error: 'BAD_REQUEST' }
    if (!SERVICES.includes(body.service)) return { error: 'UNSUPPORTED_SERVICE' }
    if (!allowNonPinned()) return { error: 'NOT_ALLOWED' }
    if (!validId(body.chatId, MAX_CHAT_ID)) return { error: 'BAD_REQUEST' }
    return {
      service: body.service,
      chatId: body.chatId,
      payload: { service: body.service, chatId: body.chatId }
    }
  }

  function rateAllowed() {
    const at = now()
    while (sendTimes.length && sendTimes[0] <= at - rateWindowMs) sendTimes.shift()
    if (sendTimes.length >= rateMax) return false
    sendTimes.push(at)
    return true
  }

  function sanitizeRendererResult(raw) {
    if (!isObject(raw)) return { ok: false, error: 'SEND_FAILED' }
    if (raw.ok === true) {
      const result = { ok: true, status: 'sent' }
      if (typeof raw.messageId === 'string' && validId(raw.messageId)) result.messageId = raw.messageId
      return result
    }
    const candidate = typeof raw.error === 'string' ? raw.error : raw.code
    const code = typeof candidate === 'string' && Object.hasOwn(ERROR_STATUS, candidate) ? candidate : 'SEND_FAILED'
    const result = { ok: false, error: code }
    const detail = safeDetail(raw.detail)
    if (detail) result.detail = detail
    return result
  }

  function sanitizeMessages(raw) {
    if (!Array.isArray(raw)) return null
    const messages = []
    for (const item of raw.slice(0, MAX_MESSAGES_LIMIT)) {
      if (!isObject(item)) continue
      const id = typeof item.id === 'string' ? item.id.slice(0, MAX_ID) : ''
      let ts = ''
      if (typeof item.ts === 'string' && item.ts) {
        const parsed = new Date(item.ts)
        if (Number.isFinite(parsed.getTime())) ts = parsed.toISOString()
      }
      const author = typeof item.author === 'string' ? item.author.slice(0, 200) : ''
      const text = typeof item.text === 'string' ? item.text.slice(0, 100000) : ''
      messages.push({ id, ts, author, out: item.out === true, text })
    }
    return messages
  }

  function sanitizeReadResult(raw) {
    if (!isObject(raw)) return { ok: false, error: 'SEND_FAILED' }
    if (raw.ok === true) {
      const messages = sanitizeMessages(raw.messages)
      if (!messages) return { ok: false, error: 'SEND_FAILED' }
      const result = { ok: true, messages }
      if (raw.sideEffect === 'may-mark-read') result.sideEffect = 'may-mark-read'
      return result
    }
    const candidate = typeof raw.error === 'string' ? raw.error : raw.code
    const code = typeof candidate === 'string' && Object.hasOwn(ERROR_STATUS, candidate) ? candidate : 'SEND_FAILED'
    const result = { ok: false, error: code }
    const detail = safeDetail(raw.detail)
    if (detail) result.detail = detail
    return result
  }

  function finishPending(requestId, result) {
    const entry = pending.get(requestId)
    if (!entry) return false
    pending.delete(requestId)
    clearTimeout(entry.timer)
    entry.resolve(result)
    return true
  }

  function sendToRenderer(target, text, files = []) {
    const shell = getShellContents()
    if (!shell || typeof shell.send !== 'function') {
      return Promise.resolve({ ok: false, error: 'SEND_FAILED', detail: 'NO_SHELL' })
    }
    const requestId = crypto.randomBytes(16).toString('hex')
    const payload = { ...target.payload, text }
    if (files.length) payload.files = files.map(publicFile)
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        resolve({ ok: false, error: 'TIMEOUT' })
      }, sendTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      pending.set(requestId, { resolve, timer, senderId: shell.id, kind: 'send', paths: files.map(file => file.path), service: target.service })
      try {
        shell.send('send-api:request', { requestId, payload })
      } catch {
        finishPending(requestId, { ok: false, error: 'SEND_FAILED' })
      }
    })
  }

  function readFromRenderer(target, limit) {
    const shell = getShellContents()
    if (!shell || typeof shell.send !== 'function') {
      return Promise.resolve({ ok: false, error: 'SEND_FAILED', detail: 'NO_SHELL' })
    }
    const requestId = crypto.randomBytes(16).toString('hex')
    const payload = { ...target.payload, action: 'read', limit }
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        resolve({ ok: false, error: 'TIMEOUT' })
      }, sendTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      pending.set(requestId, { resolve, timer, senderId: shell.id, kind: 'read' })
      try {
        shell.send('send-api:request', { requestId, payload })
      } catch {
        finishPending(requestId, { ok: false, error: 'SEND_FAILED' })
      }
    })
  }

  async function dispatch(target, text, files) {
    if (typeof options.send === 'function') {
      try { return sanitizeRendererResult(await options.send(target, text, files)) } catch {
        return { ok: false, error: 'SEND_FAILED' }
      }
    }
    return sanitizeRendererResult(await sendToRenderer(target, text, files))
  }

  async function dispatchRead(target, limit) {
    if (typeof options.read === 'function') {
      try { return sanitizeReadResult(await options.read(target, limit)) } catch {
        return { ok: false, error: 'SEND_FAILED' }
      }
    }
    return sanitizeReadResult(await readFromRenderer(target, limit))
  }

  async function handleSend(req, res) {
    let body
    try { body = await readBody(req) } catch {
      failure(res, 400, 'BAD_REQUEST')
      return
    }
    if (!isObject(body)) { failure(res, 400, 'BAD_REQUEST'); return }
    const textInput = normalizeTextInput(body.text)
    if (!textInput.ok) { failure(res, 400, 'BAD_REQUEST'); return }
    const filesInput = validateFiles(body.files)
    if (!filesInput.ok) {
      failure(res, 400, 'BAD_REQUEST', filesInput.detail)
      return
    }
    const text = textInput.text
    const files = filesInput.files
    if (!text && files.length === 0) { failure(res, 400, 'BAD_REQUEST'); return }
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
      failure(res, 400, 'BAD_REQUEST')
      return
    }
    if (body.clientMsgId !== undefined && !validId(body.clientMsgId)) {
      failure(res, 400, 'BAD_REQUEST')
      return
    }
    const target = resolveTarget(body)
    if (target.error) {
      failure(res, ERROR_STATUS[target.error] || 400, target.error)
      return
    }
    // YDX не умеет отправлять вложения: отклоняем их до dryRun/идемпотентного
    // повтора, чтобы в успех не попадал filesCount несостоявшейся отправки.
    if (target.service === 'ydx' && files.length) {
      failure(res, 400, 'BAD_REQUEST', 'FILES_UNSUPPORTED')
      return
    }
    const clientMsgId = body.clientMsgId
    const replay = async entry => {
      if (entry && entry.pending === true) return entry.promise
      return entry && entry.out ? entry.out : { status: 500, body: { ok: false, error: 'SEND_FAILED' } }
    }
    if (clientMsgId) {
      const cached = readIdempotent(clientMsgId)
      if (cached) {
        const out = await replay(cached)
        json(res, out.status, clone(out.body))
        return
      }
    }
    if (body.dryRun === true) {
      const out = {
        status: 200,
        body: {
          ok: true,
          status: 'dry-run',
          target: {
            service: target.service,
            ...(target.pinId !== undefined ? { pinId: target.pinId } : { chatId: target.chatId }),
            ...(target.pinId !== undefined && target.title ? { title: target.title } : {})
          },
          ...(files.length ? { filesCount: files.length, totalBytes: filesInput.totalBytes } : {})
        }
      }
      if (clientMsgId) writeIdempotent(clientMsgId, { pending: false, out })
      audit(target, text.length, 'dry-run', 'OK', files.length, filesInput.totalBytes)
      json(res, out.status, clone(out.body))
      return
    }
    const produce = async () => {
      if (!rateAllowed()) {
        audit(target, text.length, 'error', 'RATE_LIMITED', files.length, filesInput.totalBytes)
        return { status: 429, body: { ok: false, error: 'RATE_LIMITED' } }
      }
      let result
      try { result = await dispatch(target, text, files) } catch { result = { ok: false, error: 'SEND_FAILED' } }
      if (result.ok === true) {
        const response = {
          ok: true,
          status: 'sent',
          service: target.service,
          ...(target.pinId !== undefined ? { pinId: target.pinId } : { chatId: target.chatId }),
          ...(result.messageId ? { messageId: result.messageId } : {}),
          ...(files.length ? { filesCount: files.length, totalBytes: filesInput.totalBytes } : {})
        }
        audit(target, text.length, 'sent', 'OK', files.length, filesInput.totalBytes)
        return { status: 200, body: response }
      }
      const code = Object.hasOwn(ERROR_STATUS, result.error) ? result.error : 'SEND_FAILED'
      const errorBody = { ok: false, error: code }
      const detail = safeDetail(result.detail)
      if (detail) errorBody.detail = detail
      audit(target, text.length, 'error', code, files.length, filesInput.totalBytes)
      return { status: ERROR_STATUS[code], body: errorBody }
    }
    if (!clientMsgId) {
      const out = await produce()
      json(res, out.status, clone(out.body))
      return
    }
    // В map кладётся in-flight Promise: параллельный повтор с тем же
    // clientMsgId не отправит сообщение второй раз, а после завершения получит
    // тот же ответ (включая ошибку/таймаут).
    const promise = produce().catch(() => ({ status: 500, body: { ok: false, error: 'SEND_FAILED' } }))
    writeIdempotent(clientMsgId, { pending: true, promise })
    const out = await promise
    writeIdempotent(clientMsgId, { pending: false, out })
    json(res, out.status, clone(out.body))
  }

  async function handleMessages(res, url) {
    const pinValues = url.searchParams.getAll('pinId')
    if (pinValues.length !== 1 || !validId(pinValues[0])) {
      failure(res, 400, 'BAD_REQUEST')
      return
    }
    const limitValues = url.searchParams.getAll('limit')
    if (limitValues.length > 1) { failure(res, 400, 'BAD_REQUEST'); return }
    const limit = parseLimit(limitValues.length ? limitValues[0] : null)
    if (limit === null) { failure(res, 400, 'BAD_REQUEST'); return }
    const pinId = pinValues[0]
    let pins = []
    try { pins = getPinned() } catch { pins = [] }
    const pin = (Array.isArray(pins) ? pins : []).find(item => isObject(item) && item.id === pinId)
    if (!pin) { failure(res, 404, 'NOT_FOUND'); return }
    if (typeof pin.serviceId !== 'string' || !SERVICES.includes(pin.serviceId) || pin.serviceId === 'ydx') {
      failure(res, 400, 'UNSUPPORTED_SERVICE')
      return
    }
    const target = {
      service: pin.serviceId,
      pinId: pin.id,
      title: typeof pin.title === 'string' ? pin.title : '',
      payload: { pinId: pin.id, service: pin.serviceId }
    }
    const result = await dispatchRead(target, limit)
    if (result.ok !== true) {
      const code = Object.hasOwn(ERROR_STATUS, result.error) ? result.error : 'SEND_FAILED'
      failure(res, ERROR_STATUS[code], code, result.detail)
      return
    }
    const body = {
      ok: true,
      chat: { pinId: target.pinId, service: target.service, title: target.title },
      messages: result.messages
    }
    if (result.sideEffect === 'may-mark-read' || target.service === 'tg' || target.service === 'max') {
      body.sideEffect = 'may-mark-read'
    }
    json(res, 200, body)
  }

  async function handle(req, res) {
    if (!authorized(req.headers.authorization, token)) {
      failure(res, 401, 'UNAUTHORIZED')
      return
    }
    let url
    try { url = new URL(req.url, 'http://127.0.0.1') } catch {
      failure(res, 400, 'BAD_REQUEST')
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      json(res, 200, { ok: true, app: 'ChatHub', version, services: [...SERVICES] })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/chats') {
      const values = url.searchParams.getAll('service')
      if (values.length > 1) { failure(res, 400, 'BAD_REQUEST'); return }
      const service = values.length ? values[0] : ''
      if (service && !SERVICES.includes(service)) {
        failure(res, 400, 'UNSUPPORTED_SERVICE')
        return
      }
      json(res, 200, { ok: true, chats: chatList(service) })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/send') {
      await handleSend(req, res)
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/messages') {
      await handleMessages(res, url)
      return
    }
    failure(res, 404, 'NOT_FOUND')
  }

  function listen(startPort) {
    return new Promise((resolve, reject) => {
      const tryPort = candidate => {
        const onError = error => {
          server.removeListener('listening', onListening)
          if (error && error.code === 'EADDRINUSE' && candidate < 65535) {
            tryPort(candidate + 1)
            return
          }
          reject(error)
        }
        const onListening = () => {
          server.removeListener('error', onError)
          let actual = candidate
          try {
            const address = server.address()
            if (address && Number.isInteger(address.port)) actual = address.port
          } catch {}
          resolve(actual)
        }
        server.once('error', onError)
        server.once('listening', onListening)
        try { server.listen(candidate, '127.0.0.1') } catch (error) { onError(error) }
      }
      tryPort(startPort)
    })
  }

  function start() {
    if (started) return Promise.resolve(info())
    if (starting) return starting
    token = crypto.randomBytes(32).toString('hex')
    pid = process.pid
    server = http.createServer((req, res) => {
      handle(req, res).catch(() => {
        if (!res.headersSent) failure(res, 500, 'SEND_FAILED')
        else { try { res.end() } catch {} }
      })
    })
    server.requestTimeout = DEFAULT_SEND_TIMEOUT_MS + 15000
    server.headersTimeout = 10000
    const requested = Number.isInteger(options.port) && options.port >= 0 && options.port <= 65535
      ? options.port
      : parsePort(env.CHATHUB_SEND_API_PORT)
    starting = listen(requested).then(actual => {
      port = actual
      started = true
      if (typeof server.unref === 'function') server.unref()
      const value = info()
      try {
        fs.mkdirSync(userDataDir, { recursive: true })
        fs.writeFileSync(infoPath, JSON.stringify({ port: value.port, token: value.token, pid: value.pid }, null, 2) + '\n', {
          encoding: 'utf8',
          mode: 0o600
        })
        try { fs.chmodSync(infoPath, 0o600) } catch {}
      } catch (error) {
        try { if (server) server.close() } catch {}
        server = null
        starting = null
        started = false
        throw error
      }
      return value
    }).catch(error => {
      try { if (server) server.close() } catch {}
      server = null
      starting = null
      started = false
      throw error
    })
    return starting
  }

  function close() {
    idempotent.clear()
    for (const [requestId, entry] of [...pending]) {
      pending.delete(requestId)
      clearTimeout(entry.timer)
      entry.resolve({ ok: false, error: 'SEND_FAILED' })
    }
    if (!server) {
      started = false
      starting = null
      return Promise.resolve()
    }
    const current = server
    server = null
    started = false
    starting = null
    return new Promise(resolve => {
      try { current.close(() => resolve()) } catch { resolve() }
    })
  }

  async function setFileInput(requestId, webContentsId, senderId) {
    if (typeof requestId !== 'string' || !pending.has(requestId)) return { ok: false, error: 'NOT_FOUND' }
    if (!Number.isSafeInteger(webContentsId) || webContentsId <= 0) return { ok: false, error: 'BAD_REQUEST' }
    const entry = pending.get(requestId)
    if (entry.kind !== 'send' || !Array.isArray(entry.paths) || entry.paths.length === 0) {
      return { ok: false, error: 'NOT_FOUND' }
    }
    if (entry.senderId !== undefined && senderId !== undefined && entry.senderId !== senderId) {
      return { ok: false, error: 'NOT_ALLOWED' }
    }
    if (typeof options.setFileInput !== 'function') return { ok: false, error: 'SEND_FAILED' }
    try {
      const result = await options.setFileInput({
        paths: entry.paths.slice(),
        webContentsId,
        service: entry.service,
        senderId
      })
      return isObject(result) && result.ok === true ? { ok: true } : { ok: false, error: 'SEND_FAILED' }
    } catch {
      return { ok: false, error: 'SEND_FAILED' }
    }
  }

  function getRequestPaths(requestId, senderId) {
    if (typeof requestId !== 'string' || !pending.has(requestId)) return null
    const entry = pending.get(requestId)
    if (entry.kind !== 'send' || !Array.isArray(entry.paths) || entry.paths.length === 0) return null
    if (entry.senderId !== undefined && senderId !== undefined && entry.senderId !== senderId) return null
    return entry.paths.slice()
  }

  function acceptRendererResult(requestId, raw, senderId) {
    if (typeof requestId !== 'string' || !pending.has(requestId)) return false
    const entry = pending.get(requestId)
    if (entry.senderId !== undefined && senderId !== undefined && entry.senderId !== senderId) return false
    return finishPending(requestId, entry.kind === 'read' ? sanitizeReadResult(raw) : sanitizeRendererResult(raw))
  }

  return {
    start,
    close,
    info,
    acceptRendererResult,
    setFileInput,
    getRequestPaths,
    // Для тестов/диагностики: фактический порт после listen (в т.ч. port: 0).
    get port() { return port },
    get auditPath() { return auditPath }
  }
}

module.exports = {
  SERVICES,
  DEFAULT_PORT,
  DEFAULT_RATE_LIMIT,
  MAX_TEXT,
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_TOTAL_FILE_BYTES,
  MAX_MESSAGES_LIMIT,
  ERROR_STATUS,
  DEFAULT_AUDIT_MAX_BYTES,
  DEFAULT_AUDIT_BACKUPS,
  DEFAULT_IDEMPOTENT_TTL_MS,
  DEFAULT_IDEMPOTENT_MAX_ENTRIES,
  createSendApi,
  normalizeText,
  parsePort
}