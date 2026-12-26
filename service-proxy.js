'use strict'

// Разбор и проверка прокси сервиса. Вынесено из main.js, чтобы проверка не
// зависела от синтетических таймеров стенда и тестировалась без сети.
const net = require('net')

const DEFAULT_PROXY_PROBE_TIMEOUT_MS = 700

// Поддерживаем строки настроек: socks5://host:port, http://host:port,
// https://host:port и host:port без схемы. Порт обязателен: без него нельзя
// отличить «прокси не задан» от адреса с портом по умолчанию.
function parseProxyEndpoint(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) return null
  let protocol = ''
  let rest = text
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text)
  if (scheme) {
    protocol = scheme[1].toLowerCase()
    rest = text.slice(scheme[0].length)
  }
  const slash = rest.indexOf('/')
  if (slash >= 0) rest = rest.slice(0, slash)
  // Учётные данные не нужны TCP-пробе и не должны попадать в диагностику.
  // Для host:port отбрасываем userinfo, а исходную строку целиком отдельно
  // возвращает resolveProxyConfig в proxyRules — Chromium получает логин/пароль.
  const at = rest.lastIndexOf('@')
  if (at >= 0) rest = rest.slice(at + 1)
  if (!rest) return null
  let host = ''
  let portText = ''
  if (rest.startsWith('[')) {
    const ipv6 = /^\[([0-9a-f:.]+)\](?::(\d+))?$/i.exec(rest)
    if (!ipv6) return null
    host = ipv6[1]
    portText = ipv6[2] || ''
  } else {
    const colon = rest.lastIndexOf(':')
    if (colon <= 0) return null
    host = rest.slice(0, colon)
    portText = rest.slice(colon + 1)
  }
  if (!host || !/^\d+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return { protocol, host, port }
}

// Короткая TCP-проба: connect успешен — прокси слушает порт. Ошибка,
// таймаут и исключения считаются недоступностью; сокет всегда закрываем.
function probeProxyEndpoint(endpoint, options = {}) {
  const netImpl = options.net || net
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_PROXY_PROBE_TIMEOUT_MS
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout
  return new Promise(resolve => {
    if (!endpoint || typeof endpoint.host !== 'string' || !endpoint.host ||
        !Number.isInteger(endpoint.port) || endpoint.port <= 0) {
      resolve(false)
      return
    }
    let settled = false
    let socket = null
    let timer = null
    const finish = reachable => {
      if (settled) return
      settled = true
      if (timer !== null) {
        try { clearTimer(timer) } catch {}
      }
      if (socket) {
        try { socket.removeAllListeners?.() } catch {}
        try { socket.destroy() } catch {}
      }
      resolve(reachable === true)
    }
    try {
      socket = netImpl.connect({ host: endpoint.host, port: endpoint.port })
      if (!socket || typeof socket.once !== 'function') {
        finish(false)
        return
      }
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
      socket.once('timeout', () => finish(false))
      if (typeof socket.setTimeout === 'function') {
        try { socket.setTimeout(timeoutMs) } catch {}
      }
    } catch {
      finish(false)
      return
    }
    timer = setTimer(() => finish(false), timeoutMs)
  })
}

// Безопасная подпись прокси для состояния и renderer: userinfo не нужен в
// интерфейсе и не должен утекать вместе с уведомлением. host:port сохраняем.
function proxyDisplay(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) return ''
  const endpoint = parseProxyEndpoint(text)
  if (endpoint) {
    const scheme = endpoint.protocol ? endpoint.protocol + '://' : ''
    const host = endpoint.host.includes(':') ? '[' + endpoint.host + ']' : endpoint.host
    return scheme + host + ':' + endpoint.port
  }
  // Даже для не разобранной строки не возвращаем возможные user:password.
  return text.replace(/\/\/[^/@\s]+@/g, '//')
}

// Единое решение для main: что именно передать в ses.setProxy. probe
// инжектируется тестами; в приложении это probeProxyEndpoint с реальным net.
async function resolveProxyConfig(raw, options = {}) {
  const proxy = String(raw == null ? '' : raw).trim()
  if (!proxy) return { mode: 'system', proxy: '', reachable: null, fallback: false }
  const endpoint = parseProxyEndpoint(proxy)
  // Непонятную строку нельзя ни честно проверить, ни безопасно передать как
  // «успешную» настройку. Не оставляем её Chromium: переходим на прямое
  // соединение с явной пометкой unverified/reason, а исходное значение остаётся
  // только в config и в тексте диагностики.
  if (!endpoint) {
    return {
      mode: 'system',
      proxy,
      reachable: null,
      unverified: true,
      fallback: true,
      proxyFallback: true,
      proxyUnreachable: true,
      reason: 'unparsed'
    }
  }
  const probe = typeof options.probe === 'function' ? options.probe : probeProxyEndpoint
  let reachable = false
  try {
    reachable = await probe(endpoint, { timeoutMs: options.timeoutMs })
  } catch {
    reachable = false
  }
  if (reachable === true) {
    return { proxyRules: proxy, proxy, endpoint, reachable: true, fallback: false }
  }
  return {
    mode: 'system',
    proxy,
    endpoint,
    reachable: false,
    fallback: true,
    proxyFallback: true,
    proxyUnreachable: true,
    reason: 'unreachable'
  }
}

module.exports = {
  DEFAULT_PROXY_PROBE_TIMEOUT_MS,
  parseProxyEndpoint,
  probeProxyEndpoint,
  proxyDisplay,
  resolveProxyConfig
}