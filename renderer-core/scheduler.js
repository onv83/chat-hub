'use strict'

// renderer-core/scheduler.js — расчёт каденции страховочного опроса.
//
// Здесь только чистые вычисления: интервал сервиса, его ближайший срок, список
// должных к проверке сервисов, видимость вкладки, событийное покрытие и возраст
// достоверного счётчика. Таймеры, запись state.unreadPollLastAt и сам опрос
// остаются в renderer.js: модуль не создаёт setTimeout, не ходит в сеть и не
// трогает DOM, кроме чтения видимой секции в unreadServiceVisible.
//
// Контракт окружения — те же глобальные имена, что в renderer.js (браузер
// грузит этот файл до renderer.js, а функции читают имена в момент вызова):
//   state.cfg.services / state.cfg.pinned / state.activePinId,
//   state.unreadPollLastAt / state.unreadCounterTrustedAt,
//   document, EVENT_FASTPATH_SERVICES, UNREAD_POLL_BASE_MS, UNREAD_POLL_MM_MS,
//   eventFastpathSettings / eventFastpathArmed / eventFastpathBlindService /
//   eventFastpathPartialService / eventFastpathWatcherHealthy.
// Так один файл обслуживает браузер и vm-стенды без копий расчёта, а обёртки
// в renderer.js остаются тонкими.

;(function (root) {
// Достоверный счётчик сервиса — это его ПОЛНЫЙ ответ (весь список / API),
// а не событийный проход по изменившимся строкам и не быстрый проброс одного
// открытого чата. Возраст считается от последнего такого ответа.
function unreadCounterTrustedAt(serviceId) {
  const at = (state.unreadCounterTrustedAt || {})[serviceId]
  return Number.isFinite(at) && at > 0 ? at : 0
}

function unreadCounterNoteTrusted(serviceId, at) {
  if (!serviceId) return
  const stamp = Number.isFinite(at) && at > 0 ? at : Date.now()
  state.unreadCounterTrustedAt = state.unreadCounterTrustedAt || {}
  const previous = state.unreadCounterTrustedAt[serviceId] || 0
  state.unreadCounterTrustedAt[serviceId] = Math.max(stamp, previous)
}

// Возраст последнего достоверного счётчика, мс. null — достоверного ответа ещё
// не было (это не «свежий ноль»): такой сервис нельзя считать подтверждённым.
function unreadCounterAgeMs(serviceId, now) {
  const at = unreadCounterTrustedAt(serviceId)
  if (!at) return null
  const stamp = Number.isFinite(now) ? now : Date.now()
  return Math.max(0, stamp - at)
}

// Метрика для диагностики: возраст достоверного счётчика по всем сервисам.
function unreadCounterAges(now) {
  const stamp = Number.isFinite(now) ? now : Date.now()
  const out = {}
  for (const svc of ((state.cfg && state.cfg.services) || [])) out[svc.id] = unreadCounterAgeMs(svc.id, stamp)
  return out
}

// Пользователь смотрит на вкладку сервиса: её бейдж видно на экране, поэтому
// редкая страховка здесь неуместна — читаем коротким интервалом. «Сборная» с
// выбранным чатом этого сервиса — тот же случай: строка избранного на экране.
function unreadServiceVisible(serviceId) {
  try {
    const pane = document.querySelector('section[data-tab="svc:' + serviceId + '"]')
    if (pane && pane.classList && pane.classList.contains('visible')) return true
    const combined = document.querySelector('section[data-tab="combined"]')
    if (!combined || !combined.classList || !combined.classList.contains('visible')) return false
    const pin = (state.cfg.pinned || []).find(p => p.id === state.activePinId)
    return !!pin && pin.serviceId === serviceId
  } catch (e) { return false }
}

// Полное событийное покрытие ОДНОГО сервиса: наблюдатель взведён и видит не
// меньше половины избранных (не слеп и не частичен). Это единственное условие
// длинного интервала — состояние чужого списка на него не влияет.
// Взведённый, но нездоровый наблюдатель покрытием не считается: на живом DEV
// ydx «взводился» с watched-строками, но не отдал ни одного события и падал с
// NO_CONTAINER — сервис не должен уходить на 30-секундную паузу.
function unreadServiceCovered(serviceId) {
  if (EVENT_FASTPATH_SERVICES.indexOf(serviceId) < 0) return false
  if (!eventFastpathSettings().enabled) return false
  if (!eventFastpathArmed(serviceId)) return false
  if (eventFastpathBlindService(serviceId)) return false
  if (eventFastpathPartialService(serviceId)) return false
  if (typeof eventFastpathWatcherHealthy === 'function' && !eventFastpathWatcherHealthy(serviceId)) return false
  return true
}

// Интервал одного сервиса. Событийное покрытие даёт страховочную паузу, но
// только при подтверждённом счётчике; видимость даёт короткий интервал, а
// сервис без покрытия живёт на своём полу (у Mattermost — API-лимиты).
function unreadServiceIntervalMs(serviceId) {
  const settings = eventFastpathSettings()
  const base = UNREAD_POLL_BASE_MS
  const safety = settings.safetyPollSeconds * 1000
  if (unreadServiceVisible(serviceId)) return base
  if (!unreadServiceCovered(serviceId)) {
    return Math.max(base, serviceId === 'mm' ? UNREAD_POLL_MM_MS : base)
  }
  // «Давность успешного ответа»: покрытый сервис без достоверного счётчика
  // дольше двух страховочных пауз теряет право на длинную паузу — короткий
  // интервал остаётся только у него одного, остальные не ускоряются.
  const age = unreadCounterAgeMs(serviceId, Date.now())
  if (age === null || age >= 2 * safety) return base
  return Math.max(base, safety)
}

// План на момент now: у каждого сервиса свой срок. nextAt=0 — сервис ещё ни
// разу не опрашивался, значит проверка нужна сразу.
function unreadPollPlan(now) {
  const stamp = Number.isFinite(now) ? now : Date.now()
  const last = state.unreadPollLastAt || (state.unreadPollLastAt = {})
  const services = (state.cfg && state.cfg.services) || []
  return services.map(svc => {
    const raw = last[svc.id]
    const lastAt = Number.isFinite(raw) && raw > 0 ? raw : 0
    const intervalMs = unreadServiceIntervalMs(svc.id)
    const nextAt = lastAt > 0 ? lastAt + intervalMs : 0
    return { serviceId: svc.id, lastAt, intervalMs, nextAt, due: nextAt <= stamp }
  })
}

// Сколько ждать ближайшей проверки: минимум по сервисам, а не общий интервал.
function unreadPollWaitMs(now) {
  const stamp = Number.isFinite(now) ? now : Date.now()
  const plan = unreadPollPlan(stamp)
  if (!plan.length) return UNREAD_POLL_BASE_MS
  return Math.max(0, Math.min.apply(null, plan.map(item => item.nextAt - stamp)))
}

// Только те сервисы, чей срок наступил: остальные в этом проходе не трогаем.
function unreadPollDueServices(now) {
  const stamp = Number.isFinite(now) ? now : Date.now()
  return unreadPollPlan(stamp).filter(item => item.due).map(item => item.serviceId)
}

// Диагностика: самый короткий интервал среди сервисов (сколько ждёт ближайшая
// проверка). Полная картина сроков — в eventFastpathReport().pollPlan.
function unreadPollIntervalMs() {
  const plan = unreadPollPlan(Date.now())
  if (!plan.length) return UNREAD_POLL_BASE_MS
  return Math.min.apply(null, plan.map(item => item.intervalMs))
}

const api = {
  unreadCounterTrustedAt,
  unreadCounterNoteTrusted,
  unreadCounterAgeMs,
  unreadCounterAges,
  unreadServiceVisible,
  unreadServiceCovered,
  unreadServiceIntervalMs,
  unreadPollPlan,
  unreadPollWaitMs,
  unreadPollDueServices,
  unreadPollIntervalMs
}
if (typeof module === 'object' && module.exports) module.exports = api
else {
  Object.assign(root, api)
  root.ChatHubScheduler = api
}
})(typeof globalThis !== 'undefined' ? globalThis : this)
