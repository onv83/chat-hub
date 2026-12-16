'use strict'

// renderer-core/favorites.js — выбор, стабильные ключи и порядок избранного.
//
// Модуль не трогает DOM и сеть. Чистые операции получают список пинов и снимок
// активности явно; favoritesOf/pinKeyOf сохранены с прежними сигнатурами и
// читают глобальный state, как и раньше, — так вызовы в renderer.js не меняются.
// Перерисовку и перестановку строк по-прежнему делает renderer.js: здесь только
// вычисление порядка (sortFavoritesOrder), без renderChatList/reorderChatRows.

;(function (root) {
function favoritesOf(svcId, optionalIds) {
  const ids = optionalIds === undefined ? null : new Set(optionalIds)
  return state.cfg.pinned.filter(p => p.serviceId === svcId && (!ids || ids.has(p.id)))
}

function pinKeyOf(svcId, url, title) {
  const svc = (state.cfg.services || []).find(s => s.id === svcId)
  // MAX/Телемост дают deep-link на чат (web.max.ru/-7672…) — различаем по нему,
  // а на базовом URL (открыт список чатов) — по названию
  if (svcId === 'max' || svcId === 'ydx') {
    if (svc && url && String(url).split('?')[0] !== String(svc.url).split('?')[0]) {
      return svcId + '|' + String(url).split('?')[0]
    }
    return svcId + '|' + String(title).trim()
  }
  return svcId + '|' + url
}

// Ключ сортировки одного пина. Уровни:
//   3 — закреплён 📌 вручную (как в Telegram) — всегда верх;
//   2 — есть время последнего сообщения (или пришли сообщения) — свежее выше;
//   1 — позиция строки в списке мессенджера (TG/MAX сортируют по свежести);
//   0 — порядок добавления.
// Время последнего сообщения, «открыл, но не писал» активностью не считается.
function favoriteSortKey(pin, index, activity) {
  const source = activity && typeof activity === 'object' ? activity : {}
  const lastMsgAt = source.lastMsgAt || {}
  const lastMsgDayOnly = source.lastMsgDayOnly || {}
  const rankAct = source.rankAct || {}
  const rawAct = lastMsgAt[pin.id] || 0
  const act = rawAct > Date.now() + 60000 && lastMsgDayOnly[pin.id] !== true ? 0 : rawAct
  if (pin.priority) return [3, act, -index]
  if (act) return [2, act, -index]
  const rank = rankAct[pin.id]
  if (typeof rank === 'number' && rank < 9999) return [1, -rank, -index]
  return [0, 0, -index]
}

// Новый порядок пинов; исходный массив не меняется. Равные ключи сохраняют
// исходный порядок — сортировка стабильна, как и прежняя в renderer.js.
function sortFavoritesOrder(pins, activity) {
  const list = Array.isArray(pins) ? pins : []
  return list.map((p, i) => ({ p: p, k: favoriteSortKey(p, i, activity) }))
    .sort((a, b) => {
      for (let j = 0; j < 3; j++) { if (a.k[j] !== b.k[j]) return b.k[j] - a.k[j] }
      return 0
    })
    .map(x => x.p)
}

const api = { favoritesOf, pinKeyOf, favoriteSortKey, sortFavoritesOrder }
if (typeof module === 'object' && module.exports) module.exports = api
else {
  Object.assign(root, api)
  root.ChatHubFavorites = api
}
})(typeof globalThis !== 'undefined' ? globalThis : this)
