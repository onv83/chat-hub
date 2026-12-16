'use strict'

// renderer-core/webview-lifecycle.js — чистая часть управления webview
// (P2-16, этап 4).
//
// Здесь только расчёты и проверки, без DOM, Electron и IPC:
//   - реестр экземпляров: роль (service|pin|export) и неизменяемый токен
//     role:id:seq, по которому main связывает метрики именно с этой вьюхой;
//   - проверки соответствия: роль экземпляра и partition (сессия) сервиса;
//   - очередь предзагрузки: причина и полоса приоритета, решение о переносе
//     уже стоящего задания, стабильная вставка, снятие заданий закрытых вьюх;
//   - счётчики метрик очереди: исходы загрузок и ожидание по причинам.
//
// Создание элемента, атрибуты partition/webpreferences, обработчики событий,
// window.hub.registerWebviewInstance, loadURL и таймеры остаются в renderer.js
// тонкими обёртками с прежними глобальными именами.
//
// Контракт окружения — те же глобальные имена, что в renderer.js (браузер
// грузит этот файл до renderer.js, а функции читают имена в момент вызова):
//   state.hubViewSeq / state.preloadStats,
//   preloadQueue / preloadBusy,
//   configuredServiceOf, mcpExportRun, SERVICE_MEMORY_GUARD_SINGLE_MIB.
// Так один файл обслуживает браузер и vm-стенды без копий расчёта.

;(function (root) {
// Роль экземпляра: pin/export сохраняются, всё остальное — сервисный
// сборщик. Опечатка в opts.role не создаёт вьюху без учёта памяти.
function hubViewRole(value) {
  return value === 'pin' || value === 'export' ? value : 'service'
}

// Реестр экземпляров: роль + id + порядковый номер на процесс. Токен
// неизменяем и уникален, поэтому метрики main нельзя спутать с другой вьюхой.
function nextHubViewInstance(role, id) {
  state.hubViewSeq = (Number(state.hubViewSeq) || 0) + 1
  return String(role || 'view') + ':' + String(id || '') + ':' + state.hubViewSeq
}

// Сессия раздела: partition webview обязан совпадать с partition сервиса.
// Макет без getAttribute (тесты) сессию не подменяет — проверка пропускается.
function guestSessionMatches(view, serviceId) {
  const svc = configuredServiceOf(serviceId)
  if (!svc) return false
  if (typeof svc.partition !== 'string' || !svc.partition) return true
  if (!view || typeof view.getAttribute !== 'function') return true
  return String(view.getAttribute('partition') || '') === svc.partition
}

// Активный сбор (MCP-выгрузка) читает живые документы: менять их под ним
// нельзя — ни представления избранного, ни вкладки-сборщики.
function mcpCollectionActive() {
  try {
    return !!(typeof mcpExportRun !== 'undefined' && mcpExportRun && mcpExportRun.running)
  } catch (e) { return false }
}

// Снимок main: массив экземпляров с ролью и токеном. Старый ответ без
// instances не используется — без роли нельзя безопасно выбрать жертву.
function guardMetricInstances(metrics) {
  if (!metrics || typeof metrics !== 'object') return []
  return Array.isArray(metrics.instances) ? metrics.instances : []
}

// Память конкретного экземпляра (id сервиса + роль + токен). Один экземпляр —
// одна запись; несколько записей одного токена берут максимум, не сумму.
function guardMemoryFor(entries, serviceId, role, instance) {
  if (!instance) return null
  let best = null
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.id !== serviceId || entry.role !== role || entry.instance !== instance) continue
    const mem = Number(entry.memoryMiB)
    if (!Number.isFinite(mem) || mem <= 0) continue
    best = best === null ? mem : Math.max(best, mem)
  }
  return best
}

// Давление может исходить от гостя без роли (старый/чужой экземпляр). Если он
// не меньше сервисного кандидата, перезапуск сборщика ничего не докажет —
// лучше подождать следующего снимка, чем жертвовать сборщиком по догадке.
function guardForeignPressure(entries, candidateMemoryMiB) {
  const floor = Math.max(SERVICE_MEMORY_GUARD_SINGLE_MIB, Number(candidateMemoryMiB) || 0)
  return entries.some(entry => {
    if (!entry || typeof entry !== 'object') return false
    if (entry.role === 'service' || entry.role === 'pin') return false
    const mem = Number(entry.memoryMiB)
    return Number.isFinite(mem) && mem >= floor
  })
}

// Сравнение адресов документа: нормализованный href, а для нечитаемых
// адресов — точное совпадение строк. Используется и очередью, и ожиданием
// навигации.
function sameViewUrl(current, target) {
  try { return new URL(String(current)).href === new URL(String(target)).href } catch {
    return String(current || '') === String(target || '')
  }
}

// Причина и полоса приоритета задания очереди. userReason — константа
// renderer.js (PRELOAD_REASON_USER), чтобы литерал не дублировался в core.
function preloadJobPlan(opts, userReason) {
  const user = String(userReason || 'user')
  const options = typeof opts === 'boolean' ? { front: opts, reason: opts ? user : 'auto' } : (opts || {})
  const reason = String(options.reason || (options.front ? user : 'auto')).slice(0, 24)
  const priority = options.priority === 'user' || options.priority === 0 || reason === user || options.front ? 0 : 1
  return { reason, priority }
}

// Что делать с уже стоящим в очереди заданием при повторной постановке:
// 'promote' — поднять в приоритетную полосу и обновить адрес/причину,
// 'retarget' — только адрес (полоса и причина те же), 'none' — ничего.
function preloadJobAdjustment(job, next) {
  if (!job) return { action: 'none' }
  if (next.priority < job.priority || job.reason !== next.reason) {
    return { action: 'promote', previousReason: job.reason }
  }
  return job.url !== next.url ? { action: 'retarget' } : { action: 'none' }
}

// Стабильная вставка: пользовательские задания идут перед фоновыми, внутри
// полосы сохраняется порядок постановки.
function insertPreloadJob(job) {
  if (job.priority > 0) { preloadQueue.push(job); return }
  let i = 0
  while (i < preloadQueue.length && preloadQueue[i].priority === 0) i++
  preloadQueue.splice(i, 0, job)
}

// Снять задания одной вьюхи: уничтожение не должно оставлять в очереди
// документ, которого уже нет.
function preloadQueueRemoveView(view) {
  let removed = 0
  for (let i = preloadQueue.length - 1; i >= 0; i--) {
    if (preloadQueue[i].wv === view) { preloadQueue.splice(i, 1); removed += 1 }
  }
  return removed
}

// Пакетное вытеснение: снять задания набора вьюх до первого уничтожения,
// иначе завершение текущего загрузчика запустит следующую жертву.
function preloadQueueRemoveViews(views) {
  if (!views || typeof views.has !== 'function') return 0
  let removed = 0
  for (let i = preloadQueue.length - 1; i >= 0; i--) {
    if (views.has(preloadQueue[i].wv)) { preloadQueue.splice(i, 1); removed += 1 }
  }
  return removed
}

function preloadStatsState() {
  let stats = state.preloadStats
  if (!stats || typeof stats !== 'object') {
    stats = state.preloadStats = {
      enqueued: 0, started: 0, done: 0, failed: 0, timedOut: 0, dropped: 0,
      waitCount: 0, waitTotalMs: 0, waitMaxMs: 0, lastWaitMs: 0, byReason: {}
    }
  }
  if (!stats.byReason || typeof stats.byReason !== 'object') stats.byReason = {}
  return stats
}

function preloadReasonStats(reason) {
  const stats = preloadStatsState()
  const key = String(reason || 'auto').slice(0, 24)
  if (!stats.byReason[key]) stats.byReason[key] = { enqueued: 0, waitCount: 0, waitTotalMs: 0, waitMaxMs: 0, lastWaitMs: 0 }
  return stats.byReason[key]
}

function recordPreloadWait(job, now) {
  const stats = preloadStatsState()
  const wait = Math.max(0, Number(now) - (Number(job && job.enqueuedAt) || Number(now)))
  stats.waitCount += 1
  stats.waitTotalMs += wait
  stats.waitMaxMs = Math.max(stats.waitMaxMs, wait)
  stats.lastWaitMs = wait
  const byReason = preloadReasonStats(job && job.reason)
  byReason.waitCount += 1
  byReason.waitTotalMs += wait
  byReason.waitMaxMs = Math.max(byReason.waitMaxMs, wait)
  byReason.lastWaitMs = wait
  job.waitMs = wait
}

// Наблюдаемые метрики очереди: глубина, исходы загрузок и ожидание по причинам.
function preloadQueueStats() {
  const stats = preloadStatsState()
  const byReason = {}
  for (const key of Object.keys(stats.byReason)) {
    const item = stats.byReason[key] || {}
    const count = Number(item.waitCount) || 0
    byReason[key] = {
      enqueued: Number(item.enqueued) || 0,
      waitCount: count,
      waitAvgMs: count ? Math.round((Number(item.waitTotalMs) || 0) / count) : 0,
      waitMaxMs: Number(item.waitMaxMs) || 0,
      lastWaitMs: Number(item.lastWaitMs) || 0
    }
  }
  const waitCount = Number(stats.waitCount) || 0
  return {
    depth: preloadQueue.length,
    busy: preloadBusy,
    enqueued: Number(stats.enqueued) || 0,
    started: Number(stats.started) || 0,
    done: Number(stats.done) || 0,
    failed: Number(stats.failed) || 0,
    timedOut: Number(stats.timedOut) || 0,
    dropped: Number(stats.dropped) || 0,
    waitCount,
    waitAvgMs: waitCount ? Math.round((Number(stats.waitTotalMs) || 0) / waitCount) : 0,
    waitMaxMs: Number(stats.waitMaxMs) || 0,
    lastWaitMs: Number(stats.lastWaitMs) || 0,
    byReason
  }
}

const api = {
  hubViewRole,
  nextHubViewInstance,
  guestSessionMatches,
  mcpCollectionActive,
  guardMetricInstances,
  guardMemoryFor,
  guardForeignPressure,
  sameViewUrl,
  preloadJobPlan,
  preloadJobAdjustment,
  insertPreloadJob,
  preloadQueueRemoveView,
  preloadQueueRemoveViews,
  preloadStatsState,
  preloadReasonStats,
  recordPreloadWait,
  preloadQueueStats
}
if (typeof module === 'object' && module.exports) module.exports = api
else root.ChatHubWebviewLifecycle = api
})(typeof globalThis !== 'undefined' ? globalThis : this)
