/* ChatHub — renderer
   Вкладки мессенджеров (живые веб-версии) + «сборная вкладка» —
   классический мессенджер: слева список избранного, справа содержание чата.
   Непрочитанные: красный бейдж-счётчик; упоминания (@) — отдельным стилем.

   Правка модулей мессенджеров — обязательная запись в CHANGELOG-MESSENGERS.md
   (дата, сервис, что изменено, почему, какими тестами закрыто).

   Гостевые экстракторы и их статические помощники живут в
   renderer-core/guest-scripts.js (P2-16): файл подключается в index.html до
   этого скрипта, имена остаются глобальными, а .toString() отдаёт тот же
   текст, что раньше уезжал в executeJavaScript.

   Чистая часть управления webview (реестр экземпляров, проверка partition,
   очередь предзагрузки и её метрики) — renderer-core/webview-lifecycle.js
   (P2-16): здесь остаются DOM, window.hub и таймеры. */

const state = {
  cfg: null,
  activePinId: '',     // session-only: restored config must never open a chat
  svcViews: {},        // serviceId -> <webview> вкладки мессенджера
  pinViews: {},        // pinId -> <webview> этого чата: гружен заранее, открытие мгновенное
  mcpExportViews: {},  // pinId -> короткоживущая копия-источник выгрузки (P2-03), не показывается
  // Telegram: webk в копии-источнике иногда не поднимает приложение (остаётся
  // страница входа или пустой скелет). Один отказ на прогон закрывает копии для
  // остальных чатов: они читаются из своих представлений, без ожидания впустую.
  mcpTgCopyBlocked: null,   // {runId, code, at} — копии TG для этого прогона не годятся
  combinedBuilt: false,
  liveAct: {},         // pinId -> Date.now() всплеска активности (пришли сообщения)
  lastMsgPreview: {},  // pinId -> текст последнего сообщения (превью в строке)
  msgAuth: {},         // pinId -> {text,out,name}: авторство, выученное из открытого чата
  rankAct: {},         // pinId -> позиция строки в списке мессенджера (меньше = свежее; 9999 = не в списке)
  prevUnread: {},      // pinId -> прошлое число непрочитанных (детект новых сообщений)
  unreadBaseC: {},     // pinId -> база count «новых» (сохраняется в cfg.activity)
  unreadBaseM: {},     // pinId -> база mentions «новых» (сохраняется в cfg.activity)
  unreadTotals: {},    // pinId -> последние достоверные {c,m} непрочитанных
  lastUsed: {},        // pinId -> Date.now() последнего открытия (для вытеснения неактивных вьюх)
  svcIcons: {},        // serviceId -> data URL фирменной иконки мессенджера (favicon)
  lastMsgAt: {},       // pinId -> время последнего сообщения в чате (мс) — сортировка «главное — активность»
  lastMsgText: {},     // pinId -> компактный текст времени для строки («17:30», «пн», «12.03»)
  mmUserIds: {},       // username Mattermost -> user id (для мэтчинга DM-каналов по API)
  mmChannelsAt: 0,     // когда последний раз читали last_post_at через API MM
  tgPeerOf: {},        // TG pinId -> числовой peer-id (однозначное сопоставление строк)
  // TG pinId -> account-scoped ключ инвалидации. Это НЕ доказательство
  // identity: он лишь позволяет отличить смену аккаунта/peer от холодного
  // старта, когда прежней привязки ещё не было.
  tgIdentityKeys: {},
  // MAX pinId -> реальное имя чата из шапки. Вместе с ним хранится проверенный
  // pathname: без привязки к pin.url чужой заголовок не должен мапить пин.
  maxRemoteTitle: {},
  maxRemoteTitlePath: {}, // MAX pinId -> pathname, на котором прочитан maxRemoteTitle
  // MAX pinId -> сколько ПОДТВЕРЖДЁННЫХ полных обходов подряд не нашли имя.
  // Session-only: в activity не пишется, сбрасывается при нахождении имени.
  maxRemoteTitleMissing: {},
  unreadTotalsAt: {},   // pinId -> Date.now() последнего достоверного замера непрочитанных
  maxSession: { state: 'unknown', streak: 0, since: 0, lastOkAt: 0, noticeSent: false },
  serviceSessionLog: { mm: [], max: [], tg: [], ydx: [] }, // serviceId -> журнал сеансов (переживает перезапуск)
  serviceTimeFallbackLog: [],                             // фолбэки времени строки, последние 50 записей
  serviceNotices: {},                                     // serviceId -> {load, proxy}: баннер сбоя/прокси
  svcOriginReturnTimers: {}                               // serviceId -> таймер автовозврата скрытой сервисной вкладки
}

// Автовозврат сервисной вкладки на исходную страницу после ухода пользователя.
// Mattermost не должен открываться на последнем канале: его исходная — /threads.
const SERVICE_ORIGIN_RETURN_DELAY_MS = 600000
const SERVICE_ORIGIN_RETURN_SERVICE_IDS = ['mm', 'tg', 'max', 'ydx']

// сколько чатов избранного держать загруженными одновременно: каждый webview —
// отдельный процесс мессенджера (~150-250 МБ); 68 чатов = ~16 ГБ оперативки.
// Верхние чаты списка (приоритет/свежие) предзагружены, остальные грузятся
// по клику; давно не открывавшиеся — вытесняются (LRU)
function maxLiveViews() { return parseInt(state.cfg.maxLiveViews, 10) > 0 ? parseInt(state.cfg.maxLiveViews, 10) : 8 }

// Селекторы заголовка открытого чата (имя при добавлении в избранное)
const NAME_SELECTORS = {
  mm: ['#channelHeaderTitle', '[data-testid="channelHeaderTitle"]', '.channel-header__title'],
  tg: ['.top .user-title .peer-title', '.top .peer-title', '.topbar .peer-title', '.chat-info .peer-title'],
  max: ['.app main h1', '.app main .title', '.app main h2'],
  ydx: ['.yamb-chat .ui-entity-block__details .ui-text', '.yamb-chat .ui-cell.ui-cell_flex .ui-text', '.yamb-chat .ui-entity-block__details']
}

// Экстракторы непрочитанных и сборщики папок запускаются ВНУТРИ страниц
// мессенджеров — сериализуются в executeJavaScript (как __chatHubApplyCss).
function muteMessengerAudio(wv) {
  try { if (!wv) return
    if (wv.setAttribute) wv.setAttribute('muted', '')
    const apply = () => { try { if (typeof wv.setAudioMuted === 'function') wv.setAudioMuted(true) } catch (e) {} }
    apply()
    if (typeof wv.addEventListener === 'function') wv.addEventListener('dom-ready', apply)
  } catch (e) {}
}

const UNREAD_EXTRACTORS = {
  mm: __chatHubMmUnread,
  tg: __chatHubTgUnread,
  max: __chatHubMaxUnread,
  ydx: __chatHubYdxUnread
}

function cloneConfigForSave(cfg) {
  return JSON.parse(JSON.stringify(cfg))
}

// Сравнение разделов конфига по значению: очередь не должна считать
// пересозданный, но идентичный объект изменением.
function configValuesEqual(a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!configValuesEqual(a[i], b[i])) return false
    return true
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aKeys = Object.keys(a)
    if (aKeys.length !== Object.keys(b).length) return false
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key) || !configValuesEqual(a[key], b[key])) return false
    }
    return true
  }
  return false
}

// Только изменившиеся верхнеуровневые разделы: main сливает их с актуальным
// подтверждённым конфигом, поэтому фоновая запись не затирает чужую правку.
function configPatchAgainst(confirmed, cfg) {
  const patch = {}
  for (const key of Object.keys(cfg)) {
    if (!confirmed || !configValuesEqual(confirmed[key], cfg[key])) patch[key] = cfg[key]
  }
  return patch
}

function queueConfigSave(task) {
  const previous = state.configSaveQueue || Promise.resolve()
  const run = previous.then(task)
  state.configSaveQueue = run.catch(() => {})
  return run
}

function saveConfig(cfg = state.cfg) {
  const bridge = window.hub.saveConfig
  // Снимок фиксируется ДО очереди и не зависит от последующих правок формы.
  const snapshot = cloneConfigForSave(cfg)
  const patch = configPatchAgainst(state.confirmedCfg, snapshot)
  if (!Object.keys(patch).length) return Promise.resolve(true)
  return queueConfigSave(async () => {
    const result = await bridge(cloneConfigForSave(patch))
    // Подтверждённое состояние меняется только после успешного ответа main.
    state.confirmedCfg = { ...(state.confirmedCfg || {}), ...cloneConfigForSave(patch) }
    return result
  })
}

function showAnnotationDialog(initial, opener = document.activeElement, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  return new Promise(resolve => {
    const overlay = document.createElement('div')
    overlay.id = 'annotation-dialog'
    overlay.className = 'annotation-dialog-backdrop'
    const card = document.createElement('section')
    card.className = 'annotation-dialog'
    card.setAttribute('role', 'dialog')
    card.setAttribute('aria-modal', 'true')
    card.setAttribute('aria-labelledby', 'annotation-dialog-title')
    card.setAttribute('aria-describedby', 'annotation-dialog-hint')
    const title = document.createElement('h2')
    title.id = 'annotation-dialog-title'
    title.textContent = opts.title || 'Комментарий к чату'
    const hint = document.createElement('p')
    hint.id = 'annotation-dialog-hint'
    hint.textContent = opts.hint || 'Комментарий виден только в ChatHub и помогает искать чат.'
    const label = document.createElement('label')
    label.htmlFor = 'annotation-dialog-input'
    label.textContent = opts.label || 'Комментарий'
    const input = document.createElement('input')
    input.id = 'annotation-dialog-input'
    input.type = 'text'
    input.maxLength = 80
    input.value = initial || ''
    input.placeholder = opts.placeholder || 'Например: Инженер'
    input.dataset.annotationInput = 'true'
    const actions = document.createElement('div')
    actions.className = 'annotation-dialog-actions'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = 'Отмена'
    const save = document.createElement('button')
    save.type = 'button'
    save.className = 'primary'
    save.dataset.act = 'save-annotation'
    save.textContent = 'Сохранить'
    actions.append(cancel, save)
    card.append(title, hint, label, input, actions)
    overlay.appendChild(card)
    let settled = false
    const close = value => {
      if (settled) return
      settled = true
      overlay.removeEventListener('keydown', onKey)
      overlay.remove()
      setTimeout(() => {
        const target = typeof opener === 'function' ? opener() : opener
        if (target?.isConnected) {
          try { target.focus?.() } catch (e) {}
        } else {
          const list = document.getElementById('chat-list')
          if (list) {
            list.tabIndex = -1
            try { list.focus?.() } catch (e) {}
          }
        }
        resolve(value)
      }, 0)
    }
    const onKey = event => {
      if (event.key === 'Escape') {
        event.preventDefault()
        close(null)
        return
      }
      if (event.key === 'Enter' && event.target === cancel) {
        event.preventDefault()
        return
      }
      if (event.key === 'Enter' && (event.target === input || event.target === save)) {
        event.preventDefault()
        close(input.value)
        return
      }
      if (event.key === 'Tab') {
        const controls = [input, cancel, save]
        const index = controls.indexOf(document.activeElement)
        if (event.shiftKey && index <= 0) {
          event.preventDefault()
          save.focus()
        } else if (!event.shiftKey && index === controls.length - 1) {
          event.preventDefault()
          input.focus()
        }
      }
    }
    overlay.addEventListener('keydown', onKey)
    overlay.addEventListener('click', event => { if (event.target === overlay) close(null) })
    cancel.onclick = () => close(null)
    save.onclick = () => close(input.value)
    document.body.appendChild(overlay)
    input.focus()
    input.select()
  })
}

init()

async function init() {
  state.cfg = await window.hub.getConfig()
  // P2-02: подтверждённый main снимок. Формы редактируют черновики, а
  // state.cfg меняется только после успешного сохранения/подтверждения.
  state.confirmedCfg = cloneConfigForSave(state.cfg)
  // Политика памяти фиксируется сразу после получения конфига и дальше не
  // меняется: галочки в «Настройках» пишут только state.cfg. Снимок неизменяем.
  const initialPolicy = state.cfg || {}
  state.serviceMemoryPolicy = Object.freeze({
    backgroundThrottling: initialPolicy.serviceBackgroundThrottling === true,
    idleUnload: initialPolicy.serviceIdleUnload === true,
    memoryGuard: initialPolicy.serviceMemoryGuard === true
  })
  state.activePinId = ''
  ensureKeys(state.cfg)
  // Базовая точка простоя — время старта. Автоматическое создание, опрос и
  // пересоздание вкладок её НЕ сдвигают, только явный клик по вкладке.
  const startedAt = Date.now()
  state.svcIdleAt = {}
  state.svcGuardCooldown = {}
  for (const svc of state.cfg.services) state.svcIdleAt[svc.id] = startedAt
  // Активность уже восстановлена из cfg.activity; сортируем ДО первой
  // отрисовки «Сборной», иначе Telegram догоняет порядок только после
  // первого фонового pollUnread (через несколько секунд после старта).
  sortFavoritesByActivity()
  buildTabs()
  applyTheme()
  applyLayout()
  applyBadgeVisibility()
  applyFavouriteDensity()
  refreshTabIcons()
  activateTab('combined')
  // Возврат фокуса/видимости окна — немедленный опрос всех сервисов: порядок
  // «Избранного» не должен ждать страховочной паузы покрытого сервиса.
  if (typeof initForegroundUnreadPolling === 'function') initForegroundUnreadPolling()
  initServiceOpenListener()
  if (typeof initSendApiBridge === 'function') initSendApiBridge()
  if (typeof initServiceNotices === 'function') initServiceNotices()
  // Сразу очистить старый системный badge или восстановить сохранённый итог
  // избранного, не дожидаясь первого опроса через пять секунд.
  refreshUnreadPresentation()
  initListSplitter()
  // вкладки мессенджеров грузим сразу при старте (панели скрыты через visibility,
  // но разложены — webview правильного размера): переключение вкладки мгновенное.
  // deferSrc + очередь — чтобы 4 мессенджера не стартовали одновременно.
  // Коллекторы всегда стартуют все: закрыть вкладку может только таймер простоя
  // (serviceIdleUnload) или защита памяти (serviceMemoryGuard), не навигация.
  for (const svc of state.cfg.services) {
    const id = 'svc:' + svc.id
    if (!document.querySelector('section[data-tab="' + id + '"]')) {
      document.getElementById('content').appendChild(buildSection(id, true))
      // Очередь отбрасывает отсоединённые webview: сначала добавляем секцию в DOM.
      enqueueLoad(state.svcViews[svc.id], initialSvcUrl(svc), { reason: 'startup' })
    }
  }
  // На старте открыта «Сборная»: запускаем отсчёт для уже созданных сервисных
  // вьюх. Новые вьюхи ради автовозврата не создаются.
  if (typeof syncServiceOriginReturnTimers === 'function') syncServiceOriginReturnTimers('combined')
  document.addEventListener('click', (e) => { if (!e.target.closest('.fav-menu-wrap')) closeAllFavMenus() })
  // активность пользователя: поисковые проходы TG (требуют фокуса) — только в простое
  ;['keydown', 'mousedown', 'wheel'].forEach(ev =>
    document.addEventListener(ev, () => { state.lastUserInput = Date.now() }, { passive: true, capture: true }))
  // страховочный периодический скан: у каждого сервиса своя каденция (5 с без
  // событийного покрытия, safetyPollSeconds при покрытии). Первый проход — как
  // раньше, 5 с, и опрашивает все сервисы.
  scheduleUnreadPolling(UNREAD_POLL_BASE_MS)
  // Telemost может потерять realtime-соединение, пока чат остаётся загруженным.
  // Только фиксируем точный баннер и показываем локальное предупреждение: не
  // перезагружаем страницу и не трогаем очередь исходящих сообщений.
  setInterval(() => checkTelemostReconnect().catch(() => {}), 10000)
  // MAX-вкладка в фоне иногда перестаёт обновлять список сама. Слепой
  // перезагрузки «раз в 60 с» больше нет: скрытая вьюха перезагружается
  // ТОЛЬКО по факту застоя — N подряд плохих сканов (maxStallNoteScan ниже).
  // Пока скан приносит данные, reload не выполняется вообще, сколько бы
  // времени ни прошло; видимая вкладка не перезагружается никогда.
  // Универсальное выучивание авторства: каждая личка без известного автора
  // один раз открывается в скрытой пин-вьюхе, читается последний пузырь
  // (is-out → «Вы:»), результат запоминается навсегда (msgAuth в конфиге).
  // Автооткрытие чатов для выучивания авторства ОТКЛЮЧЕНО: скрытая вьюха
  // тоже может отметить чат прочитанным. Учимся только на уже открытых вьюхах.
  // setInterval(() => learnAuthorSweep().catch(() => {}), 8000)
  // TG-вкладка после старта иногда остаётся пустым скелетом: webk грузится,
  // но не гидрируется, и reload() это не лечит. Свежесозданный webview с тем
  // же адресом рендерится корректно, поэтому при пустом списке диалогов
  // пересоздаём элемент вкладки целиком. Проверяем раз в 20 с (пока вкладка
  // не ожила — быстрее, чем пользователь успеет на неё нажать); пересозданий
  // не больше трёх за сессию; если пользователь смотрит на вкладку — не
  // дёргаем её первые ~3,5 мин (вдруг это переходное состояние), потом всё же
  // лечим — пустой скелет хуже перезагрузки.
  let tgHealTries = 0
  let tgHealVisibleEmpty = 0
  setInterval(() => {
    const wv = state.svcViews.tg
    const svc = state.cfg.services.find(s => s.id === 'tg')
    if (!wv || !svc) return
    try {
      // проба с таймаутом: замороженная вьюха не отвечает никогда — лечим как пустую
      Promise.race([
        wv.executeJavaScript('document.querySelectorAll(".row-clickable").length'),
        new Promise(resolve => setTimeout(() => resolve('FROZEN'), 8000))
      ]).then(n => {
        // Вьюху могли выгрузить, пока проба ждала ответа: не воскрешаем её.
        if (state.svcViews.tg !== wv || wv.isConnected === false) return
        if (n === 'FROZEN') n = 0
        if (n) { tgHealTries = 0; tgHealVisibleEmpty = 0; return }
        const pane = document.querySelector('section[data-tab="svc:tg"]')
        if (pane && pane.classList.contains('visible')) {
          tgHealVisibleEmpty++
          if (tgHealVisibleEmpty < 10) return
        } else tgHealVisibleEmpty = 0
        if (tgHealTries >= 3) return
        // Активный сбор читает живой документ Telegram: не заменяем его.
        if (mcpCollectionActive()) return
        tgHealTries++
        // Общий путь замены: buildSection заново вешает mute, поколение
        // документа и eventFastpathAttach. Раньше здесь собирался webview
        // вручную, и событийный быстрый путь после лечения терялся.
        replaceServiceView('tg')
      }).catch(() => {})
    } catch (e) {}
  }, 20000)
  // Политика памяти действует с этого запуска. Выключенный переключатель не
  // создаёт ни таймера, ни запроса метрик.
  if (state.serviceMemoryPolicy.idleUnload) setInterval(serviceIdleWatch, SERVICE_IDLE_CHECK_MS)
  if (state.serviceMemoryPolicy.memoryGuard) setInterval(serviceMemoryGuardWatch, SERVICE_MEMORY_GUARD_POLL_MS)
}

// Ширина списка чатов: тянется мышью за разделитель, сохраняется в конфиге.
// По умолчанию 360 px — чтобы длинные названия было видно целиком.
// Pointer Capture + отключение pointer-events у webview на время драга:
// иначе мышь над webview уводит события в гостевую страницу, и «отпустить» драг нельзя.
function initListSplitter() {
  const wrap = document.getElementById('chat-list-wrap')
  const split = document.getElementById('list-split')
  if (!wrap || !split) return
  wrap.style.width = (parseInt(state.cfg.listWidth, 10) || 360) + 'px'
  initFavSearch()
  split.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    try { split.setPointerCapture(e.pointerId) } catch (err) {}
    split.classList.add('dragging')
    document.body.classList.add('split-dragging')
  })
  split.addEventListener('pointermove', (e) => {
    if (!split.classList.contains('dragging')) return
    const max = Math.max(280, Math.floor(window.innerWidth * 0.7))
    const w = Math.min(Math.max(e.clientX, 220), max)
    wrap.style.width = w + 'px'
  })
  const end = (e) => {
    if (!split.classList.contains('dragging')) return
    split.classList.remove('dragging')
    document.body.classList.remove('split-dragging')
    try { split.releasePointerCapture(e.pointerId) } catch (err) {}
    state.cfg.listWidth = Math.round(wrap.getBoundingClientRect().width)
    saveConfig(state.cfg)
  }
  split.addEventListener('pointerup', end)
  split.addEventListener('pointercancel', end)
  // двойной клик — вернуть стандартную ширину
  split.addEventListener('dblclick', () => {
    wrap.style.width = '360px'
    state.cfg.listWidth = 360
    saveConfig(state.cfg)
  })
}

// Never infer incoming authors from a chat title or replace preview text.
// When either side carries identity, both must agree; legacy text-only caches
// can enrich an exact unprefixed body, never a substring or an authored preview.
function restorePreviewAuthor(preview, author, messageId) {
  const text = String(preview || '')
  if (!author || !author.text || text !== String(author.text)) return text
  if ((messageId != null || author.messageId != null) &&
      (messageId == null || author.messageId == null || String(messageId) !== String(author.messageId))) return text
  const name = author.out === true ? 'Вы' : (author.out === false ? String(author.name || '').trim() : '')
  return name ? name + ': ' + text : text
}

function ensureKeys(cfg) {
  if (!cfg.services) cfg.services = []
  if (!cfg.columnCss) cfg.columnCss = {}
  if (!cfg.zoom) cfg.zoom = {}
  if (!cfg.pinned) cfg.pinned = []
  // П.13: восстановление накопленной активности прошлой сессии — времена
  // последних сообщений, pid-кэш TG и исчерпанность свипа переживают
  // перезапуск; список сразу отсортирован правильно, без 10 мин проходов
  if (!state.activityRestored) {
    state.activityRestored = true
    const A = cfg.activity || {}
    // P2-01: активность восстанавливаем только для живых записей. Иначе
    // предпросмотр удалённого чата снова попадал бы в память и в следующую
    // запись activity (становился «вечным»).
    const liveIds = new Set((Array.isArray(cfg.pinned) ? cfg.pinned : []).map(p => p && p.id).filter(Boolean))
    const merge = (dst, src) => { if (src && typeof src === 'object') for (const k of Object.keys(src)) { try { dst[k] = src[k] } catch (e) {} } }
    const mergeLive = (dst, src) => {
      if (!src || typeof src !== 'object') return
      for (const k of Object.keys(src)) {
        if (!liveIds.has(k)) continue
        try { dst[k] = src[k] } catch (e) {}
      }
    }
    mergeLive(state.lastMsgAt, A.lastMsgAt)
    state.lastMsgDayOnly = state.lastMsgDayOnly || {}
    mergeLive(state.lastMsgDayOnly, A.lastMsgDayOnly)
    state.lastMsgSource = state.lastMsgSource || {}
    mergeLive(state.lastMsgSource, A.lastMsgSource)
    mergeLive(state.lastMsgText, A.lastMsgText)
    mergeLive(state.lastMsgPreview, A.lastMsgPreview)
    mergeLive(state.msgAuth, A.msgAuth)
    // The preview is authoritative; cached authors may enrich only the same message.
    for (const k of Object.keys(state.lastMsgPreview)) {
      state.lastMsgPreview[k] = restorePreviewAuthor(state.lastMsgPreview[k], (state.msgAuth || {})[k])
    }
    mergeLive(state.liveAct, A.liveAct)
    // liveAct — время сообщения, а не момент обнаружения: старые значения
    // Date.now() нормализуем к lastMsgAt, иначе старые чаты всплывают наверх
    for (const k of Object.keys(state.liveAct)) {
      const msgAt = state.lastMsgAt[k] || 0
      if (msgAt && state.liveAct[k] > msgAt) state.liveAct[k] = msgAt
    }
    // D-09: позиция строки (rankAct) — часть сохранённой активности. Раньше
    // она числилась в storedMaps/main PIN_ACTIVITY_MAPS, но не попадала в
    // снимок и не восстанавливалась, поэтому после рестарта сортировка
    // priorityPins теряла ручной/наблюдённый порядок до первого опроса.
    state.rankAct = state.rankAct || {}
    mergeLive(state.rankAct, A.rankAct)
    mergeLive(state.tgPeerOf, A.tgPeerOf)
    // TG identity keys — account-scoped ключ инвалидации, а не доказательство
    // identity. Восстанавливаем его, чтобы после рестарта отличать прежнюю
    // привязку от её отсутствия (холодный старт не должен чистить кэши).
    state.tgIdentityKeys = state.tgIdentityKeys || {}
    mergeLive(state.tgIdentityKeys, A.tgIdentityKeys)
    // MAX: имя чата из шапки переживает перезапуск только вместе с проверенным
    // pathname. Запись без пути не используется (см. maxRemoteTitleFor).
    state.maxRemoteTitle = state.maxRemoteTitle || {}
    mergeLive(state.maxRemoteTitle, A.maxRemoteTitle)
    state.maxRemoteTitlePath = state.maxRemoteTitlePath || {}
    mergeLive(state.maxRemoteTitlePath, A.maxRemoteTitlePath)
    mergeLive(state.prevUnread, A.prevUnread)
    // база «новых» непрочитанных переживает перезапуск: без неё после
    // рестарта первый замер принимал весь запас за базу и счётчик пропадал
    mergeLive(state.unreadBaseC, A.unreadBaseC)
    mergeLive(state.unreadBaseM, A.unreadBaseM)
    // Журнал сеансов и журнал фолбэков времени строки: белый список —
    // только известные сервисы и проверенные поля записей, лимиты те же.
    if (typeof restoreServiceSessionLog === 'function') {
      state.serviceSessionLog = restoreServiceSessionLog(A.serviceSessionLog)
    }
    if (typeof restoreServiceTimeFallbackLog === 'function') {
      state.serviceTimeFallbackLog = restoreServiceTimeFallbackLog(A.serviceTimeFallbackLog)
    }
    for (const key of ['unreadTotals', 'unreadTotalsAt', 'unreadDots']) {
      state[key] = state[key] || {}
      mergeLive(state[key], A[key])
    }
    state.svcTabTotals = state.svcTabTotals || {}
    merge(state.svcTabTotals, A.svcTabTotals)
    // Older versions persisted virtual-list totals without marking them as a
    // partial lower bound. They must not block a fresh observation forever.
    let droppedLegacyTabTotal = false
    for (const [serviceId, total] of Object.entries(state.svcTabTotals || {})) {
      if (serviceId !== 'mm' && total?.partial !== true) {
        delete state.svcTabTotals[serviceId]
        droppedLegacyTabTotal = true
      }
    }
    if (droppedLegacyTabTotal && state.cfg.activity) state.cfg.activity.svcTabTotals = { ...state.svcTabTotals }
    // P2-01: предыдущая версия конфига не должна возвращать активность
    // удалённых записей. Карты cfg.activity чистим по живому списку; текст
    // превью/авторства храним только при явно включённой опции и не дольше
    // TTL. Изменение уходит в main ближайшим debounce-сохранением.
    let droppedOldActivity = droppedLegacyTabTotal
    const storedMaps = ['lastMsgAt', 'lastMsgDayOnly', 'lastMsgText', 'lastMsgSource', 'lastMsgPreview', 'msgAuth', 'liveAct', 'rankAct', 'prevUnread', 'lastUsed', 'tgPeerOf', 'tgIdentityKeys', 'pinAvatars', 'unreadBaseC', 'unreadBaseM', 'unreadTotals', 'unreadTotalsAt', 'unreadDots', 'mmPinCounts', '__prevLastMsgAt', 'maxRemoteTitle', 'maxRemoteTitlePath']
    for (const key of storedMaps) {
      const map = A[key]
      if (!map || typeof map !== 'object') continue
      for (const id of Object.keys(map)) if (!liveIds.has(id)) { delete map[id]; droppedOldActivity = true }
    }
    if (cfg.activity && cfg.activityTextCache !== true) {
      if (cfg.activity.lastMsgPreview) { delete cfg.activity.lastMsgPreview; droppedOldActivity = true }
      if (cfg.activity.msgAuth) { delete cfg.activity.msgAuth; droppedOldActivity = true }
    } else if (cfg.activity) {
      const ttl = typeof ACTIVITY_TEXT_CACHE_TTL_MS === 'number' ? ACTIVITY_TEXT_CACHE_TTL_MS : 604800000
      const now = Date.now()
      const stale = id => {
        const at = Number((state.lastMsgAt || {})[id] || 0)
        return at > 0 && now - at > ttl
      }
      for (const id of Object.keys(state.lastMsgPreview || {})) {
        if (stale(id)) { delete state.lastMsgPreview[id]; droppedOldActivity = true }
      }
      for (const id of Object.keys(state.msgAuth || {})) {
        if (stale(id)) { delete state.msgAuth[id]; droppedOldActivity = true }
      }
      for (const key of ['lastMsgPreview', 'msgAuth']) {
        const map = cfg.activity[key]
        if (!map || typeof map !== 'object') continue
        for (const id of Object.keys(map)) if (stale(id)) { delete map[id]; droppedOldActivity = true }
      }
    }
    if (droppedOldActivity && typeof scheduleActSave === 'function') scheduleActSave()
    console.log('[hub] активность восстановлена из конфига:', Object.keys(A.lastMsgAt || {}).length, 'времён')
  }
  // РАЗОВЫЙ сброс испорченной активности: баг «дельт» записал backlog как новые
  // сообщения (liveAct = сейчас для старых чатов) и сломал сортировку по активности
  if (!state.cfg.actReset1) {
    state.cfg.actReset1 = true
    state.liveAct = {}
    state.prevUnread = {}
    if (state.cfg.activity) state.cfg.activity.liveAct = {}
    try { saveConfig(state.cfg).catch(() => {}) } catch (e) {}
  }
  // сброс №5: в кэше pid были отравленные записи (два разных чата получали
  // один peer-id из нечёткого матча и одинаковые аватарки) — чистим кэши
  if (!state.cfg.actReset5) {
    state.cfg.actReset5 = true
    state.tgPeerOf = {}
    state.pinAvatars = {}
    try { saveConfig(state.cfg).catch(() => {}) } catch (e) {}
  }
  // сброс №4: авторство последних сообщений теперь берётся из открытого чата
  if (!state.cfg.actReset4) {
    state.cfg.actReset4 = true
    state.lastMsgPreview = {}
    if (state.cfg.activity) state.cfg.activity.lastMsgPreview = {}
    try { saveConfig(state.cfg).catch(() => {}) } catch (e) {}
  }
  // сброс №3: старые сохранённые превью содержат удвоенные названия/неверных авторов —
  // чистим, пусть пересоберутся с мессенджеров по новым правилам
  if (!state.cfg.actReset3) {
    state.cfg.actReset3 = true
    state.lastMsgPreview = {}
    if (state.cfg.activity) state.cfg.activity.lastMsgPreview = {}
    try { saveConfig(state.cfg).catch(() => {}) } catch (e) {}
  }
  // сброс №2: первый запуск после фикса успел заново испортить liveAct
  // (бамп сработал на «прыжке» чисел, когда API MM ответил позже сайдбара)
  if (!state.cfg.actReset2) {
    state.cfg.actReset2 = true
    state.liveAct = {}
    state.prevUnread = {}
    if (state.cfg.activity) state.cfg.activity.liveAct = {}
    try { saveConfig(state.cfg).catch(() => {}) } catch (e) {}
  }
  // Сброс №6: компактное «ЧЧ:ММ» из stale Telegram pin-view могло быть
  // прочитано как сегодняшнее будущее время и поднять старый чат выше свежих.
  // Сообщение не может быть из будущего, поэтому такие сохранённые метки
  // недостоверны и должны быть переучены из service-view/проверенного cache.
  if (!state.cfg.actReset6) {
    state.cfg.actReset6 = true
    const future = Date.now() + 60000
    for (const p of (state.cfg.pinned || [])) {
      const id = p && p.id
      if (!id || state.lastMsgDayOnly[id] === true || !(state.lastMsgAt[id] > future)) continue
      delete state.lastMsgAt[id]
      delete state.lastMsgDayOnly[id]
      delete state.lastMsgText[id]
      delete state.lastMsgSource[id]
      delete state.liveAct[id]
    }
    if (state.cfg.activity) {
      state.cfg.activity.lastMsgAt = state.lastMsgAt
      state.cfg.activity.lastMsgDayOnly = state.lastMsgDayOnly
      state.cfg.activity.lastMsgText = state.lastMsgText
      state.cfg.activity.lastMsgSource = state.lastMsgSource
      state.cfg.activity.liveAct = state.liveAct
    }
    try { saveConfig(state.cfg).catch(() => {}) } catch (e) {}
  }
}

// П.13: сохранение накопленной активности в config.json — дебаунс 20 с,
// пишем только когда что-то реально накопили (времена/pid/liveAct)
let actSaveTimer = 0
// P2-01: долговременный кэш ТЕКСТА — отдельная опция. По умолчанию в снимке
// остаются только время и счётчики: lastMsgPreview/msgAuth не пишутся вовсе.
// При включении текст хранится только для живых избранных чатов, обрезается
// по длине и устаревает через 7 дней без новых сообщений.
const ACTIVITY_TEXT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const ACTIVITY_TEXT_CACHE_MAX_CHARS = 300
function activitySnapshot() {
  const snapshot = {
    lastMsgAt: { ...state.lastMsgAt },
    lastMsgDayOnly: { ...state.lastMsgDayOnly },
    lastMsgSource: { ...state.lastMsgSource },
    lastMsgText: { ...state.lastMsgText },
    liveAct: { ...state.liveAct },
    rankAct: { ...(state.rankAct || {}) },
    tgPeerOf: { ...state.tgPeerOf },
    tgIdentityKeys: { ...(state.tgIdentityKeys || {}) },
    maxRemoteTitle: { ...(state.maxRemoteTitle || {}) },
    maxRemoteTitlePath: { ...(state.maxRemoteTitlePath || {}) },
    prevUnread: { ...state.prevUnread },
    unreadBaseC: { ...state.unreadBaseC },
    unreadBaseM: { ...state.unreadBaseM },
    unreadTotals: { ...state.unreadTotals },
    unreadTotalsAt: { ...state.unreadTotalsAt },
    unreadDots: { ...state.unreadDots },
    svcTabTotals: { ...state.svcTabTotals }
  }
  // Текстовая часть — только по явной опции. Список живых записей и TTL
  // проверяются здесь же: удалённый чат не должен воскресать после перезапуска.
  if (state.cfg && state.cfg.activityTextCache === true) {
    const ttl = typeof ACTIVITY_TEXT_CACHE_TTL_MS === 'number' ? ACTIVITY_TEXT_CACHE_TTL_MS : 604800000
    const maxChars = typeof ACTIVITY_TEXT_CACHE_MAX_CHARS === 'number' ? ACTIVITY_TEXT_CACHE_MAX_CHARS : 300
    const live = new Set((state.cfg.pinned || []).map(p => p && p.id).filter(Boolean))
    const now = Date.now()
    const isFresh = id => {
      const at = Number((state.lastMsgAt || {})[id] || 0)
      return !(at > 0) || now - at <= ttl
    }
    const preview = {}
    for (const [id, text] of Object.entries(state.lastMsgPreview || {})) {
      if (!live.has(id) || !isFresh(id) || !text) continue
      preview[id] = String(text).slice(0, maxChars)
    }
    const auth = {}
    for (const [id, entry] of Object.entries(state.msgAuth || {})) {
      if (!live.has(id) || !isFresh(id) || !entry || typeof entry !== 'object') continue
      const copy = { ...entry }
      if (typeof copy.text === 'string') copy.text = copy.text.slice(0, maxChars)
      auth[id] = copy
    }
    snapshot.lastMsgPreview = preview
    snapshot.msgAuth = auth
  }
  // Журналы сеансов и фолбэков времени входят в накопленную активность, но
  // пустыми config.json не засоряют: ключи появляются только с записями.
  if (typeof snapshotServiceSessionLog === 'function') {
    const sessionLog = snapshotServiceSessionLog()
    const ids = typeof SERVICE_SESSION_IDS === 'object' ? SERVICE_SESSION_IDS : ['mm', 'max', 'tg', 'ydx']
    if (ids.some(id => sessionLog[id] && sessionLog[id].length)) snapshot.serviceSessionLog = sessionLog
  }
  if (typeof snapshotServiceTimeFallbackLog === 'function') {
    const fallbackLog = snapshotServiceTimeFallbackLog()
    if (fallbackLog.length) snapshot.serviceTimeFallbackLog = fallbackLog
  }
  return snapshot
}
function scheduleActSave() {
  if (actSaveTimer) return
  actSaveTimer = setTimeout(() => {
    actSaveTimer = 0
    try {
      const next = activitySnapshot()
      // Фоновый опрос вызывает refreshUnreadPresentation каждые 20 с даже без
      // новых данных. Сравниваем с подтверждённым снимком: без изменений
      // запись не планируется и state.cfg не мутирует.
      const confirmed = state.confirmedCfg || {}
      if (configValuesEqual(confirmed.activity, next)) return
      state.cfg.activity = next
      saveConfig(state.cfg).catch(() => {})
    } catch (e) {}
  }, 20000)
}

/* ---------- вкладки ---------- */

function buildTabs() {
  const tabs = document.getElementById('tabs')
  tabs.innerHTML = ''
  const mk = (id, label) => {
    const b = document.createElement('button')
    b.className = 'tab'
    b.dataset.tab = id
    const ic = document.createElement('span')
    ic.className = 'tab-icon'
    b.appendChild(ic)
    const s = document.createElement('span')
    s.className = 'tab-label'
    s.textContent = label
    b.appendChild(s)
    // Явный клик по вкладке мессенджера — пользовательское открытие: причина
    // 'user' сдвигает срок простоя (автосоздание и опрос его не трогают).
    b.onclick = () => activateTab(id, 'user')
    tabs.appendChild(b)
    return b
  }
  const cb = mk('combined', 'Сборная')
  const cbadge = document.createElement('span')
  cbadge.className = 'badge'
  cb.appendChild(cbadge)
  // второй чип «@упоминаний лично» — как у вкладок мессенджеров (п.20)
  const cmbadge = document.createElement('span')
  cmbadge.className = 'badge badge-m'
  cb.appendChild(cmbadge)
  for (const svc of state.cfg.services) {
    const b = mk('svc:' + svc.id, svc.name)
    const badge = document.createElement('span')
    badge.className = 'badge'
    b.appendChild(badge)
    // второй чип — «@упоминания лично тебя» (пока только MM, из API)
    const mbadge = document.createElement('span')
    mbadge.className = 'badge badge-m'
    b.appendChild(mbadge)
    const cached = (state.svcTabTotals || {})[svc.id]
    if (cached) updateBadge2(svc.id, cached.t || 0, cached.m || 0, cached.partial === true)
  }
  let total = 0, mentions = 0
  for (const p of state.cfg.pinned) {
    const cached = (state.unreadTotals || {})[p.id]
    if (cached) { total += cached.c || 0; mentions += cached.m || 0 }
    if ((state.unreadDots || {})[p.id]) total++
  }
  updateBadge2('combined', total, mentions)
  // построенная заново панель вкладок должна сразу показать разлогин MAX и TG
  if (typeof applyMaxSessionUi === 'function') applyMaxSessionUi()
  if (typeof applyTgSessionUi === 'function') applyTgSessionUi()
  mk('settings', 'Настройки')
}

/* ---------- вид «панель слева» (как в Ferdium) + тема ---------- */

// иконки вкладок: Сборная ★, настройки ⚙, мессенджеры — favicon (data-URL)
// или первая буква названия, пока favicon не захвачен
function isSafeSvcIconDataUrl(value) {
  return typeof value === 'string' && value.length <= 400000 &&
    /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(value)
}
function refreshTabIcons() {
  const firstLetter = svcId => {
    const svc = (state.cfg.services || []).find(s => s.id === svcId)
    return svc && svc.name ? svc.name.trim().charAt(0).toUpperCase() : '?'
  }
  document.querySelectorAll('#tabs .tab').forEach(b => {
    const ic = b.querySelector('.tab-icon')
    if (!ic) return
    const id = b.dataset.tab || ''
    if (id === 'combined') ic.textContent = '★'
    else if (id === 'settings') ic.textContent = '⚙'
    else if (id.startsWith('svc:')) {
      const url = state.svcIcons[id.slice(4)]
      if (isSafeSvcIconDataUrl(url)) {
        ic.textContent = ''
        const img = document.createElement('img')
        img.alt = ''
        img.src = url
        ic.appendChild(img)
      } else ic.textContent = firstLetter(id.slice(4))
    }
  })
}

function applyBadgeVisibility() {
  document.body.classList.toggle('hide-badges', state.cfg.badgeVisible === false)
  document.body.classList.toggle('hide-svc-badge', state.cfg.svcBadgeVisible === false)
  document.body.classList.toggle('hide-chat-source', state.cfg.svcNameVisible === false)
  document.body.classList.toggle('fav-badge-always', state.cfg.favBadgeAlways === true)
}

// @упоминания в строках избранного (настройка favoritesMentionBadge):
// перерисовывает бейджи уже отрисованных строк из последнего достоверного
// замера {c,m}, чтобы галочка применялась сразу, без перезапуска.
function applyFavoriteMentionBadges() {
  for (const p of state.cfg.pinned || []) {
    const row = document.querySelector('.chat-row[data-pin="' + p.id + '"]')
    if (!row) continue
    const totals = (state.unreadTotals || {})[p.id] || { c: 0, m: 0 }
    const count = totals.c || 0
    const mentions = totals.m || 0
    setRowBadge(row, { count, mentions,
      unread: count > 0 || mentions > 0 || !!(state.unreadDots || {})[p.id] })
  }
}

function applyFavouriteDensity() {
  const size = ['large', 'medium', 'small'].includes(state.cfg.favAvatarSize) ? state.cfg.favAvatarSize : 'large'
  const lines = state.cfg.favPreviewLines === 1 ? 1 : 2
  document.body.classList.toggle('fav-avatar-medium', size === 'medium')
  document.body.classList.toggle('fav-avatar-small', size === 'small')
  document.body.classList.toggle('hide-chat-preview', state.cfg.favPreviewVisible === false)
  document.body.classList.toggle('fav-preview-one-line', lines === 1)
  document.body.classList.toggle('hide-chat-comment', state.cfg.favCommentVisible === false)
  document.body.classList.toggle('fav-comment-title', state.cfg.favCommentStyle === 'title')
  document.body.classList.toggle('fav-comment-inline', state.cfg.favCommentPlacement === 'inline')
  document.body.classList.toggle('fav-comment-right', state.cfg.favCommentPlacement !== 'inline')
}

// применить сохранённый вид (вкладки сверху / панель слева)
function applyTabIcons() {
  document.body.classList.toggle('tab-icons', state.cfg.tabIcons === true)
}

function applyLayout() {
  const sidebar = state.cfg.layout === 'sidebar'
  document.body.classList.toggle('layout-sidebar', sidebar)
  applyTabIcons()
  const bar = document.getElementById('tabbar')
  if (!sidebar) {
    document.body.classList.remove('sb-rail')
    bar.style.width = ''
    return
  }
  ensureSbChrome(bar)
  setSbWidth(Number(state.cfg.sidebarWidth) || 230)
}

function setSbWidth(px) {
  const bar = document.getElementById('tabbar')
  const rail = px < 100
  document.body.classList.toggle('sb-rail', rail)
  bar.style.width = (rail ? 76 : Math.round(px)) + 'px'
}

// ресайзер + футер с версией живут внутри панели; в виде «вкладки сверху» скрыты CSS-ом
function ensureSbChrome(bar) {
  if (document.getElementById('sb-resizer')) return
  const resizer = document.createElement('div')
  resizer.id = 'sb-resizer'
  resizer.title = 'Потяните, чтобы изменить ширину панели'
  bar.appendChild(resizer)
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault()
    document.body.classList.add('sb-resizing')
    // drag: единый clamp 76..420, rAF-троттлинг (каждый mousemove дёргает
    // layout живых webview — иначе рвётся кадрами)
    let raf = 0
    const apply = px => setSbWidth(Math.max(76, Math.min(420, px)))
    const move = ev => {
      const px = ev.clientX
      if (raf) return
      raf = requestAnimationFrame(() => { raf = 0; apply(px) })
    }
    const finish = ev => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', finish)
      window.removeEventListener('blur', finish)
      if (raf) cancelAnimationFrame(raf)
      document.body.classList.remove('sb-resizing')
      // mouseup вне окна не приходит — blur финализирует тем же кодом
      const rail = document.body.classList.contains('sb-rail')
      state.cfg.sidebarWidth = rail ? 76 : Math.max(100, Math.min(420, Math.round(ev.clientX)))
      saveConfig(state.cfg).catch(() => {})
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', finish)
    // окно потеряло фокус посреди drag — снимаем захваченное состояние,
    // иначе body.sb-resizing (cursor/user-select) залипает
    window.addEventListener('blur', finish)
  })
  const footer = document.createElement('div')
  footer.id = 'sb-footer'
  footer.title = 'О программе и настройки'
  footer.textContent = 'ChatHub'
  footer.onclick = () => activateTab('settings')
  bar.appendChild(footer)
  if (window.hub.getVersion) {
    window.hub.getVersion().then(v => { footer.textContent = 'ChatHub v' + v }).catch(() => {})
  }
}

// применить тему (тёмная по умолчанию / светлая)
/* MM управляет своей темой сам (настройки аккаунта Mattermost, у пользователя тёмная).
   ChatHub тему MM не подменяет: эксперимент с белой темой MM отменён. */

function applyTheme() {
  document.body.classList.toggle('theme-light', state.cfg.theme === 'light')
  // тема и для ВСТРОЕННЫХ чатов: мессенджеры в webview слушают
  // prefers-color-scheme («системная тема») — переключаем nativeTheme
  // через main, тогда веб-версии следуют за темой ChatHub
  try { window.hub.setThemeSource(state.cfg.theme === 'light' ? 'light' : 'dark') } catch {}
}

function activateTab(id, reason) {
  // Срок простоя сдвигает только ЯВНОЕ пользовательское открытие сервиса.
  // Служебные переключения (reveal для отправки/выгрузки, восстановление,
  // автозапуск) причину не передают и часы простоя не трогают.
  if (reason === 'user' && typeof id === 'string' && id.indexOf('svc:') === 0) {
    markServiceTabOpened(id.slice(4))
  }
  const content = document.getElementById('content')
  let sec = content.querySelector('section[data-tab="' + id + '"]')
  const svc = state.cfg.services.find(s => 'svc:' + s.id === id)
  let built = false
  if (!sec) {
    if (svc) {
      // Секция могла быть снята idle-unload. Пересоздаём её общим путём
      // recreateServiceView: buildSection(deferSrc) + enqueueLoad, без прямой
      // навигации через src (она не заполняла loadedSrc и давала повторную
      // загрузку при следующем открытии вкладки).
      const staleView = state.svcViews[svc.id]
      const pending = staleView && staleView.__hubPendingUrl
      if (staleView && pending) delete staleView.__hubPendingUrl
      recreateServiceView(svc.id, {
        reason: 'user',
        priority: 'user',
        url: pending || initialSvcUrl(svc)
      })
      sec = content.querySelector('section[data-tab="' + id + '"]')
    } else {
      sec = buildSection(id)
      content.appendChild(sec)
    }
    built = true
  }
  // пользователь сам открыл вкладку — если её webview ещё ждёт в очереди
  // предзагрузки, грузим сразу, не дожидаясь очереди. ВАЖНО: для TG — начальный
  // адрес (глубокая ссылка на чат), НЕ корень k/: корень уводит webk в пустой
  // скелет, и вкладка перезагружалась прямо при клике
  const wv = svc && state.svcViews[svc.id]
  for (const serviceId of ['tg', 'max', 'ydx']) {
    const view = state.svcViews[serviceId]
    if (!view) continue
    try { Promise.resolve(view.executeJavaScript('window.__hubVirtualSweepBlocked = ' + (id === 'svc:' + serviceId))).catch(() => {}) } catch {}
  }
  // Глубокая ссылка из ↗ имеет приоритет над базовым адресом: иначе отложенная
  // загрузка (initialSvcUrl — для TG корень без чата) перетирала её, и Telegram
  // открывался на «Кому хотите написать». Флаг ставит только openInServiceTab
  // и живёт ровно до этой постановки в очередь.
  const pendingUrl = wv && wv.__hubPendingUrl
  if (wv && pendingUrl) delete wv.__hubPendingUrl
  if (svc && wv && !built && !wv.dataset.loadedSrc) enqueueLoad(wv, pendingUrl || initialSvcUrl(svc), { reason: 'user', priority: 'user' })
  // «Сборная» и «Настройки» — это только выбор вкладки, а не безопасный простой:
  // сервисные вьюхи здесь не выгружаются (это делает лишь таймер простоя).
  if (id === 'settings') { state.settingsActive = true; buildSettings(sec) }
  else if (state.settingsActive) {
    // Уход со вкладки настроек — отказ от несохранённых черновиков формы.
    state.settingsActive = false
    if (typeof discardSettingsDrafts === 'function') discardSettingsDrafts()
  }
  for (const s of content.children) s.classList.toggle('visible', s.dataset.tab === id)
  document.querySelectorAll('#tabs .tab').forEach(b => b.classList.toggle('active', b.dataset.tab === id))
  if (id === 'combined' && !state.combinedBuilt) {
    state.combinedBuilt = true
    renderChatList()
  }
  // Пользователь открыл «Избранное» — порядок должен быть свежим сразу, а не
  // после страховочной паузы покрытого сервиса (до 30 с). Тот же debounce,
  // что у focus/visibilitychange: клик по вкладке не множит опросы.
  if (id === 'combined' && typeof scheduleForegroundUnreadPoll === 'function') {
    scheduleForegroundUnreadPoll('combined')
  }
  // Уход с сервисной вкладки запускает её отсчёт, возврат — отменяет. Уже
  // идущие таймеры других скрытых сервисов не перезапускаются.
  if (typeof syncServiceOriginReturnTimers === 'function') syncServiceOriginReturnTimers(id)
}

// Автоматический старт/восстановление не должны открывать TG-чат:
// даже скрытая вьюха по глубокой ссылке может отметить сообщения прочитанными.
function initialSvcUrl(svc) {
  if (svc.id === 'tg') return String(svc.url).split('#')[0]
  return svc.url
}

/* ---------- политика памяти мессенджеров ----------
   Три независимых переключателя из «Настроек» → «Память». Значения читаются
   ОДИН раз сразу после getConfig(): до «Сохранить и перезапустить» галочки
   меняют только state.cfg и не трогают текущий жизненный цикл. Легаси-флаг
   «экономии памяти» здесь не читается — рендерер его игнорирует. */
const SERVICE_IDLE_DEADLINE_MS = 900000
const SERVICE_IDLE_CHECK_MS = 30000
const SERVICE_MEMORY_GUARD_POLL_MS = 30000
const SERVICE_MEMORY_GUARD_SINGLE_MIB = 1536
const SERVICE_MEMORY_GUARD_TOTAL_MIB = 3072
const SERVICE_MEMORY_GUARD_COOLDOWN_MS = 900000
// Только что открытую вкладку/чат не заменяем: пользователь входит в документ,
// а сборщик мог ещё не отдать первый скан.
const SERVICE_MEMORY_GUARD_ENTER_GRACE_MS = 60000

// Снимок неизменяем: даже если state.cfg поменяют до перезапуска, поведение
// останется тем, каким было на старте.
function serviceMemoryPolicy() {
  return state.serviceMemoryPolicy ||
    Object.freeze({ backgroundThrottling: false, idleUnload: false, memoryGuard: false })
}

// Явный клик по вкладке мессенджера — единственное, что сдвигает срок простоя.
function markServiceTabOpened(svcId) {
  if (!state.svcIdleAt) state.svcIdleAt = {}
  state.svcIdleAt[svcId] = Date.now()
}

// Снять сервисную вьюху: общий путь уничтожения webview плюс удаление только
// своей секции и записи состояния. Кэши непрочитанных не трогаются.
function retireServiceView(svcId) {
  const wv = state.svcViews[svcId]
  if (!wv) return null
  const sec = wv.parentElement
  destroyHubWebview(wv)
  delete state.svcViews[svcId]
  if (typeof cancelServiceOriginReturn === 'function') cancelServiceOriginReturn(svcId)
  if (typeof eventFastpathDisarm === 'function') {
    try { eventFastpathDisarm(svcId) } catch (e) {}
  }
  if (sec && sec.dataset && sec.dataset.tab === 'svc:' + svcId) {
    try { sec.remove() } catch (e) {}
  }
  // Очередь продолжается уже без закрытой вьюхи.
  if (!state.svcRetireDepth) pumpPreload()
  return wv
}

// Новый экземпляр той же вкладки: тот же partition и безопасный адрес сервиса
// (initialSvcUrl — для Telegram корень, без глубокой ссылки на чат).
function recreateServiceView(svcId, loadOpts) {
  const svc = state.cfg.services.find(s => s.id === svcId)
  if (!svc) return null
  const content = document.getElementById('content')
  const stale = content.querySelector('section[data-tab="svc:' + svcId + '"]')
  if (stale) { try { stale.remove() } catch (e) {} }
  const sec = buildSection('svc:' + svcId, true)
  content.appendChild(sec)
  const wv = state.svcViews[svcId]
  if (wv) {
    const opts = loadOpts && typeof loadOpts === 'object' ? { ...loadOpts } : {}
    const targetUrl = opts.url || initialSvcUrl(svc)
    delete opts.url
    enqueueLoad(wv, targetUrl, Object.keys(opts).length ? opts : { reason: 'heal' })
  }
  return wv || null
}

// Общая замена сервисной вкладки: старый документ снимается тем же путём, что
// и выгрузка, новый создаётся buildSection (mute, fastpath, поколение DOM).
// Используется защитой памяти и лечением пустого Telegram.
function replaceServiceView(svcId) {
  if (!state.svcViews[svcId]) return null
  state.svcRetireDepth = (state.svcRetireDepth || 0) + 1
  try {
    retireServiceView(svcId)
    recreateServiceView(svcId)
  } finally {
    state.svcRetireDepth -= 1
  }
  if (!state.svcRetireDepth) pumpPreload()
  return state.svcViews[svcId] || null
}

// --- Восстановление после render-process-gone ------------------------------
// Main присылает service:recover-view только с идентификаторами. Renderer
// сверяет экземпляр/webContentsId и пересоздаёт ровно упавшую вьюху, не трогая
// соседние сервисы и пины.
function webContentsIdOfView(view) {
  try {
    const id = typeof view?.getWebContentsId === 'function' ? Number(view.getWebContentsId()) : 0
    if (Number.isSafeInteger(id) && id > 0) return id
  } catch (e) {}
  const stored = Number(view && view.__hubWebContentsId)
  return Number.isSafeInteger(stored) && stored > 0 ? stored : 0
}

function viewMatchesRecovery(view, payload) {
  if (!view) return false
  const instance = typeof payload?.instance === 'string' ? payload.instance : ''
  if (instance) return view.__hubInstance === instance
  const wcId = Number(payload?.webContentsId) || 0
  if (!wcId) return false
  return webContentsIdOfView(view) === wcId
}

function findPinIdForRecovery(payload) {
  const wcId = Number(payload?.webContentsId) || 0
  const instance = typeof payload?.instance === 'string' ? payload.instance : ''
  for (const [pinId, view] of Object.entries(state.pinViews || {})) {
    if (!view) continue
    if (instance && view.__hubInstance === instance) return pinId
    if (!instance && wcId && webContentsIdOfView(view) === wcId) return pinId
  }
  return ''
}

// Пин пересоздаётся тем же жизненным циклом, что и при вытеснении: старый
// webview снимается, новый создаётся из сохранённого pin и ставится в очередь.
function replacePinView(pinId, payload) {
  const pin = (state.cfg.pinned || []).find(p => p && p.id === pinId)
  if (!pin) return false
  const view = state.pinViews[pinId]
  if (!view) return false
  if (payload && !viewMatchesRecovery(view, payload)) return false
  state.svcRetireDepth = (state.svcRetireDepth || 0) + 1
  let created = null
  try {
    destroyPinView(pinId, view)
    created = ensurePinView(pin)
  } finally {
    state.svcRetireDepth -= 1
  }
  if (!state.svcRetireDepth) pumpPreload()
  if (created && state.activePinId === pinId && typeof syncChatSelection === 'function') syncChatSelection()
  return !!created
}

function recoverGuestView(payload) {
  if (!payload || typeof payload !== 'object') return false
  const serviceId = String(payload.serviceId || '')
  if (!serviceId) return false
  const role = payload.role === 'service' || payload.role === 'pin' ? payload.role : ''
  const manual = payload.manual === true
  if (role === 'pin') {
    const pinId = findPinIdForRecovery(payload)
    return pinId ? replacePinView(pinId, payload) : false
  }
  const serviceView = state.svcViews[serviceId]
  if (serviceView && viewMatchesRecovery(serviceView, payload)) {
    return !!replaceServiceView(serviceId)
  }
  // Авто-команда без роли имеет право трогать только сервисную вкладку.
  // Ручной «Повторить» может восстановить и пин, если сервисная не совпала.
  if (role === 'service' || !manual) return false
  const pinId = findPinIdForRecovery(payload)
  return pinId ? replacePinView(pinId, payload) : false
}

// Простой: закрываем только скрытый сервис без единого избранного чата, у
// которого истёк срок после последнего явного открытия вкладки.
function serviceIdleTick(now) {
  if (!serviceMemoryPolicy().idleUnload) return []
  const at = now === undefined ? Date.now() : now
  const retired = []
  state.svcRetireDepth = (state.svcRetireDepth || 0) + 1
  try {
    for (const svc of state.cfg.services) {
      const wv = state.svcViews[svc.id]
      if (!wv || wv.isConnected === false) continue
      const pane = document.querySelector('section[data-tab="svc:' + svc.id + '"]')
      if (pane && pane.classList.contains('visible')) continue
      const favs = (state.cfg.pinned || []).filter(p => p.serviceId === svc.id)
      if (favs.length) continue
      const since = (state.svcIdleAt || {})[svc.id]
      if (typeof since !== 'number' || at - since < SERVICE_IDLE_DEADLINE_MS) continue
      retireServiceView(svc.id)
      retired.push(svc.id)
    }
  } finally {
    state.svcRetireDepth -= 1
  }
  if (!state.svcRetireDepth) pumpPreload()
  return retired
}

function serviceIdleWatch() {
  try { serviceIdleTick() } catch (e) {}
}

// Активный сбор (MCP-выгрузка) читает живые документы: менять их под ним
// нельзя — ни представления избранного, ни вкладки-сборщики.
function mcpCollectionActive() {
  return ChatHubWebviewLifecycle.mcpCollectionActive()
}

// Снимок main: массив экземпляров с ролью и токеном. Старый ответ без
// instances не используется — без роли нельзя безопасно выбрать жертву.
function guardMetricInstances(metrics) {
  return ChatHubWebviewLifecycle.guardMetricInstances(metrics)
}

// Память конкретного экземпляра (id сервиса + роль + токен). Один экземпляр —
// одна запись; несколько записей одного токена берут максимум, не сумму.
function guardMemoryFor(entries, serviceId, role, instance) {
  return ChatHubWebviewLifecycle.guardMemoryFor(entries, serviceId, role, instance)
}

// Первый кандидат защиты — неактивное представление избранного. Активный чат,
// только что открытый и недавно уже вытесненный не трогаем.
function guardPinCandidate(entries, total, now) {
  const overTotal = total >= SERVICE_MEMORY_GUARD_TOTAL_MIB
  const pins = new Map()
  for (const pin of ((state.cfg && state.cfg.pinned) || [])) if (pin && pin.id) pins.set(pin.id, pin)
  let victim = null
  for (const [pinId, view] of Object.entries(state.pinViews || {})) {
    if (!view || view.isConnected === false) continue
    const pin = pins.get(pinId)
    if (!pin || !pin.serviceId) continue
    if (pinId === state.activePinId) continue
    if (view.classList && view.classList.contains('active')) continue
    const openedAt = Number((state.lastUsed || {})[pinId]) || 0
    if (now - openedAt < SERVICE_MEMORY_GUARD_ENTER_GRACE_MS) continue
    const cooldownKey = 'pin:' + pinId
    if (now - (state.svcGuardCooldown[cooldownKey] || 0) < SERVICE_MEMORY_GUARD_COOLDOWN_MS) continue
    const mem = guardMemoryFor(entries, pin.serviceId, 'pin', view.__hubInstance)
    if (mem === null) continue
    if (mem < SERVICE_MEMORY_GUARD_SINGLE_MIB && !overTotal) continue
    if (!victim || mem > victim.memoryMiB ||
        (mem === victim.memoryMiB && openedAt < victim.openedAt)) {
      victim = { role: 'pin', id: pinId, serviceId: pin.serviceId, instance: view.__hubInstance, memoryMiB: mem, openedAt }
    }
  }
  return victim
}

// Запасной кандидат — скрытая сервисная вкладка. Видимую и только что
// открытую не заменяем; cooldown не даёт крутить один и тот же документ.
function guardServiceCandidate(entries, total, now) {
  const overTotal = total >= SERVICE_MEMORY_GUARD_TOTAL_MIB
  let victim = null
  for (const [serviceId, view] of Object.entries(state.svcViews || {})) {
    if (!view || view.isConnected !== true) continue
    const pane = document.querySelector('section[data-tab="svc:' + serviceId + '"]')
    if (pane && pane.classList.contains('visible')) continue
    const openedAt = Number((state.svcIdleAt || {})[serviceId]) || 0
    if (now - openedAt < SERVICE_MEMORY_GUARD_ENTER_GRACE_MS) continue
    if (now - (state.svcGuardCooldown[serviceId] || 0) < SERVICE_MEMORY_GUARD_COOLDOWN_MS) continue
    const mem = guardMemoryFor(entries, serviceId, 'service', view.__hubInstance)
    if (mem === null) continue
    if (mem < SERVICE_MEMORY_GUARD_SINGLE_MIB && !overTotal) continue
    if (!victim || mem > victim.memoryMiB) {
      victim = { role: 'service', id: serviceId, instance: view.__hubInstance, memoryMiB: mem, openedAt }
    }
  }
  return victim
}

// Давление может исходить от гостя без роли (старый/чужой экземпляр). Если он
// не меньше сервисного кандидата, перезапуск сборщика ничего не докажет —
// лучше подождать следующего снимка, чем жертвовать сборщиком по догадке.
function guardForeignPressure(entries, candidateMemoryMiB) {
  return ChatHubWebviewLifecycle.guardForeignPressure(entries, candidateMemoryMiB)
}

// Защита памяти: сначала вытесняем неактивное представление избранного —
// его закрытие не трогает сборщик, а чат загрузится при следующем открытии.
// Сборщик перезапускаем только когда вытеснять избранное нечего и порог
// превышен именно его экземпляром. Активный сбор и вход пользователя
// (видимая вкладка, активный/только что открытый чат) не заменяются.
async function serviceMemoryGuardTick() {
  if (!serviceMemoryPolicy().memoryGuard) return null
  if (mcpCollectionActive()) return null
  if (typeof (window.hub && window.hub.getServiceMemoryMetrics) !== 'function') return null
  if (state.svcGuardBusy) return null
  state.svcGuardBusy = true
  let metrics = null
  try { metrics = await window.hub.getServiceMemoryMetrics() } catch (e) { metrics = null } finally { state.svcGuardBusy = false }
  const entries = guardMetricInstances(metrics)
  if (!entries.length) return null
  const total = Number(metrics.totalMiB) || 0
  const now = Date.now()
  if (!state.svcGuardCooldown) state.svcGuardCooldown = {}

  // 1. Неактивное избранное: самая тяжёлая вьюха среди незащищённых.
  const pinVictim = guardPinCandidate(entries, total, now)
  if (pinVictim) {
    const view = state.pinViews[pinVictim.id]
    if (!view || view.__hubInstance !== pinVictim.instance) return null
    state.svcGuardCooldown['pin:' + pinVictim.id] = now
    destroyPinView(pinVictim.id, view)
    if (!state.svcRetireDepth) pumpPreload()
    return { role: 'pin', id: pinVictim.id, instance: pinVictim.instance, memoryMiB: pinVictim.memoryMiB }
  }

  // 2. Только если избранное защищено/отсутствует — скрытый сборщик.
  const serviceVictim = guardServiceCandidate(entries, total, now)
  if (!serviceVictim) return null
  if (total < SERVICE_MEMORY_GUARD_TOTAL_MIB && serviceVictim.memoryMiB < SERVICE_MEMORY_GUARD_SINGLE_MIB) return null
  if (guardForeignPressure(entries, serviceVictim.memoryMiB)) return null
  const activeView = state.svcViews[serviceVictim.id]
  if (!activeView || activeView.__hubInstance !== serviceVictim.instance) return null
  state.svcGuardCooldown[serviceVictim.id] = now
  replaceServiceView(serviceVictim.id)
  return { role: 'service', id: serviceVictim.id, instance: serviceVictim.instance, memoryMiB: serviceVictim.memoryMiB }
}

function serviceMemoryGuardWatch() {
  try { serviceMemoryGuardTick().catch(() => {}) } catch (e) {}
}

/* ---------- единая фабрика webview ----------
   Все живые представления мессенджеров (вкладка-сборщик, избранное, копия
   выгрузки) создаются и уничтожаются одним путём. Так одинаковы партиция,
   заглушение звука, учёт поколения документа, снятие очереди и событийный
   быстрый путь; у каждого экземпляра есть роль и неизменяемый токен, по
   которому метрики main связываются именно с этой вьюхой.
   Реестр экземпляров, роль и снятие из очереди считает
   renderer-core/webview-lifecycle.js: здесь остаются element, атрибуты,
   window.hub и события. */
function nextHubViewInstance(role, id) {
  return ChatHubWebviewLifecycle.nextHubViewInstance(role, id)
}

// Регистрация роли/экземпляра в main. getWebContentsId() доступен только
// после вложения; до этого вызов молча пропускается и повторяется на dom-ready.
function registerHubWebviewInstance(view) {
  if (!view || !view.__hubInstance) return false
  if (view.__hubRegistered === view.__hubInstance) return true
  const hub = typeof window !== 'undefined' ? window.hub : null
  if (!hub || typeof hub.registerWebviewInstance !== 'function') return false
  let wcId = 0
  try { wcId = typeof view.getWebContentsId === 'function' ? Number(view.getWebContentsId()) : 0 } catch (e) { wcId = 0 }
  if (!Number.isInteger(wcId) || wcId <= 0) return false
  // Запоминаем id на самом элементе: после render-process-gone getWebContentsId
  // может стать недоступен, а восстановление должно найти именно эту вьюху.
  view.__hubWebContentsId = wcId
  view.__hubRegistered = view.__hubInstance
  try {
    const pending = hub.registerWebviewInstance({
      webContentsId: wcId,
      role: view.__hubRole,
      instance: view.__hubInstance
    })
    // main мог ещё не видеть вложение (редкая гонка dom-ready/did-attach):
    // отказ или ошибка снимают отметку, и следующий dom-ready повторит.
    if (pending && typeof pending.then === 'function') {
      pending.then(ok => {
        if (ok !== true && view.__hubRegistered === view.__hubInstance) view.__hubRegistered = ''
      }, () => {
        if (view.__hubRegistered === view.__hubInstance) view.__hubRegistered = ''
      })
    }
  } catch (e) { view.__hubRegistered = ''; return false }
  return true
}

function createHubWebview(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const role = ChatHubWebviewLifecycle.hubViewRole(opts.role)
  const wv = document.createElement('webview')
  wv.setAttribute('partition', opts.partition)
  wv.setAttribute('allowpopups', '')
  // По умолчанию сервисный сборщик не тормозится в фоне. У представлений
  // избранного и копий выгрузки политика задаётся вызывающим.
  if (opts.backgroundThrottling === 'no') wv.setAttribute('webpreferences', 'backgroundThrottling=no')
  wv.className = opts.className || 'svc-webview'
  wv.__hubRole = role
  wv.__hubServiceId = String(opts.serviceId || '')
  wv.__hubInstance = nextHubViewInstance(role, opts.id)
  if (opts.src) wv.setAttribute('src', opts.src)
  // Заглушение звука — только там, где оно было и раньше: у сервисных
  // сборщиков. Представления избранного и копии выгрузки не меняют звук.
  if (opts.muteAudio === true) muteMessengerAudio(wv)
  if (typeof trackGuestDocumentGeneration === 'function') trackGuestDocumentGeneration(wv)
  // Событийный наблюдатель списка — часть общего пути создания вкладки.
  // Лечение Telegram раньше собирало webview вручную и теряло этот путь.
  if (role === 'service' && opts.fastpathServiceId && typeof eventFastpathAttach === 'function') {
    if (eventFastpathAttach(opts.fastpathServiceId, wv)) wv.__hubFastpathServiceId = String(opts.fastpathServiceId)
  }
  const register = () => { registerHubWebviewInstance(wv) }
  try { wv.addEventListener('dom-ready', register) } catch (e) {}
  // Роль нужна main до dom-ready: если renderer упал на стартовой загрузке,
  // восстановление должно отличать сервисную вкладку от пина.
  try { wv.addEventListener('did-attach', register) } catch (e) {}
  register()
  return wv
}

// Снятие любого webview: убрать из очереди, освободить серийный загрузчик,
// снять событийный быстрый путь и удалить из DOM. Состояние конкретного
// владельца (svcViews / pinViews / mcpExportViews) удаляет вызывающий.
function destroyHubWebview(view) {
  if (!view) return false
  // Снять задания закрытой вьюхи: очередь продолжается без неё.
  ChatHubWebviewLifecycle.preloadQueueRemoveView(view)
  clearLatePreloadFailure(view)
  try { delete view.__hubPreloadInFlight } catch (e) {}
  try { delete view.__hubPreloadRequested } catch (e) {}
  try { delete view.__hubPreloadConfirmed } catch (e) {}
  try { delete view.__hubPreloadRequestSeq } catch (e) {}
  try { if (typeof view.__hubPreloadDone === 'function') view.__hubPreloadDone() } catch (e) {}
  if (view.__hubFastpathServiceId && typeof eventFastpathDisarm === 'function') {
    try { eventFastpathDisarm(view.__hubFastpathServiceId) } catch (e) {}
  }
  try { view.remove() } catch (e) {}
  view.__hubInstance = ''
  view.__hubRegistered = ''
  return true
}

function buildSection(id, deferSrc) {
  const sec = document.createElement('section')
  sec.dataset.tab = id
  sec.className = 'tabpane'

  if (id === 'combined') {
    sec.innerHTML = `
      <div class="combined" id="combined-layout">
        <aside class="chat-list-wrap" id="chat-list-wrap">
          <div class="chat-list-head">
            <span>Избранное</span>
            <span class="chat-list-count" id="fav-count"></span>
          </div>
          <div class="chat-list-search" id="chat-list-search">
            <span class="search-icon" aria-hidden="true">🔍</span>
            <input id="fav-search" type="text" placeholder="Поиск" autocomplete="off" spellcheck="false" title="Фильтр избранного по названию чата">
            <button class="icon-btn search-clear hidden" id="fav-search-clear" title="Очистить">✕</button>
          </div>
          <div class="chat-list" id="chat-list"></div>
          <div class="chat-list-nores hidden" id="chat-list-nores">Ничего не найдено</div>
          <div class="chat-list-empty hidden" id="combined-empty">Откройте вкладку мессенджера, выберите чат и нажмите «⭐ В избранное».</div>
        </aside>
        <div class="list-split" id="list-split" title="Потяните, чтобы изменить ширину списка"></div>
        <div class="chat-view">
          <div class="view-head hidden" id="view-head"></div>
          <div class="chat-view-stack" id="chat-view-stack">
            <div class="chat-placeholder" id="chat-placeholder">
              <img class="chat-placeholder-logo" src="build/icon_256.png" width="256" height="256" alt="" draggable="false">
              <h1 class="chat-placeholder-title">ChatHub</h1>
              <p class="chat-placeholder-tagline">Все чаты. Одно окно.</p>
            </div>
          </div>
        </div>
      </div>`
    return sec
  }

  if (id === 'settings') return sec // содержимое строит buildSettings при каждом открытии

  const svc = state.cfg.services.find(s => 'svc:' + s.id === id)
  if (!svc) {
    sec.innerHTML = '<div class="empty">Мессенджер не найден (удалён в настройках)</div>'
    return sec
  }

  const bar = document.createElement('div')
  bar.className = 'svcbar'
  bar.innerHTML = `
    <span class="svc-dot"></span>
    <span class="svc-name"></span>
    <button class="btn return-service" title="Вернуться к исходной странице сервиса">↻ К исходной странице</button>
    <div class="fav-menu-wrap">
      <button class="btn open-fav-menu">★ Избранное <span class="fav-count"></span></button>
      <div class="fav-menu hidden"></div>
    </div>
    <button class="btn pin-current">⭐ В избранное</button>`
  const dot = bar.querySelector('.svc-dot')
  dot.style.background = badgeColor(svc.name)
  bar.querySelector('.svc-name').textContent = svc.name

  sec.appendChild(bar)

  const wv = createHubWebview({
    role: 'service',
    id: svc.id,
    serviceId: svc.id,
    partition: svc.partition,
    className: 'svc-webview',
    src: deferSrc ? '' : initialSvcUrl(svc),
    backgroundThrottling: (state.serviceMemoryPolicy && state.serviceMemoryPolicy.backgroundThrottling) ? '' : 'no',
    muteAudio: true,
    fastpathServiceId: svc.id
  })
  sec.appendChild(wv)
  state.svcViews[svc.id] = wv
  // Телемост: левый глобальный рельс Яндекса скрываем тем же inline-механизмом,
  // что и columnCss (insertCSS до гостя не доходит). Подписка на dom-ready и
  // did-finish-load ставится здесь, до первого показа вкладки.
  if (svc.id === 'ydx') wireYdxHide(wv, svc.id)

  // счётчик непрочитанных в заголовке вкладки — только для сервисов без
  // собственного экстрактора (у остальных считаем сами, по избранному)
  wv.addEventListener('page-title-updated', (e) => {
    if (UNREAD_EXTRACTORS[svc.id]) return
    const t = String(e.title || '')
    const m = t.match(/\((\d+)\)/) || t.match(/(\d+)\s*непрочитан/i)
    updateBadge(svc.id, m ? m[1] : '', false)
  })
  // фирменная иконка мессенджера — из favicon его же страницы
  wv.addEventListener('dom-ready', () => {
    captureSvcIcon(svc.id, wv)
    // MAX (основная вкладка): оставляем родную левую навигацию MAX. В пин-вьюхах
    // «Избранного» её по-прежнему скрывает ensurePinView; в сервисной вкладке
    // пользователь должен видеть обычный интерфейс мессенджера.

  })

  const menuBtn = bar.querySelector('.open-fav-menu')
  menuBtn.onclick = (e) => {
    e.stopPropagation()
    const m = bar.querySelector('.fav-menu')
    const wasHidden = m.classList.contains('hidden')
    closeAllFavMenus()
    if (wasHidden) { fillFavMenu(svc.id, bar); m.classList.remove('hidden') }
  }

  const pinBtn = bar.querySelector('.pin-current')
  const returnBtn = bar.querySelector('.return-service')
  returnBtn.onclick = async () => {
    if (returnBtn.disabled) return
    returnBtn.disabled = true
    try { await returnServiceToOrigin(svc) } finally { returnBtn.disabled = false }
  }
  pinBtn.onclick = async () => {
    if (pinBtn.dataset.pin) { await removePin(pinBtn.dataset.pin); return }
    await pinCurrentChat(svc)
  }

  wv.addEventListener('dom-ready', () => updateSvcBar(svc.id))
  wv.addEventListener('did-navigate-in-page', () => updateSvcBar(svc.id))
  wv.addEventListener('page-title-updated', () => setTimeout(() => updateSvcBar(svc.id), 400))
  return sec
}

function updateBadge(svcId, text, mention) {
  const b = document.querySelector('.tab[data-tab="svc:' + svcId + '"] .badge')
  if (!b) return
  b.textContent = text
  b.classList.toggle('on', !!text)
  b.classList.toggle('mention', !!mention)
  // второй чип (@упоминания) — только MM пишет; прочие сервисы чистят
  const m = b.parentElement && b.parentElement.querySelector('.badge.badge-m')
  if (m) { m.textContent = ''; m.classList.remove('on') }
}

// п.20: два счётчика на вкладке мессенджера — всего непрочитанных сообщений
// (красный) и упоминаний пользователя лично (яркий @-чип). MM берёт числа
// из API /users/me/teams/unread (mmTabCounts); TG/MAX/ydx — суммы по всем
// строкам списка от их экстракторов (svcTotals).
function tabBadgeTotal(res) {
  const n = value => Math.max(0, Math.floor(Number(value) || 0))
  if (res?.svcTotals && typeof res.svcTotals === 'object') {
    return { t: n(res.svcTotals.total), m: n(res.svcTotals.mentions), partial: false }
  }
  if (res?.observedTotals && typeof res.observedTotals === 'object') {
    const t = n(res.observedTotals.total), m = n(res.observedTotals.mentions)
    if (t > 0 || m > 0) return { t, m, partial: true }
  }
  return null
}
function updateBadge2(svcId, total, mentions, partial = false, meta) {
  const b = document.querySelector(svcId === 'combined' ? '.tab[data-tab="combined"] .badge' : '.tab[data-tab="svc:' + svcId + '"] .badge')
  const m = b && b.parentElement && b.parentElement.querySelector('.badge.badge-m')
  if (!b || !m) return
  const count = Math.max(0, Math.floor(Number(total) || 0))
  const mentionCount = Math.max(0, Math.floor(Number(mentions) || 0))
  // meta.unknown — данных нет вовсе (не ноль): «?» честнее пустого места,
  // которое читается как «ничего не происходит».
  const unknown = !!(meta && meta.unknown === true)
  b.textContent = count > 0 ? String(count) + (partial ? '+' : '') : (unknown ? '?' : '')
  b.title = meta && meta.note
    ? meta.note
    : (partial && count > 0 ? 'Не менее ' + count + ' непрочитанных' : '')
  b.classList.toggle('on', count > 0 || unknown)
  b.classList.remove('mention')
  m.textContent = mentionCount > 0 ? '@' + mentionCount + (partial ? '+' : '') : ''
  m.title = partial && mentionCount > 0 ? 'Не менее ' + mentionCount + ' упоминаний' : ''
  m.classList.toggle('on', mentionCount > 0)
  m.classList.add('mention')
  // Общая метка «★ Сборная»: доступное описание ОБОИХ чисел и неполноты.
  // Обычные бейджи сервисов остаются однозначными числами без лишней подписи.
  if (svcId === 'combined') {
    const desc = ['Непрочитанных: ' + count, 'упоминаний: ' + mentionCount]
    if (partial) desc.push(unknown && count === 0 ? 'данные не подтверждены' : 'данные неполные, показан минимум')
    if (meta && meta.details) desc.push(meta.details)
    if (typeof b.setAttribute === 'function') b.setAttribute('aria-label', desc.join('; '))
    if (mentionCount > 0 && typeof m.setAttribute === 'function') {
      m.setAttribute('aria-label', 'Упоминаний: ' + mentionCount + (partial ? ', не менее' : ''))
    }
  }
}

/* ---------- журнал сеансов (общий для всех мессенджеров) ----------
   Состояние сеанса каждый сервис определяет по-своему: MAX и TG — своими
   детекторами с антидребезгом, mm/ydx — ответом экстрактора строк (страница
   входа/живой список). Журнал общий: каждый сервис фиксирует своё наблюдение.
   Запись появляется только при СМЕНЕ состояния (или при первом наблюдении
   сервиса) — повторные опросы журнал не раздувают. Журнал сеансов и журнал
   фолбэков времени строки входят в cfg.activity и переживают перезапуск. */
const SERVICE_SESSION_IDS = ['mm', 'max', 'tg', 'ydx']
const SERVICE_SESSION_LOG_LIMIT = 20
const SERVICE_TIME_FALLBACK_LIMIT = 50
const SERVICE_SESSION_LABELS = { mm: 'Mattermost', max: 'MAX', tg: 'Telegram', ydx: 'Телемост' }
const SERVICE_SESSION_STATE_LABELS = {
  loading: 'загружается', ok: 'есть', auth: 'завершён', unknown: 'неизвестно', stale: 'устарело'
}

function serviceSessionLogStore() {
  if (!state.serviceSessionLog || typeof state.serviceSessionLog !== 'object') {
    state.serviceSessionLog = { mm: [], max: [], tg: [], ydx: [] }
  }
  for (const id of SERVICE_SESSION_IDS) {
    if (!Array.isArray(state.serviceSessionLog[id])) state.serviceSessionLog[id] = []
  }
  return state.serviceSessionLog
}

function serviceSessionEntries(serviceId) {
  const id = String(serviceId || '')
  if (SERVICE_SESSION_IDS.indexOf(id) < 0) return []
  return serviceSessionLogStore()[id]
}

// Текущее состояние сервиса = последняя запись журнала: журнал пишет только
// смены, поэтому последняя запись и есть текущее состояние. Записей нет —
// «неизвестно» (сервис ещё ни разу не наблюдали).
function serviceSessionState(serviceId) {
  const entries = serviceSessionEntries(serviceId)
  return entries.length ? entries[entries.length - 1].state : 'unknown'
}

function serviceSessionStateLabel(stateValue) {
  return SERVICE_SESSION_STATE_LABELS[stateValue] || SERVICE_SESSION_STATE_LABELS.unknown
}

function serviceSessionLastOkAt(serviceId) {
  const entries = serviceSessionEntries(serviceId)
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].state === 'ok') return entries[i].at
  }
  return 0
}

// Журналы живут в состоянии страницы, а сохраняются в cfg.activity: пишем
// сквозь конфиг и просим дебаунсное сохранение активности (как msgAuth).
function writeThroughServiceActivity() {
  if (!state.cfg) return
  if (!state.cfg.activity) state.cfg.activity = {}
  state.cfg.activity.serviceSessionLog = snapshotServiceSessionLog()
  state.cfg.activity.serviceTimeFallbackLog = snapshotServiceTimeFallbackLog()
  if (typeof scheduleActSave === 'function') scheduleActSave()
}

// Единая точка записи для ВСЕХ сервисов. Возвращает
// { state, previous, changed, entry }; entry = null — журнал не менялся.
function noteServiceSession(serviceId, observation) {
  const id = String(serviceId || '')
  const raw = observation && observation.state
  const next = raw === 'ok' || raw === 'auth' ? raw : 'unknown'
  const previous = serviceSessionState(id)
  if (SERVICE_SESSION_IDS.indexOf(id) < 0) return { state: next, previous, changed: false, entry: null }
  const entries = serviceSessionEntries(id)
  if (entries.length && previous === next) return { state: next, previous, changed: false, entry: null }
  const at = Date.now()
  const entry = { at, state: next }
  // lastOkAt — последний успешный опрос: для «auth» берём из журнала, а если
  // журнал пуст — из наблюдения (MAX знает его и без записей).
  if (next === 'ok') entry.lastOkAt = at
  else {
    const observedOkAt = Number(observation && observation.lastOkAt)
    const lastOkAt = serviceSessionLastOkAt(id) || (Number.isFinite(observedOkAt) && observedOkAt > 0 ? observedOkAt : 0)
    if (lastOkAt) entry.lastOkAt = lastOkAt
  }
  entries.push(entry)
  while (entries.length > SERVICE_SESSION_LOG_LIMIT) entries.shift()
  writeThroughServiceActivity()
  return { state: next, previous, changed: true, entry }
}

function serviceTimeFallbackLogStore() {
  if (!Array.isArray(state.serviceTimeFallbackLog)) state.serviceTimeFallbackLog = []
  return state.serviceTimeFallbackLog
}

// Фолбэк времени строки. Вызывающий пишет только сам переход (время строки
// не разобралось, а непрочитанное выросло впервые), поэтому журнал не
// пополняется на каждом опросе.
function noteServiceTimeFallback(serviceId, pinId, title) {
  const id = String(serviceId || '')
  if (SERVICE_SESSION_IDS.indexOf(id) < 0) return null
  const pin = state.cfg && Array.isArray(state.cfg.pinned) ? state.cfg.pinned.find(p => p && p.id === pinId) : null
  const entry = {
    at: Date.now(),
    service: id,
    pinId: String(pinId || ''),
    title: String((pin && pin.title) || title || pinId || '')
  }
  const log = serviceTimeFallbackLogStore()
  log.push(entry)
  while (log.length > SERVICE_TIME_FALLBACK_LIMIT) log.shift()
  writeThroughServiceActivity()
  return entry
}

function normalizeServiceSessionEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const at = Number(raw.at)
  if (!Number.isFinite(at) || at <= 0) return null
  const entry = { at, state: raw.state === 'ok' || raw.state === 'auth' ? raw.state : 'unknown' }
  const lastOkAt = Number(raw.lastOkAt)
  if (Number.isFinite(lastOkAt) && lastOkAt > 0) entry.lastOkAt = lastOkAt
  // Время последней живой проверки: без него после перезапуска свежесть
  // считалась бы по времени СМЕНЫ состояния и здоровый сервис «устаревал».
  const checkedAt = Number(raw.checkedAt)
  if (Number.isFinite(checkedAt) && checkedAt > 0) entry.checkedAt = checkedAt
  return entry
}

function snapshotServiceSessionLog() {
  const store = state.serviceSessionLog || {}
  const out = {}
  for (const id of SERVICE_SESSION_IDS) {
    out[id] = (Array.isArray(store[id]) ? store[id] : []).map(entry => ({ ...entry }))
  }
  return out
}

// Белый список восстановления: только известные сервисы и проверенные поля
// записи, лимиты те же, что при записи.
function restoreServiceSessionLog(raw) {
  const out = {}
  for (const id of SERVICE_SESSION_IDS) {
    const list = raw && Array.isArray(raw[id]) ? raw[id] : []
    out[id] = list.map(normalizeServiceSessionEntry).filter(Boolean).slice(-SERVICE_SESSION_LOG_LIMIT)
  }
  return out
}

function normalizeServiceTimeFallbackEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const at = Number(raw.at)
  const service = String(raw.service || '')
  if (!Number.isFinite(at) || at <= 0 || SERVICE_SESSION_IDS.indexOf(service) < 0) return null
  return { at, service, pinId: String(raw.pinId || ''), title: String(raw.title || '') }
}

function snapshotServiceTimeFallbackLog() {
  return (Array.isArray(state.serviceTimeFallbackLog) ? state.serviceTimeFallbackLog : []).map(entry => ({ ...entry }))
}

function restoreServiceTimeFallbackLog(raw) {
  const list = Array.isArray(raw) ? raw : []
  return list.map(normalizeServiceTimeFallbackEntry).filter(Boolean).slice(-SERVICE_TIME_FALLBACK_LIMIT)
}

/* SERVICE_STATE_MODEL_BEGIN */
/* ---------- единая модель состояния сервиса (P2-11) ----------
   Один набор состояний для всех мессенджеров:
     loading — наблюдений ещё не было (вкладка/документ не готовы);
     ok      — живой сервисный документ подтверждён недавно;
     auth    — сервис показал экран входа: последние значения замораживаются;
     stale   — подтверждение старше порога: значения устарели;
     unknown — достоверного наблюдения нет; это НЕ ноль.

   Журнал сеансов хранит только переходы, поэтому свежесть нельзя считать по
   времени последней записи: успешные опросы не пишут новую запись. Возраст
   берётся от последнего ДОСТОВЕРНОГО ответа (unreadCounterTrustedAt), отметки
   ручной пробы (checkedAt) или времени последней записи — что новее. Для auth
   и stale возраст — от последнего успешного входа (lastOkAt): именно эти
   значения заморожены и показываются пользователю. */
// Порог «устарело»: три пропущенных 30-секундных страховочных опроса. Меньше
// нельзя — MM живёт на 30-секундном API-лимите, и один пропуск не означает,
// что данные перестали обновляться.
const SERVICE_STATE_STALE_AFTER_MS = 90000

function serviceStateFreshAt(serviceId) {
  const entries = serviceSessionEntries(serviceId)
  const last = entries.length ? entries[entries.length - 1] : null
  const checked = last && Number.isFinite(Number(last.checkedAt)) ? Number(last.checkedAt) : 0
  const trusted = typeof unreadCounterTrustedAt === 'function' ? unreadCounterTrustedAt(serviceId) : 0
  const recorded = last && Number.isFinite(Number(last.at)) ? Number(last.at) : 0
  return Math.max(checked, trusted, recorded)
}

// Снимок состояния сервиса на момент now. Не мутирует журнал и не выдумывает
// ноль: unknown/loading возвращаются как есть, а ageMs === null означает, что
// достоверного значения ещё не было.
function serviceStateSnapshot(serviceId, now) {
  const id = String(serviceId || '')
  const stamp = Number.isFinite(now) ? now : Date.now()
  const entries = serviceSessionEntries(id)
  const last = entries.length ? entries[entries.length - 1] : null
  const observedLastOkAt = last && Number(last.lastOkAt)
  const lastOkAt = serviceSessionLastOkAt(id) ||
    (Number.isFinite(observedLastOkAt) && observedLastOkAt > 0 ? observedLastOkAt : 0)
  const trustedAt = typeof unreadCounterTrustedAt === 'function' ? unreadCounterTrustedAt(id) : 0
  let stateValue = last ? last.state : 'loading'
  let ageMs = null
  if (stateValue === 'ok') {
    const freshAt = serviceStateFreshAt(id)
    ageMs = freshAt > 0 ? Math.max(0, stamp - freshAt) : null
    if (ageMs !== null && ageMs >= SERVICE_STATE_STALE_AFTER_MS) stateValue = 'stale'
  } else if (lastOkAt > 0 || trustedAt > 0) {
    // auth/unknown: возраст последних замороженных значений. Для MM/YDX
    // время записи «ok» — это момент СМЕНЫ состояния, поэтому берём более
    // свежее из него и последнего достоверного ответа API/опроса.
    const dataAt = Math.max(lastOkAt, trustedAt)
    ageMs = Math.max(0, stamp - dataAt)
  }
  return { state: stateValue, at: last ? Number(last.at) || 0 : 0, lastOkAt, ageMs }
}

// Возраст данных для подписи: короткий детерминированный текст.
function formatServiceAge(ageMs) {
  const ms = Number(ageMs)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const seconds = Math.floor(ms / 1000)
  if (seconds < 45) return 'только что'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + ' мин назад'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + ' ч назад'
  return Math.floor(hours / 24) + ' дн назад'
}

function serviceStateAgeText(serviceId, now) {
  const model = serviceStateSnapshot(serviceId, now)
  return model.ageMs === null ? '' : formatServiceAge(model.ageMs)
}

// Достоверное наблюдение сервиса уже было: только тогда отсутствие строки
// избранного — «неизвестно», а не тихий ноль. Неизвестный пином сервис без
// единого опроса неизвестностью не считается (иначе старт вечно «неполный»).
function serviceHasTrustedObservation(serviceId) {
  const configured = ((state.cfg && state.cfg.services) || []).some(svc => svc && svc.id === serviceId)
  if (!configured) return false
  return typeof unreadCounterTrustedAt === 'function' && unreadCounterTrustedAt(serviceId) > 0
}

function serviceChatsWord(count) {
  const n = Math.abs(Math.floor(Number(count) || 0)) % 100
  const tail = n % 10
  if (n > 10 && n < 20) return 'чатов'
  if (tail === 1) return 'чат'
  if (tail >= 2 && tail <= 4) return 'чата'
  return 'чатов'
}

// Сводка «★ Сборная»: сумма только по ИЗБРАННОМУ (как раньше), но с учётом
// достоверности. Замороженные (auth/stale) значения входят в сумму как нижняя
// граница и несут возраст; чат без подтверждения не прибавляет ноль, а
// увеличивает unknownChats — счётчик неполноты.
function combinedUnreadSummary(now) {
  const stamp = Number.isFinite(now) ? now : Date.now()
  const pins = (state.cfg && Array.isArray(state.cfg.pinned)) ? state.cfg.pinned : []
  let total = 0, mentions = 0, dots = 0, unknownChats = 0, staleChats = 0, ageMs = null
  const authServices = []
  const noteAge = value => {
    if (!Number.isFinite(value) || value < 0) return
    ageMs = ageMs === null ? value : Math.max(ageMs, value)
  }
  for (const pin of pins) {
    if (!pin || !pin.id) continue
    const cached = (state.unreadTotals || {})[pin.id]
    const model = typeof serviceStateSnapshot === 'function'
      ? serviceStateSnapshot(pin.serviceId, stamp)
      : { state: 'unknown', ageMs: null }
    const frozen = model.state === 'auth' || model.state === 'stale'
    if (cached) {
      total += Math.max(0, Math.floor(Number(cached.c) || 0))
      mentions += Math.max(0, Math.floor(Number(cached.m) || 0))
      if (frozen) {
        staleChats += 1
        noteAge(model.ageMs)
      } else if (model.state === 'unknown' || model.state === 'loading') {
        // Сохранённые значения есть, но сервис их больше не подтверждает:
        // показываем как нижнюю границу, а не как точный текущий счётчик.
        unknownChats += 1
        noteAge(model.ageMs)
      }
    } else if (frozen) {
      // Значения уже заморожены, но для этого чата их никогда не было —
      // это неполнота, а не ноль.
      staleChats += 1
      noteAge(model.ageMs)
    } else if (typeof serviceHasTrustedObservation === 'function' && serviceHasTrustedObservation(pin.serviceId)) {
      unknownChats += 1
    }
    if ((state.unreadDots || {})[pin.id]) {
      total += 1
      dots += 1
    }
    if (model.state === 'auth' && authServices.indexOf(pin.serviceId) < 0) authServices.push(pin.serviceId)
  }
  const partial = unknownChats > 0 || staleChats > 0 || authServices.length > 0
  return { t: total, m: mentions, dots, unknownChats, staleChats, authServices, ageMs, partial }
}

// Видимый возраст замороженных значений в строке избранного: маленькая
// подпись рядом со временем. Создаётся при первом разлогине/устаревании и
// прячется после возврата связи; чужую строку не трогаем.
function applyServiceRowAge(row, visible, serviceId, root) {
  const doc = root && typeof root.createElement === 'function' ? root
    : (typeof document !== 'undefined' ? document : null)
  if (!row || !doc || typeof row.querySelector !== 'function' || typeof doc.createElement !== 'function') return null
  let age = row.querySelector('.row-age')
  if (!age && !visible) return null
  if (!age) {
    age = doc.createElement('span')
    age.className = 'row-age hidden'
    const time = row.querySelector('.row-time')
    const parent = time ? (time.parentNode || time.parent) : null
    if (time && parent && typeof parent.insertBefore === 'function') parent.insertBefore(age, null)
    else if (typeof row.appendChild === 'function') row.appendChild(age)
  }
  const text = visible && typeof serviceStateAgeText === 'function' ? serviceStateAgeText(serviceId) : ''
  age.textContent = text
  if (age.classList) age.classList.toggle('hidden', !text)
  age.title = text ? 'Возраст последних подтверждённых данных: ' + text : ''
  return age
}

// Строки MM/YDX при auth/stale: «!» или «?» и возраст вместо молчаливого нуля.
// TG/MAX рисуют свои маркеры теми же правилами (их тексты сохранены).
function applyServiceStateRows(serviceId, root) {
  const doc = root && typeof root.querySelectorAll === 'function' ? root
    : (typeof document !== 'undefined' ? document : null)
  if (!doc || typeof doc.querySelectorAll !== 'function') return
  const model = typeof serviceStateSnapshot === 'function'
    ? serviceStateSnapshot(serviceId)
    : { state: 'unknown', ageMs: null }
  const auth = model.state === 'auth'
  const stale = model.state === 'stale'
  const pins = (state.cfg && Array.isArray(state.cfg.pinned)) ? state.cfg.pinned : []
  for (const row of doc.querySelectorAll('.chat-row')) {
    const pinId = row.dataset ? row.dataset.pin : ''
    const pin = pins.find(item => item && item.id === pinId)
    if (!pin || pin.serviceId !== serviceId) continue
    let marker = typeof row.querySelector === 'function' ? row.querySelector('.row-stale') : null
    if (!marker && (auth || stale) && typeof doc.createElement === 'function') {
      marker = doc.createElement('span')
      marker.className = 'row-stale hidden'
      marker.textContent = '?'
      const time = typeof row.querySelector === 'function' ? row.querySelector('.row-time') : null
      const parent = time ? (time.parentNode || time.parent) : null
      if (time && parent && typeof parent.insertBefore === 'function') parent.insertBefore(marker, time)
      else if (typeof row.appendChild === 'function') row.appendChild(marker)
    }
    if (marker) {
      const age = typeof serviceStateAgeText === 'function' ? serviceStateAgeText(serviceId) : ''
      marker.textContent = auth ? '!' : '?'
      marker.title = auth
        ? 'сеанс завершён — требуется вход; откройте вкладку и войдите' + (age ? '; последние данные: ' + age : '')
        : (stale ? 'данные не обновлялись' + (age ? ' (' + age + ')' : '') : 'данные с последнего успешного опроса')
      if (marker.classList) marker.classList.toggle('hidden', !(auth || stale))
      if (typeof marker.setAttribute === 'function') marker.setAttribute('aria-label', marker.title)
    }
    if (row.classList) row.classList.toggle('stale', auth || stale)
    if (typeof applyServiceRowAge === 'function') applyServiceRowAge(row, auth || stale, serviceId, doc)
  }
}

// Вкладка MM/YDX: auth — «!» (как у TG/MAX), stale — последняя нижняя граница
// с возрастом. Вход подтверждается только сервисным документом, поэтому
// возврат сюда возможен лишь после ok в журнале.
function applyServiceStateUi(serviceId, root) {
  const id = String(serviceId || '')
  if (id !== 'mm' && id !== 'ydx') return false
  const doc = root && typeof root.querySelector === 'function' ? root
    : (typeof document !== 'undefined' ? document : null)
  if (!doc || typeof doc.querySelector !== 'function') return false
  const model = typeof serviceStateSnapshot === 'function'
    ? serviceStateSnapshot(id)
    : { state: 'unknown', ageMs: null }
  const label = SERVICE_SESSION_LABELS[id] || id
  const age = model.ageMs !== null && typeof formatServiceAge === 'function' ? formatServiceAge(model.ageMs) : ''
  const tab = doc.querySelector('.tab[data-tab="svc:' + id + '"]')
  const badge = tab && typeof tab.querySelector === 'function' ? tab.querySelector('.badge') : null
  if (badge) {
    if (model.state === 'auth') {
      badge.textContent = '!'
      badge.title = label + ': сеанс завершён — требуется вход. Откройте вкладку «' + label + '», чтобы войти.'
      badge.classList.add('on')
      badge.classList.add('auth-required')
      badge.classList.remove('mention')
      if (typeof tab.setAttribute === 'function') {
        tab.setAttribute('aria-label', badge.title + (age ? ' Последние данные: ' + age + '.' : ''))
      }
      const mention = typeof tab.querySelector === 'function' ? tab.querySelector('.badge.badge-m') : null
      if (mention) { mention.textContent = ''; mention.classList.remove('on') }
    } else if (badge.classList.contains('auth-required')) {
      badge.classList.remove('auth-required')
      badge.title = ''
      if (typeof tab.removeAttribute === 'function') tab.removeAttribute('aria-label')
      const cached = (state.svcTabTotals || {})[id]
      if (typeof updateBadge2 === 'function' && cached) updateBadge2(id, cached.t || 0, cached.m || 0, cached.partial === true)
      else { badge.textContent = ''; badge.classList.remove('on') }
    } else if (model.state === 'stale' && typeof updateBadge2 === 'function') {
      const cached = (state.svcTabTotals || {})[id]
      if (cached) {
        updateBadge2(id, cached.t || 0, cached.m || 0, true, {
          note: label + ': данные не обновлялись' + (age ? ' — ' + age : '') + '. Показан минимум.'
        })
      }
    }
    if (badge.dataset) {
      badge.dataset.state = model.state
      badge.dataset.ageMs = model.ageMs === null ? '' : String(model.ageMs)
    }
  }
  if (typeof applyServiceStateRows === 'function') applyServiceStateRows(id, doc)
  if (typeof renderServiceSessionDiagnostics === 'function') renderServiceSessionDiagnostics(doc)
  return true
}
/* SERVICE_STATE_MODEL_END */

// Локальное время записи журнала: детерминированный формат (без toLocaleString,
// чтобы «Диагностика» одинаково читалась в тестах и на машине пользователя).
function formatSessionLogTime(at) {
  const d = new Date(Number(at))
  if (!Number.isFinite(d.getTime())) return '—'
  const two = n => String(n).padStart(2, '0')
  return two(d.getDate()) + '.' + two(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + two(d.getHours()) + ':' + two(d.getMinutes())
}

// Блок «Состояние сеансов» в «Диагностике»: текущее состояние каждого сервиса,
// последние 3 записи журнала и последние 3 фолбэка времени строки.
// Только textContent — данные наружу в HTML не попадают.
function renderServiceSessionDiagnostics(root) {
  const doc = root && typeof root.querySelector === 'function' ? root
    : (typeof document !== 'undefined' ? document : null)
  if (!doc || typeof doc.createElement !== 'function') return null
  const host = doc.querySelector('#session-state-rows')
  if (!host) return null
  while (host.firstChild && typeof host.removeChild === 'function') host.removeChild(host.firstChild)
  if (!host.firstChild) host.textContent = ''
  const add = (className, text) => {
    const row = doc.createElement('div')
    row.className = className
    row.textContent = text
    if (typeof host.appendChild === 'function') host.appendChild(row)
    return row
  }
  for (const id of SERVICE_SESSION_IDS) {
    const rawState = serviceSessionState(id)
    const model = typeof serviceStateSnapshot === 'function'
      ? serviceStateSnapshot(id)
      : { state: rawState, ageMs: null }
    // loading не подменяет прежний текст «неизвестно» (пустой журнал ещё не
    // означает, что сервис не наблюдается); stale — видимое «устарело».
    const shownState = model.state === 'loading' ? rawState : model.state
    const row = add('session-state-row', (SERVICE_SESSION_LABELS[id] || id) + ' — ' + serviceSessionStateLabel(shownState))
    // Возраст замороженных значений и подсказка о входе — в title/aria, чтобы
    // не менять текстовый формат строки (его проверяют существующие тесты).
    if (row && (model.state === 'auth' || model.state === 'stale')) {
      const label = SERVICE_SESSION_LABELS[id] || id
      const age = model.ageMs !== null && typeof formatServiceAge === 'function' ? formatServiceAge(model.ageMs) : ''
      const hint = model.state === 'auth'
        ? label + ': требуется вход — откройте вкладку «' + label + '» и войдите снова'
        : label + ': данные не обновлялись' + (age ? ' (' + age + ')' : '')
      row.title = hint + (age ? '; последние данные: ' + age : '')
      if (typeof row.setAttribute === 'function') row.setAttribute('aria-label', row.title)
    }
    const entries = serviceSessionEntries(id).slice(-3)
    if (!entries.length) add('session-state-entry', '· записей нет')
    for (const entry of entries) {
      add('session-state-entry', '· ' + formatSessionLogTime(entry.checkedAt || entry.at) + ' — ' + serviceSessionStateLabel(entry.state))
    }
  }
  add('session-state-row', 'Фолбэк времени')
  const fallbacks = (Array.isArray(state.serviceTimeFallbackLog) ? state.serviceTimeFallbackLog : []).slice(-3)
  if (!fallbacks.length) add('session-state-entry', '· записей нет')
  for (const entry of fallbacks) {
    add('session-state-entry', '· ' + (SERVICE_SESSION_LABELS[entry.service] || entry.service) +
      ' — «' + (entry.title || entry.pinId) + '» — ' + formatSessionLogTime(entry.at))
  }
  return host
}

// Живая проверка всех сервисов для «Диагностики»: состояние читается из DOM
// служебной вкладки, время последней проверки — отдельно от смены состояния.
// Проба — не смена сессии: если DOM не дал однозначного ответа, журнал не
// трогаем (иначе ручное обновление снова превращало бы «есть» в «неизвестно»,
// когда селектор не совпал с обновлённой вёрсткой мессенджера).
async function probeServiceSessionStates() {
  const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise(resolve => setTimeout(() => resolve(null), ms))
  ])
  const probes = {
    // Mattermost: живой список — сайдбар каналов/личных сообщений, страница
    // входа — /login с полем пароля (или #loginId/.login-body).
    mm: () => ({
      ok: !!document.querySelector('.SidebarChannelLinkLabel, .channel-header, #channelHeader, #SidebarContainer, .sidebar--left'),
      auth: !!document.querySelector('input[type="password"], input[name="password"], #loginId, .login-body')
    }),
    tg: () => ({
      ok: document.querySelectorAll('a.row-clickable').length > 0,
      auth: !!document.querySelector('input[type="tel"], canvas')
    }),
    max: () => ({
      ok: !!document.querySelector('button.main[aria-label^="Открыть профиль "], aside div.item, button.cell'),
      auth: !!document.querySelector('input[type="tel"]')
    }),
    // Телемост: живой список строк чата или шапка чата; страница входа —
    // поле телефона/пароля либо форма паспорта Яндекса (passp-field-*).
    ydx: () => ({
      ok: !!document.querySelector('.yamb-chat-list-item, .yamb-chat-bar, .yamb-header'),
      auth: !!document.querySelector('input[type="tel"], input[type="password"], #passp-field-login, #passp-field-passwd')
    })
  }
  for (const id of ['mm', 'max', 'tg', 'ydx']) {
    const svc = state.cfg.services.find(s => s.id === id)
    const wv = state.svcViews[id]
    // Документ решает, что вообще можно утверждать: «ok» подтверждает только
    // сервисный документ. Страница входа может дать лишь «auth», пустой/
    // чужой документ — «loading»/«unknown». Иначе оставшийся в DOM сайдбар
    // после перехода на вход выдавал бы живую сессию.
    const documentKind = wv && typeof guestDocumentKind === 'function'
      ? guestDocumentKind(wv, id)
      : 'service'
    let observation = { state: documentKind === 'blank' ? 'loading' : 'unknown' }
    if (svc && wv && typeof wv.executeJavaScript === 'function' && probes[id] &&
        documentKind !== 'foreign' && documentKind !== 'blank') {
      try {
        const result = await withTimeout(wv.executeJavaScript('(' + probes[id].toString() + ')()'), 4000)
        if (documentKind === 'service' && result && result.ok === true) observation.state = 'ok'
        else if (result && result.auth === true) observation.state = 'auth'
      } catch (e) { observation.state = documentKind === 'blank' ? 'loading' : 'unknown' }
    }
    const before = serviceSessionState(id)
    const known = observation.state === 'ok' || observation.state === 'auth'
    // «loading» — не смена сессии: журнал не трогаем, пока документ не готов.
    if (known || (observation.state === 'unknown' && !serviceSessionEntries(id).length)) {
      noteServiceSession(id, observation)
    }
    if (before === observation.state) {
      // Состояние не изменилось, но проверка была только что — фиксируем её время.
      const entries = serviceSessionEntries(id)
      if (entries.length) {
        entries[entries.length - 1].checkedAt = Date.now()
        writeThroughServiceActivity()
      }
    }
  }
  const sec = document.querySelector('section[data-tab="settings"]') || document.querySelector('.settings')
  if (sec && typeof renderServiceSessionDiagnostics === 'function') renderServiceSessionDiagnostics(sec)
}

/* ---------- MAX: разлогин — это не «нет сообщений» ----------
   MAX периодически завершает сессию сразу на всех устройствах. Пустой список
   при этом выглядит как «в чатах тихо», поэтому состояние сессии проверяем по
   DOM и показываем явно: маркер «!» на вкладке и «!» в КАЖДОЙ строке сервиса в
   «Избранном» — вместо выдуманного нуля. Полос-панелей в шапке нет. */
const MAX_SESSION_AUTH_TEXT = 'MAX: сеанс завершён. Сообщения и счётчики не обновляются.'
const MAX_SESSION_AUTH_LABEL = 'MAX: сеанс завершён — требуется вход'
const MAX_SESSION_STALE_TITLE = 'сеанс завершён — требуется вход'
const MAX_SESSION_STALE_DEFAULT_TITLE = 'данные с последнего успешного опроса'

function maxSessionInfo() {
  if (!state.maxSession) state.maxSession = { state: 'unknown', streak: 0, since: 0, lastOkAt: 0, noticeSent: false }
  return state.maxSession
}

// Антидребезг: одиночное наблюдение разлогина не индицируется (страница могла
// не догрузиться). «auth» объявляется после двух последовательных опросов
// подряд или если признак держится ≥ 20 с; вход сбрасывает отсчёт.
function noteMaxSession(observation) {
  const info = maxSessionInfo()
  const raw = observation && observation.state
  const now = Date.now()
  const previous = info.state
  if (raw === 'ok') {
    info.streak = 0
    info.since = 0
    info.lastOkAt = now
    info.state = 'ok'
    info.noticeSent = false
  } else if (raw === 'auth') {
    // Антидребезг подтверждается только auth в ТЕКУЩЕМ кадре. Кадр unknown
    // не имеет права дожимать старый since до 20 с: это был ложный разлогин
    // после одного auth и последующих пустых/битых ответов.
    if (!info.streak) info.since = now
    info.streak = (info.streak || 0) + 1
    const held = info.since > 0 && now - info.since >= 20000
    if (info.streak >= 2 || held) info.state = 'auth'
  } else {
    // Не-auth кадр разрывает серию: следующий auth начинает отсчёт заново.
    info.streak = 0
    info.since = 0
  }
  // Общий журнал сеансов: пишем РАЗРЕШЁННОЕ состояние (с учётом антидребезга),
  // чтобы MAX жил в одной картине с mm/tg/ydx. Тексты и маркеры — ниже.
  if (typeof noteServiceSession === 'function') {
    noteServiceSession('max', { state: info.state, lastOkAt: info.lastOkAt })
  }
  let announce = false
  if (info.state === 'auth' && !info.noticeSent) { info.noticeSent = true; announce = true }
  return { state: info.state, previous, changed: info.state !== previous, announce, info }
}

function maxSessionAuth() {
  return maxSessionInfo().state === 'auth'
}

function maxSessionDiagnosticText() {
  const info = maxSessionInfo()
  if (info.state === 'auth') {
    const at = info.lastOkAt
      ? new Date(info.lastOkAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
      : '—'
    return 'MAX: сеанс завершён (последняя успешная проверка ' + at + ')'
  }
  if (info.state === 'ok') return 'MAX: связь есть'
  return 'MAX: состояние проверяется'
}

// Строки MAX в «Избранном» при разлогине — устаревшие, а не «нет сообщений».
// Помечается КАЖДАЯ строка сервиса: строку, отрисованную без маркера, помечаем
// сами («!» перед временем, иначе в конце строки), чтобы знак был виден сразу у
// всех чатов, а не только у тех, где маркер успел появиться при отрисовке.
function applyMaxStaleRows(root) {
  const doc = root || (typeof document !== 'undefined' ? document : null)
  if (!doc || typeof doc.querySelectorAll !== 'function') return
  const auth = maxSessionAuth()
  const pins = (state.cfg && state.cfg.pinned) || []
  for (const row of doc.querySelectorAll('.chat-row')) {
    const pinId = row.dataset ? row.dataset.pin : ''
    const pin = pins.find(item => item.id === pinId)
    // Чужие строки не трогаем вовсе: иначе проход TG снимал бы «!» MAX.
    if (!pin || pin.serviceId !== 'max') continue
    const stale = auth
    let marker = typeof row.querySelector === 'function' ? row.querySelector('.row-stale') : null
    if (!marker && stale && typeof doc.createElement === 'function') {
      marker = doc.createElement('span')
      marker.className = 'row-stale hidden'
      marker.textContent = '?'
      marker.title = MAX_SESSION_STALE_DEFAULT_TITLE
      const time = typeof row.querySelector === 'function' ? row.querySelector('.row-time') : null
      const parent = time ? (time.parentNode || time.parent) : null
      if (time && parent && typeof parent.insertBefore === 'function') parent.insertBefore(marker, time)
      else if (typeof row.appendChild === 'function') row.appendChild(marker)
    }
    if (marker) {
      // Вход есть — прежний вид: «?» и hidden (маркер не удаляем: он штатный).
      marker.title = stale ? MAX_SESSION_STALE_TITLE : MAX_SESSION_STALE_DEFAULT_TITLE
      marker.textContent = stale ? '!' : '?'
      if (marker.classList) marker.classList.toggle('hidden', !stale)
    }
    if (row.classList) row.classList.toggle('stale', stale)
    // Возраст замороженных значений — отдельной подписью; title маркера
    // остаётся прежним (его проверяют тесты MAX/TG).
    if (typeof applyServiceRowAge === 'function') applyServiceRowAge(row, stale, 'max', doc)
  }
}

function applyMaxSessionUi(root) {
  const doc = root || (typeof document !== 'undefined' ? document : null)
  if (!doc || typeof doc.querySelector !== 'function') return false
  const auth = maxSessionAuth()
  const tab = doc.querySelector('.tab[data-tab="svc:max"]')
  const badge = tab && typeof tab.querySelector === 'function' ? tab.querySelector('.badge') : null
  if (badge) {
    if (auth) {
      badge.textContent = '!'
      badge.title = MAX_SESSION_AUTH_LABEL
      badge.classList.add('on')
      badge.classList.add('auth-required')
      badge.classList.remove('mention')
      if (typeof tab.setAttribute === 'function') tab.setAttribute('aria-label', MAX_SESSION_AUTH_LABEL)
      const mention = typeof tab.querySelector === 'function' ? tab.querySelector('.badge.badge-m') : null
      if (mention) { mention.textContent = ''; mention.classList.remove('on') }
    } else if (badge.classList.contains('auth-required')) {
      // Маркер снимаем и возвращаем последние известные счётчики вкладки.
      badge.classList.remove('auth-required')
      badge.title = ''
      if (typeof tab.removeAttribute === 'function') tab.removeAttribute('aria-label')
      const cached = (state.svcTabTotals || {}).max
      if (typeof updateBadge2 === 'function') {
        updateBadge2('max', (cached && cached.t) || 0, (cached && cached.m) || 0, !!(cached && cached.partial))
      } else {
        badge.textContent = ''
        badge.classList.remove('on')
      }
    }
  }
  // Полос-панелей в шапке больше нет: разлогин показывают «!» на вкладке и «!» в
  // строках избранного. Строки ниже убирают след прежних сборок, если панель
  // успела попасть в DOM до обновления.
  for (const selector of ['section[data-tab="svc:max"]', 'section[data-tab="combined"]']) {
    const pane = doc.querySelector(selector)
    if (!pane || typeof pane.querySelector !== 'function') continue
    const bar = pane.querySelector('[data-max-session-bar]')
    if (bar && typeof bar.remove === 'function') bar.remove()
  }
  const status = doc.querySelector('#max-session-status')
  if (status) status.textContent = maxSessionDiagnosticText()
  // Блок «Состояние сеансов» в «Диагностике» обновляется тем же наблюдением:
  // журнал общий, поэтому рядом с текстом MAX видны и остальные сервисы.
  if (typeof renderServiceSessionDiagnostics === 'function') renderServiceSessionDiagnostics(doc)
  applyMaxStaleRows(doc)
  return true
}

// Одно системное уведомление на переход в разлогин (тост дублирует его).
function showMaxSessionNotification() {
  try {
    if (typeof Notification !== 'function' || Notification.permission === 'denied') return
    const notice = new Notification(MAX_SESSION_AUTH_LABEL, {
      body: MAX_SESSION_AUTH_TEXT + ' Откройте вкладку MAX и войдите снова.',
      silent: true
    })
    notice.onclick = () => { try { if (typeof activateTab === 'function') activateTab('svc:max', 'user') } catch (e) {} }
  } catch (e) {}
}

// Единая точка применения наблюдения: состояние, индикация, уведомление при
// разлогине и тост при возврате связи.
function applyMaxSession(observation, root) {
  const transition = noteMaxSession(observation)
  try { applyMaxSessionUi(root) } catch (e) {}
  if (transition.announce) {
    try { showMaxSessionNotification() } catch (e) {}
    try { if (typeof toast === 'function') toast(MAX_SESSION_AUTH_LABEL) } catch (e) {}
  } else if (transition.changed && transition.state === 'ok' && transition.previous === 'auth') {
    try { if (typeof toast === 'function') toast('MAX снова на связи') } catch (e) {}
  }
  return transition
}

/* ---------- Telegram: разлогин — это не «нет сообщений» ----------
   Telegram-web (webk) при завершении сеанса показывает экран входа/QR, а не
   список чатов: строки не приходят, счётчики «тихо» обнуляются, и в
   «Избранном» выглядит так, будто в чатах ничего не происходит. Пустой список
   при ЖИВОМ аккаунте выглядит похоже, поэтому состояние сессии определяется по
   DOM экрана входа и с антидребезгом: маркер «!» на вкладке и «!» в КАЖДОЙ
   строке сервиса, одно уведомление на переход, устаревшие строки вместо
   выдуманного нуля. Полос-панелей в шапке нет.
   Устройство зеркалит MAX (см. блок выше) — поведение MAX не меняется. */
/* TG_SESSION_BEGIN */
const TG_SESSION_AUTH_TEXT = 'Telegram: сеанс завершён. Сообщения и счётчики не обновляются.'
const TG_SESSION_AUTH_LABEL = 'Telegram: сеанс завершён — требуется вход (QR)'
const TG_SESSION_STALE_TITLE = 'сеанс завершён — требуется вход (QR)'
const TG_SESSION_STALE_DEFAULT_TITLE = 'данные с последнего успешного опроса'

function tgSessionInfo() {
  if (!state.tgSession) state.tgSession = { state: 'unknown', streak: 0, since: 0, lastOkAt: 0, noticeSent: false }
  return state.tgSession
}

// Антидребезг: одиночное наблюдение экрана входа не индицируется (страница
// могла не догрузиться, и живой список ещё не отрисован). «auth» объявляется
// после двух последовательных опросов подряд или если признак держится ≥ 20 с;
// успешный опрос сбрасывает отсчёт.
function noteTgSession(observation) {
  const info = tgSessionInfo()
  const raw = observation && observation.state
  const now = Date.now()
  const previous = info.state
  if (raw === 'ok') {
    info.streak = 0
    info.since = 0
    info.lastOkAt = now
    info.state = 'ok'
    info.noticeSent = false
  } else if (raw === 'auth') {
    // Антидребезг подтверждается только auth в ТЕКУЩЕМ кадре. Кадр unknown
    // не имеет права дожимать старый since до 20 с: это был ложный разлогин
    // после одного auth и последующих пустых/битых ответов.
    if (!info.streak) info.since = now
    info.streak = (info.streak || 0) + 1
    const held = info.since > 0 && now - info.since >= 20000
    if (info.streak >= 2 || held) info.state = 'auth'
  } else {
    // Не-auth кадр разрывает серию: следующий auth начинает отсчёт заново.
    info.streak = 0
    info.since = 0
  }
  // Общий журнал сеансов: пишем РАЗРЕШЁННОЕ состояние (с учётом антидребезга),
  // чтобы Telegram жил в одной картине с mm/max/ydx. Тексты и маркеры — ниже.
  if (typeof noteServiceSession === 'function') {
    noteServiceSession('tg', { state: info.state, lastOkAt: info.lastOkAt })
  }
  let announce = false
  if (info.state === 'auth' && !info.noticeSent) { info.noticeSent = true; announce = true }
  return { state: info.state, previous, changed: info.state !== previous, announce, info }
}

function tgSessionAuth() {
  return tgSessionInfo().state === 'auth'
}

function tgSessionDiagnosticText() {
  const info = tgSessionInfo()
  if (info.state === 'auth') {
    const at = info.lastOkAt
      ? new Date(info.lastOkAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
      : '—'
    return 'Telegram: сеанс завершён (последняя успешная проверка ' + at + ')'
  }
  if (info.state === 'ok') return 'Telegram: связь есть'
  return 'Telegram: состояние проверяется'
}

// Строки TG в «Избранном» при разлогине — устаревшие, а не «нет сообщений».
// Помечается КАЖДАЯ строка сервиса: строку без маркера помечаем сами («!» перед
// временем, иначе в конце строки), чтобы знак был виден сразу у всех чатов.
function applyTgStaleRows(root) {
  const doc = root || (typeof document !== 'undefined' ? document : null)
  if (!doc || typeof doc.querySelectorAll !== 'function') return
  const auth = tgSessionAuth()
  const pins = (state.cfg && state.cfg.pinned) || []
  for (const row of doc.querySelectorAll('.chat-row')) {
    const pinId = row.dataset ? row.dataset.pin : ''
    const pin = pins.find(item => item.id === pinId)
    // Чужие строки не трогаем вовсе: иначе проход MAX снимал бы «!» TG.
    if (!pin || pin.serviceId !== 'tg') continue
    const stale = auth
    let marker = typeof row.querySelector === 'function' ? row.querySelector('.row-stale') : null
    if (!marker && stale && typeof doc.createElement === 'function') {
      marker = doc.createElement('span')
      marker.className = 'row-stale hidden'
      marker.textContent = '?'
      marker.title = TG_SESSION_STALE_DEFAULT_TITLE
      const time = typeof row.querySelector === 'function' ? row.querySelector('.row-time') : null
      const parent = time ? (time.parentNode || time.parent) : null
      if (time && parent && typeof parent.insertBefore === 'function') parent.insertBefore(marker, time)
      else if (typeof row.appendChild === 'function') row.appendChild(marker)
    }
    if (marker) {
      // Вход есть — прежний вид: «?» и hidden (маркер не удаляем: он штатный).
      marker.title = stale ? TG_SESSION_STALE_TITLE : TG_SESSION_STALE_DEFAULT_TITLE
      marker.textContent = stale ? '!' : '?'
      if (marker.classList) marker.classList.toggle('hidden', !stale)
    }
    if (row.classList) row.classList.toggle('stale', stale)
    if (typeof applyServiceRowAge === 'function') applyServiceRowAge(row, stale, 'tg', doc)
  }
}

function applyTgSessionUi(root) {
  const doc = root || (typeof document !== 'undefined' ? document : null)
  if (!doc || typeof doc.querySelector !== 'function') return false
  const auth = tgSessionAuth()
  const tab = doc.querySelector('.tab[data-tab="svc:tg"]')
  const badge = tab && typeof tab.querySelector === 'function' ? tab.querySelector('.badge') : null
  if (badge) {
    if (auth) {
      badge.textContent = '!'
      badge.title = TG_SESSION_AUTH_LABEL
      badge.classList.add('on')
      badge.classList.add('auth-required')
      badge.classList.remove('mention')
      if (typeof tab.setAttribute === 'function') tab.setAttribute('aria-label', TG_SESSION_AUTH_LABEL)
      const mention = typeof tab.querySelector === 'function' ? tab.querySelector('.badge.badge-m') : null
      if (mention) { mention.textContent = ''; mention.classList.remove('on') }
    } else if (badge.classList.contains('auth-required')) {
      // Маркер снимаем и возвращаем последние известные счётчики вкладки.
      badge.classList.remove('auth-required')
      badge.title = ''
      if (typeof tab.removeAttribute === 'function') tab.removeAttribute('aria-label')
      const cached = (state.svcTabTotals || {}).tg
      if (typeof updateBadge2 === 'function') {
        updateBadge2('tg', (cached && cached.t) || 0, (cached && cached.m) || 0, !!(cached && cached.partial))
      } else {
        badge.textContent = ''
        badge.classList.remove('on')
      }
    }
  }
  // Полос-панелей в шапке больше нет: разлогин показывают «!» на вкладке и «!» в
  // строках избранного. Строки ниже убирают след прежних сборок, если панель
  // успела попасть в DOM до обновления.
  for (const selector of ['section[data-tab="svc:tg"]', 'section[data-tab="combined"]']) {
    const pane = doc.querySelector(selector)
    if (!pane || typeof pane.querySelector !== 'function') continue
    const bar = pane.querySelector('[data-tg-session-bar]')
    if (bar && typeof bar.remove === 'function') bar.remove()
  }
  const status = doc.querySelector('#tg-session-status')
  if (status) status.textContent = tgSessionDiagnosticText()
  // Блок «Состояние сеансов» в «Диагностике» обновляется тем же наблюдением:
  // журнал общий, поэтому рядом с текстом Telegram видны и остальные сервисы.
  if (typeof renderServiceSessionDiagnostics === 'function') renderServiceSessionDiagnostics(doc)
  applyTgStaleRows(doc)
  return true
}

// Одно системное уведомление на переход в разлогин (тост дублирует его).
function showTgSessionNotification() {
  try {
    if (typeof Notification !== 'function' || Notification.permission === 'denied') return
    const notice = new Notification(TG_SESSION_AUTH_LABEL, {
      body: TG_SESSION_AUTH_TEXT + ' Откройте вкладку Telegram и войдите по QR-коду.',
      silent: true
    })
    notice.onclick = () => { try { if (typeof activateTab === 'function') activateTab('svc:tg', 'user') } catch (e) {} }
  } catch (e) {}
}

// Единая точка применения наблюдения: состояние, индикация, уведомление при
// разлогине и тост при возврате связи.
function applyTgSession(observation, root) {
  const transition = noteTgSession(observation)
  try { applyTgSessionUi(root) } catch (e) {}
  if (transition.announce) {
    try { showTgSessionNotification() } catch (e) {}
    try { if (typeof toast === 'function') toast(TG_SESSION_AUTH_LABEL) } catch (e) {}
  } else if (transition.changed && transition.state === 'ok' && transition.previous === 'auth') {
    try { if (typeof toast === 'function') toast('Telegram снова на связи') } catch (e) {}
  }
  return transition
}
/* TG_SESSION_END */

/* ---------- избранное ---------- */

/* renderer-core/favorites.js: выбор и стабильные ключи вынесены; сигнатуры те же. */
function favoritesOf(svcId, optionalIds) { return ChatHubFavorites.favoritesOf(svcId, optionalIds) }

function pinKeyOf(svcId, url, title) { return ChatHubFavorites.pinKeyOf(svcId, url, title) }

async function pinCurrentChat(svc) {
  const wv = state.svcViews[svc.id]
  if (!wv) return
  let url = wv.getURL()
  // SPA-мессенджеры (Телемост) меняют URL ПОСЛЕ открытия чата, а getURL
  // может отдать прежний адрес (корень списка): берём свежий location.href
  // прямо со страницы — он всегда актуален.
  try { url = (await wv.executeJavaScript('location.href')) || url } catch (e) {}
  if (!url || url === 'about:blank') { toast('Чат ещё не открыт'); return }
  // Закрепляем только документ ЭТОГО сервиса: страница входа, чужой origin
  // или подменённый адрес не должны попадать в избранное.
  if (typeof isUrlOnServiceOrigin === 'function' && !isUrlOnServiceOrigin(svc, url)) { toast('Откройте страницу сервиса'); return }
  // webk иногда живёт на URL без хеша (открыт список чатов) — закреплять нечего
  if (svc.id === 'tg' && !/#.+/.test(url)) { toast('Сначала откройте чат в Telegram'); return }
  // защита от закрепления «списка чатов» (корня мессенджера): пин без
  // конкретного чата — мусор с ничего не значащим именем («Чат» у MAX).
  // Корень распознаём по отсутствию маркера чата в URL сервиса.
  const CHAT_URL_RE = {
    mm: /\/(channels|messages|pl)\//,
    tg: /#/,
    max: /\/-?\d+/,
    ydx: /\/(chats|user)\//
  }
  const chatRe = CHAT_URL_RE[svc.id]
  if (chatRe && !chatRe.test(url)) {
    // URL мог ещё не догнать SPA-переход (чат открывается, адрес появится
    // через мгновение) — даём полторы секунды и перечитываем
    await new Promise(r => setTimeout(r, 1500))
    try { url = (await wv.executeJavaScript('location.href')) || url } catch (e) {}
    if (chatRe && !chatRe.test(url)) { toast('Сначала откройте конкретный чат, а не список'); return }
  }
  // Mattermost /pl/<postId> — это permalink на сообщение, а не маршрут
  // канала: pinMatches/mmLastPosts его не понимают, и пин навсегда остаётся
  // без времени/счётчиков. Не принимаем такую ссылку в избранное.
  if (svc.id === 'mm') {
    let parts = []
    try { parts = new URL(url).pathname.split('/').filter(Boolean) } catch (e) {}
    if (parts.length >= 3 && parts[parts.length - 2] === 'pl') {
      toast('Это ссылка на сообщение. Откройте канал и закрепите его.')
      return
    }
  }
  const title = (await getChatNameFor(svc.id, wv, url)) || 'Чат'
  // Никаких служебных заглушек в названии пина: «Чат», «Диалог», «Telemost» —
  // это не имя человека/канала, и по нему ломается и вид строки, и ключ пина.
  const genericTitle = /^(чат|chat|диалог|conversation|яндекс телемост|telemost|mattermost|telegram web|веб-версия max)$/i.test(String(title).trim())
  let finalTitle = title
  if (genericTitle) {
    try { const alt = await getChatName(svc.id, wv); if (alt && !/^(чат|chat|диалог|conversation|яндекс телемост|telemost|mattermost|telegram web|веб-версия max)$/i.test(String(alt).trim())) finalTitle = alt } catch (e) {}
  }
  const key = pinKeyOf(svc.id, url, finalTitle)
  // Дубль определяем по смысловому совпадению чата (pinMatches), а не только
  // по строковому ключу: у одного канала могут быть разные формы URL.
  const duplicate = state.cfg.pinned.some(p => typeof pinMatches === 'function' && pinMatches(p, svc, url, finalTitle)) ||
    state.cfg.pinned.some(p => (p.key || (p.serviceId + '|' + p.url)) === key)
  if (duplicate) { toast('Этот чат уже в избранном'); return }
  const pin = {
    id: 'p' + Date.now() + Math.random().toString(36).slice(2, 6),
    serviceId: svc.id,
    title: finalTitle,
    url,
    key
  }
  state.cfg.pinned.push(pin)
  // Mattermost has an authoritative last_post_at API. Fetch it immediately for
  // a newly pinned chat so its real activity position is known before the
  // first background poll; never use Date.now() as a fake message timestamp.
  if (svc.id === 'mm') {
    try { await mmLastPosts(pin.id) } catch (e) {}
  }
  sortFavoritesByActivity()
  state.cfg.selectedPinId = pin.id
  await saveConfig(state.cfg)
  renderChatList()
  refreshUnreadPresentation()
  updateSvcBar(svc.id)
  toast('В избранном: ' + finalTitle)
}

async function getChatName(svcId, wv) {
  const sels = NAME_SELECTORS[svcId] || []
  for (const sel of sels) {
    try {
      const t = await wv.executeJavaScript(
        '(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); return el ? el.textContent.trim() : "" })()'
      )
      if (t) return t.slice(0, 80)
    } catch {}
  }
  try {
    const t = await wv.executeJavaScript('document.title')
    if (t && !/непрочитан|unread/i.test(t)) return t.replace(/^\(\d+\)\s*/, '').split(' - ')[0].trim().slice(0, 80)
  } catch {}
  return null
}

// Имя чата надёжным способом — из СТРОКИ СПИСОКА (статичные данные), а не из шапки:
// шапка отстаёт при переключении (TG) и при старте показывает последний открытый
// канал из localStorage (MM — при одновременной загрузке нескольких вьюх все шапки
// показывали один канал, и имена чатов портились).
async function getChatNameFor(svcId, wv, pinUrl) {
  let expr = null
  if (svcId === 'tg' && pinUrl) {
    const pid = (String(pinUrl).match(/#([-\w@]+)/) || [])[1]
    if (pid) {
      // имя из СТРОКИ СПИСКА: у каналов/юзеров строка ищется по href (#@username),
      // у числовых id — по data-peer-id; виртуализация может прятать строку,
      // тогда шапка открытого чата (сверив хеш вьюхи с URL пина) и, наконец,
      // само имя из username («@Combat_Library» → «Combat Library»)
      expr = `(() => {
        const pid = ${JSON.stringify(pid)}
        let row = document.querySelector('a.row-clickable[href="#' + pid + '"]')
        if (!row) {
          const av = document.querySelector('[data-peer-id="' + pid + '"]')
          row = av ? (av.closest('.row-clickable') || av) : null
        }
        const t = row ? row.querySelector('.peer-title') : null
        if (t && t.textContent.trim()) return t.textContent.trim()
        if (String(location.hash || '') === '#' + pid) {
          // шапка ОТКРЫТОГО чата — только точные селекторы топбара webk
          // (.top .user-title .peer-title). Голый '.peer-title' НЕЛЬЗЯ:
          // он матчит ПЕРВУЮ строку списка чатов (закреплённый канал),
          // Historical comment redacted: possible personal data.
          const h = document.querySelector('.top .user-title .peer-title, .top .peer-title, .topbar .peer-title, .chat-info .peer-title')
          if (h && h.textContent.trim()) return h.textContent.trim()
        }
        if (pid.startsWith('@')) return decodeURIComponent(pid.slice(1)).replace(/[_\\.]+/g, ' ')
        return ''
      })()`
    }
  }
  if (svcId === 'mm' && pinUrl) {
    const m = String(pinUrl).match(/\/(channels|messages)\/([^/?#]+)/)
    if (m) {
      expr = '(() => { const a = document.querySelector(' +
        JSON.stringify('a[href$="/' + m[1] + '/' + m[2] + '"]') +
        '); const s = a ? (a.querySelector(".SidebarChannelLinkLabel") || a.querySelector(".SidebarChannelLinkLabel_wrapper")) : null; return s ? s.textContent.trim() : "" })()'
    }
  }
  if (svcId === 'ydx' && pinUrl) {
    // Телемост: имя открытого чата — в шапке области чата (.yamb-chat-bar).
    // Надёжный DOM-селектор (не document.title — тот всегда «Яндекс Телемост»)
    expr = '(() => { const bar = document.querySelector(".yamb-chat-bar .ui-entity-block-horizontal-layout__content"); const cell = bar ? bar.querySelector(".ui-cell_flex") : null; return cell ? cell.textContent.trim() : "" })()'
  }
  if (expr) {
    // имя — ТОЛЬКО из строки списка/шапки ЭТОГО чата: сперва своя вьюха, затем
    // вкладка мессенджера (вьюха может висеть на экране «Присоединиться к команде»,
    // где сайдбара нет). Фолбэка на document.title НЕТ — именно он портил
    // имена чатов («Astra Team Chat» — общее название команды Mattermost).
    // Для Телемоста вкладку сервиса не пробуем: в её шапке ДРУГОЙ чат.
    const views = svcId === 'ydx' ? [wv] : [wv, state.svcViews[svcId]].filter((v, i, a) => v && a.indexOf(v) === i)
    for (const v of views) {
      try {
        const t = await v.executeJavaScript(expr)
        if (t) return t.slice(0, 80)
      } catch (e) {}
    }
    return null
  }
  return getChatName(svcId, wv)
}

/* ---------- сборная вкладка ---------- */

// Клавиатурный фокус в списке избранного: перерисовка (в том числе после
// пересортировки по активности) не должна выбрасывать пользователя из строки.
// Запоминаем строку и её кнопку, а после перестройки возвращаем фокус на новый
// элемент — иначе Tab начинался бы заново с начала окна.
function favFocusSnapshot() {
  const active = typeof document !== 'undefined' ? document.activeElement : null
  if (!active || typeof active.closest !== 'function') return null
  const row = active.closest('.chat-row')
  if (!row) return null
  const pinId = row.dataset ? row.dataset.pin : ''
  if (!pinId) return null
  const isMore = !!(active.classList && active.classList.contains('row-more'))
  return { pinId, isMore }
}

function restoreFavFocus(saved) {
  if (!saved) return
  const list = document.getElementById('chat-list')
  if (!list) return
  const row = [...list.querySelectorAll('.chat-row')]
    .find(item => item.dataset && item.dataset.pin === saved.pinId)
  if (!row) return
  const target = saved.isMore ? row.querySelector('.row-more') : row.querySelector('.chat-row-main')
  if (!target || typeof target.focus !== 'function') return
  try { target.focus({ preventScroll: true }) } catch (error) { try { target.focus() } catch (error2) {} }
}

/* ---------- P2-08: инкрементальное обновление списка ----------
   Опрос нескольких сервисов завершается почти одновременно, и каждое
   завершение просило полный пересчёт «строки — порядок — значок». Теперь
   запросы складываются в один кадр (scheduleUnreadPresentation), строки и
   повторяющиеся подписи ищутся по индексу, а смена порядка переставляет
   существующие DOM-узлы вместо пересоздания списка. Счётчики listPerfStats
   читают тесты и живой замер (window.__chatHubListPerf). */

function listPerfStats() {
  if (!state.listPerf) {
    state.listPerf = {
      requests: 0, paints: 0, builds: 0, reorders: 0, moves: 0,
      signatures: 0, signatureCacheHits: 0, guestScriptBuilds: 0, guestScriptReuses: 0
    }
  }
  return state.listPerf
}

function listPerfReset() {
  state.listPerf = null
  return listPerfStats()
}

// Запрос «обновить представление непрочитанного». В пределах кадра выполняется
// один раз, сколько бы сервисов ни завершили опрос: rAF в окне, микрозадача на
// стенде без rAF — тогда к следующему await состояние уже свежее, как при
// прежнем синхронном вызове.
function scheduleUnreadPresentation() {
  const stats = typeof listPerfStats === 'function' ? listPerfStats() : null
  if (stats) stats.requests += 1
  if (state.unreadPresentationPending) return false
  state.unreadPresentationPending = true
  let done = false
  const flush = () => {
    if (done) return
    done = true
    state.unreadPresentationPending = false
    if (typeof refreshUnreadPresentation === 'function') refreshUnreadPresentation()
  }
  let scheduled = false
  try {
    if (typeof requestAnimationFrame === 'function') { requestAnimationFrame(flush); scheduled = true }
  } catch (e) {}
  // Страховка для скрытого окна: кадры не рисуются, а значок панели задач и
  // счётчики обязаны обновляться и в фоне. Кто первый — тот и пересчитывает.
  if (typeof setTimeout === 'function') { setTimeout(flush, 100); scheduled = true }
  if (!scheduled) Promise.resolve().then(flush)
  return true
}

// Индекс строк избранного по pin.id: один проход по списку вместо поиска
// каждой строки в документе (на пересчёт было O(n²) запросов).
function chatRowIndex() {
  const rows = new Map()
  const api = typeof document === 'undefined' ? null : document
  let list = null
  try {
    if (api && typeof api.getElementById === 'function') list = api.getElementById('chat-list')
  } catch (e) { list = null }
  if (list && list.children) {
    for (const row of list.children) {
      if (row && row.classList && row.classList.contains('chat-row') && row.dataset && row.dataset.pin) rows.set(row.dataset.pin, row)
    }
    return { rows, list }
  }
  try {
    if (api && typeof api.querySelectorAll === 'function') {
      for (const row of api.querySelectorAll('.chat-row')) {
        if (row && row.dataset && row.dataset.pin) rows.set(row.dataset.pin, row)
      }
    }
  } catch (e) {}
  return { rows, list: null }
}

// Повторяющиеся подписи (одинаковые названия в одном сервисе) и имена сервисов
// считаются один раз на поколение избранного, а не фильтром всего массива на
// каждую строку списка.
function favoritesLabelIndex() {
  const pinned = (state.cfg && Array.isArray(state.cfg.pinned)) ? state.cfg.pinned : []
  const key = pinned.map(p => String(p.id) + '\u0000' + String(p.serviceId) + '\u0000' + String(p.title || '')).join('\u0001')
  const cached = state.labelIndex
  if (cached && cached.key === key) return cached
  const counts = new Map()
  for (const p of pinned) {
    const k = String(p.serviceId) + '|' + String(p.title || '').trim().toLowerCase()
    counts.set(k, (counts.get(k) || 0) + 1)
  }
  const names = new Map()
  for (const svc of ((state.cfg && state.cfg.services) || [])) if (svc && svc.id) names.set(svc.id, svc.name)
  const index = {
    key,
    duplicates: (serviceId, title) => counts.get(String(serviceId) + '|' + String(title || '').trim().toLowerCase()) || 0,
    serviceName: svcId => names.get(svcId)
  }
  state.labelIndex = index
  return index
}

// Перестановка существующих строк под порядок state.cfg.pinned. false — набора
// строк не хватает (строка появилась/исчезла), вызывающему нужна пересборка.
// Фокус и прокрутка пользователя при перестановке сохраняются (P2-15).
function reorderChatRows() {
  const stats = typeof listPerfStats === 'function' ? listPerfStats() : null
  const api = typeof document === 'undefined' ? null : document
  let list = null
  try {
    if (api && typeof api.getElementById === 'function') list = api.getElementById('chat-list')
  } catch (e) { list = null }
  if (!list || !list.children) return false
  const pinned = (state.cfg && Array.isArray(state.cfg.pinned)) ? state.cfg.pinned : []
  const index = typeof chatRowIndex === 'function' ? chatRowIndex() : null
  if (!index) return false
  const wanted = []
  for (const p of pinned) {
    const row = index.rows.get(p.id)
    if (!row) return false
    wanted.push(row)
  }
  const live = []
  for (const row of list.children) {
    if (row && row.classList && row.classList.contains('chat-row')) live.push(row)
  }
  if (live.length !== wanted.length) return false
  let inOrder = true
  for (let i = 0; i < live.length; i++) if (live[i] !== wanted[i]) { inOrder = false; break }
  if (inOrder) return true
  const savedFocus = typeof favFocusSnapshot === 'function' ? favFocusSnapshot() : null
  const savedScrollTop = Number(list.scrollTop) || 0
  let reference = list.firstChild
  let moved = 0
  for (const row of wanted) {
    while (reference && !(reference.classList && reference.classList.contains('chat-row'))) reference = reference.nextSibling
    if (reference === row) { reference = row.nextSibling; continue }
    list.insertBefore(row, reference || null)
    moved += 1
  }
  if (stats) { stats.reorders += 1; stats.moves += moved }
  if (Number.isFinite(list.scrollHeight) && Number.isFinite(list.clientHeight)) {
    list.scrollTop = Math.min(savedScrollTop, Math.max(0, list.scrollHeight - list.clientHeight))
  }
  if (typeof restoreFavFocus === 'function') restoreFavFocus(savedFocus)
  return true
}

function renderChatList() {
  const list = document.getElementById('chat-list')
  if (!list) return
  const stats = typeof listPerfStats === 'function' ? listPerfStats() : null
  if (stats) stats.builds += 1
  // Поколение подписи unread-задачи двигается здесь: пересборка списка идёт
  // после реальных изменений избранного/сервисов, а не на каждый опрос.
  if (typeof noteUnreadSignatureFields === 'function') noteUnreadSignatureFields()
  const savedScrollTop = list.scrollTop
  // Частичные стенды (и старые сборки) могут не знать про фокус-помощники.
  const savedFocus = typeof favFocusSnapshot === 'function' ? favFocusSnapshot() : null
  list.innerHTML = ''
  const favs = state.cfg.pinned
  const has = favs.length > 0
  const empty = document.getElementById('combined-empty')
  const layout = document.getElementById('combined-layout')
  if (empty) empty.classList.toggle('hidden', has)
  if (layout) layout.classList.remove('hidden')
  const cnt = document.getElementById('fav-count')
  if (cnt) cnt.textContent = has ? String(favs.length) : ''

  // Повторяющиеся названия и имена сервисов — один индекс на всю пересборку.
  const labels = typeof favoritesLabelIndex === 'function' ? favoritesLabelIndex() : null
  for (const p of favs) list.appendChild(makeChatRow(p, labels))
  applyFavFilter() // фильтр поиска живёт и после перерисовки списка
  // Фоновые обновления времени/аватаров не должны выкидывать пользователя
  // наверх длинного списка избранного во время ручной прокрутки.
  list.scrollTop = Math.min(savedScrollTop, Math.max(0, list.scrollHeight - list.clientHeight))

  // Старт — ТОЛЬКО список избранного: никаких автоматически открытых чатов.
  // Вьюха конкретного чата создаётся исключительно по клику пользователя
  // (selectChat), иначе при запуске открывались произвольные чаты.
  // вьюхи чатов, которых больше нет в избранном, — убираем
  const alive = new Set(favs.map(p => p.id))
  for (const [pid, v] of Object.entries(state.pinViews)) {
    if (!alive.has(pid)) { destroyPinView(pid, v) }
  }
  syncChatSelection()
  trimPinViews(state.activePinId)
  // Автовыбора чата при старте/перерисовке больше нет: Astra Linux или любой
  // другой чат не открывается сам. Пользователь сам выбирает чат кликом.
  // Индикация разлогина MAX и TG живёт поверх перерисовки списка.
  if (typeof applyMaxSessionUi === 'function') applyMaxSessionUi()
  if (typeof applyTgSessionUi === 'function') applyTgSessionUi()
  if (typeof restoreFavFocus === 'function') restoreFavFocus(savedFocus)
}

// Refresh selection chrome without navigating, loading or marking a chat read.
function syncChatSelection() {
  const p = state.cfg.pinned.find(x => x.id === state.activePinId)
  const active = !!(p && state.cfg.services.some(s => s.id === p.serviceId) && state.pinViews[p.id])
  if (!active) state.activePinId = ''
  for (const [pid, view] of Object.entries(state.pinViews)) view.classList.toggle('active', active && pid === state.activePinId)
  document.querySelectorAll('.chat-row').forEach(row => row.classList.toggle('selected', active && row.dataset.pin === state.activePinId))
  const placeholder = document.getElementById('chat-placeholder')
  if (placeholder) placeholder.classList.toggle('hidden', active)
  const head = document.getElementById('view-head')
  if (head) {
    head.classList.toggle('hidden', !active)
    if (!active) head.innerHTML = ''
  }
}

/* ---------- поиск по избранному (пункт 11 бэклога) ---------- */
// Фильтр строк списка избранного по названию чата по мере ввода.
// Пустой запрос — все чаты. По тексту сообщений НЕ ищет — только названия.
function initFavSearch() {
  const input = document.getElementById('fav-search')
  const clear = document.getElementById('fav-search-clear')
  if (!input || clear === null) return
  input.addEventListener('input', () => { state.favQuery = input.value; applyFavFilter() })
  clear.addEventListener('click', () => {
    input.value = ''
    state.favQuery = ''
    applyFavFilter()
    input.focus()
  })
}

function applyFavFilter() {
  const list = document.getElementById('chat-list')
  const nores = document.getElementById('chat-list-nores')
  const clear = document.getElementById('fav-search-clear')
  if (!list) return
  const q = String(state.favQuery || '').trim().toLowerCase()
  if (clear) clear.classList.toggle('hidden', !q)
  let shown = 0
  for (const row of list.children) {
    if (!row.classList || !row.classList.contains('chat-row')) continue
    const title = (row.querySelector('.chat-row-title') || {}).textContent || ''
    const svc = (row.querySelector('.chat-row-svc') || {}).textContent || ''
    const search = row.dataset.search || (title + ' ' + svc).toLowerCase()
    const hit = !q || search.includes(q)
    row.classList.toggle('filtered-out', !hit)
    if (hit) shown++
  }
  if (nores) nores.classList.toggle('hidden', shown > 0 || !q)
}

function makeChatRow(p, labels) {
  const svc = state.cfg.services.find(s => s.id === p.serviceId)
  const svcName = svc ? svc.name : '?'
  const row = document.createElement('div')
  row.className = 'chat-row'
  // Rebuilding a row must preserve the explicit session selection, not a saved preference.
  row.classList.toggle('selected', p.id === state.activePinId)
  row.dataset.pin = p.id
  row.innerHTML = `
    <button type="button" class="chat-row-main">
      ${svc && state.svcIcons[svc.id] ? '<img class="svc-badge svc-icon" alt="">' : '<span class="svc-badge"></span>'}
      <span class="row-avatar" aria-hidden="true"></span>
      <div class="chat-row-text">
        <div class="row-line1">
          <div class="chat-row-title"></div>
          <span class="chat-row-comment"></span>
          <span class="row-badge hidden"></span>
          <span class="row-mentions hidden" data-mentions=""></span>
          <span class="row-time"></span>
          <span class="row-stale hidden" title="данные с последнего успешного опроса">?</span>
        </div>
        <div class="row-line2">
          <div class="chat-row-src"></div>
        </div>
        <div class="chat-row-preview"></div>
      </div>
    </button>
    <button type="button" class="icon-btn row-more" title="Действия" aria-label="Действия с чатом">⋮</button>
    <div class="row-menu hidden">
      <button data-act="pin">📌 <span>Закрепить</span></button>
      <button data-act="annotation">💬 <span>Добавить комментарий</span></button>
      <button data-act="comment2">🧩 <span>Добавить комментарий 2</span></button>
      <button data-act="del">✕ Убрать из избранного</button>
    </div>`
  const cachedUnread = (state.unreadTotals || {})[p.id]
  setRowBadge(row, { count: cachedUnread?.c || 0, mentions: cachedUnread?.m || 0,
    unread: !!(state.unreadDots || {})[p.id] })
  const badge = row.querySelector('.svc-badge')
  badge.dataset.svc = svc ? svc.id : ''
  if (svc && state.svcIcons[svc.id]) badge.src = state.svcIcons[svc.id]
  else {
    badge.textContent = Array.from(svcName.trim())[0] || '?'
    badge.style.background = badgeColor(svcName)
  }
  // аватарка чата (после иконки мессенджера): картинка из кэша экстрактора
  // или монограмма-заглушка цветом по названию — пока не поймали
  setRowAvatar(row)
  row.classList.toggle('priority', !!p.priority)
  badge.title = svcName
  const ttl = row.querySelector('.chat-row-title')
  // п.19: одинаковые названия в одном сервисе различаем автоматически —
  // суффикс из ссылки (@username или id), чтобы два «Агасиева» были видны
  // как разные чаты без ручного переименования
  const pinDraft = (state.pinDrafts || {})[p.id] || null
  const draftHas = key => !!pinDraft && Object.prototype.hasOwnProperty.call(pinDraft, key)
  let dispTitle = draftHas('title') ? pinDraft.title : p.title
  try {
    const lc = s => String(s || '').trim().toLowerCase()
    const baseTitle = draftHas('title') ? pinDraft.title : p.title
    // Индекс подписей передаёт renderChatList: иначе на каждую строку
    // приходилось бы фильтровать весь массив избранного.
    const labelIndex = labels || (typeof favoritesLabelIndex === 'function' ? favoritesLabelIndex() : null)
    const same = labelIndex
      ? labelIndex.duplicates(p.serviceId, baseTitle)
      : state.cfg.pinned.filter(q => q.serviceId === p.serviceId && lc(q.title) === lc(baseTitle)).length
    if (same > 1) {
      const um = String(p.url || '').match(/#@([A-Za-z0-9_]{3,})/)
      const ip = um ? null : String(p.url || '').match(/#(-?\d+)/)
      if (um) dispTitle = baseTitle + ' (@' + um[1] + ')'
      else if (ip) dispTitle = baseTitle + ' (id ' + ip[1] + ')'
    }
  } catch {}
  const annotationSource = draftHas('annotation') ? pinDraft.annotation : p.annotation
  const annotation = typeof annotationSource === 'string'
    ? annotationSource.trim().replace(/\s+/g, ' ').replace(/^\((.*)\)$/, '$1').trim().slice(0, 80)
    : ''
  const editAnnotation = async opener => {
    const pending = state.annotationSavePending || (state.annotationSavePending = {})
    if (pending[p.id]) {
      toast('Комментарий ещё сохраняется')
      return
    }
    pending[p.id] = true
    const resolveOpener = () => {
      const row = [...document.querySelectorAll('.chat-row')].find(item => item.dataset.pin === p.id)
      return row?.querySelector('.row-more') || opener
    }
    const restoreOpener = () => {
      const target = resolveOpener()
      if (target?.isConnected) {
        try { target.focus?.() } catch (e) {}
      }
    }
    let entered
    try {
      entered = await showAnnotationDialog(annotation, resolveOpener)
    } catch (error) {
      delete pending[p.id]
      toast('Не удалось открыть комментарий')
      return
    }
    if (entered === null) {
      delete pending[p.id]
      return
    }
    const next = String(entered).trim().replace(/\s+/g, ' ').replace(/^\((.*)\)$/, '$1').trim().slice(0, 80)
    const pinId = p.id
    try {
      await queueConfigSave(async () => {
        const live = state.cfg.pinned.find(item => item.id === pinId)
        if (!live) throw new Error('Favourite no longer exists')
        // Кандидат собирается в очереди и не мутирует подтверждённый cfg до
        // успеха: иначе параллельная полная запись (тема, порядок, любой
        // saveConfig) успела бы снять снимок с несохранённого комментария и
        // после отказа восстановила бы его на диске.
        const candidate = cloneConfigForSave(state.cfg)
        const target = candidate.pinned.find(item => item.id === pinId)
        if (!target) throw new Error('Favourite no longer exists')
        if (next) target.annotation = next
        else delete target.annotation
        const rawSave = window.hub.saveConfig
        await rawSave(candidate)
        state.confirmedCfg = cloneConfigForSave(candidate)
        if (next) live.annotation = next
        else delete live.annotation
      })
    } catch (error) {
      delete pending[pinId]
      try {
        renderChatList()
        restoreOpener()
      } catch {}
      toast('Не удалось сохранить комментарий')
      return
    }
    delete pending[pinId]
    try {
      renderChatList()
      restoreOpener()
    } catch (error) {
      toast('Комментарий сохранён, но список не обновился')
      return
    }
    toast(next ? 'Комментарий сохранён' : 'Комментарий убран')
  }
  const editMcpProject = async opener => {
    const pending = state.annotationSavePending || (state.annotationSavePending = {})
    const key = 'mcpProject:' + p.id
    if (pending[key]) { toast('Комментарий 2 ещё сохраняется'); return }
    pending[key] = true
    const resolveOpener = () => {
      const row = [...document.querySelectorAll('.chat-row')].find(item => item.dataset.pin === p.id)
      return row?.querySelector('.row-more') || opener
    }
    const restoreOpener = () => {
      const target = resolveOpener()
      if (target?.isConnected) { try { target.focus?.() } catch (e) {} }
    }
    let entered
    try {
      entered = await showAnnotationDialog(typeof p.mcpProject === 'string' ? p.mcpProject : '', resolveOpener, {
        title: 'Комментарий 2 (проект для MCP)',
        hint: 'Не показывается в строке чата и не участвует в поиске. Используется для выгрузки проектов в MD.',
        label: 'Проект',
        placeholder: 'Например: 14544'
      })
    } catch (error) {
      delete pending[key]
      toast('Не удалось открыть комментарий 2')
      return
    }
    if (entered === null) { delete pending[key]; return }
    const next = String(entered).trim().replace(/\s+/g, ' ').slice(0, 80)
    const pinId = p.id
    try {
      await queueConfigSave(async () => {
        const live = state.cfg.pinned.find(item => item.id === pinId)
        if (!live) throw new Error('Favourite no longer exists')
        // Тот же принцип, что и у комментария: не мутируем подтверждённый cfg
        // до успешной записи.
        const candidate = cloneConfigForSave(state.cfg)
        const target = candidate.pinned.find(item => item.id === pinId)
        if (!target) throw new Error('Favourite no longer exists')
        if (next) target.mcpProject = next
        else delete target.mcpProject
        await window.hub.saveConfig(candidate)
        state.confirmedCfg = cloneConfigForSave(candidate)
        if (next) live.mcpProject = next
        else delete live.mcpProject
      })
    } catch (error) {
      delete pending[key]
      try { renderChatList(); restoreOpener() } catch {}
      toast('Не удалось сохранить комментарий 2')
      return
    }
    delete pending[key]
    try { renderChatList(); restoreOpener() } catch (error) { toast('Комментарий 2 сохранён, но список не обновился'); return }
    toast(next ? 'Комментарий 2 сохранён' : 'Комментарий 2 убран')
  }
  const showComment = annotation && state.cfg.favCommentVisible !== false
  ttl.textContent = dispTitle
  ttl.title = p.url
  // Основная область строки — нативная кнопка: Tab доводит до неё фокус,
  // Enter и Space открывают чат без мыши, подпись для скринридера короткая.
  const mainButton = row.querySelector('.chat-row-main')
  if (mainButton) {
    mainButton.setAttribute('aria-label', 'Открыть чат: ' + dispTitle)
    mainButton.onclick = () => selectChat(p.id)
  }
  const commentEl = row.querySelector('.chat-row-comment')
  commentEl.textContent = showComment ? '(' + annotation + ')' : ''
  commentEl.title = annotation
  row.dataset.search = (dispTitle + ' ' + annotation + ' ' + svcName).toLowerCase()
  row.querySelector('.chat-row-src').textContent = svcName
  setRowPreview(row.querySelector('.chat-row-preview'), state.lastMsgPreview[p.id] || '')
  const timeEl = row.querySelector('.row-time')
  timeEl.textContent = state.lastMsgAt[p.id] ? fmtRowTime(state.lastMsgAt[p.id], state.lastMsgDayOnly?.[p.id] === true) : ''
  timeEl.title = state.lastMsgAt[p.id] ? new Date(state.lastMsgAt[p.id]).toLocaleString('ru-RU') : ''
  // Клик по отступу строки тоже открывает чат; сама кнопка основной области
  // обрабатывает свой клик сама, второй вызов не нужен.
  row.onclick = (e) => {
    const target = e && e.target
    if (!target || typeof target.closest !== 'function') return
    if (target.closest('.chat-row-main') || target.closest('.icon-btn') || target.closest('.row-menu')) return
    selectChat(p.id)
  }
  // меню действий ⋮ (как контекстное меню в MAX): закрепить/открепить, удалить
  const more = row.querySelector('.row-more')
  const menu = row.querySelector('.row-menu')
  more.onclick = (e) => {
    e.stopPropagation()
    const wasOpen = menu.classList.contains('open')
    closeAllRowMenus()
    if (!wasOpen) {
      menu.querySelector('[data-act="pin"] span').textContent = p.priority ? 'Открепить' : 'Закрепить'
      menu.querySelector('[data-act="annotation"] span').textContent = annotation ? 'Изменить комментарий' : 'Добавить комментарий'
      menu.querySelector('[data-act="comment2"] span').textContent = (typeof p.mcpProject === 'string' && p.mcpProject.trim()) ? 'Изменить комментарий 2' : 'Добавить комментарий 2'
      menu.classList.remove('hidden')
      menu.classList.add('open')
      // меню раскрывается ВПРАВО, в сторону чата (поверх области чата)
      const br = more.getBoundingClientRect()
      menu.style.left = Math.round(br.right + 6) + 'px'
      menu.style.top = Math.round(br.top - 6) + 'px'
      const mr = menu.getBoundingClientRect()
      if (mr.bottom > window.innerHeight - 8) menu.style.top = Math.round(window.innerHeight - mr.height - 8) + 'px'
      if (mr.right > window.innerWidth - 8) menu.style.left = Math.round(Math.max(8, window.innerWidth - mr.width - 8)) + 'px'
    }
  }
  menu.addEventListener('click', (e) => e.stopPropagation())
  menu.querySelector('[data-act="pin"]').onclick = () => { closeAllRowMenus(); togglePin(p.id) }
  menu.querySelector('[data-act="annotation"]').onclick = async () => { const opener = more; closeAllRowMenus(); await editAnnotation(opener) }
  menu.querySelector('[data-act="comment2"]').onclick = async () => { const opener = more; closeAllRowMenus(); await editMcpProject(opener) }
  menu.querySelector('[data-act="del"]').onclick = () => { closeAllRowMenus(); removePin(p.id) }
  return row
}

// закрыть все открытые меню строк (клик мимо / открытие другого)
// Превью строки: «Автор: текст» — автор жирным (до первого двоеточия)
function setRowPreview(el, text) {
  if (!el) return
  let t = String(text || '')
  // Render the supplied evidence; a chat title is not a sender identity.
  const pinId = el.closest?.('.chat-row')?.dataset?.pin
  const proof = typeof state !== 'undefined' && state.msgAuth?.[pinId]
  const structured = proof?.source === 'webk-top-message-cache' && proof.preview === t
  const authorKey = structured ? 'explicit:' + proof.author : 'legacy'
  if (el.dataset.txt === t && el.dataset.authorKey === authorKey) return
  el.dataset.txt = t
  el.dataset.authorKey = authorKey
  if (structured) {
    // Explicit sender boundaries, not punctuation/length heuristics in a body.
    if (proof.author) el.innerHTML = '<b>' + escapeHtml(proof.author + ':') + '</b> ' + escapeHtml(proof.text)
    else el.textContent = t
    return
  }
  // автор до первого двоеточия — жирным; пробел после двоеточия НЕ обязателен (ydx даёт «Имя:Текст»)
  let i = t.indexOf(': ')
  let rest = ''
  if (i > 0 && i < 40) rest = t.slice(i + 2)
  else {
    const j = t.indexOf(':')
    if (j > 0 && /^(https?|ftp|mailto)$/i.test(t.slice(0, j))) return void (el.textContent = t)
    if (j > 0 && j < 40) { i = j; rest = t.slice(j + 1).trimStart() }
  }
  if (i > 0 && i < 40) {
    el.innerHTML = '<b>' + escapeHtml(t.slice(0, i + 1)) + '</b> ' + escapeHtml(rest)
  } else {
    el.textContent = t
  }
}

// Локальная самопроверка (кнопка в настройках): отчёт можно скопировать и отправить
function localSelfcheck() {
  const out = []
  const pass = (name, ok, detail) => out.push((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '   ' + JSON.stringify(detail) : ''))
  const cfg = state.cfg || {}
  pass('конфиг: миграция CSS v5+', Number(cfg.cssDefaultsVersion) >= 5, cfg.cssDefaultsVersion)
  pass('конфиг: сдвиги TG/MAX удалены', !String((cfg.columnCss || {}).tg || '').includes('-202') && !String((cfg.columnCss || {}).max || '').includes('-77'))
  pass('юнит: parseChatTime', parseChatTime('10:24').at > 0 && parseChatTime('вчера').at > 0)
  let cssFav = false, cssTi = false, cssHb = false
  for (const ss of document.styleSheets) { try { for (const r of ss.cssRules) { const sx = r.selectorText || ''; if (sx.includes('fav-badge-always')) cssFav = true; if (sx.includes('tab-icons')) cssTi = true; if (sx.includes('hide-badges')) cssHb = true } } catch (e) {} }
  pass('CSS: ★-бейдж/иконки вкладок/скрытие счётчиков', cssFav && cssTi && cssHb)
  activateTab('settings')
  const light = document.querySelector('input[name="theme"][value="light"]')
  pass('настройки: «Светлая (мм не поддерживается)»', !!light && !!light.parentElement && light.parentElement.textContent.includes('мм не поддерживается'))
  pass('настройки: галочки ★/иконки/фон pin', !!document.getElementById('fav-badge-always') && !!document.getElementById('tab-icons') && !!document.getElementById('pin-bg-active'))
  const rows = [...document.querySelectorAll('.chat-list .chat-row')]
  pass('строки: есть', rows.length > 0, rows.length)
  let bad = 0
  const exact = []
  for (const row of rows) {
    const src = (row.querySelector('.chat-row-src') || {}).textContent || ''
    const pv = row.querySelector('.chat-row-preview')
    const pt = pv ? String(pv.textContent || '').trim() : ''
    const t = ((row.querySelector('.row-time') || {}).textContent || '').trim()
    const tmOk = t === 'вчера' || t.split(':').length === 2 || t.split('.').length >= 2
    const av = row.querySelector('.row-avatar')
    const avOk = !!av && Math.round((av.getBoundingClientRect() || { width: 0 }).width || 0) >= 40
    const title = (row.querySelector('.chat-row-title') || {}).textContent || ''
    const authOk = !(src === 'Mattermost' || src === 'Telegram') || pt.indexOf(':') > 0
    if (!(title && src && tmOk && avOk && pt && authOk)) { bad++; if (exact.length < 3) exact.push(String(title).slice(0, 14)) }
  }
  pass('строки: название/время/источник/аватар/превью+автор', bad === 0, exact.length ? exact : undefined)
  pass('MM: счётчики API', Object.keys(state.mmPinCounts || {}).length > 0, Object.keys(state.mmPinCounts || {}).length)
  // «Сервисы»: диагностика режимозависимая. По умолчанию держим все четыре
  // вкладки живыми. Если включено закрытие по простою, закрытая вкладка — норма;
  // проверяем обратное: живые вьюхи правда живы, а закрытые не оставили следов
  // в DOM или очереди. Проверка только читает состояние.
  if (!(state.serviceMemoryPolicy && state.serviceMemoryPolicy.idleUnload)) {
    pass('сервисы: 4 вкладки живы', ['mm', 'tg', 'max', 'ydx'].every(id => state.svcViews[id] && state.svcViews[id].isConnected))
  } else {
    const views = state.svcViews || {}
    const liveIds = Object.keys(views).filter(id => !!views[id])
    const liveViews = liveIds.map(id => views[id])
    const visibleIds = []
    const orphanTabIds = []
    for (const pane of document.querySelectorAll('section[data-tab]')) {
      const tab = String((pane.dataset || {}).tab || '')
      if (tab.indexOf('svc:') !== 0) continue
      const svcId = tab.slice(4)
      if (!views[svcId]) orphanTabIds.push(svcId)
      if (pane.classList && pane.classList.contains('visible')) visibleIds.push(svcId)
    }
    const detached = liveIds.filter(id => views[id].isConnected !== true)
    const noSection = liveIds.filter(id => !document.querySelector('section[data-tab="svc:' + id + '"]'))
    const emptyTab = visibleIds.filter(id => liveIds.indexOf(id) < 0)
    const staleQueued = (typeof preloadQueue !== 'undefined' ? preloadQueue : [])
      .filter(job => job && job.wv && (job.wv.isConnected !== true || liveViews.indexOf(job.wv) < 0)).length
    const bad = detached.concat(noSection, emptyTab, orphanTabIds).filter((id, i, all) => all.indexOf(id) === i)
    pass('сервисы: вкладки живы или закрыты по простою', bad.length === 0 && staleQueued === 0,
      (bad.length || staleQueued) ? { views: bad, staleQueued } : undefined)
  }
  pass('бейджи: дельты активны', !!state.unreadBaseC && Object.keys(state.unreadBaseC).length > 0)
  activateTab('combined')
  return out
}

// Превью уже с автором? Автор = короткий префикс до двоеточия В НАЧАЛЕ; URL — не автор
function tgPreviewAuthored(pv) {
  const t = String(pv || '')
  const low = t.slice(0, 8).toLowerCase()
  if (low.indexOf('http') === 0 || low.indexOf('ftp') === 0 || low.indexOf('mailto') === 0) return false
  const i = t.indexOf(':')
  if (i < 2 || i > 30) return false
  return t.slice(i + 1).trim().length > 0
}

function closeAllRowMenus() {
  document.querySelectorAll('.row-menu.open').forEach(m => { m.classList.remove('open'); m.classList.add('hidden') })
}
// закрытие: клик мимо (шелл), клик ВНУТРИ вебвью (у шелла срабатывает blur),
// Escape. Иначе меню «зависало» после клика в чате.
document.addEventListener('click', () => closeAllRowMenus())
window.addEventListener('blur', () => closeAllRowMenus())
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAllRowMenus() })

function selectChat(pinId, opts) {
  opts = opts || {}
  const p = state.cfg.pinned.find(x => x.id === pinId)
  if (!p) return
  const svc = state.cfg.services.find(s => s.id === p.serviceId)
  if (!svc) return
  state.cfg.selectedPinId = pinId
  state.activePinId = pinId
  // открыл чат ЯВНО (клик) → его «новые» обнуляются. Автовыбор при старте/
  // перерисовке списка базу не трогает — иначе счётчик исчезает при рестарте.
  if (opts.markRead !== false && state.unreadTotals && state.unreadTotals[pinId]) {
    const clearedC = state.unreadTotals[pinId].c || 0
    const clearedM = state.unreadTotals[pinId].m || 0
    state.unreadBaseC = state.unreadBaseC || {}
    state.unreadBaseM = state.unreadBaseM || {}
    state.unreadBaseC[pinId] = state.unreadTotals[pinId].c || 0
    state.unreadBaseM[pinId] = state.unreadTotals[pinId].m || 0
    state.cfg.activity = state.cfg.activity || {}
    state.cfg.activity.unreadBaseC = { ...state.unreadBaseC }
    state.cfg.activity.unreadBaseM = { ...state.unreadBaseM }
    // Гасим цифру СРАЗУ, не дожидаясь перерисовки скрытой сервисной вкладки:
    // её DOM обновляется, только когда вкладку активируют. Базы тоже 0 — иначе
    // после нуля появились бы отрицательные дельты прошлого запаса.
    state.unreadTotals[pinId] = { c: 0, m: 0 }
    state.unreadTotalsAt = state.unreadTotalsAt || {}
    state.unreadTotalsAt[pinId] = Date.now()
    state.unreadDots = state.unreadDots || {}
    state.unreadDots[pinId] = false
    state.unreadBaseC[pinId] = 0
    state.unreadBaseM[pinId] = 0
    state.cfg.activity.unreadBaseC[pinId] = 0
    state.cfg.activity.unreadBaseM[pinId] = 0
    // Строка избранного — существующей функцией отрисовки бейджа.
    const row = document.querySelector('.chat-row[data-pin="' + pinId + '"]')
    if (row) setRowBadge(row, { count: 0, mentions: 0, unread: false })
    // Бейдж вкладки сервиса — существующей updateBadge2: вычитаем из
    // последнего итога только что погашенное (ниже нуля не опускаем).
    // MM живёт на своих API-счётчиках (mmTabCounts) и сюда не входит.
    const tabTotal = state.svcTabTotals && state.svcTabTotals[svc.id]
    if (tabTotal && svc.id !== 'mm' && typeof updateBadge2 === 'function') {
      const t = Math.max(0, (tabTotal.t || 0) - clearedC)
      const m = Math.max(0, (tabTotal.m || 0) - clearedM)
      state.svcTabTotals[svc.id] = { ...tabTotal, t, m }
      updateBadge2(svc.id, t, m, tabTotal.partial === true)
    }
    // «Сборная» и значок панели задач — существующим пересчётом.
    if (typeof refreshUnreadPresentation === 'function') refreshUnreadPresentation()
    // Фоновое подтверждение тем же поллингом сервиса, что и по таймеру;
    // вкладку НЕ активируем. Если мессенджер не отметил прочтение — цифра
    // вернётся следующим замером.
    if (typeof runUnreadJob === 'function' && typeof pollUnreadService === 'function') {
      runUnreadJob('poll:' + svc.id, svc.id, async job => {
        try {
          const ran = await pollUnreadService(svc, job)
          if (ran === false && typeof scheduleDeferredUnreadPoll === 'function') scheduleDeferredUnreadPoll(svc.id)
        }
        finally {
          // Один кадр — один пересчёт: несколько сервисов завершают опрос
          // почти одновременно (P2-08).
          if (typeof scheduleUnreadPresentation === 'function') scheduleUnreadPresentation()
          else if (typeof refreshUnreadPresentation === 'function') refreshUnreadPresentation()
        }
      }).catch(() => {})
    }
  }
  try { const pending = saveConfig(state.cfg); if (pending && typeof pending.catch === 'function') pending.catch(() => {}) } catch (e) {}
  document.querySelectorAll('.chat-row').forEach(r => r.classList.toggle('selected', r.dataset.pin === pinId))
  // открытие чата: если вьюха ещё не создана (за пределами топа списка) —
  // создаём и грузим вне очереди; давно не открывавшиеся вьюхи вытесняем (LRU),
  // иначе 60+ чатов держат 60+ процессов мессенджеров в оперативке.
  // ВАЖНО: открытие чата активностью для сортировки НЕ считается —
  // наверх чат поднимают только сообщения («время последней активности»)
  state.lastUsed[pinId] = Date.now()
  const wv = ensurePinView(p)
  // Вьюха могла быть создана предзагрузкой задолго до клика: её страховочный
  // таймер уже истёк, а правила так и не подтвердились. Открытие чата —
  // явный показ: гейт обязан закрыть первый видимый кадр до подтверждения.
  if (wv && pinFirstFrameGateNeeded(svc.id) && !pinFirstFrameConfirmed(wv) && wv.__hubFirstFrameStuck !== true && !wv.__chatHubCssEverConfirmed) {
    holdPinFirstFrame(wv)
    // Документ уже готов (предзагруженная вьюха): нового dom-ready не будет, и
    // без явного применения правил гейт держал бы чат скрытым до жёсткого
    // предела. Подтверждаем правила сразу — это и есть первый кадр открытия.
    if (wv.__chatHubDomReady === true && typeof applyColumnTweaks === 'function') {
      applyColumnTweaks(wv, p, 4).catch(() => {})
    }
  }
  if (wv && !wv.dataset.loadedSrc) enqueueLoad(wv, p.url, { reason: 'user', priority: 'user' })
  trimPinViews(pinId)
  for (const [pid, v] of Object.entries(state.pinViews)) v.classList.toggle('active', pid === pinId)
  // A visible guest must receive focus so Telegram can acknowledge the opened
  // chat as read; merely toggling the shell-side active class leaves its DOM
  // unfocused and its sidebar counter stale.
  try { if (wv && typeof wv.focus === 'function') wv.focus() } catch (e) {}
  try { if (wv) wv.executeJavaScript('window.dispatchEvent(new Event("resize"))') } catch (e) {}
  renderViewHead(p, svc)
  syncChatSelection()
  if (opts.markRead !== false) queueSelectedUnread(pinId).catch(() => {})
}

function currentPinFor(svcId) {
  return state.cfg.pinned.find(p => p.id === state.cfg.selectedPinId && p.serviceId === svcId) || favoritesOf(svcId)[0]
}

// Последовательная загрузка webview: при одновременном старте многих вьюх
// Mattermost уводит часть чатов на экран «Присоединиться к команде» (гонка
// команд/членства в команде), а Telegram теряет строки сайдбара. Поэтому
// источники грузим по очереди: dom-ready, ошибка загрузки или 8 c → следующий.
// Явное открытие пользователем имеет приоритет над фоновой предзагрузкой;
// ожидание каждого задания измеряется (preloadQueueStats).
// Массив и флаг занятости остаются здесь: их читают selfcheck и стенды.
// Приоритеты, вставку и счётчики считает renderer-core/webview-lifecycle.js.
const preloadQueue = []
let preloadBusy = false
const PRELOAD_REASON_USER = 'user'

// Тонкие обёртки: имена и сигнатуры прежние, расчёт — в core.
function preloadStatsState() {
  return ChatHubWebviewLifecycle.preloadStatsState()
}

function preloadReasonStats(reason) {
  return ChatHubWebviewLifecycle.preloadReasonStats(reason)
}

function recordPreloadWait(job, now) {
  return ChatHubWebviewLifecycle.recordPreloadWait(job, now)
}

// Наблюдаемые метрики очереди: глубина, исходы загрузок и ожидание по причинам.
function preloadQueueStats() {
  return ChatHubWebviewLifecycle.preloadQueueStats()
}

// Состояние предзагрузки: запрошенный адрес и подтверждённый dom-ready —
// разные вещи. Таймаут не должен навсегда блокировать повторное открытие того
// же URL, а поздний did-fail-load не должен затирать уже начатую новую загрузку.
function clearLatePreloadFailure(wv) {
  const late = wv && wv.__hubPreloadLateFail
  if (!late) return
  try { wv.removeEventListener('did-fail-load', late) } catch (e) {}
  try { delete wv.__hubPreloadLateFail } catch (e) {}
}

function clearPreloadRequest(wv, url) {
  if (!wv) return
  const requested = String(wv.__hubPreloadRequested || '')
  if (url && requested && requested !== url) return
  try { delete wv.__hubPreloadRequested } catch (e) {}
  if (!url || String(wv.__hubPreloadConfirmed || '') === url) {
    try { delete wv.__hubPreloadConfirmed } catch (e) {}
  }
  if (!url || wv.dataset.loadedSrc === url) {
    try { delete wv.dataset.loadedSrc } catch (e) {}
  }
}

// Поздний отказ после таймаута: состояние уже сброшено, но обработчик живёт до
// окончательного исхода навигации. Новый запуск снимает его по seq.
function armLatePreloadFailure(wv, url, seq) {
  clearLatePreloadFailure(wv)
  const late = (_event, _errorCode, _errorDescription, _validatedURL, isMainFrame) => {
    if (isMainFrame === false) return
    if ((Number(wv.__hubPreloadRequestSeq) || 0) !== seq) return
    clearLatePreloadFailure(wv)
    clearPreloadRequest(wv, url)
  }
  wv.__hubPreloadLateFail = late
  try { wv.addEventListener('did-fail-load', late) } catch (e) {}
}

function navigateLoadedView(wv, url) {
  clearLatePreloadFailure(wv)
  const seq = (Number(wv.__hubPreloadRequestSeq) || 0) + 1
  wv.__hubPreloadRequestSeq = seq
  try { delete wv.__hubPreloadInFlight } catch (e) {}
  wv.__hubPreloadRequested = url
  wv.__hubPreloadConfirmed = ''
  wv.dataset.loadedSrc = url
  let pending = null
  try { pending = wv.loadURL(url) } catch (e) { clearPreloadRequest(wv, url); return }
  if (pending && typeof pending.then === 'function') {
    pending.then(() => {
      if ((Number(wv.__hubPreloadRequestSeq) || 0) !== seq) return
      wv.__hubPreloadConfirmed = url
    }, () => {
      if ((Number(wv.__hubPreloadRequestSeq) || 0) !== seq) return
      clearPreloadRequest(wv, url)
    })
  } else {
    // Старый/тестовый loadURL без promise: сохраняем прежнюю семантику.
    wv.__hubPreloadConfirmed = url
  }
}

function enqueueLoad(wv, url, opts) {
  if (!wv || !url) return
  const plan = ChatHubWebviewLifecycle.preloadJobPlan(opts, PRELOAD_REASON_USER)
  const reason = plan.reason
  const priority = plan.priority
  const loaded = wv.dataset.loadedSrc
  const confirmed = String(wv.__hubPreloadConfirmed || '')
  const inFlight = String(wv.__hubPreloadInFlight || '')
  if (loaded === url && confirmed === url) return
  if (inFlight === url) return
  if (loaded && loaded !== url) {
    navigateLoadedView(wv, url)
    return
  }
  // Уже ждёт в очереди? Дублей не создаём. Явное открытие пользователем
  // поднимает задание в приоритетную полосу и обновляет адрес: глубокая
  // ссылка важнее отложенного корня сервиса.
  const i = preloadQueue.findIndex(j => j.wv === wv)
  if (i >= 0) {
    const job = preloadQueue[i]
    const adjustment = ChatHubWebviewLifecycle.preloadJobAdjustment(job, { url, priority, reason })
    if (adjustment.action === 'promote') {
      preloadQueue.splice(i, 1)
      job.url = url
      job.reason = reason
      job.priority = priority
      // Задание уже учтено при постановке: переносим его в полосу новой
      // причины, чтобы сумма по причинам совпадала с общим числом.
      if (adjustment.previousReason !== reason) {
        const previous = preloadReasonStats(adjustment.previousReason)
        previous.enqueued = Math.max(0, (Number(previous.enqueued) || 0) - 1)
        preloadReasonStats(reason).enqueued += 1
      }
      insertPreloadJob(job)
    } else if (adjustment.action === 'retarget') {
      job.url = url
    }
    return
  }
  const job = { wv, url, priority, reason, enqueuedAt: Date.now() }
  const stats = preloadStatsState()
  stats.enqueued += 1
  preloadReasonStats(reason).enqueued += 1
  insertPreloadJob(job)
  pumpPreload()
}

// Стабильная вставка: пользовательские задания идут перед фоновыми, внутри
// полосы сохраняется порядок постановки.
function insertPreloadJob(job) {
  return ChatHubWebviewLifecycle.insertPreloadJob(job)
}

function pumpPreload() {
  // Снятие сервисной вьюхи: очередь не должна стартовать следующий мессенджер
  // в середине teardown (иначе закрываемая вкладка успевает загрузиться).
  if (state.svcRetireDepth > 0) return
  if (preloadBusy || !preloadQueue.length) return
  const job = preloadQueue.shift()
  const wv = job.wv
  const url = job.url
  if (!wv || wv.isConnected === false) {
    preloadStatsState().dropped += 1
    pumpPreload()
    return
  }
  preloadBusy = true
  const stats = preloadStatsState()
  stats.started += 1
  recordPreloadWait(job, Date.now())
  let settled = false
  let tid = null
  clearLatePreloadFailure(wv)
  const seq = (Number(wv.__hubPreloadRequestSeq) || 0) + 1
  wv.__hubPreloadRequestSeq = seq
  wv.__hubPreloadInFlight = url
  wv.__hubPreloadRequested = url
  wv.__hubPreloadConfirmed = ''
  const done = (outcome) => {
    if (settled) return
    settled = true
    if (tid) clearTimeout(tid)
    try { wv.removeEventListener('dom-ready', onReady) } catch (e) {}
    try { wv.removeEventListener('did-fail-load', onFail) } catch (e) {}
    if (wv.__hubPreloadDone === stopLoading) delete wv.__hubPreloadDone
    preloadBusy = false
    const current = (Number(wv.__hubPreloadRequestSeq) || 0) === seq
    if (current) {
      if (String(wv.__hubPreloadInFlight || '') === url) {
        try { delete wv.__hubPreloadInFlight } catch (e) {}
      }
      if (outcome === 'done') {
        clearLatePreloadFailure(wv)
        wv.__hubPreloadRequested = url
        wv.__hubPreloadConfirmed = url
        wv.dataset.loadedSrc = url
      } else if (outcome === 'failed') {
        clearLatePreloadFailure(wv)
        clearPreloadRequest(wv, url)
      } else if (outcome === 'timeout') {
        // Запрошенный адрес не подтверждён: следующий enqueueLoad того же URL
        // обязан повторить загрузку, а не выйти на раннем return.
        if (String(wv.__hubPreloadRequested || '') === url) {
          try { delete wv.__hubPreloadRequested } catch (e) {}
        }
        if (String(wv.__hubPreloadConfirmed || '') === url) {
          try { delete wv.__hubPreloadConfirmed } catch (e) {}
        }
        if (wv.dataset.loadedSrc === url) {
          try { delete wv.dataset.loadedSrc } catch (e) {}
        }
        armLatePreloadFailure(wv, url, seq)
      } else if (outcome === 'dropped') {
        clearLatePreloadFailure(wv)
        clearPreloadRequest(wv, url)
      }
    }
    if (outcome === 'failed') {
      stats.failed += 1
      // Неудачная загрузка не должна навсегда блокировать повторное открытие.
      if (current) { try { delete wv.dataset.loadedSrc } catch (e) {} }
    } else if (outcome === 'timeout') stats.timedOut += 1
    else if (outcome === 'dropped') stats.dropped += 1
    else stats.done += 1
    pumpPreload()
  }
  const onReady = () => done('done')
  const onFail = (_event, _errorCode, _errorDescription, _validatedURL, isMainFrame) => {
    // Ошибка подресурса/подфрейма не завершает загрузку главного документа.
    if (isMainFrame === false) return
    done('failed')
  }
  const stopLoading = () => done('dropped')
  tid = setTimeout(() => done('timeout'), 8000)
  wv.__hubPreloadDone = stopLoading
  wv.addEventListener('dom-ready', onReady, { once: true })
  wv.addEventListener('did-fail-load', onFail)
  wv.dataset.loadedSrc = url
  try { wv.setAttribute('src', url) } catch (e) { done('failed') }
}

// Страховка CSS: один контроллер на все живые пин-вьюхи (P2-09). Раньше каждая
// вьюха держала собственный setInterval(5 с) и опрашивала гостя через IPC —
// стоимость росла линейно по числу вьюх. Теперь таймер один: он проверяет
// вьюху один раз на поколение документа и после неудачи повторяет редко.
const CSS_PROBE_TICK_MS = 5000
const CSS_PROBE_RETRY_MS = 60000
const CSS_PROBE_MAX_RETRY_MS = 300000
const cssProbeController = { timer: 0 }

function cssProbeEntry(view) {
  let entry = view.__chatHubCssProbe
  if (!entry) {
    entry = view.__chatHubCssProbe = { epoch: -1, ok: false, pending: false, fails: 0, nextAt: 0 }
  }
  return entry
}

function cssProbeDue(view, now) {
  const entry = cssProbeEntry(view)
  const epoch = Number(view.__chatHubNavigationEpoch) || 0
  // Новый документ проверяем сразу, даже если старый вызов ещё не ответил:
  // его результат уже не относится к текущему поколению.
  if (entry.epoch !== epoch) return true
  if (entry.pending) return false
  if (entry.ok) return false
  return now >= entry.nextAt
}

function cssProbeRetryDelay(fails) {
  const step = Math.max(0, Math.min(3, Number(fails) - 1))
  return Math.min(CSS_PROBE_MAX_RETRY_MS, CSS_PROBE_RETRY_MS * Math.pow(2, step))
}

function cssProbeFailed(view, pinId, entry, now, repair) {
  entry.ok = false
  entry.fails += 1
  entry.nextAt = now + cssProbeRetryDelay(entry.fails)
  if (repair === false) return
  // Чинить вид имеет смысл только там, где ему нужны свои правила: у Телемоста
  // (скрытие рельса) или у сервиса с пользовательским columnCss.
  const pin = ((state.cfg && state.cfg.pinned) || []).find(p => p.id === pinId)
  if (!pin || state.pinViews[pinId] !== view || view.isConnected === false) return
  const own = String(((state.cfg && state.cfg.columnCss) || {})[pin.serviceId] || '').trim()
  if ((pin.serviceId === 'ydx' || own) && typeof applyColumnTweaks === 'function') {
    try {
      const pending = applyColumnTweaks(view, pin, 4)
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
    } catch (e) {}
  }
}

function cssProbeSweep(now) {
  now = Number(now) || Date.now()
  const seen = new Set()
  const jobs = []
  for (const [pinId, view] of Object.entries(state.pinViews || {})) {
    if (!view || view.isConnected === false || seen.has(view)) continue
    seen.add(view)
    if (typeof view.executeJavaScript !== 'function') continue
    if (!cssProbeDue(view, now)) continue
    const entry = cssProbeEntry(view)
    const token = {}
    entry.epoch = Number(view.__chatHubNavigationEpoch) || 0
    entry.active = token
    entry.pending = true
    let answer
    try { answer = view.executeJavaScript('!!window.__chatHubCssTimer') } catch (e) { answer = Promise.reject(e) }
    const job = Promise.resolve(answer).then(ok => {
      if (state.pinViews[pinId] !== view || view.isConnected === false) return
      if ((Number(view.__chatHubNavigationEpoch) || 0) !== entry.epoch) return
      if (ok === true) {
        entry.ok = true
        entry.fails = 0
        entry.nextAt = 0
        return
      }
      cssProbeFailed(view, pinId, entry, now, true)
    }, () => {
      if (state.pinViews[pinId] !== view || view.isConnected === false) return
      if ((Number(view.__chatHubNavigationEpoch) || 0) !== entry.epoch) return
      // Отказ eval (замороженный гость) не лечится повторной записью CSS.
      cssProbeFailed(view, pinId, entry, now, false)
    }).then(() => {
      if (entry.active === token) { entry.active = null; entry.pending = false }
    }, () => {
      if (entry.active === token) { entry.active = null; entry.pending = false }
    })
    jobs.push(job)
  }
  return Promise.all(jobs)
}

function ensureCssProbe() {
  if (cssProbeController.timer || typeof setInterval !== 'function') return
  cssProbeController.timer = setInterval(() => {
    try {
      const pending = cssProbeSweep(Date.now())
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
      return pending
    } catch (e) {}
  }, CSS_PROBE_TICK_MS)
}

// webview на конкретный чат из избранного: создаётся заранее (renderChatList)
// и сам грузит страницу чата. Открытие чата = показ этой вьюхи — мгновенно,
// без повторной загрузки мессенджера.
function ensurePinView(p) {
  let wv = state.pinViews[p.id]
  if (wv) return wv
  const svc = state.cfg.services.find(s => s.id === p.serviceId)
  if (!svc) return null
  // Service views stay unthrottled for background collection. Hidden pin views
  // are disposable LRU renderers, so let Chromium throttle them off-screen.
  wv = createHubWebview({
    role: 'pin',
    id: p.id,
    serviceId: svc.id,
    partition: svc.partition,
    className: 'chat-webview',
    backgroundThrottling: state.cfg.pinBackgroundActive === true ? 'no' : ''
  })
  // src назначает очередь предзагрузки (см. enqueueLoad) — не все MM-вьюхи сразу
  const stack = document.getElementById('chat-view-stack')
  if (stack) stack.appendChild(wv)
  state.pinViews[p.id] = wv
  // A previously loaded view must be recognisable as ready by the exporter.
  // Reset on every navigation; dom-ready only describes the current document.
  wv.__chatHubDomReady = false
  wv.__chatHubNavigationEpoch = 0
  // Подтверждения правил ещё нет ни для одного документа.
  wv.__chatHubCssConfirmedEpoch = -1
  wv.__chatHubCssEverConfirmed = false
  wv.__hubFirstFrameStuck = false
  // Гейт первого кадра ставится ДО enqueueLoad/setAttribute('src'): гость не
  // должен успеть показать панель даже первым кадром. Вьюхе без собственных
  // правил (columnCss пуст) гейт не нужен: прятать нечего.
  const firstFrameGate = pinFirstFrameGateNeeded(svc.id)
  if (firstFrameGate) holdPinFirstFrame(wv)
  wv.addEventListener('did-start-loading', () => {
    wv.__chatHubDomReady = false
    wv.__chatHubNavigationEpoch += 1
    // Новый документ — новый шанс: прежняя ошибка загрузки не делает гостя
    // «зависшим» навсегда.
    wv.__hubFirstFrameStuck = false
    // Новая навигация — новый документ без применённых правил. Активную вьюху
    // повторно НЕ прячем: пользователь видит тёмную область, пока webk/MAX
    // перерисовываются (жалоба «тёмное окно 5 секунд»); скрытую — прячем, чтобы
    // при следующем показе не мелькнула панель.
    if (firstFrameGate && (!wv.__chatHubCssEverConfirmed || !wv.classList.contains('active'))) holdPinFirstFrame(wv)
  })
  // «Действительно зависший» — только явные события: страница ошибки загрузки
  // или смерть рендерера гостя. Там скрывать уже нечего, и страховка открывает
  // вьюху на первой проверке (4 с), не дожидаясь жёсткого предела.
  const markFirstFrameStuck = () => { wv.__hubFirstFrameStuck = true }
  wv.addEventListener('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // ERR_ABORTED (-3) — навигация отменена следующей, это не зависание.
    if (isMainFrame === false || errorCode === -3) return
    markFirstFrameStuck()
  })
  wv.addEventListener('render-process-gone', markFirstFrameStuck)
  wv.addEventListener('crashed', markFirstFrameStuck)
  wv.addEventListener('dom-ready', () => {
    wv.__chatHubDomReady = true
    applyColumnTweaks(wv, p)
    captureSvcIcon(svc.id, wv)
    // Телемост: после полной загрузки гостя повторяем скрытие рельса — SPA
    // может отрисовать его уже после dom-ready (в сервисной вкладке это делает
    // wireYdxHide, здесь — applyColumnTweaks с ydxHideCssFor).
    if (svc.id === 'ydx') wv.addEventListener('did-finish-load', () => applyColumnTweaks(wv, p), { once: true })
    // MAX: реальное имя чата из шапки — локальная подпись пина может быть
    // переименована («Саша Любимый сын» против «Саша»), и строка списка
    // иначе не находится. Карта живёт в state.maxRemoteTitle вместе с
    // проверенным pathname и сохраняется в activity.
    if (svc.id === 'max' && typeof readMaxRemoteTitle === 'function') readMaxRemoteTitle(p.id).catch(() => {})
    // MAX: web-версия обновилась и снова показывает навигационный рейл (77px),
    // columnCss его не крыл. Прячем стили-листом и на >=950px закрываем пустую
    // grid-колонку сдвигом ленты (медиа); ниже 950 рейла нет — сдвига нет.
    if (svc.id === 'max') { try { wv.insertCSS('.app > .navigation{display:none !important} .app>main{width:100% !important; max-width:none !important} @media (min-width:950px){.app>main{margin-left:-77px !important; width:calc(100% + 77px) !important}}') } catch (e) {} }
    // MM: правая панель (RHS) могла остаться открытой с прошлой сессии — закрываем
    // один раз после загрузки. Треды по «N ответов» продолжают открываться (п.12).
    if (svc.id === 'mm') setTimeout(() => {
      try {
        wv.executeJavaScript('(function(){var b=document.querySelector("#rhsCloseButton");if(b){var r=b.getBoundingClientRect();if(r.width>0&&r.height>0){b.click();return "closed"}}return "no-rhs"})()').catch(() => {})
      } catch (e) {}
    }, 2500)
  })
  wv.addEventListener('did-navigate-in-page', () => setTimeout(() => {
    // Переход внутри SPA не меняет документ, но мог заменить корень интерфейса:
    // применяем правила заново принудительно (attempt 4) — без цепочки повторов.
    applyColumnTweaks(wv, p, 4)
    // Пользователь переключил чат внутри вьюхи — имя в шапке сменилось.
    if (svc.id === 'max' && typeof readMaxRemoteTitle === 'function') readMaxRemoteTitle(p.id).catch(() => {})
  }, 400))
  // страховка: если CSS потерялся (медленный старт SPA, самообновление страницы) —
  // вернуть. Проверку ведёт один общий контроллер (cssProbeSweep): таймер не
  // создаётся на каждую вьюху, а после неудачи повтор редкий.
  if (typeof ensureCssProbe === 'function') ensureCssProbe()
  enqueueLoad(wv, p.url, p.id === state.cfg.selectedPinId
    ? { reason: 'selected', priority: 'user' }
    : { reason: 'auto' })
  return wv
}

// убрать webview чата из памяти (вытеснение LRU / защита памяти / чат удалён
// из избранного): общий путь уничтожения webview освобождает процесс
// мессенджера; при следующем открытии чат загрузится заново (пара секунд)
function destroyPinView(pid, v) {
  const view = v || (state.pinViews || {})[pid]
  // Общий CSS-контроллер не принадлежит вьюхе: он сам пропускает отсоединённые.
  if (view) { try { delete view.__chatHubCssProbe } catch (e) {} }
  // гейт первого кадра: страховочный таймер не должен пережить вьюху
  if (view && view.__hubFirstFrameTimer) { try { clearTimeout(view.__hubFirstFrameTimer) } catch (e) {} delete view.__hubFirstFrameTimer }
  if (view) {
    delete view.__hubFirstFrameToken
    delete view.__hubFirstFrameSince
    delete view.__hubFirstFrameSinceEpoch
    view.__hubFirstFrameStuck = false
    view.__chatHubCssConfirmedEpoch = -1
    view.__chatHubCssEverConfirmed = false
  }
  destroyHubWebview(view)
  delete state.pinViews[pid]
  delete state.lastUsed[pid]
  // Очередь продолжается уже без закрытой вьюхи.
  if (!state.svcRetireDepth) pumpPreload()
}

// LRU: priority affects list order only, never memory residency. Service collectors
// are stored separately in svcViews and are not candidates for pin eviction.
function trimPinViews(keepId = state.activePinId) {
  const entries = Object.entries(state.pinViews)
  const max = maxLiveViews()
  const evictable = entries.filter(([pid]) => pid !== (state.activePinId || keepId))
  const excess = entries.length - max
  if (excess <= 0 || !evictable.length) return
  evictable.sort((a, b) => (state.lastUsed[a[0]] || 0) - (state.lastUsed[b[0]] || 0))
  const victims = evictable.slice(0, excess)
  // Cancel the whole batch before destroying the current loader: its completion
  // pumps the queue synchronously, which must not navigate another victim.
  const views = new Set(victims.map(([, v]) => v))
  ChatHubWebviewLifecycle.preloadQueueRemoveViews(views)
  for (const [pid, v] of victims) destroyPinView(pid, v)
}

// любое живое окно сервиса (для чтения непрочитанных): вьюха первого чата сервиса
function svcViewFor(svcId) {
  const first = favoritesOf(svcId)[0]
  return (first && state.pinViews[first.id]) || state.svcViews[svcId] || null
}

// Фирменная иконка мессенджера для строк избранного: favicon читается ВНУТРИ
// webview этого сервиса (его сессия/прокси), конвертируется в data URL и живёт
// в памяти шелла — Telegram-иконка тоже загрузится (у него свой прокси в госте).
async function captureSvcIcon(svcId, wv) {
  if (!wv || state.svcIcons[svcId]) return
  try {
    const dataUrl = await wv.executeJavaScript('(async () => { try {' +
      ' const link = document.querySelector(\'link[rel~="icon"][href], link[rel="shortcut icon"][href], link[rel="apple-touch-icon"][href]\');' +
      ' const href = link ? link.href : (location.origin + \'/favicon.ico\');' +
      ' const blob = await fetch(href).then(r => r.blob());' +
      ' if (!blob || !blob.size || blob.size > 300000) return \'\';' +
      ' return await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => res(\'\'); fr.readAsDataURL(blob) })' +
      ' } catch (e) { return \'\' } })()')
    if (isSafeSvcIconDataUrl(dataUrl) && !state.svcIcons[svcId]) {
      state.svcIcons[svcId] = dataUrl
      // перерисовать строки: буквы → фирменные иконки
      renderChatList()
      refreshTabIcons()
    }
  } catch (e) {}
}

function renderViewHead(p, svc) {
  const head = document.getElementById('view-head')
  if (!head) return
  head.innerHTML = `
    ${svc && state.svcIcons[svc.id] ? '<img class="svc-badge svc-icon" alt="">' : '<span class="svc-badge"></span>'}
    <span class="view-title"></span>
    <span class="view-svc"></span>
    <button class="icon-btn" id="vh-return" title="Вернуться к исходной странице чата">↻</button>
    <button class="icon-btn" id="vh-open" title="Открыть во вкладке мессенджера">↗</button>
    <button class="icon-btn" id="vh-close" title="Убрать из избранного">✕</button>`
  const b = head.querySelector('.svc-badge')
  if (svc && state.svcIcons[svc.id]) b.src = state.svcIcons[svc.id]
  else {
    b.textContent = Array.from(svc.name.trim())[0] || '?'
    b.style.background = badgeColor(svc.name)
  }
  const ttl = head.querySelector('.view-title')
  ttl.textContent = (p.priority ? '📌 ' : '') + p.title
  ttl.title = p.url
  ttl.onclick = () => openInServiceTab(p)
  head.querySelector('.view-svc').textContent = svc.name
  const returnBtn = head.querySelector('#vh-return')
  returnBtn.onclick = async () => {
    if (returnBtn.disabled) return
    returnBtn.disabled = true
    try { await returnPinToOrigin(p) } finally { returnBtn.disabled = false }
  }
  head.querySelector('#vh-open').onclick = () => openInServiceTab(p)
  head.querySelector('#vh-close').onclick = () => removePin(p.id)
}

// P2-01: единая транзакция удаления набора записей избранного.
// Один проход меняет массив записей, выбор, карты предпросмотра/авторства и
// служебные карты, отложенные задачи (черновики, очереди правок, таймеры и
// очередь предзагрузки webview) и оба списка. Активность снимается только с
// фактически живых записей: id, которых не было в cfg.pinned на входе, не
// трогаются. persist:false — вызывающий сохраняет конфиг сам (сброс списка,
// удаление сервиса до «Сохранить и перезапустить»).
async function removePinsTransaction(pinIds, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const requested = new Set((Array.isArray(pinIds) ? pinIds : [pinIds])
    .map(id => String(id == null ? '' : id)).filter(Boolean))
  const current = Array.isArray(state.cfg.pinned) ? state.cfg.pinned : []
  const removed = current.filter(p => p && requested.has(String(p.id)))
  const removedIds = new Set(removed.map(p => String(p.id)))
  if (!removedIds.size) return { removed: [], serviceIds: [], removedIds }

  // 1. Массив записей.
  state.cfg.pinned = current.filter(p => !(p && removedIds.has(String(p.id))))

  // 2. Выбор: удалённая запись не должна оставаться выбранной; заодно снимаем
  // ссылку на запись, которой уже нет в списке (устаревший selectedPinId).
  const liveIds = new Set(state.cfg.pinned.map(p => p && String(p.id)).filter(Boolean))
  const selected = String(state.cfg.selectedPinId || '')
  if (removedIds.has(selected) || (selected && !liveIds.has(selected))) state.cfg.selectedPinId = ''
  const active = String(state.activePinId || '')
  if (removedIds.has(active) || (active && !liveIds.has(active))) state.activePinId = ''

  // 3. Карты предпросмотра, авторства и служебные карты — только для
  // удалённых записей. Остальные живые записи не теряют данные.
  const stateMaps = ['liveAct', 'rankAct', 'prevUnread', 'lastUsed', 'lastMsgAt', 'lastMsgDayOnly',
    'lastMsgSource', 'lastMsgText', 'lastMsgPreview', 'msgAuth', 'tgPeerOf', 'tgIdentityKeys',
    'pinAvatars', 'unreadBaseC', 'unreadBaseM', 'unreadTotals', 'unreadTotalsAt', 'unreadDots',
    'mmPinCounts', '__prevLastMsgAt', 'maxRemoteTitle', 'maxRemoteTitlePath', 'maxRemoteTitleMissing']
  for (const id of removedIds) {
    for (const key of stateMaps) {
      const map = state[key]
      if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, id)) delete map[id]
    }
  }

  // 4. Активность в конфиге. Если текущая версия activity ещё не содержит,
  // берём предыдущую подтверждённую версию — иначе удаление не попадёт в патч
  // config:save (main мержит его с уже сохранённым конфигом).
  let activity = state.cfg.activity
  const confirmedActivity = state.confirmedCfg && state.confirmedCfg.activity
  if ((!activity || typeof activity !== 'object') && confirmedActivity && typeof confirmedActivity === 'object') {
    activity = JSON.parse(JSON.stringify(confirmedActivity))
    state.cfg.activity = activity
  }
  const activityMaps = ['lastMsgAt', 'lastMsgDayOnly', 'lastMsgText', 'lastMsgSource',
    'lastMsgPreview', 'msgAuth', 'liveAct', 'rankAct', 'prevUnread', 'lastUsed', 'tgPeerOf',
    'tgIdentityKeys', 'pinAvatars', 'unreadBaseC', 'unreadBaseM', 'unreadTotals',
    'unreadTotalsAt', 'unreadDots', 'mmPinCounts', '__prevLastMsgAt', 'maxRemoteTitle',
    'maxRemoteTitlePath']
  if (activity && typeof activity === 'object') {
    // Не мутируем подтверждённую версию: иначе diff не увидит очистку.
    if (confirmedActivity === activity) {
      activity = JSON.parse(JSON.stringify(activity))
      state.cfg.activity = activity
    }
    // Текущая версия могла содержать лишь часть карт (например, только
    // unreadBase после открытия чата). Недостающие берём из предыдущей
    // подтверждённой версии, чтобы патч не потерял активность живых записей.
    if (confirmedActivity && typeof confirmedActivity === 'object') {
      for (const key of Object.keys(confirmedActivity)) {
        if (key in activity) continue
        const value = confirmedActivity[key]
        if (value && typeof value === 'object') activity[key] = JSON.parse(JSON.stringify(value))
      }
    }
    for (const key of activityMaps) {
      const map = activity[key]
      if (!map || typeof map !== 'object') continue
      for (const id of removedIds) if (Object.prototype.hasOwnProperty.call(map, id)) delete map[id]
    }
    // Текст живых записей здесь не трогаем: при выключенной опции его
    // вычищает снимок activitySnapshot и main при каждой записи конфига.
  }

  // 5. Отложенные задачи записи: черновики и очереди правок удалённого пина.
  for (const id of removedIds) {
    for (const key of ['pinDrafts', 'pinEditSeq', 'pinCommitQueues', 'pinEditBaseline']) {
      const map = state[key]
      if (map && typeof map === 'object') delete map[id]
    }
  }

  // 6. webview: уничтожаем сразу, не надеясь на перерисовку списка (она может
  // не выполниться, если «Сборная» ещё не построена или её DOM уже снят).
  for (const id of removedIds) {
    // P2-03: удалённая запись не должна оставлять после себя копию-источник.
    if (typeof mcpExportSourceRelease === 'function') {
      try { mcpExportSourceRelease(id) } catch (e) {}
    }
    const view = state.pinViews && state.pinViews[id]
    if (!view) continue
    if (typeof destroyPinView === 'function') destroyPinView(id, view)
    else {
      try { view.remove() } catch (e) {}
      try { delete state.pinViews[id] } catch (e) {}
    }
  }

  // 7. Оба списка: «Сборная» и таблица «Настройки → Избранное».
  if (options.render !== false) {
    try { if (typeof renderChatList === 'function') renderChatList() } catch (e) {}
    try {
      if (typeof renderPinRows === 'function' && typeof document !== 'undefined') {
        renderPinRows(document.getElementById ? document.getElementById('pin-rows') : undefined)
      }
    } catch (e) {}
  }

  // 8. Запись. Сброс списка и удаление сервиса сами управляют сохранением.
  if (options.persist !== false) await saveConfig(state.cfg)

  return {
    removed,
    removedIds,
    serviceIds: Array.from(new Set(removed.map(p => p.serviceId).filter(Boolean)))
  }
}

// Удаление сервиса: его вкладка/вьюха и все его избранные записи уходят
// вместе. Возвращает результат транзакции записей.
function removeServiceTransaction(serviceId, opts = {}) {
  const services = Array.isArray(state.cfg.services) ? state.cfg.services : []
  const service = services.find(s => s && s.id === serviceId)
  if (!service) return Promise.resolve({ removed: [], serviceIds: [], removedIds: new Set() })
  const pinIds = (Array.isArray(state.cfg.pinned) ? state.cfg.pinned : [])
    .filter(p => p && p.serviceId === serviceId).map(p => p.id)
  state.cfg.services = services.filter(s => s !== service)
  // Как и в транзакции записей: подтверждённый снимок не мутируем, иначе
  // config:save не увидит изменения и сервисные журналы останутся в конфиге.
  if (state.cfg.activity && state.confirmedCfg && state.cfg.activity === state.confirmedCfg.activity) {
    state.cfg.activity = JSON.parse(JSON.stringify(state.cfg.activity))
  }
  // Сервисные карты и журналы не должны переживать удалённый мессенджер.
  for (const key of ['svcTabTotals', 'svcIdleAt', 'svcGuardCooldown', 'svcIcons']) {
    const map = state[key]
    if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, serviceId)) delete map[serviceId]
  }
  if (state.serviceSessionLog && typeof state.serviceSessionLog === 'object') delete state.serviceSessionLog[serviceId]
  if (state.cfg.activity && state.cfg.activity.serviceSessionLog) delete state.cfg.activity.serviceSessionLog[serviceId]
  if (state.cfg.activity && state.cfg.activity.svcTabTotals) delete state.cfg.activity.svcTabTotals[serviceId]
  // Сначала закрываем сервисную вкладку (её процесс), затем — пин-вьюхи.
  if (typeof retireServiceView === 'function') {
    try { retireServiceView(serviceId) } catch (e) {}
  } else if (state.svcViews && state.svcViews[serviceId]) {
    try { state.svcViews[serviceId].remove() } catch (e) {}
    delete state.svcViews[serviceId]
  }
  if (typeof document !== 'undefined' && document.querySelector) {
    const tab = document.querySelector('#tabs .tab[data-tab="svc:' + serviceId + '"]')
    if (tab && typeof tab.remove === 'function') tab.remove()
    const sec = document.querySelector('section[data-tab="svc:' + serviceId + '"]')
    if (sec && typeof sec.remove === 'function') sec.remove()
  }
  return removePinsTransaction(pinIds, opts)
}

async function removePin(pinId) {
  const result = await removePinsTransaction([pinId])
  if (!result.removed.length) return result
  for (const serviceId of result.serviceIds) {
    try { updateSvcBar(serviceId) } catch (e) {}
  }
  toast('Убрано из избранного')
  return result
}

// 📌 как в Telegram: клик по пину закрепляет чат группой сверху автосортировки
// (значок 📌 подсвечен), повторный клик — открепляет, чат возвращается
// к сортировке по времени последнего сообщения.
async function togglePin(pinId) {
  const p = state.cfg.pinned.find(x => x.id === pinId)
  if (!p) return
  p.priority = !p.priority
  await saveConfig(state.cfg)
  // Закрепление меняет порядок сортировки: переставляем строку сразу, а не
  // ждём следующего опроса (sortFavoritesByActivity сам перерисует список).
  if (typeof sortFavoritesByActivity === 'function') sortFavoritesByActivity()
  renderChatList()
  toast(p.priority ? '«' + p.title + '» закреплён наверху' : '«' + p.title + '» откреплён')
}

// Открытие чата из «Сборной» в сервисной вкладке. Глубокая ссылка должна
// победить очередь базовой загрузки: pendingRequestedUrl (ставится ТОЛЬКО здесь)
// заставляет activateTab поставить в очередь ссылку чата, а не корень сервиса.
// Возвращает Promise<boolean> — достигнут ли запрошенный адрес; не отклоняется.
async function openInServiceTab(p) {
  try {
    const existing = state.svcViews[p.serviceId]
    if (existing) existing.__hubPendingUrl = p.url
    activateTab('svc:' + p.serviceId, 'user')
    const wv = state.svcViews[p.serviceId]
    if (!wv) return false
    const svc = state.cfg.services.find(s => s.id === p.serviceId)
    // Очередь уже поставила именно эту ссылку — вторая навигация не нужна:
    // две конкурирующие загрузки и были причиной пустого экрана Telegram.
    const go = () => {
      if (requestedUrlReached(svc, wv, p.url)) return
      try { wv.loadURL(p.url) } catch {}
    }
    if (wv.getURL && wv.getURL() && wv.getURL() !== 'about:blank') go()
    else if (typeof wv.addEventListener === 'function') wv.addEventListener('dom-ready', go, { once: true })
    // Проверка и повтор — только Telegram: остальные сервисы открывают чат путём,
    // одной загрузки глубокой ссылки им достаточно (поведение не меняем).
    if (!svc || svc.id !== 'tg') return true
    return await settleTgDeepLink(wv, p.url)
  } catch { return false }
}
// Ссылка на ДРУГОЙ сервис приходит из main уже проверенной по origin;
// повторная проверка здесь — защита от устаревших/подменённых сообщений и
// гонки с настройками. Открываем в собственной вкладке сервиса, не навигируя
// текущий чужой webview.
function openConfiguredServiceUrl(serviceId, raw) {
  const svc = (state.cfg.services || []).find(s => s && s.id === serviceId)
  if (!svc || !isUrlOnServiceOrigin(svc, raw)) return false
  const existing = state.svcViews[svc.id]
  if (existing) existing.__hubPendingUrl = raw
  activateTab('svc:' + svc.id, 'user')
  const wv = state.svcViews[svc.id]
  if (!wv) return false
  // Очередь могла уже поставить эту ссылку — вторую навигацию не запускаем.
  const go = () => {
    if (typeof requestedUrlReached === 'function' && requestedUrlReached(svc, wv, raw)) return
    try { wv.loadURL(raw) } catch (e) {}
  }
  if (typeof wv.getURL === 'function' && wv.getURL() && wv.getURL() !== 'about:blank') go()
  else if (typeof wv.addEventListener === 'function') wv.addEventListener('dom-ready', go, { once: true })
  return true
}
// Постоянные уведомления оболочки: сбой загрузки гостевого сервиса и
// fallback на прямое соединение. Это не системные уведомления о сообщениях
// (notification-broker.js) и не короткий toast: причина должна оставаться на
// экране, пока сервис не загрузится, а «Повторить» перезапускает загрузку.
function serviceNoticeServiceName(payload) {
  const serviceId = String(payload?.serviceId || '')
  const services = state.cfg && Array.isArray(state.cfg.services) ? state.cfg.services : []
  const configured = services.find(svc => svc && svc.id === serviceId)
  return String((configured && configured.name) || payload?.serviceName || serviceId || 'Сервис')
}

function serviceNoticeText(entry) {
  if (!entry) return ''
  if (entry.type === 'proxy-fallback') {
    return 'прокси ' + String(entry.proxy || '') + ' недоступен — работаем напрямую. Проверьте прокси/сеть.'
  }
  if (entry.type === 'render-gone') {
    const reason = String(entry.reason || 'unknown')
    if (entry.role === 'pin') {
      return 'процесс чата завершился (' + reason + '). Нажмите «Повторить», чтобы открыть чат заново.'
    }
    if (entry.autoRetry === true && entry.exhausted !== true) {
      const attempt = Number(entry.attempt) || 0
      const max = Number(entry.maxAttempts) || 0
      const progress = attempt > 0 && max > 0 ? ' (попытка ' + attempt + ' из ' + max + ')' : ''
      return 'процесс сервиса завершился (' + reason + '). Восстанавливаем автоматически' + progress + '…'
    }
    if (entry.exhausted === true) {
      return 'процесс сервиса завершился (' + reason + '). Автоматически восстановить не удалось. Нажмите «Повторить».'
    }
    return 'процесс сервиса завершился (' + reason + '). Нажмите «Повторить», чтобы восстановить вкладку.'
  }
  const description = String(entry.errorDescription || '').trim()
  const numericCode = Number(entry.errorCode)
  const code = Number.isFinite(numericCode) && numericCode !== 0 ? 'код ' + numericCode : ''
  const detail = [description, code].filter(Boolean).join(', ')
  return 'не удалось загрузить сервис' + (detail ? ' (' + detail + ')' : '') + '. Проверьте прокси/сеть.'
}

function serviceNoticeEntries() {
  if (!state.serviceNotices || typeof state.serviceNotices !== 'object') state.serviceNotices = {}
  return state.serviceNotices
}

function applyServiceNotice(payload, render = true) {
  if (!payload || typeof payload !== 'object') return false
  const serviceId = String(payload.serviceId || '')
  if (!serviceId) return false
  const entries = serviceNoticeEntries()
  const current = entries[serviceId] || { serviceId }
  if (payload.type === 'load-error') {
    current.load = {
      type: 'load-error',
      errorCode: payload.errorCode,
      errorDescription: payload.errorDescription,
      url: payload.url,
      webContentsId: payload.webContentsId
    }
  } else if (payload.type === 'render-gone') {
    current.load = {
      type: 'render-gone',
      reason: typeof payload.reason === 'string' ? payload.reason.slice(0, 40) : 'unknown',
      exitCode: Number(payload.exitCode) || 0,
      role: payload.role === 'service' || payload.role === 'pin' ? payload.role : '',
      instance: typeof payload.instance === 'string' ? payload.instance.slice(0, 96) : '',
      webContentsId: Number(payload.webContentsId) || 0,
      autoRetry: payload.autoRetry === true,
      exhausted: payload.exhausted === true,
      attempt: Number(payload.attempt) || 0,
      maxAttempts: Number(payload.maxAttempts) || 0,
      retryInMs: Number(payload.retryInMs) || 0,
      failedAt: Number(payload.failedAt) || 0
    }
  } else if (payload.type === 'load-ok') {
    // Успешный документ снимает уведомление по сервису целиком.
    delete current.load
    delete current.proxy
    current.retrying = false
  } else if (payload.type === 'proxy-fallback') {
    current.proxy = {
      type: 'proxy-fallback',
      proxy: String(payload.proxy || ''),
      reason: String(payload.reason || 'unreachable')
    }
  } else if (payload.type === 'proxy-ok') {
    delete current.proxy
  } else {
    return false
  }
  if (!current.load && !current.proxy) delete entries[serviceId]
  else entries[serviceId] = current
  if (render) renderServiceNotices()
  return true
}

function replaceServiceNotices(list) {
  state.serviceNotices = {}
  for (const payload of Array.isArray(list) ? list : []) applyServiceNotice(payload, false)
  renderServiceNotices()
}

function renderServiceNotices() {
  if (typeof document === 'undefined') return
  const host = document.getElementById('service-notices')
  if (!host) return
  const entries = serviceNoticeEntries()
  const ids = Object.keys(entries).filter(id => entries[id] && (entries[id].load || entries[id].proxy))
  host.textContent = ''
  if (!ids.length) {
    host.classList.add('hidden')
    return
  }
  host.classList.remove('hidden')
  for (const id of ids) {
    const entry = entries[id]
    const item = document.createElement('div')
    item.className = 'service-notice'
    item.dataset.service = id
    item.setAttribute('role', 'alert')
    const text = document.createElement('span')
    text.className = 'service-notice-text'
    const messages = []
    if (entry.load) messages.push(serviceNoticeText(entry.load))
    if (entry.proxy) messages.push(serviceNoticeText({ ...entry.proxy, type: 'proxy-fallback' }))
    text.textContent = serviceNoticeServiceName({ serviceId: id }) + ': ' + messages.join(' ')
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.className = 'btn service-notice-retry'
    retry.textContent = entry.retrying ? 'Повторяем…' : 'Повторить'
    retry.disabled = entry.retrying === true
    retry.onclick = () => retryServiceNotice(id)
    item.append(text, retry)
    host.appendChild(item)
  }
}

async function retryServiceNotice(serviceId) {
  const entries = serviceNoticeEntries()
  const entry = entries[serviceId]
  if (!entry || entry.retrying) return false
  entry.retrying = true
  renderServiceNotices()
  try {
    if (!window.hub || typeof window.hub.retryServiceLoad !== 'function') return false
    const webContentsId = Number(entry.load && entry.load.webContentsId) || 0
    const result = await window.hub.retryServiceLoad({ serviceId, webContentsId })
    if (result && result.recreate) {
      const recovered = recoverGuestView({ ...result.recreate, manual: true })
      return recovered === true ? true : !!(result && result.ok === true)
    }
    return !!(result && result.ok === true)
  } catch (e) {
    return false
  } finally {
    const current = serviceNoticeEntries()[serviceId]
    if (current) {
      current.retrying = false
      renderServiceNotices()
    }
  }
}

function initServiceNotices() {
  try {
    if (!window.hub) return
    if (typeof window.hub.onServiceNotice === 'function') {
      window.hub.onServiceNotice(payload => { applyServiceNotice(payload) })
    }
    // Main присылает команду только на пересоздание упавшей вьюхи. Renderer
    // сверяет webContentsId/экземпляр и не трогает соседние сервисы/пины.
    if (typeof window.hub.onServiceRecover === 'function') {
      window.hub.onServiceRecover(payload => {
        try { recoverGuestView({ ...(payload || {}), auto: true }) } catch (e) {}
      })
    }
    if (typeof window.hub.getServiceNotices === 'function') {
      // Fallback мог сработать до подписки renderer: забираем снимок main.
      Promise.resolve(window.hub.getServiceNotices()).then(
        list => replaceServiceNotices(list),
        () => {}
      )
    }
  } catch (e) {}
}

function initServiceOpenListener() {
  try {
    if (!window.hub || typeof window.hub.onOpenService !== 'function') return
    window.hub.onOpenService(payload => {
      if (!payload || typeof payload.id !== 'string' || typeof payload.url !== 'string') return
      openConfiguredServiceUrl(payload.id, payload.url)
    })
  } catch (e) {}
}

/* ---------- Локальный send API: main → renderer → webview ---------- */
const SEND_API_SERVICE_IDS = ['mm', 'tg', 'max', 'ydx']
// Телемост: UI-код есть, но путь не подтверждён на живом стенде. Не отправляем
// «вслепую»: dispatcher честно возвращает NOT_VERIFIED до отдельной проверки.
const SEND_API_YDX_VERIFIED = true

function sendApiSafeDetail(value) {
  return typeof value === 'string' && /^[A-Z0-9_:-]{1,80}$/.test(value) ? value : undefined
}

function sendApiNormalizeGuest(raw) {
  let value = raw
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch (e) { return { ok: false, error: 'SEND_FAILED' } }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'SEND_FAILED' }
  if (value.ok === true) {
    const result = { ok: true }
    if (typeof value.messageId === 'string' && value.messageId && value.messageId.length <= 200) result.messageId = value.messageId
    return result
  }
  const candidate = typeof value.error === 'string' ? value.error : value.code
  const allowed = ['BAD_REQUEST', 'NOT_ALLOWED', 'NOT_FOUND', 'UNSUPPORTED_SERVICE', 'SEND_FAILED', 'TIMEOUT', 'RATE_LIMITED']
  const error = allowed.includes(candidate) ? candidate : 'SEND_FAILED'
  const result = { ok: false, error }
  const detail = sendApiSafeDetail(value.detail)
  if (detail) result.detail = detail
  return result
}

function sendApiView(serviceId) {
  const view = state.svcViews && state.svcViews[serviceId]
  if (!view || view.isConnected === false || typeof view.executeJavaScript !== 'function') return null
  return view
}

function sendApiExec(view, source, timeoutMs) {
  return new Promise(resolve => {
    let settled = false
    const done = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => done({ ok: false, error: 'TIMEOUT' }), Math.max(100, Number(timeoutMs) || 5000))
    Promise.resolve().then(() => view.executeJavaScript(source)).then(
      value => {
        if (typeof value === 'string' && /^\s*[\[{]/.test(value)) {
          try { done(JSON.parse(value)) } catch (e) { done(value) }
        } else done(value)
      },
      () => done({ ok: false, error: 'SEND_FAILED' })
    )
  })
}

function sendApiTarget(payload) {
  const body = payload && typeof payload === 'object' ? payload : {}
  if (body.pinId !== undefined && body.chatId !== undefined) return { error: 'BAD_REQUEST' }
  if (body.pinId !== undefined) {
    if (typeof body.pinId !== 'string' || !body.pinId) return { error: 'BAD_REQUEST' }
    const pin = (state.cfg.pinned || []).find(item => item && item.id === body.pinId)
    if (!pin) return { error: 'NOT_FOUND' }
    if (!SEND_API_SERVICE_IDS.includes(pin.serviceId)) return { error: 'UNSUPPORTED_SERVICE' }
    return { service: pin.serviceId, pinId: pin.id, pin }
  }
  if (typeof body.service !== 'string' || !SEND_API_SERVICE_IDS.includes(body.service)) {
    return { error: body.service ? 'UNSUPPORTED_SERVICE' : 'BAD_REQUEST' }
  }
  if (typeof body.chatId !== 'string' || !body.chatId.trim() || body.chatId.length > 512) return { error: 'BAD_REQUEST' }
  return { service: body.service, chatId: body.chatId }
}

function sendApiFinish(target, raw) {
  const result = sendApiNormalizeGuest(raw)
  if (!result.ok) return result
  return {
    ok: true,
    status: 'sent',
    service: target.service,
    ...(target.pinId !== undefined ? { pinId: target.pinId } : { chatId: target.chatId }),
    ...(result.messageId ? { messageId: result.messageId } : {})
  }
}

async function sendApiMm(target, text, files = []) {
  const view = sendApiView('mm')
  if (!view) return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
  let request
  if (target.pinId !== undefined) {
    const route = typeof __chatHubMmParseRoute === 'function' ? __chatHubMmParseRoute(target.pin.url) : null
    if (!route) return { ok: false, error: 'NOT_FOUND' }
    request = { route, text, files }
  } else {
    if (!/^[A-Za-z0-9]{1,64}$/.test(String(target.chatId || ''))) return { ok: false, error: 'BAD_REQUEST' }
    request = { channelId: target.chatId, text, files }
  }
  const source = '(function(){const resolve=' + __chatHubMmResolveChannel.toString() +
    ';const __chatHubMmResolveTarget=' + __chatHubMmResolveTarget.toString() +
    ';return (' + __chatHubMmSend.toString() + ')(' + JSON.stringify(request) + ',resolve)})()'
  return sendApiNormalizeGuest(await sendApiExec(view, source, 30000))
}

async function sendApiMmRead(target, limit) {
  const view = sendApiView('mm')
  if (!view) return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
  let request
  if (target.pinId !== undefined) {
    const route = typeof __chatHubMmParseRoute === 'function' ? __chatHubMmParseRoute(target.pin.url) : null
    if (!route) return { ok: false, error: 'NOT_FOUND' }
    request = { route, limit }
  } else {
    if (!/^[A-Za-z0-9]{1,64}$/.test(String(target.chatId || ''))) return { ok: false, error: 'BAD_REQUEST' }
    request = { channelId: target.chatId, limit }
  }
  const source = '(function(){const resolve=' + __chatHubMmResolveChannel.toString() +
    ';const __chatHubMmResolveTarget=' + __chatHubMmResolveTarget.toString() +
    ';return (' + __chatHubMmRead.toString() + ')(' + JSON.stringify(request) + ',resolve)})()'
  const raw = await sendApiExec(view, source, 30000)
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'SEND_FAILED' }
  if (raw.ok !== true) return sendApiNormalizeGuest(raw)
  return { ok: true, messages: Array.isArray(raw.messages) ? raw.messages : [] }
}

function sendApiTgHash(raw) {
  let value = String(raw || '').trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      if (url.protocol !== 'https:' || url.hostname !== 'web.telegram.org') return ''
      value = url.hash
    } catch (e) { return '' }
  }
  if (!value.startsWith('#') && /^(?:@?[A-Za-z0-9_]+|-?\d+)$/.test(value)) value = '#' + value
  return /^#(?:@?[A-Za-z0-9_]+|-?\d+)$/.test(value) ? value : ''
}

// Опции проверки личности для pinned-цели: сохранённый peer (если он есть) и
// обязательный title. Для non-pinned @username peer будет разрешён через webk.
function sendApiTgOpenOptions(target) {
  if (!target || target.pinId === undefined) return {}
  const pin = target.pin || {}
  const options = { requireTitle: true }
  let saved = ''
  try { saved = String((state.tgPeerOf || {})[pin.id] || '') } catch (e) {}
  if (!saved) {
    try {
      const key = String((state.tgIdentityKeys || {})[pin.id] || '')
      const parts = key.split(':')
      const username = (String(pin.url || '').match(/#@([A-Za-z0-9_]+)$/) || [])[1] || ''
      if (parts.length === 3 && username && parts[1].toLowerCase() === username.toLowerCase() && /^[1-9]\d*$/.test(parts[2])) {
        saved = parts[2]
      }
    } catch (e) {}
  }
  if (/^-?\d+$/.test(saved)) options.peerId = saved
  return options
}

async function sendApiTgOpen(view, hash, title, url, options) {
  if (typeof __chatHubTgAwaitPeer !== 'function' || typeof __chatHubTgIdentity !== 'function' ||
      typeof __chatHubTgClickRow !== 'function' || typeof __chatHubTgClickAllChats !== 'function') {
    return { ok: false, error: 'SEND_FAILED', detail: 'TG_HELPERS_MISSING' }
  }
  const opts = options && typeof options === 'object' ? options : {}
  const wanted = hash.replace(/^#/, '')
  const numeric = /^-?[0-9]+$/.test(wanted)
  const username = /^@[a-z0-9_]+$/i.test(wanted)
  if (!numeric && !username) return { ok: false, error: 'BAD_REQUEST', detail: 'BAD_TARGET' }
  const requireTitle = opts.requireTitle === true
  const wantTitle = String(title || '').replace(/\s+/g, ' ').trim().toLowerCase()
  if (requireTitle && !wantTitle) return { ok: false, error: 'BAD_REQUEST', detail: 'TG_PIN_TITLE_REQUIRED' }
  let expectedPeerId = numeric ? wanted : ''
  if (numeric && typeof opts.peerId === 'string' && /^-?[0-9]+$/.test(opts.peerId) && opts.peerId !== wanted) {
    return { ok: false, error: 'SEND_FAILED', detail: 'TG_IDENTITY_MISMATCH' }
  }
  if (!expectedPeerId && typeof opts.peerId === 'string' && /^-?[0-9]+$/.test(opts.peerId)) expectedPeerId = opts.peerId
  if (username && !expectedPeerId) {
    // Non-pinned @username: без разрешения в конкретный peer отправлять
    // нельзя — иначе достаточно любого открытого числового чата.
    if (typeof __chatHubTgResolveUsername !== 'function') {
      return { ok: false, error: 'SEND_FAILED', detail: 'TG_IDENTITY_UNVERIFIED' }
    }
    let resolved = null
    try {
      resolved = await sendApiExec(view, '(' + __chatHubTgResolveUsername.toString() + ')(' +
        JSON.stringify(wanted) + ')', 2000)
    } catch (e) { resolved = null }
    if (!resolved || resolved.ok !== true || !/^[1-9]\d*$/.test(String(resolved.peerId || ''))) {
      return { ok: false, error: 'SEND_FAILED', detail: 'TG_IDENTITY_UNVERIFIED' }
    }
    expectedPeerId = String(resolved.peerId)
  }
  let loadAttempted = false
  let baseAttempted = false
  const clickAll = async () => {
    try { await sendApiExec(view, '(' + __chatHubTgClickAllChats.toString() + ')()', 2500) } catch (e) {}
  }
  const clickRow = async () => await sendApiExec(view, '(' + __chatHubTgClickRow.toString() + ')(' +
    JSON.stringify(wanted) + ',' + JSON.stringify(title || '') + ',12)', 6000)
  const reopen = async () => {
    let clicked = await clickRow()
    if (clicked && clicked.ok === true) return
    await clickAll()
    clicked = await clickRow()
    if (clicked && clicked.ok === true) return
    // Архивный чат или уведённый фильтр: возвращаем основной список (корень k/,
    // где есть строка ARCHIVE-DIALOG) и пробуем ещё раз без clickAll.
    if (!baseAttempted && typeof view.loadURL === 'function') {
      baseAttempted = true
      try { await view.loadURL('https://web.telegram.org/k/') } catch (e) {}
      await new Promise(resolve => setTimeout(resolve, 2500))
      clicked = await clickRow()
      if (clicked && clicked.ok === true) return
    }
    if (!loadAttempted && typeof view.loadURL === 'function') {
      loadAttempted = true
      try { await view.loadURL(url) } catch (e) {}
    }
  }
  await reopen()
  const peer = await __chatHubTgAwaitPeer({
    budgetMs: 15000,
    current: () => true,
    probe: async () => {
      const raw = await sendApiExec(view, '(' + __chatHubTgIdentity.toString() + ')()', 2000)
      if (!raw || typeof raw !== 'object' || raw.ok === false) return { failed: true }
      const actualHash = String(raw.hash || '').toLowerCase()
      const hashMatch = actualHash === '#' + wanted.toLowerCase()
      const peerId = String(raw.peerId || '')
      const peerIdNumeric = /^-?[0-9]+$/.test(peerId)
      const openTitle = String(raw.title || '').replace(/\s+/g, ' ').trim().toLowerCase()
      // Pinned: сохранённый title обязателен и должен совпасть. Non-pinned:
      // прежнее правило — известный title не должен указывать на другой чат.
      const titleOk = requireTitle
        ? (!!wantTitle && !!openTitle && openTitle === wantTitle)
        : (!wantTitle || !openTitle || openTitle === wantTitle)
      // webk после открытия @username ставит числовой hash (#7246192372),
      // поэтому равенство hash невозможно. Личность подтверждаем только
      // совпадением с заранее разрешённым peerId (а для pinned — и title).
      const peerIdentity = username && peerIdNumeric && peerId === expectedPeerId && titleOk
      return {
        hashMatch: hashMatch || peerIdentity,
        peerId,
        peerOk: !!peerId && (numeric ? peerId === wanted : peerIdentity),
        peerMatch: numeric && peerId === wanted,
        coherent: hashMatch && !!peerId
      }
    },
    reopen
  })
  if (peer && peer.ok === true) return { ok: true }
  const code = peer && peer.code
  if (code === 'TG_PEER_NOT_READY') return { ok: false, error: 'TIMEOUT', detail: code }
  return { ok: false, error: 'SEND_FAILED', detail: typeof code === 'string' ? code : 'TG_OPEN_FAILED' }
}

async function sendApiFileInputFallback(view, requestId) {
  try {
    if (!requestId || typeof window === 'undefined' || !window.hub ||
        typeof window.hub.sendApiSetFileInput !== 'function') return false
    if (!view || typeof view.getWebContentsId !== 'function') return false
    const webContentsId = view.getWebContentsId()
    if (!Number.isSafeInteger(webContentsId) || webContentsId <= 0) return false
    const result = await window.hub.sendApiSetFileInput({ requestId, webContentsId })
    return !!(result && result.ok === true)
  } catch (e) { return false }
}

async function sendApiTg(target, text, files = [], requestId = '') {
  const view = sendApiView('tg')
  if (!view) return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
  const rawTarget = target.pinId !== undefined ? target.pin.url : target.chatId
  const hash = sendApiTgHash(rawTarget)
  if (!hash) return { ok: false, error: 'BAD_REQUEST', detail: 'BAD_TARGET' }
  const url = target.pinId !== undefined ? target.pin.url : 'https://web.telegram.org/k/' + hash
  const opened = await sendApiTgOpen(view, hash, target.pinId !== undefined ? target.pin.title : '', url,
    sendApiTgOpenOptions(target))
  if (!opened.ok) return opened
  const request = { service: 'tg', text, files, timeoutMs: 20000 }
  const invoke = payload => sendApiExec(view, '(' + __chatHubUiSend.toString() + ')(' + JSON.stringify(payload) + ')', 25000)
  let raw = sendApiNormalizeGuest(await invoke(request))
  if (!raw.ok && files.length && ['DATA_TRANSFER_UNAVAILABLE', 'FILE_ATTACH_FAILED', 'FILE_INPUT_NOT_FOUND'].includes(raw.detail)) {
    if (await sendApiFileInputFallback(view, requestId)) {
      raw = sendApiNormalizeGuest(await invoke({ ...request, skipAttach: true }))
    }
  }
  return raw
}

// Чтение TG: открываем чат (webk может пометить его прочитанным) и читаем
// уже отрисованное окно ленты штатным экстрактором __chatHubTgReadWindow.
async function sendApiTgRead(target, limit) {
  const view = sendApiView('tg')
  if (!view) return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
  const rawTarget = target.pinId !== undefined ? target.pin.url : target.chatId
  const hash = sendApiTgHash(rawTarget)
  if (!hash) return { ok: false, error: 'BAD_REQUEST', detail: 'BAD_TARGET' }
  const url = target.pinId !== undefined ? target.pin.url : 'https://web.telegram.org/k/' + hash
  const opened = await sendApiTgOpen(view, hash, target.pinId !== undefined ? target.pin.title : '', url,
    sendApiTgOpenOptions(target))
  if (!opened.ok) return opened
  const source = '(function(){var read=' + __chatHubTgReadWindow.toString() +
    ';var feed=document.querySelector("#column-center .bubbles-scrollable")||' +
    'document.querySelector(".bubbles-scrollable")||document.querySelector(".bubbles");' +
    'var title=document.querySelector(".top .peer-title,.topbar .peer-title,.chat-info .peer-title");' +
    'try{return read(feed,title?String(title.textContent||"").trim():"")}catch(e){return {ok:false,code:"READ_FAILED"}}})()'
  const raw = await sendApiExec(view, source, 10000)
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'SEND_FAILED' }
  if (raw.ok !== true) {
    if (raw.code === 'NO_MESSAGES') return { ok: true, messages: [], sideEffect: 'may-mark-read' }
    return { ok: false, error: 'SEND_FAILED' }
  }
  const items = Array.isArray(raw.messages) ? raw.messages : []
  const start = Math.max(0, items.length - limit)
  const messages = []
  for (let index = start; index < items.length; index++) {
    const item = items[index] && typeof items[index] === 'object' ? items[index] : {}
    const text = typeof item.text === 'string' ? item.text : ''
    if (!text || /^\[Фото: изображение не выгружено\]$/.test(text)) continue
    let ts = typeof __chatHubTgEpochStamp === 'function' ? __chatHubTgEpochStamp(item.ts) : null
    if (!ts && typeof __chatHubTgStamp === 'function') {
      const parsed = __chatHubTgStamp(item.date, item.time, Date.now())
      if (parsed && parsed.timestamp) ts = parsed.timestamp
    }
    messages.push({
      id: typeof item.mid === 'string' && item.mid ? item.mid : 'tg:' + hash.replace(/^#/, '') + ':' + index,
      ts: ts || '',
      author: typeof item.author === 'string' ? item.author : '',
      out: item.out === true,
      text
    })
  }
  return { ok: true, messages, sideEffect: 'may-mark-read' }
}

function sendApiMaxUrl(raw) {
  let value = String(raw || '').trim()
  if (/^-?\d+$/.test(value)) value = 'https://web.max.ru/' + value
  else if (/^\/-?\d+\/?$/.test(value)) value = 'https://web.max.ru' + value
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== 'web.max.ru' || url.port ||
        url.username || url.password || url.search || url.hash) return ''
    if (!/^\/-?\d+\/?$/.test(url.pathname)) return ''
    return 'https://web.max.ru' + url.pathname.replace(/\/+$/, '')
  } catch (e) { return '' }
}

async function sendApiMaxWait(view, url) {
  const wanted = sendApiMaxUrl(url)
  const deadline = Date.now() + 15000
  const source = '(function(){try{return {href:String(location.href||""),ready:String(document.readyState||""),' +
    'history:document.querySelectorAll(".history").length}}catch(e){return null}})()'
  while (Date.now() < deadline) {
    const info = await sendApiExec(view, source, 2000)
    if (info && typeof info === 'object' && sendApiMaxUrl(info.href) === wanted && info.ready === 'complete') {
      return { ok: true }
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  return { ok: false, error: 'TIMEOUT', detail: 'MAX_CHAT_TIMEOUT' }
}

// MAX: многострочный ввод. execCommand('insertText') в Lexical-редакторе MAX
// склеивает строки без переносов, поэтому строки вводим штатным вводом
// webview (insertText), а переводы строк — Shift+Enter через sendInputEvent.
async function sendApiMaxPrefill(view, text) {
  if (typeof view.insertText !== 'function' || typeof view.sendInputEvent !== 'function') {
    return { ok: false, error: 'SEND_FAILED', detail: 'INPUT_UNAVAILABLE' }
  }
  const read = async () => await sendApiExec(view,
    "(()=>{const c=document.querySelector('.contenteditable, [contenteditable]'); return c ? String(c.innerText || '') : null})()", 3000)
  const normStr = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  const deadlineAt = Date.now() + 12000
  let before = await read()
  while (before === null && Date.now() < deadlineAt) {
    await new Promise(resolve => setTimeout(resolve, 250))
    before = await read()
  }
  if (before === null) return { ok: false, error: 'SEND_FAILED', detail: 'COMPOSER_NOT_FOUND' }
  if (normStr(before)) return { ok: false, error: 'SEND_FAILED', detail: 'COMPOSER_NOT_EMPTY' }
  const focused = await sendApiExec(view,
    "(()=>{const c=document.querySelector('.contenteditable, [contenteditable]'); if (!c) return false; c.focus(); return true})()", 3000)
  if (focused !== true) return { ok: false, error: 'SEND_FAILED', detail: 'COMPOSER_NOT_FOUND' }
    const lines = String(text).split(String.fromCharCode(13)).join('').split(String.fromCharCode(10))
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) view.insertText(lines[i])
    if (i < lines.length - 1) view.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['shift'] })
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  await new Promise(resolve => setTimeout(resolve, 150))
  let after = await read()
  const verifyBy = Date.now() + 3000
  while (normStr(after) !== normStr(text) && Date.now() < verifyBy) {
    await new Promise(resolve => setTimeout(resolve, 150))
    after = await read()
  }
  if (normStr(after) !== normStr(text)) return { ok: false, error: 'SEND_FAILED', detail: 'INPUT_FAILED' }
  return { ok: true }
}

// MAX: вложение через нативный диалог. Скрепка открывает popover («Фото или
// видео», «Файл», …), пункт «Файл» — системный диалог «Открытие». Клики шлём
// trusted-событиями webview.sendInputEvent; сам диалог заполняет main
// (PowerShell UIA/Win32) по путям из pending-запроса.
async function sendApiMaxAttachViaDialog(view, requestId) {
  if (typeof view.sendInputEvent !== 'function' || !requestId ||
      typeof window === 'undefined' || !window.hub ||
      typeof window.hub.sendApiFillDialog !== 'function') {
    return { ok: false, error: 'SEND_FAILED', detail: 'ATTACH_DIALOG_UNAVAILABLE' }
  }
  // Скрытая вкладка MAX: popover открывается и по sendInputEvent, но системный
  // диалог выбора файла Chromium в скрытой вьюхе не показывает. На время
  // вложения переключаем вкладку на svc:max и возвращаем прежнюю после.
  let prevTab = ''
  try {
    const visiblePane = document.querySelector('section[data-tab].visible')
    prevTab = visiblePane && visiblePane.dataset ? (visiblePane.dataset.tab || '') : ''
  } catch (e) { prevTab = '' }
  let switched = false
  if (prevTab && prevTab !== 'svc:max' && typeof activateTab === 'function') {
    try { activateTab('svc:max'); switched = true } catch (e) { switched = false }
    await new Promise(resolve => setTimeout(resolve, 700))
  }
  const restore = () => {
    if (switched && prevTab) { try { activateTab(prevTab) } catch (e) {} }
  }
  const clickAt = async point => {
    view.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    view.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    return true
  }
  const btnSource = "(()=>{const b=Array.from(document.querySelectorAll('button')).find(x=>x.getAttribute('aria-label')==='Загрузить файл'); if(!b) return null; const r=b.getBoundingClientRect(); if(!(r.width>0)||!(r.height>0)) return null; return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)}})()"
  let btn = null
  const btnDeadline = Date.now() + 12000
  while (Date.now() < btnDeadline) {
    btn = await sendApiExec(view, btnSource, 3000)
    if (btn && typeof btn === 'object') break
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  if (!btn || typeof btn !== 'object') { restore(); return { ok: false, error: 'SEND_FAILED', detail: 'ATTACH_BUTTON_NOT_FOUND' } }
  await clickAt(btn)
  await new Promise(resolve => setTimeout(resolve, 200))
  const itemSource = "(()=>{const b=Array.from(document.querySelectorAll('button')).find(x=>x.getAttribute('aria-label')==='Загрузить файл'); if(!b) return null; const d=document.getElementById(b.getAttribute('aria-controls')||''); if(!d) return null; const it=Array.from(d.querySelectorAll('button')).find(x=>x.innerText.trim()==='Файл'); if(!it) return null; const r=it.getBoundingClientRect(); return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)}})()"
  let item = null
  const itemDeadline = Date.now() + 4000
  while (Date.now() < itemDeadline) {
    await new Promise(resolve => setTimeout(resolve, 250))
    item = await sendApiExec(view, itemSource, 3000)
    if (item && typeof item === 'object') break
  }
  if (!item || typeof item !== 'object') { restore(); return { ok: false, error: 'SEND_FAILED', detail: 'ATTACH_MENU_ITEM_NOT_FOUND' } }
  await clickAt(item)
  let filled = null
  try {
    filled = await window.hub.sendApiFillDialog({ requestId, webContentsId: typeof view.getWebContentsId === 'function' ? view.getWebContentsId() : 0 })
  } catch (e) { filled = null }
  if (!filled || filled.ok !== true) {
    restore()
    return { ok: false, error: 'SEND_FAILED', detail: 'ATTACH_DIALOG_FAILED_' + String((filled && filled.detail) || (filled && filled.error) || 'NONE').slice(0, 40) }
  }
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const count = await sendApiExec(view, "document.querySelectorAll('[class*=attach i]').length", 2000)
    if (Number(count) > 0) { await new Promise(resolve => setTimeout(resolve, 1500)); restore(); return { ok: true } }
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  restore()
  return { ok: false, error: 'SEND_FAILED', detail: 'ATTACH_NOT_CONFIRMED' }
}

async function sendApiMax(target, text, files = [], requestId = '') {
  const view = sendApiView('max')
  if (!view) return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
  const rawTarget = target.pinId !== undefined ? target.pin.url : target.chatId
  const url = sendApiMaxUrl(rawTarget)
  if (!url) return { ok: false, error: 'BAD_REQUEST', detail: 'BAD_TARGET' }
  let current = ''
  try { current = typeof view.getURL === 'function' ? view.getURL() : '' } catch (e) {}
  if (sendApiMaxUrl(current) !== url) {
    if (typeof view.loadURL !== 'function') return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
    try { await view.loadURL(url) } catch (e) { return { ok: false, error: 'SEND_FAILED', detail: 'MAX_LOAD_FAILED' } }
  }
  const opened = await sendApiMaxWait(view, url)
  if (!opened.ok) return opened
  const multiline = !!(text && (text.indexOf(String.fromCharCode(10)) !== -1 || text.indexOf(String.fromCharCode(13)) !== -1))
  const needPrefill = multiline || (files.length > 0 && !!text)
  if (needPrefill) {
    const pre = await sendApiMaxPrefill(view, text)
    if (!pre.ok) return pre
  }
  let attachedViaDialog = false
  if (files.length) {
    const att = await sendApiMaxAttachViaDialog(view, requestId)
    if (!att.ok) return att
    attachedViaDialog = true
  }
  const guestFiles = attachedViaDialog ? [] : files
  // files-only через системный диалог: вложение уже в composer, поэтому гость
  // получает skipAttach=true; пустой запрос разрешён именно для этого случая.
  const request = { service: 'max', text: needPrefill ? '' : text, files: guestFiles, timeoutMs: 20000, prefilled: needPrefill, skipAttach: attachedViaDialog }
  const invoke = payload => sendApiExec(view, '(' + __chatHubUiSend.toString() + ')(' + JSON.stringify(payload) + ')', 25000)
  let raw = sendApiNormalizeGuest(await invoke(request))
  if (!attachedViaDialog && !raw.ok && files.length && ['DATA_TRANSFER_UNAVAILABLE', 'FILE_ATTACH_FAILED', 'FILE_INPUT_NOT_FOUND'].includes(raw.detail)) {
    if (await sendApiFileInputFallback(view, requestId)) {
      raw = sendApiNormalizeGuest(await invoke({ ...request, skipAttach: true }))
    }
  }
  return raw
}

// Чтение MAX: гарантируем URL чата, ждём ленту и читаем штатным
// __chatHubMaxReadWindow. Навигация может сделать чат прочитанным.
async function sendApiMaxRead(target, limit) {
  const view = sendApiView('max')
  if (!view) return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
  const rawTarget = target.pinId !== undefined ? target.pin.url : target.chatId
  const url = sendApiMaxUrl(rawTarget)
  if (!url) return { ok: false, error: 'BAD_REQUEST', detail: 'BAD_TARGET' }
  let current = ''
  try { current = typeof view.getURL === 'function' ? view.getURL() : '' } catch (e) {}
  if (sendApiMaxUrl(current) !== url) {
    if (typeof view.loadURL !== 'function') return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
    try { await view.loadURL(url) } catch (e) { return { ok: false, error: 'SEND_FAILED', detail: 'MAX_LOAD_FAILED' } }
  }
  const opened = await sendApiMaxWait(view, url)
  if (!opened.ok) return opened
  const source = '(function(){var read=' + __chatHubMaxReadWindow.toString() +
    ';try{return read(false)}catch(e){return {ok:false,code:"READ_FAILED"}}})()'
  let raw = await sendApiExec(view, source, 10000)
  const deadline = Date.now() + 8000
  while ((!raw || typeof raw !== 'object' || raw.ok !== true) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250))
    raw = await sendApiExec(view, source, 10000)
  }
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'SEND_FAILED' }
  if (raw.ok !== true) {
    if (raw.code === 'HISTORY_EMPTY' || raw.code === 'NO_MESSAGES') {
      return { ok: true, messages: [], sideEffect: 'may-mark-read' }
    }
    return { ok: false, error: 'SEND_FAILED' }
  }
  const items = Array.isArray(raw.messages) ? raw.messages : []
  const start = Math.max(0, items.length - limit)
  const pathname = (() => { try { return new URL(url).pathname } catch (e) { return '' } })()
  const messages = []
  for (let index = start; index < items.length; index++) {
    const item = items[index] && typeof items[index] === 'object' ? items[index] : {}
    const text = typeof item.text === 'string' ? item.text : ''
    if (!text || /^\[вложение(?::[^\]]*)?\]$/.test(text)) continue
    const ts = typeof __chatHubMaxStamp === 'function'
      ? __chatHubMaxStamp(item.date, item.time, item.dayOnly === true)
      : null
    const author = typeof item.author === 'string' ? item.author : ''
    messages.push({
      id: 'max:' + pathname + ':' + index,
      ts: ts || '',
      author,
      out: author === 'Я',
      text
    })
  }
  return { ok: true, messages, sideEffect: 'may-mark-read' }
}

// Яндекс (Телемост): чат открывается по ссылке пина (в т.ч. /user/<uuid>),
// ввод — ProseMirror-редактор (.ProseMirror), отправка — Enter через
// sendInputEvent (trusted). Проверено живьём 24.12.2026.
// Снимок исходящих узлов YDX с точным текстом: подтверждение отправки —
// рост числа таких узлов до/после Enter, а не подстрока в общем тексте
// страницы (она могла совпасть со старым сообщением).
function __chatHubYdxOutgoingSnapshot(wanted) {
  const norm = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  const target = norm(wanted)
  const ownSelectors = ['[class*="outgoing" i]', '[class*="is-out"]', '[data-direction="outgoing"]', '[data-outgoing="true"]']
  const textSelectors = ['[class*="message" i]', '[class*="text" i]']
  const seen = new Set()
  let count = 0
  let lastId = ''
  const clean = el => {
    try {
      if (!el) return ''
      if (typeof el.cloneNode === 'function') {
        const copy = el.cloneNode(true)
        if (copy && typeof copy.querySelectorAll === 'function') {
          copy.querySelectorAll('.time, .message-time, .meta, .reactions, .reaction, .tail')
            .forEach(node => { try { node.remove() } catch (e) {} })
        }
        return norm(copy && copy.textContent)
      }
      return norm(el.textContent)
    } catch (e) { return '' }
  }
  if (target) {
    for (const selector of ownSelectors) {
      let nodes = []
      try { nodes = Array.from(document.querySelectorAll(selector)) } catch (e) { nodes = [] }
      for (const node of nodes) {
        if (seen.has(node)) continue
        seen.add(node)
        let body = ''
        for (const textSelector of textSelectors) {
          let el = null
          try { el = typeof node.querySelector === 'function' ? node.querySelector(textSelector) : null } catch (e) {}
          if (!el && typeof node.matches === 'function') {
            try { if (node.matches(textSelector)) el = node } catch (e) {}
          }
          if (el) { body = clean(el); if (body) break }
        }
        if (!body) body = clean(node)
        if (body !== target) continue
        count += 1
        try { lastId = String(node.getAttribute('data-mid') || node.getAttribute('data-id') || '') } catch (e) {}
      }
    }
  }
  let draft = ''
  try {
    const composer = document.querySelector('.ProseMirror')
    draft = composer ? String(composer.innerText || '') : ''
  } catch (e) {}
  return { count, lastId, draft }
}

async function sendApiYdx(target, text, files = []) {
  if (SEND_API_YDX_VERIFIED !== true) return { ok: false, error: 'UNSUPPORTED_SERVICE', detail: 'NOT_VERIFIED' }
  if (files.length) return { ok: false, error: 'BAD_REQUEST', detail: 'FILES_UNSUPPORTED' }
  const view = sendApiView('ydx')
  if (!view) return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
  const rawTarget = target.pinId !== undefined ? target.pin.url : target.chatId
  let url = ''
  try {
    const parsed = new URL(String(rawTarget || ''))
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'telemost.yandex.ru') {
      return { ok: false, error: 'BAD_REQUEST', detail: 'BAD_TARGET' }
    }
    url = parsed.href
  } catch (e) { return { ok: false, error: 'BAD_REQUEST', detail: 'BAD_TARGET' } }
  let current = ''
  try { current = typeof view.getURL === 'function' ? view.getURL() : '' } catch (e) {}
  if (current !== url) {
    if (typeof view.loadURL !== 'function') return { ok: false, error: 'SEND_FAILED', detail: 'VIEW_NOT_READY' }
    try { await view.loadURL(url) } catch (e) { return { ok: false, error: 'SEND_FAILED', detail: 'YDX_LOAD_FAILED' } }
  }
  const readComposer = async () => await sendApiExec(view,
    "(()=>{const c=document.querySelector('.ProseMirror'); return c ? String(c.innerText || '') : null})()", 3000)
  const wanted = String(text).trim()
  let composer = await readComposer()
  const deadline = Date.now() + 15000
  while (composer === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 300))
    composer = await readComposer()
  }
  if (composer === null) return { ok: false, error: 'SEND_FAILED', detail: 'COMPOSER_NOT_FOUND' }
  const ydxEmpty = v => { const t = String(v == null ? '' : v).trim(); return !t || t === 'Сообщение…' }
  if (!ydxEmpty(composer)) return { ok: false, error: 'SEND_FAILED', detail: 'COMPOSER_NOT_EMPTY' }
  const focused = await sendApiExec(view,
    "(()=>{const c=document.querySelector('.ProseMirror'); if (!c) return false; c.focus(); return true})()", 3000)
  if (focused !== true) return { ok: false, error: 'SEND_FAILED', detail: 'COMPOSER_NOT_FOUND' }
  const lines = String(text).split(String.fromCharCode(13)).join('').split(String.fromCharCode(10))
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) view.insertText(lines[i])
    if (i < lines.length - 1) view.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['shift'] })
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  await new Promise(resolve => setTimeout(resolve, 150))
  let typed = await readComposer()
  const verifyBy = Date.now() + 3000
  while (String(typed || '').trim() !== wanted && Date.now() < verifyBy) {
    await new Promise(resolve => setTimeout(resolve, 150))
    typed = await readComposer()
  }
  if (String(typed || '').trim() !== wanted) return { ok: false, error: 'SEND_FAILED', detail: 'INPUT_FAILED' }
  if (typeof __chatHubYdxOutgoingSnapshot !== 'function') {
    return { ok: false, error: 'SEND_FAILED', detail: 'CONFIRM_HELPER_MISSING' }
  }
  const snapshotSource = '(' + __chatHubYdxOutgoingSnapshot.toString() + ')(' + JSON.stringify(wanted) + ')'
  let before = { count: 0, lastId: '' }
  try {
    const rawBefore = await sendApiExec(view, snapshotSource, 3000)
    const parsed = typeof rawBefore === 'string' ? JSON.parse(rawBefore) : rawBefore
    if (parsed && Number.isFinite(Number(parsed.count))) {
      before = { count: Number(parsed.count), lastId: String(parsed.lastId || '') }
    }
  } catch (e) {}
  view.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
  view.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
  const confirmBy = Date.now() + 12000
  while (Date.now() < confirmBy) {
    const raw = await sendApiExec(view, snapshotSource, 3000)
    let st = null
    try { st = typeof raw === 'string' ? JSON.parse(raw) : raw } catch (e) { st = null }
    // Успех — только НОВЫЙ исходящий узел с нужным текстом. Подстрока в
    // истории могла совпасть со старым сообщением и давала ложный успех.
    if (st && Number(st.count) > before.count && String(st.draft || '').trim() !== wanted) {
      const result = { ok: true }
      const messageId = String(st.lastId || '')
      if (messageId) result.messageId = messageId
      return result
    }
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  return { ok: false, error: 'TIMEOUT', detail: 'CONFIRM_TIMEOUT' }
}

function sendApiNormalizeFiles(raw) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.length > 5) return null
  const files = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null
    if (typeof item.name !== 'string' || !item.name || item.name.length > 255) return null
    if (typeof item.base64 !== 'string') return null
    const mime = typeof item.mime === 'string' && item.mime.length <= 120 ? item.mime : 'application/octet-stream'
    files.push({ name: item.name, mime, base64: item.base64 })
  }
  return files
}

async function sendApiReadRequest(body) {
  const limit = Number.isSafeInteger(body.limit) && body.limit >= 1 && body.limit <= 200 ? body.limit : 20
  const target = sendApiTarget(body)
  if (target.error) return { ok: false, error: target.error }
  if (target.service === 'ydx') return { ok: false, error: 'UNSUPPORTED_SERVICE' }
  let result
  if (target.service === 'mm') result = await sendApiMmRead(target, limit)
  else if (target.service === 'tg') result = await sendApiTgRead(target, limit)
  else if (target.service === 'max') result = await sendApiMaxRead(target, limit)
  else result = { ok: false, error: 'UNSUPPORTED_SERVICE' }
  if (!result || result.ok !== true) {
    const normalized = sendApiNormalizeGuest(result)
    return normalized.ok ? { ok: false, error: 'SEND_FAILED' } : normalized
  }
  return {
    ok: true,
    messages: Array.isArray(result.messages) ? result.messages : [],
    ...(result.sideEffect === 'may-mark-read' ? { sideEffect: 'may-mark-read' } : {})
  }
}

async function sendApiHandleRequest(payload, requestId = '') {
  const body = payload && typeof payload === 'object' ? payload : {}
  if (body.action === 'read') return sendApiReadRequest(body)
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  const files = sendApiNormalizeFiles(body.files)
  if (files === null || text.length > 4000 || (!text && files.length === 0)) {
    return { ok: false, error: 'BAD_REQUEST' }
  }
  const target = sendApiTarget(body)
  if (target.error) return { ok: false, error: target.error }
  // YDX-отправка вложений не реализована: не принимаем files, чтобы API не
  // сообщал об успехе с filesCount, хотя вложение никуда не ушло.
  if (target.service === 'ydx' && files.length) {
    return { ok: false, error: 'BAD_REQUEST', detail: 'FILES_UNSUPPORTED' }
  }
  if (body.dryRun === true) {
    return {
      ok: true,
      status: 'dry-run',
      target: {
        service: target.service,
        ...(target.pinId !== undefined ? { pinId: target.pinId } : { chatId: target.chatId }),
        ...(target.pinId !== undefined && target.pin.title ? { title: target.pin.title } : {})
      }
    }
  }
  let result
  if (target.service === 'mm') result = await sendApiMm(target, text, files)
  else if (target.service === 'tg') result = await sendApiTg(target, text, files, requestId)
  else if (target.service === 'max') result = await sendApiMax(target, text, files, requestId)
  else if (target.service === 'ydx') result = await sendApiYdx(target, text, files)
  else result = { ok: false, error: 'UNSUPPORTED_SERVICE' }
  return sendApiFinish(target, result)
}

function initSendApiBridge() {
  try {
    if (!window.hub || typeof window.hub.onSendApiRequest !== 'function' ||
        typeof window.hub.sendApiResult !== 'function') return
    window.hub.onSendApiRequest(request => {
      if (!request || typeof request.requestId !== 'string' || !request.payload) return
      const reply = result => {
        try { Promise.resolve(window.hub.sendApiResult(request.requestId, result)).catch(() => {}) } catch (e) {}
      }
      Promise.resolve().then(() => sendApiHandleRequest(request.payload, request.requestId)).then(
        result => reply(result),
        () => reply({ ok: false, error: 'SEND_FAILED' })
      )
    })
  } catch (e) {}
}
// hash TG-чата: #123, #@username, #-100…
function tgChatHash(url) {
  const m = String(url || '').match(/#([-\w@]+)/)
  return m ? m[1] : null
}
// Достигнут ли адрес, запрошенный кнопкой ↗. Telegram живёт по hash: без него
// открывается «Кому хотите написать», поэтому сверяем именно id/username.
// Остальным сервисам hash не нужен — сравниваем href без завершающего слэша.
function requestedUrlReached(svc, wv, target) {
  const current = wv && typeof wv.getURL === 'function' ? String(wv.getURL() || '') : ''
  if (!current) return false
  if (svc && svc.id === 'tg') {
    const want = tgChatHash(target)
    return !!want && tgChatHash(current) === want
  }
  const norm = url => {
    const s = String(url || '')
    const at = s.indexOf('#')
    const head = at >= 0 ? s.slice(0, at) : s
    return head.replace(/\/+$/, '') + (at >= 0 ? s.slice(at) : '')
  }
  return norm(current) === norm(target)
}
// Ждём события загрузки webview не дольше timeoutMs; false по таймауту/сбою.
function waitForServiceLoad(wv, timeoutMs) {
  return new Promise(resolve => {
    let settled = false
    let timer = null
    const done = ok => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { wv.removeEventListener('did-finish-load', finish) } catch {}
      try { wv.removeEventListener('did-fail-load', fail) } catch {}
      try { wv.removeEventListener('did-navigate-in-page', finish) } catch {}
      resolve(ok)
    }
    const finish = () => done(true)
    const fail = () => done(false)
    try {
      if (typeof wv.addEventListener !== 'function') return done(false)
      wv.addEventListener('did-finish-load', finish)
      wv.addEventListener('did-fail-load', fail)
      wv.addEventListener('did-navigate-in-page', finish)
      timer = setTimeout(() => done(false), timeoutMs)
    } catch { done(false) }
  })
}
// Один повтор глубокой ссылки TG, если hash не удержался (базовая загрузка
// успела позже). Ошибки глушим: ↗ не должен ронять обработчик клика.
async function settleTgDeepLink(wv, target) {
  if (!wv) return false
  if (requestedUrlReached({ id: 'tg' }, wv, target)) return true
  if (!(await waitForServiceLoad(wv, 5000))) return false
  if (requestedUrlReached({ id: 'tg' }, wv, target)) return true
  try { wv.loadURL(target) } catch { return false }
  if (!(await waitForServiceLoad(wv, 5000))) return false
  return requestedUrlReached({ id: 'tg' }, wv, target)
}
// Сравнение адресов документа — renderer-core/webview-lifecycle.js: очередь и
// ожидание навигации используют одно правило (нормализованный href).
function sameViewUrl(current, target) {
  return ChatHubWebviewLifecycle.sameViewUrl(current, target)
}
function waitForViewReload(wv, start, expectedUrl) {
  const begin = typeof start === 'function' ? start : () => wv.reload()
  return new Promise(resolve => {
    let settled = false
    let timer = null
    const done = ok => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { wv.removeEventListener('did-finish-load', finish) } catch {}
      try { wv.removeEventListener('did-fail-load', fail) } catch {}
      try { wv.removeEventListener('did-navigate-in-page', inPage) } catch {}
      resolve(ok)
    }
    const finish = event => { if (event?.isMainFrame !== false) done(true) }
    const fail = event => { if (event?.isMainFrame !== false) done(false) }
    const inPage = event => {
      if (!expectedUrl || event?.isMainFrame === false) return
      let navigated = event?.url
      if (!navigated && typeof wv.getURL === 'function') navigated = wv.getURL()
      if (sameViewUrl(navigated, expectedUrl)) done(true)
    }
    try {
      if (typeof wv.addEventListener !== 'function' || typeof wv.removeEventListener !== 'function') return done(false)
      wv.addEventListener('did-finish-load', finish)
      wv.addEventListener('did-fail-load', fail)
      wv.addEventListener('did-navigate-in-page', inPage)
      timer = setTimeout(() => done(false), 15000)
      const pending = begin()
      if (pending && typeof pending.then === 'function') Promise.resolve(pending).catch(() => done(false))
    } catch { done(false) }
  })
}
async function reloadOriginalView(wv, url) {
  if (!wv || !url) return false
  try {
    const target = String(url)
    const current = typeof wv.getURL === 'function' ? wv.getURL() : ''
    if (sameViewUrl(current, target) && typeof wv.reload === 'function') {
      return await waitForViewReload(wv)
    }
    return await waitForViewReload(wv, () => wv.loadURL(target), target)
  } catch { return false }
}
// Исходная страница сервиса. У Mattermost корень редиректит на последний
// канал, поэтому возвращаемся на /<team>/threads — там канал не открыт.
function serviceOriginUrl(svc, currentUrl) {
  const configured = String((svc && svc.url) || '')
  if (!svc || svc.id !== 'mm') return configured
  try {
    const base = new URL(configured)
    let team = ''
    try {
      const current = new URL(String(currentUrl || ''))
      if (current.origin === base.origin) team = current.pathname.split('/').filter(Boolean)[0] || ''
    } catch {}
    if (!team) team = base.pathname.split('/').filter(Boolean)[0] || ''
    return team ? base.origin + '/' + team + '/threads' : configured
  } catch { return configured }
}

// Текущий адрес вьюхи нужен только для имени команды Mattermost. Для остальных
// сервисов исходная не зависит от открытого чата.
function serviceOriginTarget(svc, currentUrl) {
  let current = currentUrl
  if (current === undefined) {
    const wv = svc && state.svcViews[svc.id]
    try { current = wv && typeof wv.getURL === 'function' ? wv.getURL() : '' } catch { current = '' }
  }
  return serviceOriginUrl(svc, current)
}

function serviceTabActive(svcId) {
  const pane = document.querySelector('section[data-tab="svc:' + svcId + '"]')
  return !!(pane && pane.classList && pane.classList.contains('visible'))
}

function cancelServiceOriginReturn(svcId) {
  const timers = state.svcOriginReturnTimers
  if (!timers || timers[svcId] === undefined) return false
  clearTimeout(timers[svcId])
  delete timers[svcId]
  return true
}

function armServiceOriginReturn(svc) {
  if (!svc || !SERVICE_ORIGIN_RETURN_SERVICE_IDS.includes(svc.id) || !svc.url) return false
  const wv = state.svcViews[svc.id]
  // Не создаём вьюху ради таймера: автовозврат нужен уже существующей вкладке.
  if (!wv || wv.isConnected === false || serviceTabActive(svc.id)) return false
  if (!state.svcOriginReturnTimers) state.svcOriginReturnTimers = {}
  if (state.svcOriginReturnTimers[svc.id] !== undefined) return false
  state.svcOriginReturnTimers[svc.id] = setTimeout(() => {
    delete state.svcOriginReturnTimers[svc.id]
    returnInactiveServiceToOrigin(svc.id).catch(() => {})
  }, SERVICE_ORIGIN_RETURN_DELAY_MS)
  return true
}

function syncServiceOriginReturnTimers(activeId) {
  const services = (state.cfg && state.cfg.services) || []
  for (const svc of services) {
    if (!SERVICE_ORIGIN_RETURN_SERVICE_IDS.includes(svc.id)) continue
    if (activeId === 'svc:' + svc.id) cancelServiceOriginReturn(svc.id)
    else armServiceOriginReturn(svc)
  }
}

async function returnInactiveServiceToOrigin(svcId) {
  const svc = ((state.cfg && state.cfg.services) || []).find(s => s.id === svcId)
  const wv = state.svcViews[svcId]
  if (!svc || !wv || wv.isConnected === false || serviceTabActive(svcId)) return false
  let current = ''
  try { current = typeof wv.getURL === 'function' ? String(wv.getURL() || '') : '' } catch {}
  const target = serviceOriginTarget(svc, current)
  if (!target || sameViewUrl(current, target)) return false
  return await reloadOriginalView(wv, target)
}

async function returnServiceToOrigin(svc) {
  const ok = await reloadOriginalView(state.svcViews[svc.id], serviceOriginTarget(svc))
  toast(ok ? 'Открыта исходная страница сервиса' : 'Не удалось открыть исходную страницу сервиса')
  return ok
}
async function returnPinToOrigin(p) {
  const ok = await reloadOriginalView(state.pinViews[p.id], p.url)
  toast(ok ? 'Открыта исходная страница чата' : 'Не удалось открыть исходную страницу чата')
  return ok
}
/* ---------- избранное на вкладке мессенджера ---------- */

// Совпадает ли запись избранного с чатом: mm — по slug канала, tg — по hash, max/ydx — по названию
function pinMatches(p, svc, url, title) {
  if (!p || p.serviceId !== svc.id) return false
  if (svc.id === 'mm') {
    try {
      const a = new URL(p.url), b = new URL(url)
      if (a.origin !== b.origin) return false
      const x = a.pathname.split('/').filter(Boolean).map(decodeURIComponent)
      const y = b.pathname.split('/').filter(Boolean).map(decodeURIComponent)
      if (x.length !== 3 || y.length !== 3 || !['channels', 'messages'].includes(x[1])) return false
      return x[1] === y[1] && x[2] === y[2] && (x[1] === 'messages' || x[0] === y[0])
    } catch { return false }
  }
  if (svc.id === 'tg') {
    const hOf = u => { const m = String(u).match(/#([-\w@]+)/); return m ? m[1] : null }
    return !!hOf(p.url) && hOf(p.url) === hOf(url)
  }
  if ((svc.id === 'max' || svc.id === 'ydx') && p.url && String(p.url).split('?')[0] !== String(svc.url).split('?')[0]) {
    // deep-link пины MAX/Телемоста сравниваем по URL
    return String(p.url).split('?')[0] === String(url || '').split('?')[0]
  }
  return !!title && String(p.title).trim() === String(title).trim()
}

// Кнопка ⭐/★ и счётчик избранного на вкладке мессенджера
async function updateSvcBar(svcId) {
  const svc = state.cfg.services.find(s => s.id === svcId)
  const sec = document.querySelector('section[data-tab="svc:' + svcId + '"]')
  const wv = state.svcViews[svcId]
  if (!svc || !sec || !wv) return
  const btn = sec.querySelector('.pin-current')
  const cnt = sec.querySelector('.fav-count')
  if (!btn) return
  if (cnt) {
    const n = favoritesOf(svcId).length
    cnt.textContent = n ? String(n) : ''
  }
  const url = wv.getURL()
  if (!url || url === 'about:blank' || (typeof isUrlOnServiceOrigin === 'function' && !isUrlOnServiceOrigin(svc, url))) {
    btn.textContent = '⭐ В избранное'
    btn.classList.remove('pinned')
    delete btn.dataset.pin
    return
  }
  let title = null
  try { title = await getChatName(svcId, wv) } catch {}
  const hit = state.cfg.pinned.find(p => pinMatches(p, svc, url, title))
  if (hit) {
    btn.textContent = '★ Убрать из избранного'
    btn.classList.add('pinned')
    btn.dataset.pin = hit.id
  } else {
    btn.textContent = '⭐ В избранное'
    btn.classList.remove('pinned')
    delete btn.dataset.pin
  }
}

function closeAllFavMenus() {
  document.querySelectorAll('.fav-menu').forEach(m => m.classList.add('hidden'))
}

// Меню избранного на вкладке мессенджера: клик по строке — открыть чат в этой вкладке, ✕ — убрать из избранного
function fillFavMenu(svcId, bar) {
  const m = bar.querySelector('.fav-menu')
  if (!m) return
  m.innerHTML = ''
  const favs = favoritesOf(svcId)
  if (!favs.length) {
    m.innerHTML = '<div class="fav-menu-empty">Пока ничего в избранном</div>'
    return
  }
  for (const p of favs) {
    const it = document.createElement('div')
    it.className = 'fav-menu-item'
    it.innerHTML = '<span class="fav-menu-title"></span>' +
      '<button class="icon-btn" title="Убрать из избранного">✕</button>'
    it.querySelector('.fav-menu-title').textContent = p.title
    it.querySelector('.fav-menu-title').title = p.url
    it.onclick = (e) => {
      if (e.target.closest('.icon-btn')) return
      closeAllFavMenus()
      // на вкладке самого мессенджера открываем чат напрямую по ссылке
      const wv = state.svcViews[svcId]
      if (wv) { try { const pr = wv.loadURL(p.url); if (pr && pr.catch) pr.catch(() => {}) } catch (e) {} }
    }
    it.querySelector('.icon-btn').onclick = async (e) => {
      e.stopPropagation()
      await removePin(p.id)
      fillFavMenu(svcId, bar)
      updateSvcBar(svcId)
    }
    m.appendChild(it)
  }
}

/* ---------- непрочитанные и упоминания ---------- */

// Пин можно связать с pid строки TG, только если pid стоит в URL пина
// (точное соответствие) или заголовок строки содержит значимое слово
// заголовка пина — иначе в кэш попадают чужие pid (один бот «обслуживал»
// 25 пинов: у всех его время и бейдж непрочитанных). Заголовок пина бывает
// обрезан («Абду» ← «Абдурахимов») — ищем вхождение фрагмента.
function applyTgIdentityObservation(pin, result) {
  if (/^https:\/\/web\.telegram\.org\/k\/#-?[1-9]\d*$/.test(pin.url || '')) {
    const numeric = result.dialogIdentity
    if (numeric?.kind === 'user' && numeric.source === 'webk-account-peer' &&
        pin.url === 'https://web.telegram.org/k/#' + numeric.peerId) {
      const bindings = state.tgIdentityKeys || (state.tgIdentityKeys = {})
      const key = `${numeric.accountId}::${numeric.peerId}`
      const previous = typeof bindings[pin.id] === 'string' ? bindings[pin.id] : ''
      if (previous !== key) {
        // Отсутствие прежней привязки — холодный старт, а не смена identity.
        if (previous) {
          for (const field of ['pinAvatars', 'tgPeerOf', 'unreadTotals', 'unreadTotalsAt', 'unreadDots',
            'unreadBaseC', 'unreadBaseM', 'prevUnread', 'lastMsgAt', 'lastMsgDayOnly', 'lastMsgSource',
            'lastMsgText', 'lastMsgPreview', 'msgAuth', 'liveAct', 'rankAct', '__prevLastMsgAt']) {
            if (state[field]) delete state[field][pin.id]
          }
          const row = document.querySelector('.chat-row[data-pin="' + pin.id + '"]')
          if (row) setRowAvatar(row, null)
        }
        bindings[pin.id] = key
        if (typeof scheduleActSave === 'function') scheduleActSave()
      }
    }
    const proof = result.messageIdentity, saved = state.lastMsgSource?.[pin.id]
    if (proof && pin.url === 'https://web.telegram.org/k/#' + proof.peerId && saved &&
        (saved.accountId !== proof.accountId || saved.peerId !== proof.peerId || saved.canonicalUrl !== pin.url)) {
      for (const field of ['lastMsgAt', 'lastMsgDayOnly', 'lastMsgSource', 'lastMsgText', 'liveAct', '__prevLastMsgAt']) {
        if (state[field]) delete state[field][pin.id]
      }
    }
    return
  }
  if (!result.identityScoped || !/^https:\/\/web\.telegram\.org\/k\/#@[A-Za-z0-9_]+$/.test(pin.url || '')) return
  const proof = result.identity
  const key = proof ? `${proof.accountId}:${proof.username}:${proof.peerId}` : ''
  const bindings = state.tgIdentityKeys || (state.tgIdentityKeys = {})
  const previous = typeof bindings[pin.id] === 'string' ? bindings[pin.id] : ''
  if (previous === key) return
  // Холодный старт: сохранённой привязки нет. Это НЕ смена identity, поэтому
  // кэши сохраняем; ключ запоминаем только для будущей инвалидации.
  if (!previous) {
    if (key) {
      bindings[pin.id] = key
      if (typeof scheduleActSave === 'function') scheduleActSave()
    }
    return
  }
  // A cold-start session binding is absent, but persisted source evidence can
  // preserve this exact timestamp once the same account/peer is reverified.
  const saved = state.lastMsgSource?.[pin.id]
  const preserveTime = proof && saved?.source === 'webk-top-message-cache' &&
    saved.canonicalUrl === pin.url && saved.accountId === proof.accountId &&
    saved.peerId === proof.peerId && saved.at === state.lastMsgAt?.[pin.id]
  bindings[pin.id] = key
  // No account-less images, counters, activity or authors survive rebinding.
  for (const field of ['pinAvatars', 'tgPeerOf', 'unreadTotals', 'unreadTotalsAt', 'unreadDots',
    'unreadBaseC', 'unreadBaseM', 'prevUnread', 'lastMsgAt', 'lastMsgDayOnly', 'lastMsgSource', 'lastMsgText', 'lastMsgPreview',
    'msgAuth', 'liveAct', 'rankAct', '__prevLastMsgAt']) {
    if (preserveTime && ['lastMsgAt', 'lastMsgDayOnly', 'lastMsgSource', 'lastMsgText'].includes(field)) continue
    if (state[field]) delete state[field][pin.id]
  }
  const row = document.querySelector('.chat-row[data-pin="' + pin.id + '"]')
  if (row) setRowAvatar(row, null)
  if (typeof scheduleActSave === 'function') scheduleActSave()
}

function tgPidSafe(pin, pid, rowTitle) {
  if (!pin || !pid) return false
  const upid = (String(pin.url || '').match(/#(-?\d+)/) || [])[1]
  if (upid) return String(upid) === String(pid)
  // п.19: пин с @username в ссылке получает pid ТОЛЬКО от собственного
  // username-поиска — общий title-матчинг не различает дубликаты названий
  if (/@([A-Za-z0-9_]{3,})/.test(String(pin.url || ''))) return false
  // D-08: legacy-URL без числового pid/username. Название чата больше не
  // является доказательством peer: совпадение слов могло закрепить чужой
  // pid, а переименование его стирало. Peer для таких пинов либо мигрирует
  // в canonical URL из уже восстановленного кэша, либо не кэшируется вовсе.
  return false
}

// Canonical numeric URL для TG-пира. Только такая форма не зависит от
// переименования и не требует title-эвристик.
function tgCanonicalNumericUrl(peerId) {
  const pid = String(peerId || '')
  return /^-?[1-9]\d*$/.test(pid) ? 'https://web.telegram.org/k/#' + pid : ''
}

// Legacy-пин: TG-ссылка без canonical numeric/username hash. Для неё
// восстановленный tgPeerOf — единственная связь с чатом, и её нельзя ни
// угадывать по title, ни терять при смене названия.
function tgLegacyPin(pin) {
  if (!pin || (pin.serviceId && pin.serviceId !== 'tg')) return false
  const url = String(pin.url || '')
  return !/^https:\/\/web\.telegram\.org\/k\/#(?:-?[1-9]\d*|@[A-Za-z0-9_]+)$/.test(url)
}

function saveMigratedPinConfig() {
  if (typeof saveConfig !== 'function') return
  try {
    const pending = saveConfig(state.cfg)
    if (pending && typeof pending.catch === 'function') pending.catch(() => {})
  } catch (e) {}
}

// Миграция legacy-пина на canonical numeric URL. Возвращает true только при
// реальной смене URL; повторный вызов на уже мигрированном пине — no-op.
function migrateLegacyTgPeer(pin, peerId) {
  if (!tgLegacyPin(pin)) return false
  const canonical = tgCanonicalNumericUrl(peerId)
  if (!canonical || pin.url === canonical) return false
  pin.url = canonical
  pin.key = (pin.serviceId || 'tg') + '|' + canonical
  saveMigratedPinConfig()
  return true
}

// Единая точка обновления tgPeerOf по наблюдению гостя. Возвращает
// 'migrated' | 'kept' | 'dropped' | 'ignored' (для тестов/диагностики).
function applyTgPeerCacheObservation(pin, observation) {
  if (!pin || !observation) return 'ignored'
  const saved = String((state.tgPeerOf || {})[pin.id] || '')
  const observed = String(observation.pid || '')
  if (observation.pidStale) {
    // Legacy: строка найдена по восстановленному peer, но название чата
    // изменилось. Peer точный, title — нет: сохраняем peer и мигрируем URL.
    if (saved && observed && saved === observed && tgLegacyPin(pin)) {
      state.tgPeerOf[pin.id] = saved
      return migrateLegacyTgPeer(pin, saved) ? 'migrated' : 'kept'
    }
    try { delete state.tgPeerOf[pin.id] } catch (e) {}
    return 'dropped'
  }
  if (!observation.pid || !observation.exact) return 'ignored'
  if (tgLegacyPin(pin)) {
    // Новых title-угадываний нет: мигрируем только уже восстановленный peer.
    if (!saved || saved !== observed) return 'ignored'
    state.tgPeerOf[pin.id] = saved
    return migrateLegacyTgPeer(pin, saved) ? 'migrated' : 'kept'
  }
  if (saved && saved !== observed) return 'ignored'
  if (!tgPidSafe(pin, observed, observation.rowTitle)) return 'ignored'
  state.tgPeerOf[pin.id] = observed
  return 'kept'
}

// One logical job per service/task. A deadline releases the scheduler, not the
// underlying Electron promise: unreadGuestCall keeps that physical call single-flight.

// Значимые поля подписи unread-задачи: сервис и его избранное. Поколение
// двигается только при их реальном изменении (зовётся из renderChatList), а не
// на каждый job.wait: фильтрация, сортировка и JSON.stringify ушли из горячего
// пути проверки актуальности задачи.
function noteUnreadSignatureFields() {
  const services = (((state.cfg && state.cfg.services) || []))
    .map(s => [s.id, s.url, s.name, s.partition, s.icon].join('\u0000')).join('\u0001')
  const pins = (((state.cfg && state.cfg.pinned) || []))
    .map(p => [p.id, p.serviceId, p.url, p.title].join('\u0000')).join('\u0001')
  const key = services + '\u0002' + pins
  if (state.unreadSignatureKey === key) return Number(state.cfgGeneration) || 0
  state.unreadSignatureKey = key
  state.unreadSignatureCache = null
  state.cfgGeneration = (Number(state.cfgGeneration) || 0) + 1
  return state.cfgGeneration
}

function unreadJobSignature(svcId, key) {
  const stats = typeof listPerfStats === 'function' ? listPerfStats() : null
  const active = (key === 'mm:read' || String(key).indexOf('read:') === 0) ? (state.activePinId || '') : ''
  const generation = Number(state.cfgGeneration) || 0
  const serviceCount = (((state.cfg && state.cfg.services) || [])).length
  const pinCount = (((state.cfg && state.cfg.pinned) || [])).length
  const cache = state.unreadSignatureCache || (state.unreadSignatureCache = new Map())
  const hit = cache.get(svcId)
  // Счётчики набора ловят появление/удаление сервиса или пина даже там, где
  // пересборка списка не успела объявить новое поколение (тестовые стенды).
  if (hit && hit.generation === generation && hit.active === active &&
      hit.serviceCount === serviceCount && hit.pinCount === pinCount) {
    if (stats) stats.signatureCacheHits += 1
    return hit.value
  }
  if (stats) stats.signatures += 1
  const svc = (((state.cfg && state.cfg.services) || [])).find(s => s.id === svcId) || null
  const pins = (((state.cfg && state.cfg.pinned) || [])).filter(p => p.serviceId === svcId)
    .map(p => [p.id, p.url, p.title])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const value = JSON.stringify([svc, pins, active])
  cache.set(svcId, { generation, active, serviceCount, pinCount, value })
  return value
}

function runUnreadJob(key, svcId, work, budget = 4500) {
  const jobs = state.unreadJobs || (state.unreadJobs = new Map())
  const previous = jobs.get(key)
  if (previous && previous.current()) return previous.promise
  const svc = state.cfg.services.find(s => s.id === svcId)
  const view = state.svcViews[svcId]
  const viewState = view && unreadViewState(view)
  const epoch = viewState && viewState.epoch
  const signature = typeof unreadJobSignature === 'function'
    ? () => unreadJobSignature(svcId, key)
    : () => JSON.stringify([state.cfg.services.find(s => s.id === svcId),
      state.cfg.pinned.filter(p => p.serviceId === svcId).map(p => [p.id, p.url, p.title]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      key.startsWith('read:') || key === 'mm:read' ? state.activePinId : ''])
  const initial = signature()
  const revisions = state.unreadRevisions || (state.unreadRevisions = {})
  let revision = revisions[svcId] || 0
  let active = true, timer
  const job = {
    current: () => active && jobs.get(key) === job && revision === (revisions[svcId] || 0) && !!svc && state.svcViews[svcId] === view &&
      (!view || (view.isConnected !== false && viewState.epoch === epoch)) && signature() === initial,
    check() { if (!job.current()) throw new Error('Stale unread job') },
    supersede() { job.check(); revision = revisions[svcId] = (revisions[svcId] || 0) + 1 },
    async wait(operation) {
      job.check()
      const value = await Promise.race([Promise.resolve().then(operation), expired])
      job.check()
      return value
    }
  }
  const expired = new Promise((resolve, reject) => {
    timer = setTimeout(() => { active = false; reject(new Error('Unread deadline')) }, budget)
  })
  jobs.set(key, job)
  job.promise = Promise.race([Promise.resolve().then(() => work(job)), expired])
    .catch(() => {})
    .finally(() => {
      active = false
      clearTimeout(timer)
      if (jobs.get(key) === job) jobs.delete(key)
    })
  return job.promise
}

function unreadViewState(view) {
  const views = state.unreadViews || (state.unreadViews = new WeakMap())
  let entry = views.get(view)
  if (!entry) {
    entry = { epoch: 0, pending: new Map() }
    views.set(view, entry)
    if (view.addEventListener) {
      for (const event of ['did-start-loading', 'render-process-gone', 'destroyed']) {
        view.addEventListener(event, () => {
          entry.epoch++
          if (event === 'destroyed') entry.pending.clear()
        })
      }
    }
  }
  return entry
}

/* ---------- принадлежность документа гостя сервису ----------
   Один и тот же guest используется и страницей сервиса, и страницей входа.
   Показ/навигация могут допускать страницы входа, но ЧТЕНИЕ DOM и передача
   списка избранного — только когда текущий HTTPS-origin документа совпадает
   с ожидаемым origin сервиса, сессия (partition) та же, а документ не сменился
   во время гостевого вызова. Иначе результат прежнего документа не должен
   попадать в счётчики. */

function configuredServiceOf(serviceId) {
  return ((state.cfg && state.cfg.services) || []).find(s => s && s.id === serviceId) || null
}

function serviceOriginOf(serviceId) {
  const svc = configuredServiceOf(serviceId)
  if (!svc || typeof svc.url !== 'string') return null
  try {
    const url = new URL(svc.url)
    return url.protocol === 'https:' ? url.origin : null
  } catch (e) { return null }
}

function isUrlOnServiceOrigin(svcOrId, raw) {
  const svc = typeof svcOrId === 'string' ? configuredServiceOf(svcOrId) : svcOrId
  if (!svc || typeof svc.url !== 'string' || typeof raw !== 'string' || !raw) return false
  try {
    const base = new URL(svc.url), target = new URL(raw)
    return base.protocol === 'https:' && target.protocol === 'https:' && base.origin === target.origin
  } catch (e) { return false }
}

// URL текущего документа guest. '' — документ ещё не получил адрес.
function guestDocumentUrl(view) {
  try {
    if (view && typeof view.getURL === 'function') {
      const current = String(view.getURL() || '')
      if (current && current !== 'about:blank') return current
    }
  } catch (e) {}
  try {
    if (view && typeof view.getAttribute === 'function') {
      const src = String(view.getAttribute('src') || '')
      if (src && src !== 'about:blank') return src
    }
  } catch (e) {}
  return ''
}

// 'service' — документ принадлежит ожидаемому HTTPS-origin; 'login' — страница
// входа или чужой origin (список избранного туда не передаётся); 'blank' —
// документ ещё не загружен; 'foreign' — не HTTPS/битый адрес.
// Макет без getURL (тестовый харнесс) считается сервисным: адреса нет, но и
// подменить документ он не может.
function guestDocumentKind(view, serviceId) {
  if (!view || typeof view.getURL !== 'function') return 'service'
  const raw = guestDocumentUrl(view)
  if (!raw) return 'blank'
  const expected = serviceOriginOf(serviceId)
  if (!expected) return 'foreign'
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return 'foreign'
    if (url.origin !== expected) return 'login'
    // Страницы входа бывают и на своём origin (Mattermost /login): путь
    // распознаём до чтения DOM, чтобы не передавать туда список избранного.
    if (/^\/(?:login|signup|signin|auth)(?:\/|$)/i.test(url.pathname)) return 'login'
    return 'service'
  } catch (e) { return 'foreign' }
}

// Сессия раздела: partition webview обязан совпадать с partition сервиса.
// Расчёт — в renderer-core/webview-lifecycle.js; макет без getAttribute
// (тесты) сессию не подменяет — проверка пропускается.
function guestSessionMatches(view, serviceId) {
  return ChatHubWebviewLifecycle.guestSessionMatches(view, serviceId)
}

function guestDocumentState(view) {
  return {
    url: guestDocumentUrl(view),
    generation: Math.max(0, Number(view && view.__chatHubDocumentGeneration) || 0),
    epoch: Math.max(0, Number(view && view.__chatHubNavigationEpoch) || 0)
  }
}

// Нормализованный адрес документа для сравнения «тот же/другой чат». Хэш
// username в webk нечувствителен к регистру; путь/query сохраняем как есть.
function guestDocumentUrlKey(raw) {
  const value = String(raw || '').trim()
  if (!value || value === 'about:blank') return ''
  try {
    const url = new URL(value)
    const path = url.pathname.replace(/\/+$/, '') || '/'
    const hash = /^#@/i.test(url.hash) ? url.hash.toLowerCase() : url.hash
    return url.origin + path + url.search + hash
  } catch (e) { return value }
}

// Принадлежность адреса пин-вьюхи конкретному пину. Для TG username допускаем
// канонический числовой hash только при сохранённом доказательстве peer:
// webk после открытия @username ставит #<peerId>.
function guestDocumentUrlMatchesPin(view, pinOrUrl, serviceId) {
  const raw = guestDocumentUrl(view)
  if (!raw) return true
  const pin = pinOrUrl && typeof pinOrUrl === 'object' ? pinOrUrl : null
  const expected = String(pin ? pin.url : pinOrUrl || '')
  if (!expected) return true
  const svc = serviceId || (pin && pin.serviceId) || ''
  if (svc === 'tg') {
    const want = tgChatHash(expected)
    const got = tgChatHash(raw)
    if (!want || !got) return false
    if (want.toLowerCase() === got.toLowerCase()) return true
    if (!/^@/.test(want) || !pin) return false
    let saved = ''
    try {
      saved = String((state.tgPeerOf || {})[pin.id] || '')
      if (!saved) {
        const key = String((state.tgIdentityKeys || {})[pin.id] || '')
        const parts = key.split(':')
        if (parts.length === 3 && parts[1].toLowerCase() === want.slice(1).toLowerCase() && /^[1-9]\d*$/.test(parts[2])) {
          saved = parts[2]
        }
      }
    } catch (e) { saved = '' }
    return !!saved && got === saved
  }
  return guestDocumentUrlKey(raw) === guestDocumentUrlKey(expected)
}

// Документ не сменился с момента снятия состояния. Нет адреса у макета —
// доверяем только поколению; в реальном webview адрес обязан остаться
// HTTPS-origin'ом того же сервиса. expectedPin дополнительно запрещает
// результат из другого чата, открытого внутри SPA.
function guestDocumentUnchanged(view, snapshot, serviceId, expectedPin) {
  if (!snapshot) return false
  const current = guestDocumentState(view)
  if (current.generation !== snapshot.generation || current.epoch !== snapshot.epoch) return false
  if (guestDocumentUrlKey(current.url) !== guestDocumentUrlKey(snapshot.url)) return false
  if (!current.url) return !snapshot.url
  if (guestDocumentKind(view, serviceId) !== 'service') return false
  if (expectedPin && !guestDocumentUrlMatchesPin(view, expectedPin, serviceId)) return false
  return true
}

// Поколение документа: растёт на каждой новой навигации. Один счётчик для
// сервисных и пин-вьюх; снимается до гостевого вызова, сверяется после.
function trackGuestDocumentGeneration(view) {
  if (!view || typeof view.addEventListener !== 'function') return view
  if (typeof view.__chatHubDocumentGeneration !== 'number') view.__chatHubDocumentGeneration = 0
  if (view.__chatHubGenerationTracked === true) return view
  view.__chatHubGenerationTracked = true
  const bump = () => {
    view.__chatHubDocumentGeneration = (Number(view.__chatHubDocumentGeneration) || 0) + 1
  }
  view.addEventListener('did-start-loading', bump)
  view.addEventListener('did-navigate', bump)
  // SPA-переход (смена чата без полной загрузки) — тоже новое поколение:
  // результат executeJavaScript, начатого до перехода, применять нельзя.
  view.addEventListener('did-navigate-in-page', bump)
  return view
}

function guestLoginHost(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return ''
    return ['passport.yandex.ru', 'passport.yandex.com', 'accounts.google.com',
      'login.microsoftonline.com', 'oauth.telegram.org', 'connect.login.ru', 'login.max.ru']
      .includes(url.hostname) ? url.hostname : ''
  } catch (e) { return '' }
}

// Минимальная проверка состояния на странице входа: только детектор сеанса,
// без списка избранного, аватарок и скролла. Возвращает 'auth' | 'unknown'.
function probeGuestLoginState(view, serviceId) {
  const knownLogin = !!guestLoginHost(guestDocumentUrl(view))
  const detector = serviceId === 'tg' && typeof __chatHubTgAuthScreen === 'function' ? __chatHubTgAuthScreen
    : serviceId === 'mm' && typeof __chatHubMmAuthScreen === 'function' ? __chatHubMmAuthScreen
    : serviceId === 'ydx' && typeof __chatHubYdxAuthScreen === 'function' ? __chatHubYdxAuthScreen
    : serviceId === 'max' && typeof __chatHubMaxSession === 'function' ? __chatHubMaxSession
    : null
  if (!detector) return Promise.resolve(knownLogin ? 'auth' : 'unknown')
  const source = serviceId === 'max'
    ? `(() => { try { const probe = ${detector.toString()}; return JSON.stringify({ session: probe() }) } catch (e) { return '' } })()`
    : `(() => { try { const probe = ${detector.toString()}; return JSON.stringify({ auth: probe() === true }) } catch (e) { return '' } })()`
  return Promise.resolve()
    .then(() => unreadGuestCall(view, 'session', () => view.executeJavaScript(source)))
    .then(raw => {
      const parsed = JSON.parse(raw)
      if (serviceId === 'max') {
        return parsed && parsed.session && parsed.session.state === 'auth' ? 'auth' : (knownLogin ? 'auth' : 'unknown')
      }
      return parsed && parsed.auth === true ? 'auth' : (knownLogin ? 'auth' : 'unknown')
    })
    .catch(() => knownLogin ? 'auth' : 'unknown')
}

function unreadGuestCall(view, key, operation) {
  const entry = unreadViewState(view)
  // Токен прошлого поколения документа не владеет ключом: его результат всё
  // равно отбрасывается сверкой epoch. Иначе физический вызов, зависший на
  // прежнем документе (навигация не всегда его завершает), навсегда блокировал
  // бы повторный опрос того же ключа. Вызовы других ключей не освобождаются:
  // одиночность физической операции на вьюху остаётся.
  const previous = entry.pending.get(key)
  if (previous && typeof previous.epoch === 'number' && previous.epoch !== entry.epoch) entry.pending.delete(key)
  if (entry.pending.has(key) || (state.cfg.priorityPollingEnabled === true && entry.pending.size > 0)) {
    return Promise.reject(new Error('Unread guest still busy'))
  }
  const token = { startedAt: Date.now(), epoch: entry.epoch }
  const epoch = entry.epoch
  entry.pending.set(key, token)
  return Promise.resolve().then(operation).then(value => {
    if (entry.epoch !== epoch || view.isConnected === false) throw new Error('Stale unread guest')
    return value
  }).finally(() => {
    if (entry.pending.get(key) === token) entry.pending.delete(key)
  })
}

function isTelemostRetryVisible(text) {
  return /попытка\s+подключения\s+повторится\s+через\s+\d+\s+секунд/i.test(String(text || ''))
}

async function probeTelemostReconnect(view, scope) {
  if (!view || view.isConnected === false || !['pin', 'service'].includes(scope)) return
  const states = state.telemostConnectionStates || (state.telemostConnectionStates = new WeakMap())
  try {
    const retry = await unreadGuestCall(view, 'telemost-connection', () => view.executeJavaScript(
      `(${isTelemostRetryVisible.toString()})(document.body?.innerText || '')`
    ))
    const current = retry === true
    const previous = states.get(view)
    if (previous === current) return
    states.set(view, current)
    if (previous === undefined && !current) return
    const event = { state: current ? 'retry-visible' : 'retry-cleared', scope }
    try { window.hub.reportTelemostConnection?.(event).catch(() => {}) } catch {}
    if (current) toast('Яндекс Чат потерял соединение: очередь сообщений не перезагружаю')
  } catch {}
}

function checkTelemostReconnect() {
  const jobs = []
  const serviceView = state.svcViews.ydx
  if (serviceView) jobs.push(probeTelemostReconnect(serviceView, 'service'))
  const active = state.cfg.pinned.find(p => p.id === state.activePinId && p.serviceId === 'ydx')
  const pinView = active && state.pinViews[active.id]
  if (pinView && pinView !== serviceView) jobs.push(probeTelemostReconnect(pinView, 'pin'))
  return Promise.all(jobs)
}

function recoverStaleMmGuest(view, key) {
  if (!view || view !== state.svcViews.mm || Object.values(state.pinViews || {}).includes(view) || typeof view.reload !== 'function') return false
  const entry = state.unreadViews && state.unreadViews.get(view)
  const pending = entry && entry.pending.get(key)
  const startedAt = Number(pending && pending.startedAt)
  if (!Number.isFinite(startedAt) || Date.now() - startedAt < 60000) return false
  // Reload only the hidden service view: a visible Mattermost tab may contain
  // an unsent user draft. The selected pin-view is never touched.
  const pane = document.querySelector('section[data-tab="svc:mm"]')
  if (!pane || pane.classList.contains('visible')) return false
  if (state.mmGuestRecoveryAt && Date.now() - state.mmGuestRecoveryAt < 60000) return false
  state.mmGuestRecoveryAt = Date.now()
  try { view.reload(); return true } catch (e) { return false }
}

function priorityPins(now) {
  const pins = state.cfg.pinned.map((pin, index) => {
    const value = state.lastMsgAt?.[pin.id]
    const at = typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
    const rank = state.rankAct?.[pin.id]
    return { pin, index, at, rank: typeof rank === 'number' && Number.isFinite(rank) ? rank : Infinity }
  })
  pins.sort((a, b) => b.at - a.at || Number(!!b.pin.priority) - Number(!!a.pin.priority) || a.rank - b.rank || a.index - b.index)
  const count = Number.isInteger(state.cfg.priorityPollingCount) ? Math.max(1, Math.min(500, state.cfg.priorityPollingCount)) : 50
  const fast = pins.filter(x => x.at > 0).slice(0, count)
  const fastIds = new Set(fast.map(x => x.pin.id))
  return { fast: fast.map(x => x.pin.id), slow: pins.filter(x => !fastIds.has(x.pin.id)).map(x => x.pin.id) }
}

function slowBatch(serviceId, slowPins, now) {
  // Константы — внутри функции: тестовые харнессы исполняют ровно этот срез
  // исходника, без модульной области видимости renderer.js.
  // SLA хвоста: любой избранный чат читается не позже чем через 60 с (было
  // «~5 минут»: порция ceil(n/60) при цикле 5 с давала полный обход за 300 с).
  const SLOW_SLA_MS = 60000
  // Каденция цикла, в который попадает slow lane. Mattermost отвечает через API,
  // поэтому его цикл считается более редким (15 с); у TG/MAX/YDX — базовые 5 с.
  // Расчёт от большего интервала даёт большую порцию: SLA держится, даже если
  // MM опрашивается реже остальных.
  const SLOW_CYCLE_MS = { mm: 15000 }
  const BASE_CYCLE_MS = 5000
  // Повторный опрос пина — не чаще раза в 5 минут: медленный хвост не должен
  // циклически долбить один и тот же чат, пока не прочитаны остальные.
  const SLOW_RETRY_MS = 300000
  const all = state.prioritySlowAttempt || (state.prioritySlowAttempt = {})
  const attempts = all[serviceId] || (all[serviceId] = new Map())
  const ids = new Set(slowPins)
  const ordered = state.cfg.pinned.filter(p => p.serviceId === serviceId && ids.has(p.id))
  if (!ordered.length) return []
  const cycle = Number.isFinite(SLOW_CYCLE_MS[serviceId]) && SLOW_CYCLE_MS[serviceId] > 0 ? SLOW_CYCLE_MS[serviceId] : BASE_CYCLE_MS
  // Сколько циклов успевает пройти до SLA (минимум один — иначе частый цикл
  // давал бы порцию 0 и хвост не читался бы никогда).
  const cycles = Math.max(1, Math.ceil(SLOW_SLA_MS / cycle))
  const size = Math.max(1, Math.ceil(ordered.length / cycles))
  return ordered.filter(p => !attempts.has(p.id) || now - attempts.get(p.id) >= SLOW_RETRY_MS)
    .sort((a, b) => (attempts.get(a.id) ?? -Infinity) - (attempts.get(b.id) ?? -Infinity))
    .slice(0, size).map(p => p.id)
}

function recoverPriorityGuest(serviceId, now) {
  const view = state.svcViews[serviceId]
  if (!view || typeof view.reload !== 'function' || Object.values(state.pinViews || {}).includes(view)) return false
  const pane = document.querySelector('section[data-tab="svc:' + serviceId + '"]')
  if (!pane || pane.classList.contains('visible')) return false
  const entry = state.unreadViews && state.unreadViews.get(view)
  const stale = entry && [...entry.pending.values()].filter(token => now - token.startedAt >= 60000)
  if (!entry || (!stale.length && !entry.recoveryFailed) || entry.recovering || typeof view.addEventListener !== 'function') return false
  const recoveries = state.priorityRecoveries || (state.priorityRecoveries = {})
  if (recoveries[serviceId] && now - recoveries[serviceId] < 60000) return false
  const attempts = state.prioritySlowAttempt?.[serviceId]
  const retry = entry.recoveryFailed || new Map(stale.flatMap(token => (token.slowIds || []).map(id => [id, attempts?.get(id)])))
  entry.recoveryFailed = retry
  recoveries[serviceId] = now
  const generation = {}
  entry.recovering = generation
  const onFailure = event => {
    if (event && event.isMainFrame === false) return
    if (entry.recovering === generation) entry.recovering = false
    if (view.removeEventListener) view.removeEventListener('did-fail-load', onFailure)
  }
  view.addEventListener('did-finish-load', () => {
    if (view.removeEventListener) view.removeEventListener('did-fail-load', onFailure)
    if (entry.recovering !== generation) return
    entry.recovering = false
    entry.recoveryFailed = null
    if (attempts) for (const [id, at] of retry) if (attempts.get(id) === at) attempts.delete(id)
  }, { once: true })
  view.addEventListener('did-fail-load', onFailure)
  try { view.reload(); return true } catch { entry.recovering = false; return false }
}

/* EVENT_FASTPATH_SHELL_BEGIN */
/* ---------- событийное чтение списков (event fastpath) ----------
   На сервисных вкладках TG/MAX/YDX стоит MutationObserver: он смотрит ТОЛЬКО
   строки избранных чатов и будит шелл, когда у строки меняется видимый
   отпечаток (бейдж/время/превью/название). Шелл запускает обычный экстрактор
   только по изменившимся пинам, без прокрутки, одним executeJavaScript.
   Периодический скан остаётся страховкой: у сервиса с полным покрытием он идёт
   реже (priorityEventDriven + safetyPollSeconds), у сервиса без покрытия —
   прежние 5 с. Каденция считается ПО СЕРВИСУ (P2-06): неполный список одного
   сервиса не ускоряет опрос остальных.
   Событие только ВЫБИРАЕТ пины: числа, время, превью и переходы к непрочитанному
   по-прежнему считает существующий путь (pollUnreadService → refreshUnreadPresentation).
   Строка вне DOM (виртуализация) наблюдателю не видна — её добирает страховка. */

const EVENT_FASTPATH_SERVICES = ['tg', 'max', 'ydx']
const UNREAD_POLL_BASE_MS = 5000
// Mattermost в событийном пути не участвует и живёт на своих API-лимитах
// (unread/posts троттлятся раз в 30 с), поэтому у него собственный пол
// каденции: чужой 5-секундный цикл он не наследует.
const UNREAD_POLL_MM_MS = 15000
const EVENT_FASTPATH_DEFAULTS = Object.freeze({ debounceMs: 250, safetyPollSeconds: 30, idleMs: 30000, retryMs: 3000 })

// Кандидаты контейнеров — из кода экстракторов: TG строки a.row-clickable
// (класс chatlist-chat), скролл-родитель .chatlist-parts; MAX строки
// aside div.item, контейнер .scrollable.scrollListScrollable. Берётся первый
// существующий кандидат, в котором реально есть строки (rowProbe).
const EVENT_FASTPATH_TARGETS = Object.freeze({
  tg: {
    containers: ['.chatlist-parts', '.chatlist', '#column-left .chatlist', '#column-left .chatlist-parts', '.chatlist-container'],
    rows: ['a.row-clickable[href^="#"]', '.chatlist-chat'],
    rowProbe: 'a.row-clickable[href^="#"], .chatlist-chat',
    titleSelectors: ['.peer-title'],
    signature: [['.peer-title'], ['.dialog-subtitle-badge-unread'], ['.message-time'], ['.dialog-subtitle']]
  },
  max: {
    containers: ['aside .scrollable.scrollListScrollable', '.scrollable.scrollListScrollable', 'aside .scrollable', 'aside'],
    rows: ['aside div.item', 'div.item'],
    rowProbe: 'div.item',
    titleSelectors: ['span.name', 'h3.title'],
    signature: [['span.name'], ['h3.title'], ['.indicator'], ['.meta'], ['span.time'], ['span.text.svelte-q2jdqb', 'span.text']]
  },
  // Яндекс (Телемост): проверено на Telemost 3.11.3. Контейнер — скроллер
  // виртуального списка (родитель .yamb-sidebar__chat-list). В строке два
  // .ui-entity-block-horizontal-layout: первый — имя и время, второй — превью
  // и пустая ячейка. Имя строки в живом DOM — .yamb-chat-list-item__name,
  // время — .ui-entity-block-date (см. экстрактор __chatHubYdxUnread).
  // Счётчик непрочитанных в DOM не текст (иконка «уведомления выключены»),
  // его читает экстрактор из React-пропсов; для отпечатка строки достаточно
  // текста контейнера бейджей. Классы-фолбэки прежние: разметка меняется
  // между сборками Telemost.
  ydx: {
    containers: ['.ui-scroller.ui-virtual-list__scroller', '.yamb-sidebar__chat-list', '.ui-virtual-list__scroller'],
    rows: ['.yamb-chat-list-item'],
    rowProbe: '.yamb-chat-list-item',
    titleSelectors: [
      '.yamb-chat-list-item__name',
      '.yamb-chat-list-item__content .ui-entity-block-horizontal-layout:first-child > div:first-child',
      '.ui-text'
    ],
    signature: [
      ['.yamb-chat-list-item__name', '.ui-text'],
      ['.ui-entity-block-date', '.yamb-chat-list-item__content .ui-entity-block-horizontal-layout:first-child > div:nth-child(2)'],
      ['.yamb-chat-list-item__preview', '.yamb-chat-list-item__last-message', '.ui-entity-block-text'],
      ['.yamb-chat-list-item__badges']
    ]
  }
})

function eventFastpathSettings() {
  const cfg = state.cfg || {}
  const clamp = (value, min, max, fallback) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.max(min, Math.min(max, Math.round(number)))
  }
  return {
    enabled: cfg.priorityEventDriven !== false,
    debounceMs: clamp(cfg.priorityEventDebounceMs, 100, 2000, EVENT_FASTPATH_DEFAULTS.debounceMs),
    safetyPollSeconds: clamp(cfg.safetyPollSeconds, 5, 300, EVENT_FASTPATH_DEFAULTS.safetyPollSeconds),
    // Порог детектора застоя MAX (конфиг maxStallReloadScans, зажим 2..10).
    maxStallReloadScans: maxStallReloadSettings().scans
  }
}

// Счётчики — единственный способ измерить выигрыш без логирования чатов:
// вызовы экстрактора, скролл-разрешённые вызовы и переходы к непрочитанному
// (0→N). Это НЕ подтверждённые показы системных уведомлений: доставка
// уведомлений в этой версии не подключена.
function notificationDeliveryStatus() {
  return Object.freeze({
    connected: false,
    state: 'not-connected',
    reason: 'no-trusted-event-source',
    userText: 'Системные уведомления о новых сообщениях не подключены: ChatHub обновляет только счётчики и подсветку в окне. Уведомление о завершении сеанса мессенджера — отдельная функция.'
  })
}
function eventFastpathStats() {
  if (!state.eventFastpathStats) {
    state.eventFastpathStats = {
      startedAt: Date.now(), arms: 0, disarms: 0, failures: 0, batches: 0, rows: 0,
      sweeps: 0, pins: 0, extractCalls: 0, extractEvent: 0, extractPoll: 0,
      scrollEnabled: 0, unreadTransitions: 0, lastEventAt: 0, lastSweepAt: 0, lastFailure: ''
    }
  }
  return state.eventFastpathStats
}

function eventFastpathCountExtract(kind, allowScroll) {
  const stats = eventFastpathStats()
  stats.extractCalls += 1
  if (kind === 'event') stats.extractEvent += 1
  else stats.extractPoll += 1
  if (allowScroll) stats.scrollEnabled += 1
}

function eventFastpathEntries() {
  if (!state.eventFastpath) state.eventFastpath = {}
  return state.eventFastpath
}

function eventFastpathEntry(serviceId) {
  return eventFastpathEntries()[serviceId] || null
}

function eventFastpathArmed(serviceId) {
  const entry = eventFastpathEntry(serviceId)
  return !!(entry && entry.active && entry.armed &&
    entry.view === state.svcViews[serviceId] && entry.view.isConnected !== false)
}

// «Слепой» сервис: наблюдатель взведён, но ни одной watched-строки в DOM нет
// (избранное выпало из виртуального списка/другой папки). Событийного покрытия
// у него ноль: страховка и прокрутка возвращаются к прежнему поведению.
function eventFastpathBlindService(serviceId) {
  if (!eventFastpathArmed(serviceId)) return false
  const entry = eventFastpathEntry(serviceId)
  return !entry || !(Number(entry.watchedRows) > 0)
}

// Здоровье событийного наблюдателя: сам арм ничего не доказывает. Живой DEV
// (Telemost): наблюдатель «взводился» с watched-строками, но не отдал ни
// одного события (extractEvent=0) и падал с NO_CONTAINER — покрытие при этом
// считалось полным, и сервис уходил на 30-секундную паузу. Правила:
//   - отказ наблюдателя после установки снимает entry (см.
//     eventFastpathUnavailable), поэтому живой entry с failure новее успеха
//     тоже не покрытие;
//   - наблюдатель обязан ОТВЕЧАТЬ: idle-подтверждение приходит не реже
//     idleMs (30 с), молчание дольше двух периодов — зависший цикл;
//   - ydx: пока наблюдатель не отдал ни одной пачки событий, арм не
//     подтверждён — держим короткий интервал (≤10 с), как в 0.5.6. Для
//     TG/MAX отсутствие событий нормально (в чатах просто тихо), их покрытие
//     доказывается живым idle-ответом.
function eventFastpathWatcherHealthy(serviceId) {
  const entry = eventFastpathEntry(serviceId)
  if (!entry || !entry.active || !entry.armed) return false
  const now = Date.now()
  const lastOk = Number(entry.lastOkAt) || 0
  if (Number(entry.lastFailureAt) > lastOk) return false
  if (!lastOk || now - lastOk > 2 * EVENT_FASTPATH_DEFAULTS.idleMs) return false
  if (serviceId === 'ydx' && !(Number(entry.events) > 0)) return false
  return true
}

// Диагностика наблюдателей: только агрегаты и код последнего отказа, без
// названий и идентификаторов чатов.
function eventFastpathWatchers() {
  const out = {}
  for (const serviceId of EVENT_FASTPATH_SERVICES) {
    const entry = eventFastpathEntry(serviceId)
    out[serviceId] = {
      armed: eventFastpathArmed(serviceId),
      healthy: eventFastpathWatcherHealthy(serviceId),
      events: Math.max(0, Math.floor(Number(entry && entry.events) || 0)),
      lastOkAgeMs: entry && entry.lastOkAt ? Math.max(0, Date.now() - Number(entry.lastOkAt)) : null,
      failure: String((entry && entry.failureCode) || '').slice(0, 40)
    }
  }
  return out
}

// entry.watchedRows ← число из ответа guest. true — сервис перешёл между
// «слепой» и «зрячий», поэтому нужен новый интервал страховки.
function eventFastpathTrackWatchedRows(entry, result) {
  if (!entry || !result || result.rows === undefined || result.rows === null) return false
  const next = Number(result.rows)
  if (!Number.isFinite(next) || next < 0) return false
  const before = Math.max(0, Math.floor(Number(entry.watchedRows) || 0))
  const after = Math.floor(next)
  if (after === before) return false
  entry.watchedRows = after
  return (before === 0) !== (after === 0)
}

// Пины → компактный список того, что наблюдатель должен отслеживать.
// TG: числовой pid/ verified account-scoped peer; title — только fallback
// для username-пина без verified identity. MAX — однозначный алиас,
// YDX — chatId из URL, а без него уникальное название.
function eventFastpathPinKeys(pin) {
  const url = String((pin && pin.url) || '')
  const pid = (url.match(/#(-?\d+)$/) || [])[1] || ''
  const username = (url.match(/#@([A-Za-z0-9_]+)$/) || [])[1] || ''
  return { pid, href: username ? '#@' + username.toLowerCase() : '', title: String((pin && pin.title) || '').trim() }
}

// D-06: проверенный account-scoped peer TG. tgIdentityKeys хранит
// `accountId:username:peerId` (username-пин) или `accountId::peerId`
// (числовой пин). Ключ принимается только при точном согласовании с
// canonical URL: восстановленный tgPeerOf сам по себе доказательством не
// является — раньше username-пин после рестарта снова матчился по title.
function tgVerifiedPeerId(pin) {
  if (!pin || pin.serviceId !== 'tg') return ''
  const key = String((state.tgIdentityKeys || {})[pin.id] || '')
  if (!key) return ''
  const url = String(pin.url || '')
  let match = url.match(/^https:\/\/web\.telegram\.org\/k\/#(-?[1-9]\d*)$/)
  if (match) {
    const parts = key.match(/^[1-9]\d*::(-?[1-9]\d*)$/)
    return parts && parts[1] === match[1] ? parts[1] : ''
  }
  match = url.match(/^https:\/\/web\.telegram\.org\/k\/#@([A-Za-z0-9_]+)$/)
  if (match) {
    const parts = key.match(/^[1-9]\d*:([A-Za-z0-9_]+):([1-9]\d*)$/)
    return parts && parts[1].toLowerCase() === match[1].toLowerCase() ? parts[2] : ''
  }
  return ''
}

// D-07: стабильный chatId Телемоста из canonical URL. Контракт совпадает с
// гостевым pinIdentity: только https://telemost.yandex.ru/chats/<id> с id
// формата `<n>/<n>/<uuid>` или `<uuid>_<uuid>`. /user/<uuid> — другой вид
// ссылки, его chatId строки из URL не выводится, остаётся title fallback.
function telemostChatIdFromUrl(raw) {
  try {
    const url = new URL(String(raw || ''))
    if (url.origin !== 'https://telemost.yandex.ru' || url.username || url.password) return ''
    const match = url.pathname.match(/^\/chats\/([^/]+)\/?$/)
    if (!match) return ''
    const id = decodeURIComponent(match[1])
    const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
    const valid = new RegExp('^(?:[0-9]+/[0-9]+/' + uuid + '|' + uuid + '_' + uuid + ')$')
    return valid.test(id) ? id : ''
  } catch (e) { return '' }
}

// Нормализованное название — только для проверки уникальности/однозначности
// (trim + lowercase). Само название в watch.titles кладётся как есть (trim):
// гость сравнивает точный текст, как у MAX.
function eventFastpathTitleKey(title) {
  return String(title || '').trim().toLowerCase()
}

// MAX: алиасы пина для событийного/selected fastpath — локальная подпись и
// проверенное имя из шапки. Общая проверка по всем пинам: алиас, который
// встречается у двух пинов, не может однозначно выбрать пин.
function maxPinAliases(pin) {
  const aliases = []
  const add = value => {
    const name = String(value == null ? '' : value).trim()
    if (name && aliases.indexOf(name) < 0) aliases.push(name)
  }
  add(pin && pin.title)
  // В узких стендах функция может исполняться без path-валидирующего помощника.
  const remote = typeof maxRemoteTitleFor === 'function'
    ? maxRemoteTitleFor(pin)
    : String((state.maxRemoteTitle || {})[pin && pin.id] || '').trim()
  add(remote)
  return aliases
}

function maxPinAliasCounts(pins) {
  const counts = new Map()
  for (const pin of (pins || [])) {
    for (const alias of maxPinAliases(pin)) counts.set(alias, (counts.get(alias) || 0) + 1)
  }
  return counts
}

// Только однозначные алиасы: если локальная подпись или remoteTitle совпали с
// алиасом другого пина, этот алиас из быстрого пути исключается.
function maxPinSafeAliases(pin, counts) {
  return maxPinAliases(pin).filter(alias => (counts.get(alias) || 0) === 1)
}

function eventFastpathWatch(serviceId) {
  const watch = { pids: [], hrefs: [], titles: [], chatIds: [] }
  const add = (list, value) => { if (value && list.indexOf(value) < 0) list.push(value) }
  const pins = (state.cfg.pinned || []).filter(pin => pin.serviceId === serviceId)
  // TG: у username-пина (#@name) нет числового pid в URL. До verified
  // identity fallback — уникальное название; после неё watch-ключ —
  // account-scoped peerId из tgIdentityKeys. Название попадает в
  // watch.titles только если оно уникально среди ВСЕХ TG-пинов (дубли не
  // выбирают ни один пин), иначе мутация строки могла бы разбудить чужой
  // избранный чат. YDX (Телемост) — chatId из URL; title fallback только
  // для ссылок без выводимого chatId, дубли названий не наблюдаются.
  const titleCounts = new Map()
  if (serviceId === 'tg' || serviceId === 'ydx') {
    for (const pin of pins) {
      // D-07: у пина с chatId title-ключ не используется, поэтому в счёт
      // дублей fallback-названий он не участвует.
      if (serviceId === 'ydx' && telemostChatIdFromUrl(pin.url)) continue
      const normalized = eventFastpathTitleKey(pin.title)
      if (!normalized) continue
      titleCounts.set(normalized, (titleCounts.get(normalized) || 0) + 1)
    }
  }
  // MAX: в watch идут только однозначные алиасы (local + remote). Дубль
  // названия/remote не наблюдаем — иначе watchedRows включал бы строки,
  // которые eventFastpathPinsFor заведомо не выберет.
  const maxAliasCounts = serviceId === 'max' ? maxPinAliasCounts(pins) : null
  for (const pin of pins) {
    const key = eventFastpathPinKeys(pin)
    if (serviceId === 'tg') {
      const verified = tgVerifiedPeerId(pin)
      add(watch.pids, key.pid)
      add(watch.pids, verified)
      add(watch.hrefs, key.href)
      if (key.pid) add(watch.hrefs, '#' + key.pid)
      if (verified) add(watch.hrefs, '#' + verified)
      // D-06: после verified identity watch-ключ — account-scoped peerId.
      // Title остаётся только fallback для пина без числового pid и без
      // проверенной привязки; восстановленный tgPeerOf ключом не является.
      const normalized = eventFastpathTitleKey(key.title)
      if (!key.pid && !verified && normalized && titleCounts.get(normalized) === 1) add(watch.titles, key.title)
    } else if (serviceId === 'max') {
      for (const alias of maxPinSafeAliases(pin, maxAliasCounts)) add(watch.titles, alias)
    } else if (serviceId === 'ydx') {
      // D-07: стабильный chatId важнее названия. Title — fallback только
      // для ссылок, из которых chatId не выводится (/user/<uuid>).
      const chatId = telemostChatIdFromUrl(pin.url)
      if (chatId) {
        add(watch.chatIds, chatId)
      } else {
        const normalized = eventFastpathTitleKey(key.title)
        if (normalized && titleCounts.get(normalized) === 1) add(watch.titles, key.title)
      }
    }
  }
  return watch
}

// Знаменатель покрытия: сколько избранных сервиса наблюдатель в принципе может
// отслеживать — у пина есть хоть один реальный watch-ключ (TG: pid/кэш или
// уникальное название username-пина; MAX: однозначный local/remote-алиас;
// YDX: уникальное название). watchedRows из гостя — только те watched-строки,
// что реально в DOM.
function eventFastpathExpectedPins(serviceId) {
  const pins = (state.cfg.pinned || []).filter(pin => pin.serviceId === serviceId)
  // TG: реальный ключ наблюдения — числовой pid или verified peer. У
  // username-пина без verified identity остаётся только уникальное
  // название; дубль названия в знаменатель не входит.
  let tgTitleCounts = null
  if (serviceId === 'tg') {
    tgTitleCounts = new Map()
    for (const pin of pins) {
      const normalized = eventFastpathTitleKey(pin.title)
      if (normalized) tgTitleCounts.set(normalized, (tgTitleCounts.get(normalized) || 0) + 1)
    }
  }
  // YDX: пин с chatId наблюдается по нему; без chatId — только уникальное
  // название. Дубли fallback-названий в знаменатель не входят.
  let ydxTitleCounts = null
  if (serviceId === 'ydx') {
    ydxTitleCounts = new Map()
    for (const pin of pins) {
      if (telemostChatIdFromUrl(pin.url)) continue
      const normalized = eventFastpathTitleKey(pin.title)
      if (normalized) ydxTitleCounts.set(normalized, (ydxTitleCounts.get(normalized) || 0) + 1)
    }
  }
  // MAX: знаменатель — то же множество однозначных алиасов, что у watch и
  // eventFastpathPinsFor. Дубли local/remote не наблюдаются и не считаются.
  const maxAliasCounts = serviceId === 'max' ? maxPinAliasCounts(pins) : null
  let count = 0
  for (const pin of pins) {
    const key = eventFastpathPinKeys(pin)
    if (serviceId === 'tg') {
      const verified = tgVerifiedPeerId(pin)
      if (key.pid || verified) { count += 1; continue }
      const normalized = eventFastpathTitleKey(key.title)
      if (normalized && tgTitleCounts.get(normalized) === 1) count += 1
    } else if (serviceId === 'max') {
      if (maxPinSafeAliases(pin, maxAliasCounts).length) count += 1
    } else if (serviceId === 'ydx') {
      if (telemostChatIdFromUrl(pin.url)) { count += 1; continue }
      const normalized = eventFastpathTitleKey(key.title)
      if (normalized && ydxTitleCounts.get(normalized) === 1) count += 1
    }
  }
  return count
}

// «Частичный» сервис: наблюдатель взведён, но watched-строк в DOM МЕНЬШЕ
// ПОЛОВИНЫ избранных с watch-ключом. Виртуализированный список держит в DOM
// лишь видимое окно (десятки строк из десятков избранных), поэтому событийный
// путь видит только часть пинов. Но 8 watched из 9 — это рабочее покрытие MAX:
// полный обход каждый цикл вытесняет строки из DOM, и наблюдатель их теряет.
// Поэтому partial — только ниже половины; watched=0 — отдельное состояние
// «слеп» (blind), у него прежняя страховка.
function eventFastpathPartialService(serviceId) {
  if (!eventFastpathArmed(serviceId)) return false
  const entry = eventFastpathEntry(serviceId)
  const expected = eventFastpathExpectedPins(serviceId)
  const watched = Number(entry && entry.watchedRows) || 0
  // Ни одного однозначного ключа. Если избранного нет вовсе — наблюдать
  // нечего, сервис не должен ускорять общий опрос; если пины есть, но все
  // неоднозначны — событийного покрытия нет, нужна обычная страховка.
  if (expected <= 0) {
    return (state.cfg.pinned || []).some(pin => pin.serviceId === serviceId)
  }
  if (watched <= 0) return false
  return watched < Math.ceil(expected / 2)
}

// Изменившиеся строки → пины. TG: точное совпадение peer-id/ссылки; для
// username-пинов без pid (в т.ч. без кэша) — дополнительный матч по названию,
// но только когда и название пина, и строка в пачке однозначны (как MAX).
// MAX: название, только если оно однозначно и у пина, и в пачке строк —
// иначе прежний коллектор сам решает неоднозначность своими правилами.
// YDX: название — единственный ключ, правило однозначности то же, что у MAX.
function eventFastpathPinsFor(serviceId, rows) {
  const pins = (state.cfg.pinned || []).filter(pin => pin.serviceId === serviceId)
  if (!pins.length) return []
  if (serviceId === 'tg') {
    const pids = new Set(), hrefs = new Set(), titleCounts = new Map()
    for (const row of (rows || [])) {
      if (row && row.pid) pids.add(String(row.pid))
      if (row && row.href) hrefs.add(String(row.href).toLowerCase())
      const title = eventFastpathTitleKey(row && row.title)
      if (title) titleCounts.set(title, (titleCounts.get(title) || 0) + 1)
    }
    if (!pids.size && !hrefs.size && !titleCounts.size) return []
    const pinTitleCounts = new Map()
    for (const pin of pins) {
      const title = eventFastpathTitleKey(pin.title)
      if (!title) continue
      pinTitleCounts.set(title, (pinTitleCounts.get(title) || 0) + 1)
    }
    const out = []
    for (const pin of pins) {
      const key = eventFastpathPinKeys(pin)
      const verified = tgVerifiedPeerId(pin)
      if ((key.pid && pids.has(key.pid)) || (verified && pids.has(verified)) ||
          (key.href && hrefs.has(key.href)) || (verified && hrefs.has('#' + verified))) { out.push(pin.id); continue }
      // Приоритет проверенного pid: пин с числовым pid/verified peer по
      // названию не матчится никогда.
      if (key.pid || verified) continue
      const normalized = eventFastpathTitleKey(key.title)
      if (!normalized) continue
      // Дубль названия среди пинов или неоднозначная пачка строк — пропуск:
      // ложное пробуждение допустимо, выбор чужого пина — нет.
      if ((pinTitleCounts.get(normalized) || 0) !== 1) continue
      if ((titleCounts.get(normalized) || 0) !== 1) continue
      out.push(pin.id)
    }
    return out
  }
  if (serviceId === 'ydx') {
    const chatIds = new Set()
    const counts = new Map()
    for (const row of (rows || [])) {
      const chatId = String((row && row.chatId) || '')
      if (chatId) chatIds.add(chatId)
      const title = String((row && row.title) || '').trim()
      if (!title) continue
      counts.set(title, (counts.get(title) || 0) + 1)
    }
    if (!chatIds.size && !counts.size) return []
    const pinCounts = new Map()
    for (const pin of pins) {
      if (telemostChatIdFromUrl(pin.url)) continue
      const title = String(pin.title || '').trim()
      if (!title) continue
      pinCounts.set(title, (pinCounts.get(title) || 0) + 1)
    }
    const out = []
    for (const pin of pins) {
      // D-07: chatId — точный ключ; title для такого пина не используется.
      const chatId = telemostChatIdFromUrl(pin.url)
      if (chatId) {
        if (chatIds.has(chatId)) out.push(pin.id)
        continue
      }
      const title = String(pin.title || '').trim()
      if (!title) continue
      // Дубль названия среди пинов или в пачке строк — пин не выбран:
      // ложное пробуждение допустимо, выбор чужого пина — нет.
      if ((pinCounts.get(title) || 0) !== 1) continue
      if ((counts.get(title) || 0) !== 1) continue
      out.push(pin.id)
    }
    return out
  }
  const counts = new Map()
  for (const row of (rows || [])) {
    const title = String((row && row.title) || '').trim()
    if (!title) continue
    counts.set(title, (counts.get(title) || 0) + 1)
  }
  // MAX: дубли считаются по ОБЩЕМУ набору алиасов (local + remote) всех пинов.
  // Алиас, совпавший с алиасом другого пина, исключается; пин выбирается
  // только когда ровно один его однозначный алиас встречается ровно в одной
  // строке пачки. Иначе событие могло бы разбудить чужой пин.
  const aliasCounts = maxPinAliasCounts(pins)
  const out = []
  for (const pin of pins) {
    const aliases = maxPinSafeAliases(pin, aliasCounts)
    if (!aliases.length) continue
    const hits = aliases.filter(name => (counts.get(name) || 0) === 1)
    if (hits.length !== 1) continue
    out.push(pin.id)
  }
  return out
}

function eventFastpathConfigFor(serviceId, watch, extra) {
  const targets = EVENT_FASTPATH_TARGETS[serviceId]
  const settings = eventFastpathSettings()
  return Object.assign({
    serviceId,
    containers: targets.containers,
    rows: targets.rows,
    rowProbe: targets.rowProbe,
    titleSelectors: targets.titleSelectors,
    signature: targets.signature,
    watch,
    debounceMs: settings.debounceMs,
    idleMs: EVENT_FASTPATH_DEFAULTS.idleMs
  }, extra || {})
}

function eventFastpathGuestCall(entry, config) {
  return Promise.resolve().then(() => entry.view.executeJavaScript(
    'const __chatHubFastpathFindContainer = ' + __chatHubFastpathFindContainer.toString() + ';\n' +
    '(' + __chatHubFastpathWait.toString() + ')(' + JSON.stringify(config) + ')'
  ))
}

function eventFastpathGuestBusy(serviceId) {
  try {
    const view = state.svcViews[serviceId]
    if (!view || typeof unreadViewState !== 'function') return false
    const entry = state.unreadViews && state.unreadViews.get(view)
    return !!(entry && entry.pending && entry.pending.size)
  } catch (e) { return false }
}

function eventFastpathSweepRetryLater(serviceId, rows, duplicateTitles) {
  const retries = state.eventFastpathSweepRetry || (state.eventFastpathSweepRetry = {})
  if (retries[serviceId]) return
  retries[serviceId] = setTimeout(() => {
    delete retries[serviceId]
    eventFastpathSweep(serviceId, rows, duplicateTitles).catch(() => {})
  }, 700)
}

function eventFastpathSweep(serviceId, rows, duplicateTitles) {
  let usable = Array.isArray(rows) ? rows : []
  // MAX: строки с одинаковыми названиями в видимом списке не выбирают пин —
  // ровно как в полном коллекторе, где такая пара остаётся неоднозначной.
  if (serviceId === 'max' && Array.isArray(duplicateTitles) && duplicateTitles.length) {
    const duplicated = new Set(duplicateTitles.map(title => String(title)))
    usable = usable.filter(row => !duplicated.has(String((row && row.title) || '').trim()))
  }
  const pinIds = eventFastpathPinsFor(serviceId, usable)
  if (!pinIds.length) return Promise.resolve([])
  const svc = (state.cfg.services || []).find(service => service.id === serviceId)
  if (!svc) return Promise.resolve([])
  // Периодический скан уже держит гостя: не теряем событие, а повторяем один
  // раз после освобождения (страховка всё равно добёрет при отказе).
  if (eventFastpathGuestBusy(serviceId) ||
      (typeof pollUnreadServiceBusy === 'function' && pollUnreadServiceBusy(serviceId))) {
    eventFastpathSweepRetryLater(serviceId, rows, duplicateTitles)
    return Promise.resolve([])
  }
  const stats = eventFastpathStats()
  stats.sweeps += 1
  stats.pins += pinIds.length
  stats.lastSweepAt = Date.now()
  return runUnreadJob('event:' + serviceId, serviceId, async job => {
    try {
      const ran = await pollUnreadService(svc, job, pinIds, { noScroll: true, eventFastpath: true, source: 'event' })
      if (ran === false) {
        eventFastpathSweepRetryLater(serviceId, rows, duplicateTitles)
        return false
      }
      return true
    } finally {
      // Событие тоже просит один пересчёт на кадр, а не по одному на сервис.
      if (typeof scheduleUnreadPresentation === 'function') scheduleUnreadPresentation()
      else refreshUnreadPresentation()
    }
  }).then(ran => ran === false ? [] : pinIds)
}
async function eventFastpathWaitLoop(entry) {
  const serviceId = entry.serviceId
  while (entry.active && entry.view === state.svcViews[serviceId]) {
    const watch = eventFastpathWatch(serviceId)
    if (!watch.pids.length && !watch.hrefs.length && !watch.titles.length && !(watch.chatIds || []).length) {
      eventFastpathDisarm(serviceId)
      return
    }
    let result = null
    try {
      result = await eventFastpathGuestCall(entry, eventFastpathConfigFor(serviceId, watch, {}))
    } catch (e) {
      result = { ok: false, code: 'GUEST_FAILED' }
    }
    if (!entry.active || state.svcViews[serviceId] !== entry.view) return
    if (!result || result.ok !== true) { eventFastpathUnavailable(serviceId, result && result.code, entry); return }
    // Живой ответ (idle или пачка строк) — доказательство, что цикл наблюдения
    // не завис. eventFastpathWatcherHealthy считает возраст именно этого
    // подтверждения, а не отсутствие событий у тихого сервиса.
    entry.lastOkAt = Date.now()
    // Число watched-строк из текущего DOM: 0 → сервис «слеп», coverage падает,
    // интервал возвращается к 5 с; появление строк — обратно к страховке.
    if (eventFastpathTrackWatchedRows(entry, result)) eventFastpathReschedule()
    if (result.idle === true) {
      // Наблюдатель жив и контейнер списка найден, но изменений нет: для
      // детектора застоя это нейтральный исход — ни данные, ни ошибка.
      if (serviceId === 'max') maxStallNoteScan('max', 'idle', 'event')
      continue
    }
    const rows = Array.isArray(result.keys) ? result.keys : []
    if (!rows.length) continue
    const stats = eventFastpathStats()
    stats.batches += 1
    stats.rows += rows.length
    stats.lastEventAt = Date.now()
    // События ЭТОГО сервиса: ydx без единой пачки событий не получает
    // страховочную паузу (см. eventFastpathWatcherHealthy).
    entry.lastEventAt = stats.lastEventAt
    entry.events = (Number(entry.events) || 0) + 1
    // MAX: список реально перерисовался — скан здоров, счётчик застоя сброшен.
    if (serviceId === 'max') maxStallNoteScan('max', 'data', 'event')
    const swept = await eventFastpathSweep(serviceId, rows, result.duplicateTitles)
    if (!entry.active) return
    // пачка строк, не давшая ни одного пина (перерисовка списка), не должна
    // крутить цикл вхолостую
    if (!swept.length) await new Promise(resolve => setTimeout(resolve, 200))
  }
}

function eventFastpathRearm(serviceId) {
  const entry = eventFastpathEntry(serviceId)
  if (entry) {
    entry.active = false
    entry.armed = false
    delete eventFastpathEntries()[serviceId]
  }
  return eventFastpathArm(serviceId)
}

async function eventFastpathArm(serviceId) {
  const targets = EVENT_FASTPATH_TARGETS[serviceId]
  const view = state.svcViews[serviceId]
  if (!targets || !view || typeof view.executeJavaScript !== 'function') return false
  if (!eventFastpathSettings().enabled) return false
  const watch = eventFastpathWatch(serviceId)
  if (!watch.pids.length && !watch.hrefs.length && !watch.titles.length && !(watch.chatIds || []).length) return false
  const previous = eventFastpathEntry(serviceId)
  if (previous && previous.view === view && previous.installing) return false
  if (previous && previous.view === view && previous.active && previous.armed) return true
  if (previous) eventFastpathDisarm(serviceId)
  const entry = {
    serviceId, view, active: true, armed: false, installing: true,
    generation: ((state.eventFastpathGeneration || {})[serviceId] || 0) + 1,
    lastEventAt: 0, armedAt: 0, lastOkAt: 0, events: 0, lastFailureAt: 0, failureCode: ''
  }
  if (!state.eventFastpathGeneration) state.eventFastpathGeneration = {}
  state.eventFastpathGeneration[serviceId] = entry.generation
  eventFastpathEntries()[serviceId] = entry
  let result = null
  try {
    result = await eventFastpathGuestCall(entry, eventFastpathConfigFor(serviceId, watch, { installOnly: true }))
  } catch (e) {
    result = { ok: false, code: 'GUEST_FAILED' }
  }
  entry.installing = false
  if (!entry.active || state.svcViews[serviceId] !== view) return false
  if (!result || result.ok !== true) {
    if (eventFastpathEntries()[serviceId] === entry) delete eventFastpathEntries()[serviceId]
    entry.active = false
    eventFastpathUnavailable(serviceId, result && result.code, entry)
    return false
  }
  entry.armed = true
  // Установка доказала, что контейнер найден и наблюдатель стоит. Отсчёт
  // «молчания» цикла идёт от этого подтверждения; события ydx — отдельный
  // счётчик, без них страховочная пауза не выдаётся.
  entry.armedAt = Date.now()
  entry.lastOkAt = entry.armedAt
  // installOnly вернул, сколько watched-строк реально в DOM. Ноль — взведён,
  // но слеп: coverage и страховочный интервал обязаны это учитывать.
  const installedRows = Number(result.rows)
  entry.watchedRows = Number.isFinite(installedRows) && installedRows >= 0 ? Math.floor(installedRows) : 0
  eventFastpathStats().arms += 1
  if (state.eventFastpathFailures) delete state.eventFastpathFailures[serviceId]
  const retries = state.eventFastpathRetry
  if (retries && retries[serviceId]) { clearTimeout(retries[serviceId]); delete retries[serviceId] }
  eventFastpathReschedule()
  eventFastpathWaitLoop(entry).catch(() => {})
  return true
}

function eventFastpathUnavailable(serviceId, code, failedEntry) {
  const stats = eventFastpathStats()
  stats.failures += 1
  stats.lastFailure = String(code || 'UNKNOWN').slice(0, 40)
  const failures = state.eventFastpathFailures || (state.eventFastpathFailures = {})
  failures[serviceId] = (failures[serviceId] || 0) + 1
  // Отказ после установки оставлял entry.active/armed = true: повторный
  // eventFastpathArm() по таймеру возвращал true и НИЧЕГО не переустанавливал,
  // то есть цикл наблюдения был мёртв навсегда, а покрытие оставалось полным.
  // Снимаем ИМЕННО отказавший entry: если документ успел перевзвести
  // наблюдатель, свежую запись не трогаем.
  const entry = failedEntry || eventFastpathEntry(serviceId)
  if (entry && (!failedEntry || eventFastpathEntries()[serviceId] === entry)) {
    entry.lastFailureAt = Date.now()
    entry.failureCode = String(code || 'UNKNOWN').slice(0, 40)
    entry.active = false
    entry.armed = false
    if (eventFastpathEntries()[serviceId] === entry) delete eventFastpathEntries()[serviceId]
  }
  // MAX: наблюдатель не встал или гость не ответил — это тоже плохой скан.
  // Событийный путь и страховочный опрос кормят один счётчик застоя.
  if (serviceId === 'max') maxStallNoteScan('max', 'error', 'event')
  // Сломанная/неготовая страница не должна дёргаться каждые 3 с вечно:
  // 3 → 6 → 12 → 24 → 48 → 60 с, сброс при успешной установке.
  const delay = Math.min(60000, EVENT_FASTPATH_DEFAULTS.retryMs * Math.pow(2, Math.min(5, failures[serviceId] - 1)))
  const retries = state.eventFastpathRetry || (state.eventFastpathRetry = {})
  if (retries[serviceId]) clearTimeout(retries[serviceId])
  retries[serviceId] = setTimeout(() => {
    delete retries[serviceId]
    const view = state.svcViews[serviceId]
    if (!view || view.isConnected === false) return
    eventFastpathArm(serviceId).catch(() => {})
  }, delay)
  eventFastpathReschedule()
}

function eventFastpathDisarm(serviceId) {
  const retries = state.eventFastpathRetry
  if (retries && retries[serviceId]) { clearTimeout(retries[serviceId]); delete retries[serviceId] }
  const sweepRetries = state.eventFastpathSweepRetry
  if (sweepRetries && sweepRetries[serviceId]) { clearTimeout(sweepRetries[serviceId]); delete sweepRetries[serviceId] }
  // Отложенный arm тоже принадлежит этой вьюхе: после disarm/уничтожения он
  // не должен воскрешать наблюдатель.
  const armTimers = state.eventFastpathArmTimers
  if (armTimers && armTimers[serviceId]) { clearTimeout(armTimers[serviceId]); delete armTimers[serviceId] }
  const entry = eventFastpathEntry(serviceId)
  if (!entry) return false
  if (entry.active) eventFastpathStats().disarms += 1
  entry.active = false
  entry.armed = false
  if (eventFastpathEntries()[serviceId] === entry) delete eventFastpathEntries()[serviceId]
  eventFastpathReschedule()
  return true
}

function eventFastpathScheduleArm(serviceId, delayMs) {
  const timers = state.eventFastpathArmTimers || (state.eventFastpathArmTimers = {})
  if (timers[serviceId]) clearTimeout(timers[serviceId])
  const scheduledView = state.svcViews[serviceId]
  timers[serviceId] = setTimeout(() => {
    delete timers[serviceId]
    // Таймер мог пережить замену/выгрузку вьюхи: армим только актуальную.
    if (state.svcViews[serviceId] !== scheduledView) return
    if (!scheduledView || scheduledView.isConnected === false) return
    eventFastpathRearm(serviceId).catch(() => {})
  }, Number.isFinite(delayMs) ? delayMs : 150)
}

// Переарминг на загрузку/навигацию вьюхи и снятие при её уничтожении.
function eventFastpathAttach(serviceId, view) {
  if (!EVENT_FASTPATH_TARGETS[serviceId] || !view || typeof view.addEventListener !== 'function') return false
  if (view.__hubFastpathWired) return true
  view.__hubFastpathWired = true
  const rearm = () => eventFastpathScheduleArm(serviceId)
  try {
    view.addEventListener('dom-ready', rearm)
    view.addEventListener('did-finish-load', rearm)
    view.addEventListener('did-navigate', rearm)
    view.addEventListener('destroyed', () => eventFastpathDisarm(serviceId))
  } catch (e) { return false }
  eventFastpathScheduleArm(serviceId, 0)
  return true
}

// Покрытие (агрегат для диагностики): сервис с избранным считается страхуемым
// событийно только когда его наблюдатель реально стоит и ВИДИТ ВСЕ watched-
// строки. Взведённый, но слепой или частичный наблюдатель покрытием не
// считается — иначе прокрутка ждала бы 60 с, пока остальные строки избранного
// появятся в DOM сами. Виртуализированный список держит в DOM лишь видимое
// окно, поэтому при десятках избранных partial — обычное состояние.
// Каденцию опроса это больше не задаёт (P2-06): интервал считается ПО СЕРВИСУ
// в unreadServiceIntervalMs, а здесь остаётся сводка «все ли покрыты» и списки
// слепых/частичных для отчёта. Любой сбой — короткий интервал у этого сервиса.
function eventFastpathCoverage() {
  const relevant = []
  for (const serviceId of EVENT_FASTPATH_SERVICES) {
    const svc = (state.cfg.services || []).find(service => service.id === serviceId)
    if (!svc) continue
    if (!(state.cfg.pinned || []).some(pin => pin.serviceId === serviceId)) continue
    relevant.push(serviceId)
  }
  const armed = relevant.filter(serviceId => eventFastpathArmed(serviceId))
  const blind = armed.filter(serviceId => eventFastpathBlindService(serviceId))
  const partial = armed.filter(serviceId => eventFastpathPartialService(serviceId))
  // «Покрыт» — не только взведён: наблюдатель должен отвечать, а ydx ещё и
  // реально отдавать события. Иначе eventDrivenActive=true врал бы при мёртвом
  // наблюдателе (живой DEV: armed 2, extractEvent 0, NO_CONTAINER 12).
  const healthy = armed.filter(serviceId => eventFastpathWatcherHealthy(serviceId))
  return {
    relevant,
    armed,
    blind,
    partial,
    healthy,
    active: relevant.length > 0 && healthy.length === relevant.length && blind.length === 0 && partial.length === 0
  }
}

/* ---------- каденция опроса по сервисам (P2-06) ----------
   Расчёт вынесен в renderer-core/scheduler.js: интервал сервиса, ближайший
   срок, должные сервисы и возраст достоверного счётчика. Здесь остаются
   тонкие обёртки с прежними глобальными именами; таймеры, запись
   state.unreadPollLastAt и сам опрос не менялись (scheduleUnreadPolling и
   pollUnread ниже). */

function unreadCounterTrustedAt(serviceId) {
  return ChatHubScheduler.unreadCounterTrustedAt(serviceId)
}

function unreadCounterNoteTrusted(serviceId, at) {
  return ChatHubScheduler.unreadCounterNoteTrusted(serviceId, at)
}

function unreadCounterAgeMs(serviceId, now) {
  return ChatHubScheduler.unreadCounterAgeMs(serviceId, now)
}

function unreadCounterAges(now) {
  return ChatHubScheduler.unreadCounterAges(now)
}

function unreadServiceVisible(serviceId) {
  return ChatHubScheduler.unreadServiceVisible(serviceId)
}

function unreadServiceCovered(serviceId) {
  return ChatHubScheduler.unreadServiceCovered(serviceId)
}

function unreadServiceIntervalMs(serviceId) {
  return ChatHubScheduler.unreadServiceIntervalMs(serviceId)
}

function unreadPollPlan(now) {
  return ChatHubScheduler.unreadPollPlan(now)
}

function unreadPollWaitMs(now) {
  return ChatHubScheduler.unreadPollWaitMs(now)
}

function unreadPollDueServices(now) {
  return ChatHubScheduler.unreadPollDueServices(now)
}

function unreadPollIntervalMs() {
  return ChatHubScheduler.unreadPollIntervalMs()
}

function eventFastpathEnsureArmed() {
  if (!eventFastpathSettings().enabled) return
  for (const serviceId of EVENT_FASTPATH_SERVICES) {
    const svc = (state.cfg.services || []).find(service => service.id === serviceId)
    const view = state.svcViews[serviceId]
    if (!svc || !view || view.isConnected === false) continue
    if (eventFastpathArmed(serviceId)) continue
    const entry = eventFastpathEntry(serviceId)
    if (entry && entry.installing) continue
    if (state.eventFastpathRetry && state.eventFastpathRetry[serviceId]) continue
    eventFastpathArm(serviceId).catch(() => {})
  }
}

function eventFastpathReschedule() {
  if (state.unreadPollTimer) scheduleUnreadPolling()
}

function scheduleUnreadPolling(delayMs) {
  if (state.unreadPollTimer) { clearTimeout(state.unreadPollTimer); state.unreadPollTimer = null }
  const wait = Number.isFinite(delayMs) ? Math.max(0, delayMs) : unreadPollWaitMs(Date.now())
  state.unreadPollTimer = setTimeout(() => {
    state.unreadPollTimer = null
    // Просыпаемся к самому раннему сроку и опрашиваем ТОЛЬКО сервисы, чей срок
    // наступил: неполный список одного сервиса больше не ускоряет остальные.
    const due = unreadPollDueServices(Date.now())
    const work = due.length ? pollUnread({ services: due }) : Promise.resolve()
    Promise.resolve().then(() => work).catch(() => {}).then(() => {
      eventFastpathEnsureArmed()
      scheduleUnreadPolling()
    })
  }, wait)
}

/* ---------- немедленный опрос при возврате внимания ----------
   Страховочная пауза покрытого сервиса — до 30 с (safetyPollSeconds). Пока
   окно было свёрнуто/без фокуса, новый чат мог прийти и «не подняться» в
   Избранном: пользователь возвращается, а порядок старый. Возврат фокуса,
   visibilitychange=visible и открытие вкладки «Избранное» — это явный взгляд
   пользователя на список, поэтому один раз опрашиваются ВСЕ сервисы, без
   ожидания чьего-либо срока. Debounce 400 мс склеивает пару
   focus+visibilitychange и клик по вкладке в один проход. */
const UNREAD_FOREGROUND_DEBOUNCE_MS = 400

function scheduleForegroundUnreadPoll(reason) {
  if (!state.cfg || !Array.isArray(state.cfg.services) || !state.cfg.services.length) return false
  // Уже запланирован: серия событий не должна множить опросы.
  if (state.foregroundUnreadTimer) return false
  state.foregroundUnreadAt = Date.now()
  state.foregroundUnreadReason = String(reason || '')
  state.foregroundUnreadTimer = setTimeout(() => {
    state.foregroundUnreadTimer = null
    const services = (state.cfg.services || []).map(svc => svc && svc.id).filter(Boolean)
    if (!services.length) return
    const work = typeof pollUnread === 'function' ? pollUnread({ services, foreground: true }) : Promise.resolve()
    Promise.resolve().then(() => work).catch(() => {}).then(() => {
      if (typeof eventFastpathEnsureArmed === 'function') eventFastpathEnsureArmed()
      if (typeof scheduleUnreadPolling === 'function') scheduleUnreadPolling()
    })
  }, UNREAD_FOREGROUND_DEBOUNCE_MS)
  return true
}

// Слушатели вешаются один раз из init(). visibilityState может отсутствовать в
// старых стендах — тогда решает document.hidden === false.
function initForegroundUnreadPolling() {
  // Фокус внутри гостя (document.activeElement — <webview>) означает клик по
  // мессенджеру, а не возврат в оболочку. Опрос всех сервисов в этот момент
  // запускает тяжёлые executeJavaScript, в том числе в активной пин-вьюхе, и
  // блокирует её отрисовку — это единственное focus-поведение, которого нет в
  // 0.5.7 (там такого обработчика не было). Такой фокус опрос не заказывает.
  const focusInsideGuest = () => {
    try {
      const active = document && document.activeElement
      return !!active && String(active.tagName || '').toUpperCase() === 'WEBVIEW'
    } catch (e) { return false }
  }
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', () => {
        if (focusInsideGuest()) return
        scheduleForegroundUnreadPoll('focus')
      })
    }
  } catch (e) {}
  try {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        const visible = document.visibilityState === 'visible' || document.hidden === false
        if (visible && !focusInsideGuest()) scheduleForegroundUnreadPoll('visible')
      })
    }
  } catch (e) {}
}

// Единственная точка «пришло новое сообщение»: переход unread 0→N.
// Это счётчик ПЕРЕХОДОВ для интерфейса, а не подтверждённых показов
// системных уведомлений (доставка не подключена). Повторные наблюдения того
// же непрочитанного и рост N→N+1 не считаются; возврат в 0 снова разрешает
// один переход. Событийный и страховочный пути зовут её из общего места,
// поэтому дублей нет.
function eventFastpathNoteUnread(pinId, previousTotal, total) {
  const gate = state.eventFastpathUnreadGate || (state.eventFastpathUnreadGate = {})
  const now = Math.max(0, Number(total) || 0)
  if (!pinId) return false
  if (now <= 0) { delete gate[pinId]; return false }
  if (gate[pinId] !== undefined) return false
  if (previousTotal !== 0) return false
  gate[pinId] = now
  eventFastpathStats().unreadTransitions += 1
  return true
}

// Отчёт без идентификаторов: только счётчики и интервалы. Нужен, чтобы
// сравнить «до/после» по вызовам экстрактора и скроллам.
function eventFastpathReport() {
  const stats = eventFastpathStats()
  const settings = eventFastpathSettings()
  const coverage = eventFastpathCoverage()
  const stall = maxStallReport()
  const now = Date.now()
  const plan = unreadPollPlan(now)
  const elapsed = Math.max(1, now - stats.startedAt)
  const perMinute = value => Math.round(value * 60000 / elapsed * 100) / 100
  return {
    enabled: settings.enabled,
    // Доставка системных уведомлений не подключена. Поле явно отделяет
    // счётчик переходов от подтверждённых показов Windows.
    notificationDelivery: notificationDeliveryStatus(),
    debounceMs: settings.debounceMs,
    safetyPollSeconds: settings.safetyPollSeconds,
    pollIntervalMs: unreadPollIntervalMs(),
    // Каденция по сервисам (P2-06): свой интервал и срок следующей проверки.
    // Только числа и id сервисов: ни названий, ни идентификаторов чатов.
    pollPlan: plan.map(item => ({
      serviceId: item.serviceId,
      intervalMs: item.intervalMs,
      dueInMs: Math.max(0, item.nextAt - now),
      covered: unreadServiceCovered(item.serviceId)
    })),
    // Возраст последнего ДОСТОВЕРНОГО счётчика по сервисам, мс. null — полного
    // ответа ещё не было. Метрика старения: значение растёт, пока сервис не
    // подтвердит счётчик новым ответом.
    counterAgeMs: unreadCounterAges(now),
    eventDrivenActive: coverage.active,
    servicesWithFavorites: coverage.relevant.length,
    armedServices: coverage.armed.length,
    // Сколько названий реально в наблюдении (TG-username-пины без pid, MAX).
    // Только число: ни названий, ни идентификаторов.
    watchTitles: EVENT_FASTPATH_SERVICES.reduce((acc, id) => acc + eventFastpathWatch(id).titles.length, 0),
    // Взведённые, но слепые сервисы (watched-строк в DOM ноль) и число таких
    // строк по сервису. Только агрегаты: ни названий, ни идентификаторов чатов.
    blindServices: coverage.blind.length,
    // Здоровье наблюдателей по сервисам: armed без событий/ответов — не
    // покрытие. Только числа и код отказа, без названий чатов.
    watchers: typeof eventFastpathWatchers === 'function' ? eventFastpathWatchers() : null,
    watchedRows: coverage.relevant.reduce((acc, serviceId) => {
      const entry = eventFastpathEntry(serviceId)
      const rows = Number(entry && entry.watchedRows)
      acc[serviceId] = Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 0
      return acc
    }, {}),
    // Детектор застоя MAX: подряд идущие плохие сканы, число перезагрузок
    // скрытой вкладки и код причины последней. Только числа и коды.
    maxStallScans: stall.scans,
    maxReloads: stall.reloads,
    maxLastReloadReason: stall.lastReason,
    elapsedMs: Date.now() - stats.startedAt,
    counters: {
      arms: stats.arms, disarms: stats.disarms, failures: stats.failures,
      batches: stats.batches, rows: stats.rows, sweeps: stats.sweeps, pins: stats.pins,
      extractCalls: stats.extractCalls, extractEvent: stats.extractEvent,
      extractPoll: stats.extractPoll, scrollEnabled: stats.scrollEnabled,
      unreadTransitions: stats.unreadTransitions, lastEventAt: stats.lastEventAt,
      lastSweepAt: stats.lastSweepAt, lastFailure: stats.lastFailure
    },
    perMinute: {
      extractCalls: perMinute(stats.extractCalls),
      extractEvent: perMinute(stats.extractEvent),
      extractPoll: perMinute(stats.extractPoll),
      scrollEnabled: perMinute(stats.scrollEnabled),
      unreadTransitions: perMinute(stats.unreadTransitions)
    }
  }
}

/* MAX_STALL_RELOAD_BEGIN */
// MAX в скрытой вкладке иногда перестаёт обновлять список: страница жива, а
// экстрактор перестаёт отдавать строки. Раньше это лечилось слепой
// перезагрузкой раз в 60 с — и когда она была нужна, и когда нет. Теперь
// перезагрузка выполняется только ПО ФАКТУ ЗАСТОЯ: N подряд плохих сканов
// (ошибка, таймаут или пустой результат при наличии избранного) и только у
// скрытой вкладки. Здоровый скан (строки/обновления есть) обнуляет счётчик,
// поэтому «просто прошло время» reload не вызывает никогда. Событийный путь и
// страховочный опрос считают один и тот же счётчик.
const MAX_STALL_RELOAD_DEFAULTS = Object.freeze({ scans: 3, minScans: 2, maxScans: 10 })

function maxStallReloadSettings() {
  const raw = (state.cfg || {}).maxStallReloadScans
  // Пустое/булево значение — это не число: берём умолчание, а не «0 → 2».
  const numeric = raw === null || raw === undefined || raw === '' || typeof raw === 'boolean' ? NaN : Number(raw)
  const scans = Number.isFinite(numeric) ? Math.round(numeric) : MAX_STALL_RELOAD_DEFAULTS.scans
  return {
    scans: Math.max(MAX_STALL_RELOAD_DEFAULTS.minScans, Math.min(MAX_STALL_RELOAD_DEFAULTS.maxScans, scans))
  }
}

// Диагностика: только счётчики и коды, никаких идентификаторов чатов.
function maxStallState() {
  if (!state.maxStall) state.maxStall = { scans: 0, reloads: 0, lastReason: '' }
  const stall = state.maxStall
  if (!Number.isFinite(stall.scans)) stall.scans = 0
  if (!Number.isFinite(stall.reloads)) stall.reloads = 0
  if (typeof stall.lastReason !== 'string') stall.lastReason = ''
  return stall
}

function maxStallViewVisible() {
  let pane = null
  try { pane = document.querySelector('section[data-tab="svc:max"]') } catch (e) { pane = null }
  return !!(pane && pane.classList && pane.classList.contains('visible'))
}

// Исход скана по строкам экстрактора MAX:
//   data  — есть строки/данные: счётчик застоя сбрасывается;
//   empty — 0 строк при наличии избранного: плохой скан.
function maxStallClassifyRows(rows) {
  const list = Array.isArray(rows) ? rows : []
  for (const row of list) {
    if (!row) continue
    // found=false бывает и у живой строки (неразобранный бейдж «99+»),
    // поэтому «данные есть» доказывают время, ранг, превью или счётчик.
    if (row.found === true) return 'data'
    if (row.time) return 'data'
    if (typeof row.rank === 'number' && row.rank < 9999) return 'data'
    if (row.preview) return 'data'
    if (Number(row.count) > 0) return 'data'
  }
  return 'empty'
}

// Скан завершён (или прерван по дедлайну) — учесть исход. Возвращает код
// решения: reloaded | bad-counted | visible | loading | data | neutral | no-pins.
function maxStallNoteScan(serviceId, kind, source) {
  if (serviceId !== 'max') return ''
  const pins = ((state.cfg || {}).pinned || []).filter(pin => pin && pin.serviceId === 'max').length
  const stall = maxStallState()
  // Без избранного MAX наблюдать нечего: счётчик не растёт и не копится.
  if (!pins) { stall.scans = 0; return 'no-pins' }
  if (kind === 'data') { stall.scans = 0; return 'data' }
  if (kind !== 'empty' && kind !== 'error') return 'neutral'
  // Страница ещё грузится — это не застой, а загрузка: перезагрузка её не
  // ускорит, поэтому такие сканы не считаются (и счётчик не сбрасывают).
  const view = state.svcViews && state.svcViews[serviceId]
  try {
    if (view && typeof view.isLoading === 'function' && view.isLoading()) return 'loading'
  } catch (e) {}
  const settings = maxStallReloadSettings()
  stall.scans += 1
  if (stall.scans > settings.scans) stall.scans = settings.scans
  if (stall.scans < settings.scans) return 'bad-counted'
  // Порог достигнут, но видимая вкладка не перезагружается НИКОГДА: счётчик
  // остаётся на пороге, поэтому первый плохой скан уже скрытой вкладки лечит
  // застой, а лишних перезагрузок нет.
  if (maxStallViewVisible()) return 'visible'
  if (!view || typeof view.reload !== 'function' || view.isConnected === false) return 'no-view'
  try { view.reload() } catch (e) { return 'reload-failed' }
  stall.reloads += 1
  stall.lastReason = (kind === 'empty' ? 'STALL_EMPTY' : 'STALL_ERROR') +
    (source ? ':' + String(source).slice(0, 8).toUpperCase() : '')
  stall.scans = 0
  return 'reloaded'
}

function maxStallReport() {
  const stall = maxStallState()
  return { scans: stall.scans, reloads: stall.reloads, lastReason: stall.lastReason }
}
/* MAX_STALL_RELOAD_END */

/* EVENT_FASTPATH_SHELL_END */

/* EVENT_FASTPATH_GUEST_BEGIN */
// Поиск контейнера списка ВНУТРИ webview мессенджера. Вынесен отдельной
// функцией: сериализуется в гостя рядом с __chatHubFastpathWait и проверяется
// vm-стендом без Electron. Кандидаты классов — первый, который реально
// содержит строки. Если ни один класс не совпал (Telemost/MAX меняют разметку
// между сборками), поднимаемся от первой строки к прокручиваемому родителю со
// строками: раньше этот фолбэк был жёстко зашит под селекторы TG, и для ydx
// любой переименованный контейнер давал NO_CONTAINER.
function __chatHubFastpathFindContainer(cfg, doc) {
  const asList = value => Array.isArray(value) ? value : (value ? [value] : [])
  const rows = asList(cfg && cfg.rows)
  const probe = cfg && cfg.rowProbe ? [cfg.rowProbe] : []
  const selectors = rows.concat(probe.filter(selector => rows.indexOf(selector) < 0))
  const countRows = node => {
    let total = 0
    for (const selector of selectors) {
      try { total = Math.max(total, node ? node.querySelectorAll(selector).length : 0) } catch (e) {}
    }
    return total
  }
  const connected = node => !!node && node.isConnected !== false
  for (const selector of asList(cfg && cfg.containers)) {
    let nodes = []
    try { nodes = Array.from(doc.querySelectorAll(selector)) } catch (e) { nodes = [] }
    for (const node of nodes) {
      if (!connected(node)) continue
      if (countRows(node) > 0) return node
    }
  }
  // Фолбэк: первая строка списка → вверх до прокручиваемого родителя, в
  // котором есть строки. Работает при любых именах классов контейнера.
  try {
    let probeRow = null
    for (const selector of selectors) {
      try { probeRow = probeRow || doc.querySelector(selector) } catch (e) {}
      if (probeRow) break
    }
    const parentOf = node => node && (node.parentElement || node.parentNode || null)
    let walk = parentOf(probeRow)
    while (walk && walk !== doc.body && walk !== doc.documentElement) {
      if (countRows(walk) >= 3 && (walk.scrollHeight - walk.clientHeight) > 20) return walk
      walk = parentOf(walk)
    }
    const parent = parentOf(probeRow)
    if (parent && countRows(parent) >= 1) return parent
  } catch (e) {}
  return null
}

// Живёт ВНУТРИ webview мессенджера. Держит MutationObserver на контейнере
// списка и разрешает ожидающий вызов шелла только когда меняется видимый
// отпечаток строки ИЗБРАННОГО чата. Строки вне избранного игнорируются, поэтому
// присутствие и «печатает…» чужих чатов шелл не будят.
function __chatHubFastpathWait(config) {
  return new Promise(resolve => {
    try {
      const cfg = config || {}
      const debounceMs = Math.max(100, Math.min(2000, Number(cfg.debounceMs) || 250))
      const idleMs = Math.max(5000, Number(cfg.idleMs) || 30000)
      const hub = window.__hubFastpath || (window.__hubFastpath = {
        observer: null, container: null, queue: [], waiters: [], timer: null,
        batch: null, sigs: null, tokens: null, titles: null, seq: 0, rows: 0
      })
      if (!hub.tokens && typeof WeakMap === 'function') hub.tokens = new WeakMap()
      if (!hub.sigs) hub.sigs = new Map()
      if (!hub.titles) hub.titles = new Map()
      const asList = value => Array.isArray(value) ? value : (value ? [value] : [])
      const attr = (node, name) => {
        try { return node && node.getAttribute ? String(node.getAttribute(name) || '') : '' } catch (e) { return '' }
      }
      const textFrom = (row, selectors) => {
        for (const selector of asList(selectors)) {
          let element = null
          try { element = row.querySelector(selector) } catch (e) { element = null }
          if (element) return String(element.textContent == null ? '' : element.textContent).replace(/\s+/g, ' ').trim()
        }
        return ''
      }
      const tokenOf = row => {
        if (!hub.tokens) return 0
        let token = hub.tokens.get(row)
        if (!token) { token = ++hub.seq; hub.tokens.set(row, token) }
        return token
      }
      // D-07: у Телемоста стабильный chatId лежит в React-пропсах строки, а
      // не в DOM. Контракт тот же, что у __chatHubYdxUnread: один fiber,
      // ветка до 12 уровней, только скалярный chatId, оба React-дерева.
      const chatIdOf = row => {
        if (cfg.serviceId !== 'ydx' || !row) return ''
        try {
          const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
          const validId = new RegExp('^(?:[0-9]+/[0-9]+/' + uuid + '|' + uuid + '_' + uuid + ')$')
          const own = (object, key) => object && Object.getOwnPropertyDescriptor(object, key)?.value
          const branchId = (fiber, target) => {
            if (!fiber || fiber.stateNode !== target) return ''
            let id = ''
            for (let node = fiber.return, depth = 0; node && depth < 12; node = node.return, depth++) {
              if (typeof node.type === 'string') break
              const value = own(node.memoizedProps, 'chatId')
              if (value !== undefined) {
                if (typeof value !== 'string' || !validId.test(value) || (id && id !== value)) return ''
                id = value
              }
            }
            return id
          }
          const keys = Object.keys(row).filter(key => key.startsWith('__reactFiber$'))
          if (keys.length !== 1) return ''
          const fiber = own(row, keys[0])
          const id = branchId(fiber, row)
          if (!id) return ''
          if (fiber?.alternate && branchId(fiber.alternate, row) !== id) return ''
          return id
        } catch (e) { return '' }
      }
      const keyOf = row => {
        if (!row) return null
        let title = ''
        for (const selector of asList(cfg.titleSelectors)) {
          let element = null
          try { element = row.querySelector(selector) } catch (e) { element = null }
          if (element) {
            title = String(element.textContent == null ? '' : element.textContent).replace(/\s+/g, ' ').trim()
            if (title) break
          }
        }
        let pid = attr(row, 'data-peer-id')
        if (!pid) {
          try {
            const peer = row.querySelector('[data-peer-id]')
            pid = peer ? attr(peer, 'data-peer-id') : ''
          } catch (e) { pid = '' }
        }
        const href = attr(row, 'href')
        const chatId = chatIdOf(row)
        if (!pid && !href && !title && !chatId) return null
        return { pid: pid, href: href, title: title, chatId: chatId, token: tokenOf(row) }
      }
      const signatureOf = row => {
        const parts = [attr(row, 'data-peer-id'), attr(row, 'href'), cfg.serviceId === 'ydx' ? chatIdOf(row) : '']
        for (const selector of asList(cfg.signature)) parts.push(textFrom(row, selector))
        return parts.join('\u0001')
      }
      const watch = cfg.watch || {}
      const list = value => Array.isArray(value) ? value.map(item => String(item)) : []
      const watchPids = list(watch.pids)
      const watchHrefs = list(watch.hrefs).map(item => item.toLowerCase())
      const watchTitles = list(watch.titles)
      const watchChatIds = list(watch.chatIds)
      const watched = key => {
        if (!key) return false
        if (key.pid && watchPids.indexOf(String(key.pid)) >= 0) return true
        if (key.href && watchHrefs.indexOf(String(key.href).toLowerCase()) >= 0) return true
        if (key.chatId && watchChatIds.indexOf(String(key.chatId)) >= 0) return true
        if (key.title && watchTitles.indexOf(key.title) >= 0) return true
        return false
      }
      // Сколько watched-строк РЕАЛЬНО сейчас в DOM контейнера. Строка вне DOM
      // (виртуализация, другая папка, прокрутка) наблюдателю не видна: ноль
      // здесь значит «взведён, но слеп» — событийного покрытия у сервиса нет.
      const watchedRowsNow = () => {
        const container = hub.container
        if (!container || container.isConnected === false) return 0
        const seen = new Set()
        let total = 0
        for (const selector of asList(cfg.rows)) {
          let nodes = []
          try { nodes = Array.from(container.querySelectorAll(selector)) } catch (e) { nodes = [] }
          for (const row of nodes) {
            if (!row || row.isConnected === false) continue
            if (seen.has(row)) continue
            seen.add(row)
            if (watched(keyOf(row))) total += 1
          }
        }
        return total
      }
      const rowOf = node => {
        let element = node
        if (element && element.nodeType === 3) element = element.parentElement
        if (!element || element.nodeType !== 1) return null
        for (const selector of asList(cfg.rows)) {
          try { const hit = element.closest ? element.closest(selector) : null; if (hit) return hit } catch (e) {}
        }
        return null
      }
      const seed = container => {
        hub.sigs = new Map()
        hub.titles = new Map()
        hub.rows = 0
        for (const selector of asList(cfg.rows)) {
          let nodes = []
          try { nodes = Array.from(container.querySelectorAll(selector)) } catch (e) { nodes = [] }
          if (!nodes.length) continue
          for (const row of nodes) {
            const key = keyOf(row)
            if (!watched(key)) continue
            hub.sigs.set(key.token, signatureOf(row))
            hub.titles.set(key.token, key.title || '')
            hub.rows += 1
          }
          // первый селектор мог поймать только служебные строки — пробуем следующий
          if (hub.rows > 0) break
        }
      }
      // MAX не имеет неизменного id строки: одинаковые названия в видимом
      // списке должны остаться неоднозначными, а не превратиться в один пин.
      // Считаем по ТЕКУЩЕМУ DOM: перерисованные/виртуализированные строки не
      // должны навсегда помечать название как дубль.
      const duplicates = () => {
        if (cfg.serviceId !== 'max') return []
        const counts = new Map()
        const count = row => {
          const key = keyOf(row)
          if (!watched(key)) return
          const name = String(key.title || '').trim()
          if (!name) return
          counts.set(name, (counts.get(name) || 0) + 1)
        }
        const container = hub.container
        if (container && container.isConnected !== false) {
          for (const selector of asList(cfg.rows)) {
            let nodes = []
            try { nodes = Array.from(container.querySelectorAll(selector)) } catch (e) { nodes = [] }
            if (!nodes.length) continue
            for (const row of nodes) count(row)
            break
          }
        } else {
          for (const title of hub.titles.values()) {
            const name = String(title || '').trim()
            if (name) counts.set(name, (counts.get(name) || 0) + 1)
          }
        }
        return Array.from(counts.keys()).filter(name => counts.get(name) > 1)
      }
      const flush = () => {
        hub.timer = null
        if (!hub.batch || !hub.batch.size) return
        const keys = Array.from(hub.batch.values())
        hub.batch.clear()
        for (const key of keys) {
          // одна строка — одна запись в очереди, даже если изменилась дважды
          const existing = hub.queue.findIndex(item => item.token === key.token)
          if (existing >= 0) hub.queue[existing] = key
          else hub.queue.push(key)
        }
        const waiters = hub.waiters.splice(0)
        for (const waiter of waiters) waiter.done({ ok: true, keys: hub.queue.splice(0), duplicateTitles: duplicates(), rows: watchedRowsNow() })
      }
      const consider = row => {
        const key = keyOf(row)
        if (!watched(key)) return
        const signature = signatureOf(row)
        if (hub.sigs.get(key.token) === signature) return
        if (hub.sigs.size > 2000) hub.sigs.clear()
        hub.sigs.set(key.token, signature)
        if (key.title) hub.titles.set(key.token, key.title)
        if (!hub.batch) hub.batch = new Map()
        hub.batch.set(key.token, key)
      }
      const observe = mutations => {
        for (const mutation of mutations) {
          const row = rowOf(mutation.target)
          if (row) consider(row)
          const added = mutation.addedNodes
          if (added) for (let index = 0; index < added.length; index++) {
            const next = rowOf(added[index])
            if (next) consider(next)
          }
        }
        if (!hub.batch || !hub.batch.size) return
        if (hub.timer) clearTimeout(hub.timer)
        hub.timer = setTimeout(flush, debounceMs)
      }
      const findContainer = () => __chatHubFastpathFindContainer(cfg, document)
      const container = findContainer()
      if (!container) { resolve({ ok: false, code: 'NO_CONTAINER', rows: 0 }); return }
      if (!hub.observer || hub.container !== container || (hub.container && hub.container.isConnected === false)) {
        if (hub.observer) { try { hub.observer.disconnect() } catch (e) {} }
        if (hub.timer) { clearTimeout(hub.timer); hub.timer = null }
        hub.batch = null
        seed(container)
        const observer = new MutationObserver(observe)
        observer.observe(container, {
          subtree: true, childList: true, characterData: true,
          attributes: true, attributeFilter: ['data-peer-id', 'href', 'class', 'aria-label', 'title']
        })
        hub.observer = observer
        hub.container = container
        hub.installedAt = Date.now()
      }
      if (cfg.installOnly === true) { resolve({ ok: true, installed: true, rows: watchedRowsNow() }); return }
      if (hub.queue.length) { resolve({ ok: true, keys: hub.queue.splice(0), duplicateTitles: duplicates(), rows: watchedRowsNow() }); return }
      const superseded = hub.waiters.splice(0)
      for (const waiter of superseded) waiter.done({ ok: true, idle: true, superseded: true, rows: watchedRowsNow() })
      let timer = null
      const waiter = { done: value => { if (timer) { clearTimeout(timer); timer = null } resolve(value) } }
      hub.waiters.push(waiter)
      timer = setTimeout(() => {
        const index = hub.waiters.indexOf(waiter)
        if (index >= 0) hub.waiters.splice(index, 1)
        waiter.done(hub.queue.length
          ? { ok: true, keys: hub.queue.splice(0), duplicateTitles: duplicates(), rows: watchedRowsNow() }
          : { ok: true, idle: true, rows: watchedRowsNow() })
      }, idleMs)
    } catch (error) {
      resolve({ ok: false, code: 'OBSERVE_FAILED', rows: 0, message: String((error && error.message) || '').slice(0, 120) })
    }
  })
}
/* EVENT_FASTPATH_GUEST_END */

if (typeof window !== 'undefined') {
  window.__chatHubEventFastpath = {
    report: () => eventFastpathReport(),
    settings: () => eventFastpathSettings(),
    intervalMs: () => unreadPollIntervalMs(),
    // План по сервисам и возраст достоверного счётчика — для живого замера:
    // видно, у кого короткий интервал и чей счётчик давно не подтверждался.
    pollPlan: () => unreadPollPlan(Date.now()).map(item => ({
      serviceId: item.serviceId, intervalMs: item.intervalMs, dueInMs: Math.max(0, item.nextAt - Date.now()),
      covered: unreadServiceCovered(item.serviceId)
    })),
    counterAgeMs: () => unreadCounterAges(Date.now()),
    // Здоровье наблюдателей: арм без событий/ответов не считается покрытием.
    watcherHealth: () => eventFastpathWatchers(),
    // Немедленный опрос по возврату внимания: когда запланирован и почему.
    foreground: () => ({
      scheduled: !!state.foregroundUnreadTimer,
      reason: state.foregroundUnreadReason || '',
      at: state.foregroundUnreadAt || 0
    })
  }
  // Живой замер P2-08: сколько запросов на пересчёт пришло, сколько реально
  // выполнено за кадр, сколько было полных пересборок списка и перестановок
  // строк, сколько раз считалась подпись unread-задачи и собирался гостевой
  // статический код. Только числа — ни названий чатов, ни адресов.
  window.__chatHubListPerf = {
    stats: () => Object.assign({}, listPerfStats()),
    reset: () => Object.assign({}, listPerfReset())
  }
}

// Per-service single-flight для pollUnreadService: событийный sweep и
// страховочный опрос не должны одновременно читать один webview. Второй
// вызов не подменяет полный ответ сервиса частичным pin-view — он
// переносится коротким таймером.
function pollUnreadServiceBusy(serviceId) {
  const flights = state.pollUnreadFlights
  const flight = flights && flights[serviceId]
  if (!flight) return false
  if (flight === true) return true
  const view = state.svcViews ? state.svcViews[serviceId] || null : null
  let epoch = 0
  if (view && typeof unreadViewState === 'function') {
    try { epoch = unreadViewState(view).epoch || 0 } catch (e) {}
  }
  return flight.view === view && flight.epoch === epoch
}

function scheduleDeferredUnreadPoll(serviceId, delayMs) {
  const timers = state.unreadPollDeferred || (state.unreadPollDeferred = {})
  if (timers[serviceId]) return
  const delay = Number.isFinite(delayMs) ? delayMs : 250
  timers[serviceId] = setTimeout(() => {
    delete timers[serviceId]
    const svc = ((state.cfg && state.cfg.services) || []).find(s => s && s.id === serviceId)
    if (!svc || !state.svcViews || !state.svcViews[serviceId]) return
    if (typeof pollUnread === 'function') pollUnread({ services: [serviceId] }).catch(() => {})
  }, delay)
}

// options.services — опросить только эти сервисы (планировщик зовёт те, чей
// срок наступил). Без options опрашиваются все: ручной вызов и тесты
// сохраняют прежний смысл.
async function pollUnread(options) {
  const only = options && Array.isArray(options.services) ? options.services : null
  const services = only ? state.cfg.services.filter(svc => only.indexOf(svc.id) >= 0) : state.cfg.services
  const lanes = state.cfg.priorityPollingEnabled === true ? priorityPins(Date.now()) : null
  await Promise.all(services.map(async svc => {
    // Время проверки фиксируется в момент старта: следующий срок считается от
    // него, а сервис, который в этот проход не попал, свой срок не теряет.
    state.unreadPollLastAt = state.unreadPollLastAt || {}
    state.unreadPollLastAt[svc.id] = Date.now()
    const viewState = state.unreadViews?.get(state.svcViews[svc.id])
    if (lanes && (recoverPriorityGuest(svc.id, Date.now()) || viewState?.recovering || viewState?.recoveryFailed)) return
    const selected = state.cfg.pinned.find(p => p.id === state.activePinId && p.serviceId === svc.id)
    if (selected) await refreshSelectedUnread(selected.id)
    // Слепой сервис (наблюдатель взведён, watched-строк ноль) не видит строк
    // вне TOP-N: fast lane берёт только 20 самых свежих, slow доходит до
    // остальных за ~5 минут, и новый бейдж такого чата не появляется. Пока
    // сервис слеп, читаем ВСЕ его избранные каждый цикл — как до lanes.
    // Зрячий сервис сохраняет прежнее распределение fast/slow без изменений.
    const blind = typeof eventFastpathBlindService === 'function' && eventFastpathBlindService(svc.id)
    const slowIds = lanes && !blind ? slowBatch(svc.id, lanes.slow, Date.now()) : []
    const ids = lanes && !blind ? [...lanes.fast.filter(id => state.cfg.pinned.some(p => p.id === id && p.serviceId === svc.id)), ...slowIds] : undefined
    return runUnreadJob('poll:' + svc.id, svc.id, async job => {
      job.slowIds = slowIds
      try {
        const ran = await pollUnreadService(svc, job, ids)
        if (ran === false && typeof scheduleDeferredUnreadPoll === 'function') scheduleDeferredUnreadPoll(svc.id)
      }
      finally {
        // Сервисы одного кадра складываются в один пересчёт строк/порядка.
        if (typeof scheduleUnreadPresentation === 'function') scheduleUnreadPresentation()
        else refreshUnreadPresentation()
      }
    })
  }))
}

// Fast, read-only lane for the selected chat: no scrolling, avatars or previews.
// A single bounded probe may bypass a slow background sweep; it never assumes
// that opening a chat means its newest messages have actually been read.
async function refreshSelectedUnread(pinId) {
  // Срез этой функции тоже исполняется в тестовых харнессах: без помощников
  // проверки документа поведение остаётся прежним (в приложении они есть).
  const documentKindOf = typeof guestDocumentKind === 'function' ? guestDocumentKind : () => 'service'
  const documentStateOf = typeof guestDocumentState === 'function' ? guestDocumentState : () => null
  const documentUnchanged = typeof guestDocumentUnchanged === 'function' ? guestDocumentUnchanged : () => true
  const sessionMatches = typeof guestSessionMatches === 'function' ? guestSessionMatches : () => true
  const loginProbe = typeof probeGuestLoginState === 'function' ? probeGuestLoginState : async () => 'unknown'
  const pin = state.cfg.pinned.find(p => p.id === pinId)
  if (!pin || state.activePinId !== pinId) return
  // MAX has no verified immutable row ID yet. The single-pin lane must not
  // bypass the full collector's ambiguity guard: алиасы local + remote
  // проверяются по ВСЕМ MAX-пинам. Если любой возможный алиас неоднозначен,
  // быстрый путь пропускается — экстрактор одного пина не видит соседей и
  // мог бы уйти в локальный fallback, который полный коллектор заблокировал.
  if (pin.serviceId === 'max') {
    const maxPins = state.cfg.pinned.filter(other => other.serviceId === 'max')
    // В узких стендах помощники могут отсутствовать: считаем те же алиасы
    // локально, чтобы проверка не ослаблялась.
    const aliasesOf = typeof maxPinAliases === 'function' ? maxPinAliases : other => {
      const aliases = []
      const add = value => {
        const name = String(value == null ? '' : value).trim()
        if (name && aliases.indexOf(name) < 0) aliases.push(name)
      }
      add(other && other.title)
      add(typeof maxRemoteTitleFor === 'function'
        ? maxRemoteTitleFor(other)
        : String((state.maxRemoteTitle || {})[other && other.id] || '').trim())
      return aliases
    }
    const countsOf = typeof maxPinAliasCounts === 'function' ? maxPinAliasCounts : list => {
      const counts = new Map()
      for (const item of list) {
        for (const alias of aliasesOf(item)) counts.set(alias, (counts.get(alias) || 0) + 1)
      }
      return counts
    }
    const aliasCounts = countsOf(maxPins)
    const aliases = aliasesOf(pin)
    if (aliases.length && aliases.some(alias => (aliasCounts.get(alias) || 0) !== 1)) return
  }
  return runUnreadJob('read:' + pin.serviceId, pin.serviceId, async job => {
    let observed = null
    if (pin.serviceId === 'mm') {
      const before = state.mmPinCounts && state.mmPinCounts[pinId]
      await job.wait(() => mmLastPosts(pinId))
      const after = state.mmPinCounts && state.mmPinCounts[pinId]
      if (after && after !== before) observed = { count: after.count, mentions: after.mentions, found: true }
    } else {
      const ext = UNREAD_EXTRACTORS[pin.serviceId]
      if (!ext) return
      const candidates = [...new Set((pin.serviceId === 'tg' && /^https:\/\/web\.telegram\.org\/k\/#(?:@[A-Za-z0-9_]+|[1-9]\d*)$/.test(pin.url || '')
        ? [state.svcViews.tg]
        : [state.pinViews[pinId], state.svcViews[pin.serviceId]]).filter(Boolean))]
      for (const view of candidates) {
        // Страница входа или чужой origin: список не передаём, только
        // минимальная проверка состояния (и никаких счётчиков).
        const documentKind = documentKindOf(view, pin.serviceId)
        if (documentKind === 'login') {
          await loginProbe(view, pin.serviceId)
          continue
        }
        if (documentKind !== 'service' || !sessionMatches(view, pin.serviceId)) continue
        const documentState = documentStateOf(view)
        try {
          const source = `(async () => {
            const __grabAvatar = async () => null;
            const __chatHubScanRows = ${__chatHubScanRows.toString()};
            const __chatHubBoundedAvatar = ${__chatHubBoundedAvatar.toString()};
            const formatMaxPreview = ${formatMaxPreview.toString()};
            return (${ext.toString()})(${JSON.stringify([{ id: pin.id, url: pin.url, title: pin.title,
              pid: (state.tgPeerOf || {})[pin.id] || null, identityKey: state.tgIdentityKeys?.[pin.id] || '',
              remoteTitle: typeof maxRemoteTitleFor === 'function'
                ? maxRemoteTitleFor(pin)
                : String((state.maxRemoteTitle || {})[pin.id] || ''),
              needDialogMetadata: pin.serviceId === 'tg' && view === state.svcViews.tg,
              needAvatar: false, needUnread: false }])}, false);
          })()`
          const raw = await job.wait(() => unreadGuestCall(view, 'read', () => view.executeJavaScript(source)))
          // Результат прежнего документа не должен менять счётчики.
          if (!documentUnchanged(view, documentState, pin.serviceId, view === state.pinViews[pinId] ? pin : null)) continue
          const res = JSON.parse(raw)
          const result = (res.favs || []).find(r => r.id === pinId)
          if (pin.serviceId === 'tg' && (result?.identityScoped || result?.dialogIdentity)) applyTgIdentityObservation(pin, result)
          observed = result?.found === true ? result : null
          if (observed || result?.dialogScoped) break
        } catch {}
        job.check()
      }
    }
    job.check()
    if (state.activePinId !== pinId || !observed || !Number.isFinite(observed.count) || !Number.isFinite(observed.mentions)) return
    job.supersede() // older sweeps/API snapshots must not resurrect an acknowledged badge
    state.unreadTotals[pinId] = { c: observed.count, m: observed.mentions }
    state.unreadTotalsAt[pinId] = Date.now()
    state.selectedUnreadObservation = { pinId, at: Date.now() }
    state.unreadDots = state.unreadDots || {}
    state.unreadDots[pinId] = !!observed.unread && !observed.count && !observed.mentions
    const row = document.querySelector('.chat-row[data-pin="' + pinId + '"]')
    if (row) setRowBadge(row, { count: observed.count, mentions: observed.mentions,
      unread: observed.count > 0 || observed.mentions > 0 || !!observed.unread })
    // Чтение выбранного чата идёт перед опросом сервиса: пересчёт строк
    // складывается с ним в один кадр (P2-08).
    if (typeof scheduleUnreadPresentation === 'function') scheduleUnreadPresentation()
    else refreshUnreadPresentation()
  })
}

function queueSelectedUnread(pinId) {
  clearTimeout(state.selectedUnreadTimer)
  const token = {}
  state.selectedUnreadRequest = token
  let attempts = 0
  const run = async () => {
    if (state.selectedUnreadRequest !== token || state.activePinId !== pinId) return
    await refreshSelectedUnread(pinId)
    if (++attempts < 3 && state.selectedUnreadRequest === token && state.activePinId === pinId) {
      state.selectedUnreadTimer = setTimeout(run, 1000)
    }
  }
  return run()
}

// Открытая пин-вьюха активного чата — самый свежий DOM-источник строки:
// сервисная вкладка может быть скрыта/отставать (баг «пришло сообщение, а
// время и превью в Избранном старые»). Досматриваем её ТЕМ ЖЕ экстрактором,
// но без счётчиков и аватарок: у пин-вьюхи нет ни полного списка, ни бейджей.
async function probeActivePinView(serviceId) {
  const documentKindOf = typeof guestDocumentKind === 'function' ? guestDocumentKind : () => 'service'
  const documentStateOf = typeof guestDocumentState === 'function' ? guestDocumentState : () => null
  const documentUnchanged = typeof guestDocumentUnchanged === 'function' ? guestDocumentUnchanged : () => true
  const sessionMatches = typeof guestSessionMatches === 'function' ? guestSessionMatches : () => true
  const loginProbe = typeof probeGuestLoginState === 'function' ? probeGuestLoginState : async () => 'unknown'
  const pin = state.cfg.pinned.find(p => p.id === state.activePinId && p.serviceId === serviceId)
  const view = pin && state.pinViews[pin.id]
  const ext = UNREAD_EXTRACTORS[serviceId]
  if (!pin || !ext || !view || view === state.svcViews[serviceId]) return null
  // Пин-вьюха могла уйти на страницу входа/чужой origin: только минимальная
  // проверка состояния, список избранного не передаём.
  const documentKind = documentKindOf(view, serviceId)
  if (documentKind === 'login') {
    await loginProbe(view, serviceId)
    return null
  }
  if (documentKind !== 'service' || !sessionMatches(view, serviceId)) return null
  const documentState = documentStateOf(view)
  const source = `(async () => {
    const __grabAvatar = async () => null;
    const __chatHubScanRows = ${__chatHubScanRows.toString()};
    const __chatHubBoundedAvatar = ${__chatHubBoundedAvatar.toString()};
    const formatMaxPreview = ${formatMaxPreview.toString()};
    return (${ext.toString()})(${JSON.stringify([{ id: pin.id, url: pin.url, title: pin.title,
      pid: (state.tgPeerOf || {})[pin.id] || null, identityKey: state.tgIdentityKeys?.[pin.id] || '',
      needDialogMetadata: false, needAvatar: false, needUnread: false }])}, false);
  })()`
  try {
    const raw = await unreadGuestCall(view, 'pin-time', () => view.executeJavaScript(source))
    if (!documentUnchanged(view, documentState, serviceId, pin)) return null
    return (JSON.parse(raw).favs || []).find(r => r.id === pin.id) || null
  } catch { return null }
}

// Сливаем из пин-вьюхи только время последнего сообщения, превью и позицию —
// и только если наблюдение НОВЕЕ уже известного: сервисная вкладка авторитетнее
// отставшей пин-вьюхи. Счётчики непрочитанных из пин-вьюхи не берём никогда.
function mergeActivePinViewMetadata(serviceId, observation) {
  if (!observation || !observation.id) return
  const pinId = observation.id
  const pin = state.cfg.pinned.find(p => p.id === pinId && p.serviceId === serviceId)
  if (!pin || state.activePinId !== pinId) return
  const previous = (state.lastMsgAt || {})[pinId] || 0
  const exact = observation.messageTime
  const observed = exact && exact.dayOnly === false && Number.isFinite(exact.at) && exact.at > 0
    ? { at: exact.at, dayOnly: false }
    : (observation.time ? parseChatTime(observation.time) : null)
  if (!observed || !Number.isFinite(observed.at) || observed.at <= 0 || observed.at <= previous) return
  mergeLastMessageTime(pinId, observed)
  if (typeof observation.rank === 'number') {
    state.rankAct = state.rankAct || {}
    state.rankAct[pinId] = observation.rank
  }
  const preview = typeof observation.preview === 'string' ? observation.preview.trim() : ''
  if (preview) {
    state.lastMsgPreview = state.lastMsgPreview || {}
    state.lastMsgPreview[pinId] = restorePreviewAuthor(preview, (state.msgAuth || {})[pinId], observation.messageId)
  }
}

// MAX: pathname — единственный доступный стабильный признак открытого чата.
// Нормализуем только путь (без query/hash и хвостового слэша); корень и
// мусорный URL привязкой не считаются.
function maxPathnameOf(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) return ''
  let path = ''
  if (text[0] === '/') path = text.split(/[?#]/)[0]
  else {
    if (typeof URL !== 'function') return ''
    try {
      const url = new URL(text)
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return ''
      path = String(url.pathname || '')
    } catch (e) { return '' }
  }
  path = path.replace(/\/+$/, '')
  return path && path !== '/' ? path : ''
}

// Реальное имя чата пригодно только вместе с проверенным pathname, который
// совпадает с pin.url. Legacy-запись без пути (и запись от прежнего URL пина)
// не используется: это не доказательство соответствия.
function maxRemoteTitleFor(pin) {
  const id = pin && pin.id != null ? String(pin.id) : ''
  if (!id) return ''
  const title = String((state.maxRemoteTitle || {})[id] || '').trim()
  if (!title) return ''
  const bound = maxPathnameOf((state.maxRemoteTitlePath || {})[id] || '')
  const pinPath = maxPathnameOf(pin.url)
  if (!bound || !pinPath || bound !== pinPath) return ''
  return title
}

// Эффективное имя пина: проверенное имя из шапки, иначе локальная подпись.
// Именно по нему считаются дубли: два одинаковых локальных title с разными
// remoteTitle различимы, а два одинаковых effective name — реальная
// неоднозначность, которую надо закрывать fail-closed.
function maxEffectiveName(pin) {
  const remote = maxRemoteTitleFor(pin)
  if (remote) return remote
  return String((pin && pin.title) || '').trim()
}

// Решение о сбросе карты реального имени MAX. Один top/partial/event-проход
// карту не старит: нужен подтверждённый полный обход сервисной вкладки.
// Отсутствие должно повториться в двух таких обходах подряд — виртуальный
// список может не отдать строку за один проход. Неоднозначность (одинаковый
// effective name у двух пинов) доказывается конфигурацией и сбрасывается сразу.
function noteMaxRemoteTitleScan(row, res, resView, eventMode) {
  if (!row || !state.maxRemoteTitle) return
  const missingMap = state.maxRemoteTitleMissing || (state.maxRemoteTitleMissing = {})
  const hasTitle = Object.prototype.hasOwnProperty.call(state.maxRemoteTitle, row.id)
  const hasPath = !!(state.maxRemoteTitlePath &&
    Object.prototype.hasOwnProperty.call(state.maxRemoteTitlePath, row.id))
  if (!hasTitle && !hasPath) { delete missingMap[row.id]; return }
  const drop = () => {
    if (hasTitle) delete state.maxRemoteTitle[row.id]
    if (hasPath) delete state.maxRemoteTitlePath[row.id]
    delete missingMap[row.id]
    if (typeof scheduleActSave === 'function') scheduleActSave()
  }
  if (row.remoteTitleAmbiguous === true) { drop(); return }
  const missing = row.remoteTitleMissing === true ||
    (row.remoteTitleMissing === undefined && row.remoteTitleStale === true)
  if (!missing) { delete missingMap[row.id]; return }
  const serviceView = state.svcViews && state.svcViews.max
  const fullServiceSweep = !eventMode && resView && serviceView && resView === serviceView &&
    res && res.sweep && res.sweep.didSweep === true
  if (!fullServiceSweep) return
  const count = (Number(missingMap[row.id]) || 0) + 1
  missingMap[row.id] = count
  if (count < 2) return
  drop()
}

// Реальное имя MAX-чата из шапки открытой пин-вьюхи. Локальная подпись пина
// («Саша Любимый сын») часто не совпадает с именем в MAX («Саша»). Карта
// сохраняется в activity вместе с pathname: после рестарта строка снова
// находится без открытия пин-вьюхи. Если вьюха ушла на другой чат, чужой
// заголовок не записывается; при смене pin.url прежняя привязка снимается.
async function readMaxRemoteTitle(pinId) {
  const pin = state.cfg.pinned.find(p => p.id === pinId && p.serviceId === 'max')
  const view = pin && state.pinViews[pin.id]
  if (!pin || !view || view.isConnected === false) return ''
  // В узких стендах функция может исполняться без глобального помощника.
  const pathnameOf = typeof maxPathnameOf === 'function' ? maxPathnameOf : raw => {
    const text = String(raw == null ? '' : raw).trim()
    if (!text) return ''
    let path = ''
    if (text[0] === '/') path = text.split(/[?#]/)[0]
    else {
      if (typeof URL !== 'function') return ''
      try {
        const url = new URL(text)
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return ''
        path = String(url.pathname || '')
      } catch (e) { return '' }
    }
    path = path.replace(/\/+$/, '')
    return path && path !== '/' ? path : ''
  }
  // Читаем имя только из документа этого пина: SPA мог переключить чат.
  if (typeof guestDocumentUrlMatchesPin === 'function' && !guestDocumentUrlMatchesPin(view, pin, 'max')) return ''
  const documentState = typeof guestDocumentState === 'function' ? guestDocumentState(view) : null
  try {
    const raw = await unreadGuestCall(view, 'pin-title', () => view.executeJavaScript(
      `(${__chatHubMaxChatIdentity.toString()})()`
    ))
    if (documentState && typeof guestDocumentUnchanged === 'function' &&
        !guestDocumentUnchanged(view, documentState, 'max', pin)) return ''
    const info = JSON.parse(raw)
    const title = info && info.code == null && typeof info.title === 'string' ? info.title.trim() : ''
    const pinPath = pathnameOf(pin.url)
        const observedPath = pathnameOf(info && info.pathname)
    let changed = false
    const paths = state.maxRemoteTitlePath || (state.maxRemoteTitlePath = {})
    const storedPath = pathnameOf(paths[pinId])
    // pin.url сменился — прежняя привязка доказанно относится к другому чату.
    if (pinPath && storedPath && storedPath !== pinPath) {
      if (state.maxRemoteTitle) delete state.maxRemoteTitle[pinId]
      delete paths[pinId]
      if (state.maxRemoteTitleMissing) delete state.maxRemoteTitleMissing[pinId]
      changed = true
    }
    // Вьюха на другом пути: заголовок чужого чата не переносим на этот пин.
    if (!title || !pinPath || !observedPath || observedPath !== pinPath) {
      if (changed && typeof scheduleActSave === 'function') scheduleActSave()
      return ''
    }
    state.maxRemoteTitle = state.maxRemoteTitle || {}
    if (state.maxRemoteTitle[pinId] !== title || paths[pinId] !== observedPath) {
      state.maxRemoteTitle[pinId] = title
      paths[pinId] = observedPath
      if (state.maxRemoteTitleMissing) delete state.maxRemoteTitleMissing[pinId]
      changed = true
    }
    if (changed && typeof scheduleActSave === 'function') scheduleActSave()
    return title
  } catch (e) { return '' }
}

// Хвост активной пин-вьюхи MAX: последнее сообщение открытой переписки.
// В пин-вьюхе нет списка чатов (aside div.item), поэтому единственный источник
// времени и превью здесь — лента. Заодно обновляем карту реального имени.
async function probeMaxChatTail(pinId) {
  const pin = state.cfg.pinned.find(p => p.id === pinId && p.serviceId === 'max')
  const view = pin && state.pinViews[pin.id]
  if (!pin || !view) return null
  // Хвост принадлежит активному пину только если адрес документа — его адрес.
  if (typeof guestDocumentUrlMatchesPin === 'function' && !guestDocumentUrlMatchesPin(view, pin, 'max')) return null
  const documentState = typeof guestDocumentState === 'function' ? guestDocumentState(view) : null
  try { await readMaxRemoteTitle(pinId) } catch (e) {}
  if (typeof guestDocumentUrlMatchesPin === 'function' && !guestDocumentUrlMatchesPin(view, pin, 'max')) return null
  try {
    const raw = await unreadGuestCall(view, 'pin-tail', () => view.executeJavaScript(
      `(${__chatHubMaxChatTail.toString()})()`
    ))
    // Во время executeJavaScript SPA могла переключить чат без полной загрузки.
    if (documentState && typeof guestDocumentUnchanged === 'function' &&
        !guestDocumentUnchanged(view, documentState, 'max', pin)) return null
    return JSON.parse(raw)
  } catch (e) { return null }
}

// Время хвоста открытой переписки: подпись разделителя задаёт день, .meta —
// часы. Без разделителя час считается сегодняшним (MAX рисует часы только у
// текущего дня), а «часы из будущего» относятся ко вчера — как в parseChatTime.
function maxTailStamp(tail, nowMs) {
  if (!tail || tail.ok !== true) return null
  const now = new Date(Number.isFinite(nowMs) ? nowMs : Date.now())
  const label = String(tail.date == null ? '' : tail.date).replace(/\s+/g, ' ').trim()
  const relative = { 'сегодня': 0, 'today': 0, 'вчера': -1, 'yesterday': -1, 'позавчера': -2 }[label.toLowerCase()]
  let base = null
  if (relative !== undefined) base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + relative, 12, 0, 0, 0)
  else if (label) {
    const parsed = typeof parseChatTime === 'function' ? parseChatTime(label) : { at: 0 }
    if (parsed && parsed.at > 0) base = new Date(parsed.at)
  }
  const clock = /^(\d{1,2}):(\d{2})$/.exec(String(tail.time || '').trim())
  const hours = clock ? Number(clock[1]) : -1
  const minutes = clock ? Number(clock[2]) : -1
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    // Дата без часа: точность до дня, полдень не выдумываем.
    return base ? { at: base.getTime(), dayOnly: true } : null
  }
  let at
  if (base) {
    at = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hours, minutes, 0, 0)
  } else {
    at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes, 0, 0)
    // Сообщения из будущего не бывает: поздние часы — вчерашние.
    if (at.getTime() > now.getTime() + 60000) at.setDate(at.getDate() - 1)
  }
  return { at: at.getTime(), dayOnly: false }
}

// Хвост открытой переписки — независимый источник «последнего сообщения».
// Обновляем строку и порядок только если его время НОВЕЕ известного: отставшая
// лента или прокрутка не должны откатывать время назад. Счётчики непрочитанного
// не трогаем: их источник — сервисная вкладка.
function mergeMaxChatTail(pinId, tail) {
  if (!tail || tail.ok !== true) return false
  const pin = state.cfg.pinned.find(p => p.id === pinId && p.serviceId === 'max')
  if (!pin || state.activePinId !== pinId) return false
  const stamp = maxTailStamp(tail, Date.now())
  if (!stamp || !Number.isFinite(stamp.at) || stamp.at <= 0) return false
  const previous = (state.lastMsgAt || {})[pinId] || 0
  const previousSource = state.lastMsgSource && state.lastMsgSource[pinId]
  const syntheticFallback = !!(previousSource && previousSource.source === 'max-unread-fallback' &&
    Number(previousSource.at) === previous)
  // Синтетический фолбэк ставился по Date.now() в момент роста непрочитанного.
  // Точное время ленты важнее него, даже если оно раньше; реальное время DOM
  // по-прежнему не откатываем.
  if (stamp.at <= previous && !syntheticFallback) return false
  if (syntheticFallback) {
    delete state.lastMsgAt[pinId]
    if (state.lastMsgDayOnly) delete state.lastMsgDayOnly[pinId]
  }
  mergeLastMessageTime(pinId, { at: stamp.at, dayOnly: stamp.dayOnly === true,
    source: 'max-chat-tail', serviceId: 'max', canonicalUrl: pin.url })
  // Слияние могло отказать (день без часа при уже известном часе) — тогда и
  // превью не подменяем, иначе строка станет несогласованной.
  if ((state.lastMsgAt || {})[pinId] !== stamp.at) return false
  const text = tail.hasText === false ? '' : String(tail.text || '').trim()
  if (text) {
    state.lastMsgPreview = state.lastMsgPreview || {}
    state.lastMsgPreview[pinId] = formatMaxPreview(text, tail.author || '').slice(0, 110)
  }
  // Строка и порядок — существующими функциями: refreshUnreadPresentation
  // переписывает время/превью и вызывает sortFavoritesByActivity. Хвост ленты
  // приходит редко, поэтому один кадр задержки ничего не меняет.
  if (typeof scheduleUnreadPresentation === 'function') scheduleUnreadPresentation()
  else if (typeof refreshUnreadPresentation === 'function') refreshUnreadPresentation()
  return true
}

// Гибридная каденция partial-сервисов TG/MAX: большинство циклов — top-only
// (верхнее окно, быстрое оповещение), а не реже раза в SLOW_SWEEP_INTERVAL_MS —
// полный sweep виртуального списка, чтобы slow-lane чаты вне TOP-окна попадали
// в DOM и обновляли бейджи. Покрытие (замер: список TG ~154 тыс. px, 16 шагов ×
// 0.8 высоты ≈ 9.5 тыс. px за проход, viewport ~742 px):
//   20 шагов × 0.8 × 742 ≈ 11.9 тыс. px за проход;
//   проходов на весь список: ceil(154000 / 11875) = 13;
//   следующий deep-цикл планируется после текущего опроса и 5-секундной паузы,
//   поэтому фактический интервал ≈ 15 + 5 = 20 с;
//   полный обход: 12 × 20 с + 3.15 с ≈ 243 с ≈ 4.05 мин ≤ 5 мин.
// Sweep 20 × 150 мс + верхнее окно 150 мс ≈ 3.15 с — укладывается в 4.5 с
// бюджета unread-задачи, оставляя время на извлечение строк.
async function pollUnreadService(svc, job, optionalIds, options) {
    // Per-service single-flight: пока идёт опрос этого сервиса (страховочный
    // или событийный), второй вызов не читает тот же webview и не подменяет
    // полный ответ частичным pin-view. Вызывающая сторона переносит опрос.
    const pollFlights = state.pollUnreadFlights || (state.pollUnreadFlights = {})
    const flightView = state.svcViews ? state.svcViews[svc.id] || null : null
    let flightEpoch = 0
    if (flightView && typeof unreadViewState === 'function') {
      try { flightEpoch = unreadViewState(flightView).epoch || 0 } catch (e) {}
    }
    const currentFlight = pollFlights[svc.id]
    if (currentFlight === true) return false
    if (currentFlight && currentFlight.view === flightView && currentFlight.epoch === flightEpoch) return false
    const flightToken = { view: flightView, epoch: flightEpoch }
    pollFlights[svc.id] = flightToken
    try {
    // Константы — внутри функции: тестовые харнессы исполняют ровно этот срез
    // исходника в vm, без модульной области видимости renderer.js.
    const SLOW_SWEEP_INTERVAL_MS = 15000
    const SLOW_SWEEP_STEPS = 20
    const SLOW_SWEEP_STEP_MS = 150
    const SLOW_SWEEP_BUDGET_MS = 3300
    // Проверки документа — тоже через локальные имена: срез в старом харнессе
    // может не содержать помощников. В приложении они всегда определены.
    const documentKindOf = typeof guestDocumentKind === 'function' ? guestDocumentKind : () => 'service'
    const documentStateOf = typeof guestDocumentState === 'function' ? guestDocumentState : () => null
    const documentUnchanged = typeof guestDocumentUnchanged === 'function' ? guestDocumentUnchanged : () => true
    const sessionMatches = typeof guestSessionMatches === 'function' ? guestSessionMatches : () => true
    const loginProbe = typeof probeGuestLoginState === 'function' ? probeGuestLoginState : async () => 'unknown'
    // Счётчики P2-08: сколько раз статический код гостя собран и сколько раз
    // переиспользован (см. guestStaticScripts ниже).
    const perfStats = typeof listPerfStats === 'function' ? listPerfStats() : null
    // «auth», любой разобранный ответ со списком строк — живой сеанс «ok»,
    // всё остальное — «unknown». Тоже внутри функции: тот же срез исполняется
    // в тестовых харнессах.
    const sessionObservation = result => !result || typeof result !== 'object'
      ? 'unknown'
      : result.auth === true ? 'auth' : Array.isArray(result.favs) ? 'ok' : 'unknown'
    const eventMode = !!(options && options.eventFastpath === true)
    // Опрос «по фокусу» не трогает ВИДИМУЮ пин-вьюху: её executeJavaScript
    // выполняется в рендерере, который рисует открытый чат, и на время скана
    // поверхность чата может пропасть (симптом «плоского кадра» на каждый клик).
    // Скрытые вьюхи и сервисная вкладка по-прежнему опрашиваются.
    const foregroundPoll = !!(options && options.foreground === true)
    // Гибридная каденция TG/MAX с неполным покрытием считается ДО favs:
    // deep-цикл читает ВСЕ избранные сервиса. Иначе slow-batch (1–3 id за
    // цикл) почти никогда не совпадёт с дочитанным окном списка, и slow-lane
    // бейдж не обновится, хотя строка уже в DOM.
    const partialTopService = typeof eventFastpathPartialService === 'function' &&
      eventFastpathPartialService(svc.id) && (svc.id === 'tg' || svc.id === 'max')
    const scrollSweepAt = state.scrollSweepAt || (state.scrollSweepAt = {})
    // scrollSweepAt — только ПОДТВЕРЖДЁННЫЕ полные обходы: срок следующего
    // обхода двигает факт реально выполненной прокрутки (sweep.didSweep), а не
    // запрос на неё. Стартовый базис partial-сервиса — не «проход», а точка
    // отсчёта, чтобы первый глубокий обход не совпал с первым опросом.
    if (partialTopService && !scrollSweepAt[svc.id]) scrollSweepAt[svc.id] = Date.now()
    const deepSweepCycle = !eventMode && partialTopService &&
      (Date.now() - scrollSweepAt[svc.id]) >= SLOW_SWEEP_INTERVAL_MS
    const favs = favoritesOf(svc.id, deepSweepCycle ? undefined : optionalIds)
    const ext = UNREAD_EXTRACTORS[svc.id]
    const wv = svcViewFor(svc.id)
    // Mattermost: в сайдбаре времён нет — время последнего сообщения берём из API MM
    if (svc.id === 'mm') {
      if (optionalIds === undefined) mmTabCounts().catch(() => {})
      else await job.wait(() => mmTabCounts())
    }
    if (svc.id === 'mm' && favs.length) {
      if (optionalIds === undefined) mmLastPosts().catch(() => {})
      else await job.wait(() => mmLastPosts(optionalIds, () => {
        const attempts = state.prioritySlowAttempt?.[svc.id]
        if (attempts) for (const id of job.slowIds || []) attempts.set(id, Date.now())
        const pending = state.svcViews.mm && unreadViewState(state.svcViews.mm).pending.get('mm:posts')
        if (pending) pending.slowIds = [...(job.slowIds || [])]
      }))
    }
    // п.20: экстрактор нужен и БЕЗ избранного —svcTotals (два счётчика
    // вкладки) считаются по всему списку мессенджера; избранные строки
    // при пустом favs просто не обновятся
    if (!ext || !wv) return
    let res = null
    // Сервисная вкладка занята чужим гостевым вызовом: не подменяем её
    // частичным результатом pin-view, а переносим весь опрос.
    let serviceBusy = false
    // Победивший результат запоминает свой документ: перед применением
    // счётчиков повторно сверяем origin/сессию/поколение.
    let resView = null
    let resDoc = null
    // кандидатные вьюхи: вкладка мессенджера ПЕРВОЙ — у неё полный живой
    // список и бейджи обновляются в реальном времени. Пин-вьюха (открытый
    // чат Сборной) показывает укороченный список и в скрытом состоянии
    // обновляется с задержкой — если опрашивать её первой, непрочитанные
    // всплывают с опозданием (баг «чат поднялся наверх, а бейджа нет»).
    // Фолбэк на пин-вьюхи остаётся: у TG сервисная вкладка иногда висит
    // на пустом/авторизационном экране (скелет) — берём первый вариант,
    // который вернул полезные данные.
    const candidates = []
    let maxSessionObs = null
    // TG: экран входа/QR распознаётся тем же экстрактором, что читает строки, —
    // отдельного тяжёлого опроса для этого не нужно.
    let tgSessionObs = null
    // mm/ydx: отдельного детектора сеанса (как у MAX/TG) в пакете нет —
    // состояние отдаёт тот же экстрактор строк. Наблюдение берём только с
    // сервисной вкладки: пин-вьюха одного чата для решения о разлогине не
    // годится.
    let svcSessionObs = null
    // Наблюдение со страницы входа: сюда попадает только минимальная проверка
    // состояния, без списка избранного.
    let loginSessionObs = null
    if (state.svcViews[svc.id]) candidates.push(state.svcViews[svc.id])
    const activePinView = foregroundPoll && state.activePinId ? state.pinViews[state.activePinId] : null
    if (wv && wv !== activePinView && candidates.indexOf(wv) < 0) candidates.push(wv)
    for (const [pvId, pvView] of Object.entries(state.pinViews)) {
      if (foregroundPoll && pvId === state.activePinId) continue
      const pvPin = state.cfg.pinned.find(x => x.id === pvId)
      if (pvPin && pvPin.serviceId === svc.id && candidates.indexOf(pvView) < 0) candidates.push(pvView)
    }
    // Событийный проход — ровно один вызов экстрактора в сервисной вкладке:
    // пин-вьюхи не трогаем, они дают укороченный/отставший список.
    if (eventMode) {
      const only = state.svcViews[svc.id]
      candidates.length = 0
      if (only) candidates.push(only)
    }
    // Детектор застоя MAX: скан — единица наблюдения, поэтому его исход
    // фиксируется даже при прерывании по дедлайну (finally ниже).
    try {
      for (const cand of candidates) {
        if (!cand) continue
        // Authoritative username/numeric-user observations never downgrade to a pin-view's
        // virtualized/stale rows when the service execution itself is unavailable.
        if (svc.id === 'tg' && cand !== state.svcViews.tg &&
            favs.some(f => /^https:\/\/web\.telegram\.org\/k\/#(?:@[A-Za-z0-9_]+|[1-9]\d*)$/.test(f.url || ''))) continue
        // Документ обязан принадлежать ожидаемому сервису ДО передачи списка:
        // страница входа/чужой origin получает только минимальную проверку
        // состояния, а не избранное. Если сервисная вкладка на странице входа,
        // пин-вьюхи того же сервиса не читаем: их DOM мог остаться от прежней
        // сессии и не должен обновлять счётчики.
        const documentKind = documentKindOf(cand, svc.id)
        if (documentKind === 'blank' || documentKind === 'foreign') continue
        if (documentKind === 'login') {
          const observedLogin = await loginProbe(cand, svc.id)
          if (cand === state.svcViews[svc.id]) { loginSessionObs = observedLogin; break }
          continue
        }
        if (!sessionMatches(cand, svc.id)) continue
        const documentState = documentStateOf(cand)
        try {
          // второй аргумент экстрактора: можно ли скроллить список. Скрытая
          // сервисная вкладка доскролливается ВСЕГДА, независимо от фокуса окна:
          // иначе работа пользователя в ChatHub «замораживает» сайдбар TG/MAX/
          // Телемоста, и сообщение вне видимой области не попадает в «Избранное».
          // Видимая вкладка не скроллится принудительно, как и раньше. Внутри
          // __chatHubScanRows остаётся собственная защита document.hasFocus().
          const pane = document.querySelector('section[data-tab="svc:' + svc.id + '"]')
          // Прокрутка списка — дорогая операция. Быстрый цикл читает только то,
          // что уже в DOM; полный обход со скроллом делаем не чаще раза в минуту
          // на сервис, чтобы оповещение не ждало этот обход каждый раз.
          // Каденция прокрутки зависит от фактического событийного покрытия:
          //  - режим выключен или наблюдатель не взведён — прежние 5 с со
          //    прокруткой каждый цикл (откат к старому поведению);
          //  - наблюдатель взведён, но слеп (watched-строк в DOM ноль) — тоже
          //    каждый цикл: иначе строка избранного не появится в DOM вовсе;
          //  - зрячий наблюдатель — не чаще раза в 60 с на сервис.
          const eventModeOn = !(state.cfg && state.cfg.priorityEventDriven === false)
          const eventObserved = eventModeOn && typeof eventFastpathArmed === 'function' && eventFastpathArmed(svc.id)
          const blindService = typeof eventFastpathBlindService === 'function' && eventFastpathBlindService(svc.id)
          // «Частичный» сервис: watched-строк в DOM меньше, чем избранных с
          // watch-ключом. Событийный путь видит только видимое окно списка,
          // поэтому полный обход со скроллом нельзя откладывать на 60 с, но и
          // каждый цикл нельзя: список уходил бы от верха, а наблюдатель терял
          // новые строки. Гибрид: top-скан каждый цикл, deep-sweep раз в
          // SLOW_SWEEP_INTERVAL_MS (см. константы в начале функции).
          const partialService = partialTopService || (typeof eventFastpathPartialService === 'function' && eventFastpathPartialService(svc.id))
          const scrollDue = (eventObserved && !blindService && !partialService)
            ? (!scrollSweepAt[svc.id] || (Date.now() - scrollSweepAt[svc.id]) >= 60000)
            : true
          const scanMode = partialTopService ? (deepSweepCycle ? 'full' : 'top') : 'full'
          // allowScroll — это ЗАПРОС (попытка) прокрутки, а не свершившийся факт.
          let allowScroll = ['tg', 'max', 'ydx'].includes(svc.id)
            && cand === state.svcViews[svc.id]
            && !(pane && pane.classList.contains('visible'))
            && scrollDue
          // Запрет прокрутки (событийный проход) применяется ДО любых отметок
          // срока: событие видит только текущий DOM и не может сдвигать плановый
          // полный обход — иначе далёкие строки виртуального списка обновятся
          // позже. Событийный проход ещё и не тянет аватарки.
          if (options && options.noScroll === true) allowScroll = false
          if (typeof eventFastpathCountExtract === 'function') {
            eventFastpathCountExtract(options && options.source === 'event' ? 'event' : 'poll', allowScroll)
          }
          // аватарки: шлём флаг needAvatar для пинов без закэшированной
          // аватарки; экстрактор при живой строке превращает <img>/background
          // строки в data-URL (ВНУТРИ webview). __grabAvatar объявляется
          // обёрткой в области видимости сериализованного экстрактора.
          state.pinAvatars = state.pinAvatars || {}
          // Параметры гостевого вызова: partial-сервис просит top-скан в
          // большинстве циклов и увеличенный (deep) sweep в цикле полного
          // обхода; полное покрытие/mm/ydx — прежний full без опций.
          const sweepOptions = scanMode === 'top'
            ? { scanMode }
            : (partialTopService ? { scanMode, sweepSteps: SLOW_SWEEP_STEPS, sweepBudgetMs: SLOW_SWEEP_BUDGET_MS, sweepStepMs: SLOW_SWEEP_STEP_MS } : null)
          const out = await job.wait(() => unreadGuestCall(cand, 'extract', () => {
            const attempts = state.prioritySlowAttempt?.[svc.id]
            if (svc.id !== 'mm' && attempts) {
              for (const id of job.slowIds || []) attempts.set(id, Date.now())
              const pending = unreadViewState(cand).pending.get('extract')
              if (pending) pending.slowIds = [...(job.slowIds || [])]
            }
            // Параметры вызова: список избранного, разрешение прокрутки и режим
            // сканирования. Всё остальное — статический код, он кэшируется.
            const params = JSON.stringify(favs.map(f => ({ id: f.id, url: f.url, title: f.title, remoteTitle: typeof maxRemoteTitleFor === 'function'
                ? maxRemoteTitleFor(f)
                : String((state.maxRemoteTitle || {})[f.id] || ''), pid: (svc.id === 'tg' && state.tgPeerOf[f.id]) || null, identityKey: (svc.id === 'tg' && state.tgIdentityKeys?.[f.id]) || '', needDialogMetadata: svc.id === 'tg' && cand === state.svcViews.tg, needMessageMetadata: svc.id === 'tg' && cand === state.svcViews.tg, needMessagePreview: svc.id === 'tg' && cand === state.svcViews.tg, needMetadataAvatar: svc.id === 'tg' && cand === state.svcViews.tg, needAvatar: !eventMode && !state.pinAvatars[f.id], needUnread: (svc.id === 'tg' || svc.id === 'max' || svc.id === 'ydx') && (optionalIds !== undefined || (state.activePinId && f.id === state.activePinId) || !state.unreadTotals[f.id] || Date.now() - ((state.unreadTotalsAt || {})[f.id] || 0) > 10000) })))
              + ',' + JSON.stringify(allowScroll)
              + (sweepOptions ? ',' + JSON.stringify(sweepOptions) : '')
            // Статический код гостя (текст функций и пролог) готовится один раз
            // на поколение документа: повторный опрос того же документа шлёт
            // только параметры, а не заново собранный текст восьми функций.
            // Поколение — эпоха вьюхи (растёт на навигации/перезагрузке), а не
            // адрес: SPA-мессенджеры меняют хэш на каждом чате, и кэш по адресу
            // рос бы без границы. Сами функции сверяются по идентичности —
            // подменённый в стенде помощник сбрасывает кэш.
            const staticParts = [__chatHubGrabAvatar, __chatHubScanRows, __chatHubBoundedAvatar, formatMaxPreview,
              typeof parseChatTime === 'function' ? parseChatTime : null,
              typeof __chatHubMaxSession === 'function' ? __chatHubMaxSession : null,
              typeof __chatHubTgAuthScreen === 'function' ? __chatHubTgAuthScreen : null,
              typeof __chatHubMmAuthScreen === 'function' ? __chatHubMmAuthScreen : null,
              typeof __chatHubYdxAuthScreen === 'function' ? __chatHubYdxAuthScreen : null,
              ext]
            const staticCache = state.guestStaticScripts || (state.guestStaticScripts = new Map())
            const documentGeneration = (() => { try { return unreadViewState(cand).epoch || 0 } catch (e) { return 0 } })()
            // Кэш — один актуальный снимок на вьюху: при смене поколения
            // запись заменяется, а не копится по ключу svc+поколение.
            const cachedStatic = staticCache.get(cand)
            const staticSame = !!cachedStatic && cachedStatic.generation === documentGeneration &&
              cachedStatic.parts.length === staticParts.length &&
              staticParts.every((part, i) => cachedStatic.parts[i] === part)
            let staticEntry = staticSame ? cachedStatic : null
            if (!staticSame) {
              staticEntry = {
                generation: documentGeneration,
                parts: staticParts,
                text: `(async () => {
              const __grabAvatar = ${__chatHubGrabAvatar.toString()};
              const __chatHubScanRows = ${__chatHubScanRows.toString()};
              const __chatHubBoundedAvatar = ${__chatHubBoundedAvatar.toString()};
              const formatMaxPreview = ${formatMaxPreview.toString()};
              const parseChatTime = ${typeof parseChatTime === 'function' ? parseChatTime.toString() : 'null'};
              const __chatHubMaxSession = ${typeof __chatHubMaxSession === 'function' ? __chatHubMaxSession.toString() : 'null'};
              const __chatHubTgAuthScreen = ${typeof __chatHubTgAuthScreen === 'function' ? __chatHubTgAuthScreen.toString() : 'null'};
              const __chatHubMmAuthScreen = ${typeof __chatHubMmAuthScreen === 'function' ? __chatHubMmAuthScreen.toString() : 'null'};
              const __chatHubYdxAuthScreen = ${typeof __chatHubYdxAuthScreen === 'function' ? __chatHubYdxAuthScreen.toString() : 'null'};
              return (${ext.toString()})(`
              }
              staticCache.set(cand, staticEntry)
              if (perfStats) perfStats.guestScriptBuilds += 1
            } else if (perfStats) perfStats.guestScriptReuses += 1
            return cand.executeJavaScript(staticEntry.text + params + `);
            })()`
          ) }))
          const r = JSON.parse(out)
          // TG-состояние фиксируется по ЛЮБОМУ разобранному ответу сервисной
          // вкладки, включая ответ без favs: это «unknown», а не отсутствие
          // наблюдения. Иначе битый ответ не попадал бы в общий журнал.
          if (svc.id === 'tg' && cand === state.svcViews[svc.id]) {
            tgSessionObs = { state: sessionObservation(r) }
          }
          if (!r || !Array.isArray(r.favs)) throw new Error('Invalid unread response')
          // Пока гость исполнял скрипт, документ мог смениться (переход на
          // вход/другой адрес). Результат прежнего документа не применяем.
          if (!documentUnchanged(cand, documentState, svc.id,
            (state.cfg.pinned || []).find(p => (state.pinViews || {})[p.id] === cand) || null)) throw new Error('Stale document')
          // Срок следующего полного обхода двигает только ПОДТВЕРЖДЁННОЕ
          // сканирование: экстрактор возвращает sweep.didSweep по факту
          // выполненной прокрутки (шаги и причина остановки — рядом). Отказ по
          // фокусу/занятости/троттлингу, режим top и событие без прокрутки
          // (noScroll уже снял allowScroll выше) срок НЕ двигают: плановый
          // обход остаётся должным и выполнится в свой срок.
          if (allowScroll && scanMode === 'full' && r.sweep && r.sweep.didSweep === true) {
            scrollSweepAt[svc.id] = Date.now()
          }
          // mm/ydx: состояние сеанса читает сам экстрактор — страница входа
          // отдаёт { favs: [], auth: true }, живой список — массив favs.
          if (svc.id !== 'max' && svc.id !== 'tg' && cand === state.svcViews[svc.id]) {
            svcSessionObs = sessionObservation(r)
          }
          // MAX: состояние сессии читаем только с сервисной вкладки (полный
          // список). Пин-вьюха одного чата для решения о разлогине не годится.
          if (svc.id === 'max' && r.session && cand === state.svcViews[svc.id]) maxSessionObs = r.session
          // TG: запоминаем сопоставление пин → числовой peer-id (после первого
          // нахождения по названию дальше матчуем по pid быстро и однозначно)
          if (svc.id === 'tg' && r && r.favs) {
            const timeView = cand === state.svcViews.tg ? 'service-list' : 'pin-view'
            for (const f of r.favs) {
              f.timeView = timeView
              const pin = state.cfg.pinned.find(p => p.id === f.id)
              if (!pin) {
                if (f.pidStale) { try { delete state.tgPeerOf[f.id] } catch (e) {} }
                continue
              }
              // D-08: legacy-пин с восстановленным peer мигрирует на canonical
              // numeric URL; title-угадывание новых peer больше не выполняется.
              if (typeof applyTgPeerCacheObservation === 'function') {
                applyTgPeerCacheObservation(pin, f)
              } else {
                // Узкий тестовый срез без нового помощника: прежняя логика.
                if (f.pidStale) { try { delete state.tgPeerOf[f.id] } catch (e) {} ; continue }
                if (f.pid && f.exact && (!state.tgPeerOf[f.id] || String(state.tgPeerOf[f.id]) === String(f.pid)) &&
                    typeof tgPidSafe === 'function' && tgPidSafe(pin, f.pid, f.rowTitle)) {
                  state.tgPeerOf[f.id] = f.pid
                }
              }
            }
          }
          if (!res) { res = r; resView = cand; resDoc = documentState }
          const useful = r && r.favs && r.favs.some(f => f.time || f.found || (typeof f.rank === 'number' && f.rank < 9999))
          if (svc.id === 'tg' && cand === state.svcViews.tg && r.favs.some(f => f.dialogScoped)) { res = r; resView = cand; resDoc = documentState; break }
          if (useful) { res = r; resView = cand; resDoc = documentState; break }
        } catch (e) {
          // Сервисная вкладка занята другим гостевым вызовом: не идём за
          // частичным ответом в pin-view — переносим весь опрос сервиса.
          if (cand === state.svcViews[svc.id] && e && e.message === 'Unread guest still busy') {
            serviceBusy = true
            break
          }
        }
        job.check()
      }
    } finally {
      // Скан завершён или прерван по дедлайну: MAX-детектор получает исход —
      // данные, пусто или ошибка. Остальным сервисам это не нужно.
      if (typeof maxStallNoteScan === 'function') {
        let kind = res && typeof maxStallClassifyRows === 'function' ? maxStallClassifyRows(res.favs) : 'error'
        // Экран входа вместо списка — не застой: перезагрузка его не лечит.
        if (maxSessionObs && maxSessionObs.state === 'auth') kind = 'auth'
        maxStallNoteScan(svc.id, kind, options && options.source)
      }
    }
    if (serviceBusy) {
      if (typeof scheduleDeferredUnreadPoll === 'function') scheduleDeferredUnreadPoll(svc.id)
      return false
    }
    job.check()
    // Страница входа: наблюдение получено минимальной проверкой состояния,
    // списка избранного там не было. MAX/TG получают своё наблюдение, mm/ydx —
    // запись в общий журнал; счётчики в любом случае не трогаем.
    if (loginSessionObs) {
      if (svc.id === 'max') maxSessionObs = { state: loginSessionObs }
      else if (svc.id === 'tg') tgSessionObs = { state: loginSessionObs }
      else svcSessionObs = loginSessionObs
    }
    // mm/ydx: в общий журнал пишем состояние, которое вернул экстрактор
    // СЕРВИСНОЙ вкладки, — экран входа «auth», живой список «ok», нет
    // разобранного ответа «unknown». Ответ пин-вьюхи (res запасной вьюхи)
    // состоянием сессии не считается: вход подтверждает только сервисный
    // документ. Повторы журнал не раздувают: noteServiceSession пишет только
    // смену состояния. TG/MAX свои детекторы имеют (ниже) и пишут сами.
    if (svc.id !== 'max' && svc.id !== 'tg' && typeof noteServiceSession === 'function') {
      const observed = svcSessionObs || 'unknown'
      // Подтверждённый разлогин не снимается пропавшим наблюдением: снять
      // «!» может только сервисный документ (ok). Иначе один недоступный
      // гость выглядел бы как «вход восстановлен».
      const keepAuth = observed === 'unknown' && serviceSessionState(svc.id) === 'auth'
      if (!keepAuth) noteServiceSession(svc.id, { state: observed })
    }
    // MM/YDX: та же индикация, что у TG/MAX, — «!» на вкладке, маркер в
    // строках и возраст замороженных значений. Обновляется на каждом опросе,
    // чтобы возврат связи снимал маркеры.
    if (svc.id !== 'max' && svc.id !== 'tg' && typeof applyServiceStateUi === 'function') {
      applyServiceStateUi(svc.id)
    }
    // MAX: состояние сессии проверяем ДО слияния строк. При разлогине список
    // пуст — это не «нет сообщений»: не трогаем счётчики, время и превью,
    // оставляем последние достоверные значения и показываем явную индикацию.
    if (svc.id === 'max' && maxSessionObs && typeof applyMaxSession === 'function') {
      const transition = applyMaxSession(maxSessionObs)
      if (transition && transition.state === 'auth') return
    }
    // TG: экран входа/QR — не «нет сообщений». Строки списка в этом состоянии
    // не читаются, поэтому не трогаем счётчики, время и превью: последние
    // достоверные значения остаются, а UI показывает «требуется вход (QR)».
    if (svc.id === 'tg' && tgSessionObs && typeof applyTgSession === 'function') {
      const transition = applyTgSession(tgSessionObs)
      if (transition && transition.state === 'auth') return
    }
    // Страница входа — не источник даже времени/превью: активную пин-вьюху
    // не досматриваем, пока сервис не вернётся на свой документ.
    if (loginSessionObs) return
    // MM/YDX: подтверждённый экран входа — не источник строк и счётчиков.
    // Последние значения уже заморожены (state.unreadTotals не трогаем), а
    // вкладка/строки помечены «!» с возрастом данных.
    if (svc.id !== 'max' && svc.id !== 'tg' && svcSessionObs === 'auth') return
    // Активный пин: после наблюдения сервисной вкладки досматриваем его
    // открытую пин-вьюху — она может показать более свежее время/превью.
    // Событийный проход этого не делает: он обязан остаться одним вызовом
    // экстрактора в сервисной вкладке (пин-вьюха обновит страховка).
    let pinObservation = null
    if (!eventMode) { try { pinObservation = await probeActivePinView(svc.id) } catch {} }
    job.check()
    // MAX: открытая переписка активного пина — отдельный источник последнего
    // сообщения. Списка чатов в пин-вьюхе нет, поэтому экстрактор строк там
    // молчит: время и превью читаются из самой ленты (плюс карта имени из шапки).
    let maxTail = null
    if (!eventMode && svc.id === 'max' && state.activePinId && typeof probeMaxChatTail === 'function') {
      try { maxTail = await probeMaxChatTail(state.activePinId) } catch {}
      job.check()
    }
    if (!res) {
      mergeActivePinViewMetadata(svc.id, pinObservation)
      if (maxTail && typeof mergeMaxChatTail === 'function') mergeMaxChatTail(state.activePinId, maxTail)
      return
    }
    // Перед применением результата ещё раз сверяем документ: за время
    // ожидания сервисная вкладка могла уйти на вход/другой origin.
    if (!documentUnchanged(resView, resDoc, svc.id)) {
      mergeActivePinViewMetadata(svc.id, pinObservation)
      if (maxTail && typeof mergeMaxChatTail === 'function') mergeMaxChatTail(state.activePinId, maxTail)
      return
    }
    // Полный ответ сервиса получен и документ тот же — счётчик достоверен,
    // его возраст обнуляется. Событийный проход сюда не входит: он читает
    // только изменившиеся строки, а не весь список. Ответ пин-вьюхи (fallback
    // при недоступной сервисной вкладке) подтверждает только данные пина, а
    // не всего сервиса — trusted-время он не двигает. MM отмечает свой ответ в
    // API-функциях (mmTabCounts/mmLastPosts), где и появляются его числа.
    if (!eventMode && svc.id !== 'mm' && resView && resView === state.svcViews[svc.id] &&
        typeof unreadCounterNoteTrusted === 'function') {
      unreadCounterNoteTrusted(svc.id)
    }
    let mentions = res.dmMentions || 0     // mm: упоминания во ВСЕХ личных сообщениях
    let unreadChats = res.dmUnread ? 1 : 0
    let countSum = 0
    for (const r of (res.favs || [])) {
      // Навигация/вход во время применения: остальные строки прежнего
      // документа уже не должны менять счётчики.
      if (!documentUnchanged(resView, resDoc, svc.id)) break
      const pin = state.cfg.pinned.find(p => p.id === r.id && p.serviceId === svc.id)
      if (!pin) continue
      if (svc.id === 'max' && typeof noteMaxRemoteTitleScan === 'function') {
        noteMaxRemoteTitleScan(r, res, resView, eventMode)
      }
      if (svc.id === 'tg' && (r.identityScoped || r.messageIdentity || r.dialogIdentity)) applyTgIdentityObservation(pin, r)
      // «ТОЛЬКО НОВЫЕ»: показываем ПРИРОСТ непрочитанных, не backlog.
      // ВАЖНО: у каждого сервиса ОДИН источник чисел — иначе смена источника
      // (сайдбар -> API) выглядит как «+700 новых». MM: только API msg_count
      // (state.mmPinCounts); остальные сервисы — счётчики их экстракторов.
      let rawC = r.count || 0
      let rawM = r.mentions || 0
      let fresh = r.found !== false
      const selectedObservation = state.selectedUnreadObservation
      if (svc.id !== 'mm' && r.id === state.activePinId && selectedObservation &&
          selectedObservation.pinId === r.id && Date.now() - selectedObservation.at < 5000) fresh = false
      if (svc.id === 'mm') {
        const mp = state.mmPinCounts && state.mmPinCounts[r.id]
        fresh = !!mp && Number.isFinite(mp.observedAt) && mp.observedAt > ((state.unreadTotalsAt || {})[r.id] || 0)
        if (mp) { rawC = mp.count || 0; rawM = mp.mentions || 0 }
        r.count = rawC
        r.mentions = rawM
        r.unread = rawC > 0 || rawM > 0
      }
      let dC = 0, dM = 0, dU = false
      const row = document.querySelector('.chat-row[data-pin="' + r.id + '"]')
      state.unreadBaseC = state.unreadBaseC || {}
      state.unreadBaseM = state.unreadBaseM || {}
      state.unreadTotals = state.unreadTotals || {}
      // строки вне виртуализированного списка не должны затирать счётчик нулём:
      // держим последний достоверный запас, пока мессенджер не отдаст свежие данные
      if (!fresh) {
        const prevT = state.unreadTotals[r.id]
        if (prevT) { rawC = prevT.c || 0; rawM = prevT.m || 0 }
      }
      if (fresh || state.unreadTotals[r.id]) {
        if (fresh) {
          state.unreadTotals[r.id] = { c: rawC, m: rawM }
          state.unreadTotalsAt[r.id] = svc.id === 'mm' ? state.mmPinCounts[r.id].observedAt : Date.now()
        }
        // база ставится ОДИН раз (первый замер); вниз сдвигается только при
        // открытии чата (selectChat). После рестарта она восстанавливается
        // из cfg.activity, а для старого конфига — из prevUnread.
        if (state.unreadBaseC[r.id] === undefined) {
          const prevTotal = state.prevUnread[r.id]
          if (prevTotal !== undefined) {
            state.unreadBaseC[r.id] = Math.max(0, prevTotal - rawM)
            state.unreadBaseM[r.id] = rawM
          } else {
            state.unreadBaseC[r.id] = rawC
            state.unreadBaseM[r.id] = rawM
          }
        }
        const delta = unreadDeltaFor(r.id, rawC, rawM)
        dC = delta.dC
        dM = delta.dM
        dU = delta.dU
        // счётчик = ВСЕ непрочитанные, даже если чат пользователь не открывал
        if (row) setRowBadge(row, { count: rawC, mentions: rawM,
          unread: rawC > 0 || rawM > 0 || (fresh ? r.unread : !!(state.unreadDots || {})[r.id]) })
      } else if (row) setRowBadge(row, { count: 0, mentions: 0, unread: false })
      // аватарка чата, пойманная экстрактором → кэш и в строку (до
      // следующего рестарта; монограмма-заглушка остаётся, если не поймали)
      if (r.avatar && !state.pinAvatars[r.id]) {
        state.pinAvatars[r.id] = r.avatar
        if (row) setRowAvatar(row, r.avatar)
      }
      // TG: строка не найдена в виртуализированном списке — аватар из шапки пин-вьюхи
      if (!eventMode && !state.pinAvatars[r.id] && svc.id === 'tg' && !r.identityScoped) {
        try {
          const pv = state.pinViews[r.id]
          if (pv) {
            const av = await job.wait(() => unreadGuestCall(pv, 'avatar', () => grabAvatarFromPinView(pv, pin.url)))
            if (av) { state.pinAvatars[r.id] = av; if (row) setRowAvatar(row, av) }
          }
        } catch (e) {}
      }
      job.check()
      if (r.mentions) mentions += r.mentions
      if (r.count) countSum += r.count
      if (r.unread) unreadChats++
      // Сборная — только избранное: все непрочитанные + упоминания;
      // «точка без числа» (unread без count/mentions) считаем как 1
      state.unreadDots = state.unreadDots || {}
      if (fresh) state.unreadDots[r.id] = !!r.unread && rawC === 0 && rawM === 0
      // активность для сортировки: позиция строки в списке мессенджера
      // (списки TG и MAX сами отсортированы по свежести последних сообщений)
      if (r.found !== false) state.rankAct[r.id] = (typeof r.rank === 'number') ? r.rank : 9999
      // Exact cache evidence bypasses legacy text-only author learning.
      const mp = r.messagePreview
      const verifiedPreview = svc.id === 'tg' && mp?.source === 'webk-top-message-cache' &&
        mp.accountId === r.messageIdentity?.accountId && mp.peerId === r.messageIdentity?.peerId &&
        mp.messageId === r.messageTime?.messageId && typeof mp.preview === 'string' && mp.preview.length <= 370
      if (verifiedPreview) {
        state.lastMsgPreview[r.id] = mp.preview
        state.msgAuth = state.msgAuth || {}
        state.msgAuth[r.id] = { ...mp, name: mp.author }
      } else if (r.previewScoped) {
        // Missing/deleted/unavailable top cache is unknown, never an old body or draft.
        delete state.lastMsgPreview[r.id]
        if (state.msgAuth) delete state.msgAuth[r.id]
      }
      if (r.preview && !verifiedPreview && !r.previewScoped) {
      state.lastMsgPreview[r.id] = restorePreviewAuthor(r.preview, (state.msgAuth || {})[r.id], r.messageId)
      if (svc.id === 'tg' && !eventMode && !r.identityScoped && state.pinViews && state.pinViews[r.id]) {
        try {
          const pv = state.pinViews[r.id]
          const lb = await job.wait(() => unreadGuestCall(pv, 'preview', () => grabViewLastMsg(pv, pin.url)))
          if (lb && lb.text) {
            state.msgAuth = state.msgAuth || {}
            state.msgAuth[r.id] = { ...lb }
            // P2-01: текст авторства сохраняется только через activitySnapshot
            // (опция activityTextCache + живой список записей). Прямая запись
            // в cfg.activity обходила бы политику и держала текст удалённых чатов.
            if (typeof scheduleActSave === 'function') scheduleActSave()
            state.lastMsgPreview[r.id] = restorePreviewAuthor(r.preview, lb, r.messageId)
          }
        } catch (e) {}
      } }
      job.check()
      if (svc.id === 'max' && !eventMode && state.pinViews && state.pinViews[r.id]) {
        try {
          const pv = state.pinViews[r.id]
          const lb = await job.wait(() => unreadGuestCall(pv, 'preview', () => grabViewLastMsgMax(pv, pin.url)))
          if (lb && lb.text) {
            state.msgAuth = state.msgAuth || {}
            state.msgAuth[r.id] = { ...lb }
            // P2-01: см. ветку TG выше — текст живёт только в activitySnapshot.
            if (typeof scheduleActSave === 'function') scheduleActSave()
            state.lastMsgPreview[r.id] = restorePreviewAuthor(state.lastMsgPreview[r.id], lb, r.messageId)
          }
        } catch (e) {}
      }
      job.check()
      // время последнего сообщения — показываем в строке рядом с мессенджером
      // («дата + время») и сортируем по нему («главное — время последней активности»)
      state.__prevLastMsgAt = state.__prevLastMsgAt || {}
      state.__prevLastMsgAt[r.id] = state.lastMsgAt[r.id] || 0
      if (svc.id === 'max' && typeof mergeMaxLastMessageTime === 'function') {
        // У MAX время строки может не разбираться — тогда работает фолбэк
        // по непрочитанному (см. mergeMaxLastMessageTime).
        mergeMaxLastMessageTime(r, r.id, pin.url)
      } else if (shouldMergeDomTime(svc.id, r)) mergeLastMessageTime(r.id, parseChatTime(r.time))
      // A top-message timestamp is independent of DOM visibility and unread.
      const mt = r.messageTime
      if (svc.id === 'ydx' && r.found === true && mt?.source === 'telemost-row-date' &&
          mt.dayOnly === false && mt.canonicalUrl === pin.url && Number.isSafeInteger(mt.at) &&
          mt.at >= 946684800000 && mt.at <= Date.now()) {
        mergeLastMessageTime(r.id, { at: mt.at, dayOnly: false })
      }
      if (svc.id === 'tg' && mt?.source === 'webk-top-message-cache' && mt.dayOnly === false &&
          /^[1-9]\d*$/.test(mt.accountId) && /^-?[1-9]\d*$/.test(mt.peerId) && /^[1-9]\d*$/.test(mt.messageId) &&
          (r.identity ? r.identity.accountId === mt.accountId && r.identity.peerId === mt.peerId :
            pin.url === 'https://web.telegram.org/k/#' + mt.peerId)) {
        mergeLastMessageTime(r.id, { ...mt, serviceId: svc.id, canonicalUrl: pin.url })
      }
      // активность для сортировки: бамп только если выросло ИМЕННО время
      // последнего сообщения. Рост непрочитанных на старом чате (прочитали
      // в другом клиенте/дошёл старый бейдж) не должен поднимать его наверх.
      if (fresh) {
        const total = (r.mentions || 0) + (r.count || 0) + (r.unread ? 1 : 0)
        const prev = state.prevUnread[r.id]
        // Один счётчик перехода unread 0→N: общий шлюз для событийного
        // и страховочного проходов, поэтому дублей нет.
        if (typeof eventFastpathNoteUnread === 'function') eventFastpathNoteUnread(r.id, prev, total)
        const prevAt = state.__prevLastMsgAt && state.__prevLastMsgAt[r.id] || 0
        const nowAt = state.lastMsgAt[r.id] || 0
        if (shouldBumpLiveAct(prev, total, prevAt, nowAt)) {
          // бамп = ВРЕМЯ СООБЩЕНИЯ, а не время обнаружения бейджа:
          // старый чат с непрочитанными не должен обгонять свежие
          state.liveAct[r.id] = nowAt
        }
        state.prevUnread[r.id] = total
      }
    }
    const tabTotal = svc.id === 'mm' ? null : tabBadgeTotal(res)
    if (svc.id === 'mm') {
      // бейдж вкладки MM — из API (mmTabCounts): два чипа «всего/@упоминаний»;
      // сайдбарные суммы здесь не трогаем (rows уже обновлены выше)
    } else if (tabTotal) {
      // Точный итог отдаётся целиком. Для виртуализированного списка есть
      // только наблюдаемая часть, поэтому показываем нижнюю границу «N+».
      state.svcTabTotals = state.svcTabTotals || {}
      const cachedTabTotal = state.svcTabTotals[svc.id]
      if (!tabTotal.partial || !cachedTabTotal || cachedTabTotal.partial === true) {
        state.svcTabTotals[svc.id] = tabTotal
        updateBadge2(svc.id, tabTotal.t, tabTotal.m, tabTotal.partial)
      }
    } else if (res.coverage && res.coverage.complete === false) {
      // Нулевой частичный снимок не доказывает ноль по всему сервису.
      // Неизвестность не показываем как 0: сохраняем последнюю нижнюю
      // границу «N+» и помечаем её как неподтверждённую; без сохранённого
      // значения честнее «?», чем выдуманный ноль.
      const cached = state.svcTabTotals?.[svc.id]
      if (cached && typeof updateBadge2 === 'function') {
        updateBadge2(svc.id, cached.t || 0, cached.m || 0, true, {
          unknown: !(cached.t > 0 || cached.m > 0),
          note: 'Данные не подтверждены последним опросом: показан минимум.'
        })
      } else if (typeof updateBadge2 === 'function') {
        updateBadge2(svc.id, 0, 0, true, {
          unknown: true,
          note: 'Данные сервиса не подтверждены: значение неизвестно.'
        })
      }
    } else if (mentions > 0) updateBadge(svc.id, '@' + mentions, true)
    else if (countSum > 0) updateBadge(svc.id, String(countSum), false)
    else if (unreadChats > 0) updateBadge(svc.id, String(unreadChats), false)
    else updateBadge(svc.id, '', false)
    // Свежее время/превью открытого чата — ПОСЛЕ строк сервисной вкладки,
    // чтобы отставшая вкладка не затирала наблюдение пин-вьюхи.
    mergeActivePinViewMetadata(svc.id, pinObservation)
    if (maxTail && typeof mergeMaxChatTail === 'function') mergeMaxChatTail(state.activePinId, maxTail)
    return true
    } finally {
      if (pollFlights[svc.id] === flightToken) delete pollFlights[svc.id]
    }
}

function refreshUnreadPresentation() {
  const stats = typeof listPerfStats === 'function' ? listPerfStats() : null
  if (stats) stats.paints += 1
  // Индексы на один пересчёт: строки по pin.id и сервисы по id. Раньше на
  // каждый пин был отдельный querySelector и services.find — O(n²) за кадр.
  const index = typeof chatRowIndex === 'function' ? chatRowIndex() : null
  const svcById = new Map()
  for (const svc of (state.cfg.services || [])) if (svc && svc.id) svcById.set(svc.id, svc)
  const rowOf = index
    ? (id => index.rows.get(id) || null)
    : (id => document.querySelector('.chat-row[data-pin="' + id + '"]'))
  let favSumT = 0, favSumM = 0
  // Сводка с достоверностью доступна в приложении; в узких тестовых срезах
  // (только refreshUnreadPresentation) остаётся прежний прямой подсчёт.
  const summary = typeof combinedUnreadSummary === 'function' ? combinedUnreadSummary() : null
  if (summary) {
    favSumT = summary.t
    favSumM = summary.m
  } else {
    for (const p of state.cfg.pinned) {
      const total = (state.unreadTotals || {})[p.id]
      if (total) { favSumT += total.c || 0; favSumM += total.m || 0 }
      if ((state.unreadDots || {})[p.id]) favSumT++
    }
  }
  // п.20b: «★ Сборная» считает ТОЛЬКО избранное (требование пользователя),
  // не все чаты мессенджеров: всего непрочитанных в избранных чатах
  // + @упоминания в них; вкладки самих мессенджеров остаются по всему списку.
  // Неполнота (auth/stale/unknown) — нижняя граница «N+» и описание в aria.
  if (summary && summary.partial) {
    const details = []
    if (summary.unknownChats > 0) {
      details.push(summary.unknownChats + ' ' + (typeof serviceChatsWord === 'function'
        ? serviceChatsWord(summary.unknownChats) : 'чатов') + ' без подтверждения')
    }
    if (summary.staleChats > 0) {
      const age = summary.ageMs !== null && typeof formatServiceAge === 'function'
        ? formatServiceAge(summary.ageMs) : ''
      details.push(summary.staleChats + ' с замороженными данными' + (age ? ' (' + age + ')' : ''))
    }
    if (summary.authServices.length) {
      details.push('требуется вход: ' + summary.authServices
        .map(id => (SERVICE_SESSION_LABELS && SERVICE_SESSION_LABELS[id]) || id).join(', '))
    }
    const unknown = summary.unknownChats > 0 && favSumT === 0 && favSumM === 0
    updateBadge2('combined', favSumT, favSumM, true, {
      unknown,
      note: 'Не менее ' + favSumT + ' непрочитанных, ' + favSumM + ' упоминаний' +
        (details.length ? '; ' + details.join(', ') : ''),
      details: details.join(', ')
    })
  } else {
    updateBadge2('combined', favSumT, favSumM)
  }
  // Значок ChatHub в панели задач повторяет только непрочитанное избранного —
  // то же число, что показывает «★ Сборная». Веб-мессенджеры тоже умеют
  // ставить badge сами, поэтому после каждого цикла опроса задаём наше число.
  try {
    const nav = typeof navigator === 'undefined' ? null : navigator
    const count = Math.max(0, Math.floor(Number(favSumT) || 0))
    const call = count > 0 ? nav?.setAppBadge : nav?.clearAppBadge
    if (typeof call === 'function') {
      const pending = count > 0 ? call.call(nav, count) : call.call(nav)
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
    }
  } catch (e) {}
  // время последнего сообщения в строках: «Мессенджер · 17:30»
  // (в т.ч. MM — из API; полный текст времени — в подсказке)
  for (const p of state.cfg.pinned) {
    const row = rowOf(p.id)
    if (!row) continue
    const svc = svcById.get(p.serviceId) || null
    const tEl = row.querySelector('.row-time')
    if (tEl) {
      const want = state.lastMsgAt[p.id] ? fmtRowTime(state.lastMsgAt[p.id], state.lastMsgDayOnly?.[p.id] === true) : ''
      if (tEl.textContent !== want) tEl.textContent = want
      tEl.title = state.lastMsgAt[p.id] ? new Date(state.lastMsgAt[p.id]).toLocaleString('ru-RU') : ''
    }
    const sEl = row.querySelector('.chat-row-src')
    if (sEl) { const wantS = svc ? svc.name : '?'; if (sEl.textContent !== wantS) sEl.textContent = wantS }
    const pEl = row.querySelector('.chat-row-preview')
    if (pEl) {
      setRowPreview(pEl, state.lastMsgPreview[p.id] || '')
    }
  }
  sortFavoritesByActivity()
  // П.13: накопленные времена/pid/liveAct — в config.json (дебаунс 20 с),
  // чтобы перезапуск не сбрасывал индексацию активности избранного
  scheduleActSave()
}

// Парсер компактного времени мессенджеров («17:30», «вчера», «пн»/«Tue»,
// «Nov 8»/«11 апр», «12.03») в { at: мс, dayOnly: точность до дня } —
// для сортировки «по давности последней активности» и показа «дата + время».
// Не распозналось — { at: 0 } (не участвует в сортировке).
// A compact date is a day bucket, never a replacement for a known clock time.
// Call only after the caller has validated the pin/account identity.
function shouldMergeDomTime(serviceId, row) {
  if (!row || row.found === false || !row.time) return false
  // A Telegram pin-view can show stale compact clocks from its own chat
  // context. Only the actual service list is a trusted DOM source for time.
  return serviceId !== 'tg' || row.timeView === 'service-list'
}

function mergeLastMessageTime(id, observation) {
  const at = observation && observation.at
  const dayOnly = observation.dayOnly === true
  if (!Number.isFinite(at) || at <= 0) return
  const previous = state.lastMsgAt[id] || 0
  state.lastMsgDayOnly = state.lastMsgDayOnly || {}
  // Legacy caches recorded precision in the formatted label, not a separate map.
  const previousDayOnly = typeof state.lastMsgDayOnly[id] === 'boolean'
    ? state.lastMsgDayOnly[id] : !/\d{1,2}:\d{2}/.test(state.lastMsgText[id] || '')
  const sameDay = previous && new Date(previous).toDateString() === new Date(at).toDateString()
  if (previous && ((sameDay && dayOnly) ||
      (at < previous && !(sameDay && previousDayOnly && !dayOnly)))) return
  state.lastMsgAt[id] = at
  state.lastMsgDayOnly[id] = dayOnly
  state.lastMsgText[id] = fmtChatWhen(at, dayOnly)
  state.lastMsgSource = state.lastMsgSource || {}
  if (observation.source) state.lastMsgSource[id] = {
    source: observation.source, serviceId: observation.serviceId, canonicalUrl: observation.canonicalUrl,
    accountId: observation.accountId, peerId: observation.peerId, messageId: observation.messageId, at
  }
  else if (at !== previous) delete state.lastMsgSource[id]
}

// MAX: время строки может не разбираться (в списке нет точных атрибутов).
// Тогда, если строка найдена и есть непрочитанное, поднимаем чат по факту
// нового сообщения — но только когда время пина ещё неизвестно или
// непрочитанное выросло с нуля/неизвестности впервые. Повторные опросы с тем
// же непрочитанным и его снятие время не двигают. Разобранное время строки
// всегда важнее синтетического фолбэка.
function mergeMaxLastMessageTime(row, pinId, pinUrl) {
  const parsed = row && row.time ? parseChatTime(row.time) : { at: 0 }
  if (parsed && parsed.at > 0) {
    const source = state.lastMsgSource && state.lastMsgSource[pinId]
    if (source && source.source === 'max-unread-fallback') {
      // Реальное время важнее прошлого фолбэка, даже если оно раньше.
      delete state.lastMsgAt[pinId]
      if (state.lastMsgDayOnly) delete state.lastMsgDayOnly[pinId]
    }
    mergeLastMessageTime(pinId, parsed)
    return 'dom'
  }
  if (!row || row.found === false || !(row.unread || row.count > 0)) return ''
  const known = (state.lastMsgAt && state.lastMsgAt[pinId]) || 0
  const previousTotal = state.prevUnread ? state.prevUnread[pinId] : undefined
  if (known && previousTotal !== 0) return ''
  mergeLastMessageTime(pinId, {
    at: Date.now(), dayOnly: false, source: 'max-unread-fallback', serviceId: 'max', canonicalUrl: pinUrl
  })
  // Журнал фолбэков времени: запись только на сам переход (ветка выше
  // срабатывает один раз), а не на каждый опрос.
  if (typeof noteServiceTimeFallback === 'function') noteServiceTimeFallback('max', pinId, row && row.title)
  return 'fallback'
}

// Дата + время последнего сообщения для строки: «06.11 14:40»,
// другой год — «28.12.25 14:40»; если мессенджер в списке показал только день
// (без точного времени) — только дату «06.11», без выдуманного времени.
function fmtChatWhen(ms, dayOnly) {
  const d = new Date(ms)
  const n = new Date()
  const pad = x => ('0' + x).slice(-2)
  let s = pad(d.getDate()) + '.' + pad(d.getMonth() + 1)
  if (d.getFullYear() !== n.getFullYear()) s += '.' + String(d.getFullYear()).slice(-2)
  if (!dayOnly) s += ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
  return s
}

// Время строки избранного: сегодня — ЧЧ:ММ, вчера — «ЧЧ:ММ вчера»,
// раньше — «ЧЧ:ММ ДД.ММ(.ГГ)». Источник без точного часа остаётся day-only.
// Сортировка при этом идёт по ТОЧНОМУ времени (lastMsgAt), не по этой строке.
function fmtRowTime(ms, dayOnly = false) {
  if (!ms) return ''
  const d = new Date(ms)
  const n = new Date()
  const pad = x => ('0' + x).slice(-2)
  const clock = pad(d.getHours()) + ':' + pad(d.getMinutes())
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
    return dayOnly ? 'сегодня' : clock
  }
  const y = new Date(n); y.setDate(y.getDate() - 1)
  if (d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate()) return dayOnly ? 'вчера' : clock + ' вчера'
  let s = pad(d.getDate()) + '.' + pad(d.getMonth() + 1)
  if (d.getFullYear() !== n.getFullYear()) s += '.' + String(d.getFullYear()).slice(-2)
  return dayOnly ? s : clock + ' ' + s
}

// Mattermost: в сайдбаре времён нет — время последнего сообщения каждого
// избранного чата читаем из API MM (GET, только чтение; сессия уже в webview).
// Каналы: name = slug; личные: name = «userA__userB» — матчуем по user id
// собеседника (username -> id через /api/v4/users/username/, кэшируется).
// Обновляемся не чаще раза в 30 с.
// п.20: два счётчика вкладки MM из API — всего непрочитанных (msg_count,
// все команды) и упоминаний пользователя (mention_count: личные + @-упоминания).
// Троттлинг 30 с; сбой молчит (бейдж остаётся прежним).
async function mmTabCounts() {
  const recoveryView = state.svcViews.mm || svcViewFor('mm')
  if (recoverStaleMmGuest(recoveryView, 'mm:totals')) return
  return runUnreadJob('mm:totals', 'mm', async job => {
  const now = Date.now()
  if (state.mmTabCountsAt && now - state.mmTabCountsAt < 30000) return
  // API зовём из СЕРВИСНОЙ вкладки: первые пин-вьюхи могут быть «скелетом»
  const wv = state.svcViews['mm'] || svcViewFor('mm')
  if (!wv || !wv.executeJavaScript) return
  try {
    const out = await job.wait(() => unreadGuestCall(wv, 'mm:totals', () => wv.executeJavaScript(`(async () => {
      try {
        const response = await fetch("/api/v4/users/me/teams/unread", { headers: { "X-Requested-With": "XMLHttpRequest" } });
        if (!response.ok) return '';
        const r = await response.json();
        if (!Array.isArray(r) || !r.length) return "";
        const seen = new Set();
        let t = 0, m = 0;
        for (const u of r) {
          if (!u || typeof u.team_id !== 'string' || seen.has(u.team_id) ||
              !Number.isSafeInteger(u.msg_count) || u.msg_count < 0 ||
              !Number.isSafeInteger(u.mention_count) || u.mention_count < 0) return '';
          seen.add(u.team_id);
          t += u.msg_count; m += u.mention_count;
        }
        if (!Number.isSafeInteger(t) || !Number.isSafeInteger(m)) return '';
        return JSON.stringify({ t, m });
      } catch (e) { return "" }
    })()`)))
    if (!out) return
    const c = JSON.parse(out)
    if (typeof c.t === 'number') {
      state.mmTabCountsAt = now
      // Ответ MM API разобран — счётчик достоверен (сбой/страница входа
      // дают пустой out и сюда не доходят).
      if (typeof unreadCounterNoteTrusted === 'function') unreadCounterNoteTrusted('mm', now)
      state.svcTabTotals = state.svcTabTotals || {}
      state.svcTabTotals.mm = { t: c.t, m: c.m }
      updateBadge2('mm', c.t, c.m)
    }
  } catch {}
  }, 15000)
}

async function mmLastPosts(pinId, onStart) {
  const scopedIds = Array.isArray(pinId) ? pinId : null
  const targetId = typeof pinId === 'string' ? pinId : null
  const taskKey = targetId ? 'mm:read' : 'mm:posts'
  const recoveryView = state.svcViews.mm || svcViewFor('mm')
  if (recoverStaleMmGuest(recoveryView, taskKey)) return
  return runUnreadJob(taskKey, 'mm', async job => {
  const now = Date.now()
  if (!targetId && !scopedIds && state.mmChannelsAt && now - state.mmChannelsAt < 30000) return
  const wv = state.svcViews['mm'] || svcViewFor('mm')
  if (!wv) return
  const mmFavs = favoritesOf('mm').filter(p => targetId ? p.id === targetId : !scopedIds || scopedIds.includes(p.id))
  if (!mmFavs.length) return
  try {
    const out = await job.wait(() => unreadGuestCall(wv, taskKey, () => {
      if (typeof onStart === 'function') onStart()
      return wv.executeJavaScript(`(async () => {
      const H = { "X-Requested-With": "XMLHttpRequest" };
      try {
        const get = async path => {
          const response = await fetch(path, { headers: H });
          if (!response.ok) throw new Error('Mattermost metadata request failed');
          return response.json();
        };
        const me = await get('/api/v4/users/me');
        if (!me || typeof me.id !== 'string' || !me.id) return '';
        const userPath = '/api/v4/users/' + encodeURIComponent(me.id);
        // Official all-team membership endpoint (server >= 6.1), including D/G.
        // No per-team concatenation: DM/group channels are global to the account.
        const channels = await get(userPath + '/channels');
        if (!Array.isArray(channels)) return '';
        const chs = [...new Map(channels.filter(c => c && c.id && !c.delete_at).map(c => [c.id, c])).values()];
        let teams = [];
        try { const value = await get(userPath + '/teams'); if (Array.isArray(value)) teams = value } catch (e) {}
        const uidCache = {}; // resolve usernames anew; never trust another account/old username cache
        const uidTasks = new Map();
        const jobs = ${JSON.stringify(mmFavs.map(f => ({ id: f.id, url: f.url })))};
        const snapshots = new Map();
        const res = new Array(jobs.length);
        const resolveUsername = async username => {
          if (Object.prototype.hasOwnProperty.call(uidCache, username)) return uidCache[username];
          let task = uidTasks.get(username);
          if (!task) {
            task = (async () => {
              let id = null;
              try {
                const user = await get('/api/v4/users/username/' + encodeURIComponent(username));
                if (user && user.username === username && user.id) id = user.id;
              } catch (e) {}
              uidCache[username] = id;
              return id;
            })();
            uidTasks.set(username, task);
          }
          return task;
        };
        const snapshotFor = ch => {
          let task = snapshots.get(ch.id);
          if (!task) {
            task = (async () => {
              let prev = "", messageId = null;
              try {
                const purl = "/api/v4/channels/" + ch.id + "/posts?per_page=1";
                const pp = await fetch(purl, { headers: H }).then(r => r.json());
                const post = pp && pp.posts && pp.order && pp.order.length ? pp.posts[pp.order[0]] : null;
                if (post) messageId = post.id || pp.order[0];
                if (post) { if (!post.message && Array.isArray(post.file_ids) && post.file_ids.length) post.message = '[вложение]'; if (post.message) {
                  let uname = "";
                  try {
                    const uid = post.user_id;
                    if (uid) {
                      if (!uidCache["_u_" + uid]) {
                        const uu = await fetch("/api/v4/users/" + uid, { headers: H }).then(r => r.json());
                        if (uu && uu.username) uidCache["_u_" + uid] = uu.username;
                      }
                      uname = uidCache["_u_" + uid] || "";
                    }
                  } catch (e) {}
                  prev = (uname ? uname + ": " : "") + String(post.message).split(String.fromCharCode(13)).join(" ").split(String.fromCharCode(10)).join(" ").split("**").join("").slice(0, 90);
                } }
              } catch (e) {}
              let unreadCount = null, mentions = null, rootCount = null, rootMentions = null;
              try {
                // ChannelUnread is authoritative; ChannelMember.msg_count is a read cursor.
                // No since-post approximation or invented collapsed-thread query parameter.
                const response = await fetch('/api/v4/users/' + encodeURIComponent(me.id) + '/channels/' + encodeURIComponent(ch.id) + '/unread', { headers: H });
                if (response.ok) {
                  const unread = await response.json();
                  if (unread && unread.channel_id === ch.id && unread.team_id === ch.team_id &&
                      Number.isSafeInteger(unread.msg_count) && unread.msg_count >= 0 &&
                      Number.isSafeInteger(unread.mention_count) && unread.mention_count >= 0) {
                    unreadCount = unread.msg_count;
                    // В личных (D) и групповых (G) чатах Mattermost считает любое
                    // сообщение «упоминанием»: mention_count равен числу непрочитанных.
                    // Это не @-упоминание — отдельный бейдж для них не рисуем.
                    const directLike = ch.type === 'D' || ch.type === 'G';
                    mentions = directLike ? 0 : unread.mention_count;
                    // Total fields include replies. Root fields are separate subsets,
                    // not extra unread messages; this API has no CRT query parameter.
                    if (Number.isSafeInteger(unread.msg_count_root) && unread.msg_count_root >= 0) rootCount = unread.msg_count_root;
                    if (Number.isSafeInteger(unread.mention_count_root) && unread.mention_count_root >= 0) rootMentions = unread.mention_count_root;
                  }
                }
              } catch (e) {}
              return { accountId: me.id, channelId: ch.id, at: ch.last_post_at, count: unreadCount, mentions, rootCount, rootMentions, preview: prev, messageId };
            })();
            snapshots.set(ch.id, task);
          }
          return task;
        };
        const one = async (j, index) => {
          let route;
          try {
            const url = new URL(j.url);
            if (url.origin !== location.origin) return;
            const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
            if (parts.length !== 3 || !['channels', 'messages'].includes(parts[1])) return;
            route = { team: parts[0], kind: parts[1], slug: parts[2] };
          } catch (e) { return; }
          let matches = [];
          if (route.kind === 'messages' && route.slug.startsWith('@')) {
            const uid = await resolveUsername(route.slug.slice(1));
            if (uid) {
              const name = [me.id, uid].sort().join('__');
              matches = chs.filter(c => c.type === 'D' && c.name === name);
            }
          } else if (route.kind === 'messages') {
            // Official group sidebar route uses channel.name, not channel.id.
            matches = chs.filter(c => c.type === 'G' && c.name === route.slug);
          } else {
            const team = teams.filter(t => t && t.name === route.team && t.id);
            if (team.length === 1) matches = chs.filter(c => (c.type === 'O' || c.type === 'P') && c.team_id === team[0].id && c.name === route.slug);
          }
          const ch = matches.length === 1 ? matches[0] : null;
          if (!ch) return;
          const snapshot = await snapshotFor(ch);
          res[index] = { ...snapshot, id: j.id };
        };
        let next = 0;
        const workers = Array.from({ length: Math.min(8, jobs.length) }, async () => {
          for (;;) {
            const index = next++;
            if (index >= jobs.length) return;
            await one(jobs[index], index);
          }
        });
        await Promise.all(workers);
        // A logout/account switch during the fetch sequence invalidates the batch.
        const current = await get('/api/v4/users/me');
        if (!current || current.id !== me.id) return '';
        return JSON.stringify({ uidCache: uidCache, res: res.filter(Boolean) });
      } catch (e) { return "" }
    })()`) }))
    if (!out) return
    const d = JSON.parse(out)
    state.mmUserIds = d.uidCache || {}
    // ChannelUnread по каждому каналу разобран — счётчики MM достоверны.
    if (typeof unreadCounterNoteTrusted === 'function') unreadCounterNoteTrusted('mm', now)
    if (!targetId && !scopedIds) state.mmChannelsAt = now
    for (const r of (d.res || [])) {
      mergeLastMessageTime(r.id, { at: r.at, dayOnly: false })
      state.mmPinCounts = state.mmPinCounts || {}
      if (typeof r.count === 'number' && Number.isFinite(r.count)) {
        state.mmPinCounts[r.id] = { count: r.count, mentions: r.mentions || 0, rootCount: r.rootCount, rootMentions: r.rootMentions,
          accountId: r.accountId, channelId: r.channelId, observedAt: Date.now() }
      }
      if (r.preview) {
      state.lastMsgPreview[r.id] = restorePreviewAuthor(r.preview, (state.msgAuth || {})[r.id], r.messageId)
      }
    }
  } catch (e) {}
  // Full MM metadata walks all pinned routes and may include slow server-side
  // user/post lookups. Give the normal batch 45 s; targeted reads stay 4.5 s.
  }, targetId ? 4500 : 45000)
}

// Сортировка избранного: порядок считает renderer-core/favorites.js, здесь —
// только применение к state и перерисовка изменившегося порядка.
function sortFavoritesByActivity() {
  const arr = state.cfg.pinned
  if (!arr || arr.length < 2) return
  const before = arr.map(p => p.id).join('|')
  const sorted = ChatHubFavorites.sortFavoritesOrder(arr, state)
  if (sorted.map(p => p.id).join('|') !== before) {
    state.cfg.pinned = sorted
    // Порядок изменился, набор строк — нет: переставляем существующие узлы.
    // Полная пересборка нужна только если строки разошлись с избранным.
    if (typeof reorderChatRows !== 'function' || reorderChatRows() !== true) renderChatList()
  }
}

function unreadDeltaFor(pinId, rawC, rawM) {
  const bc = state.unreadBaseC && state.unreadBaseC[pinId] !== undefined ? state.unreadBaseC[pinId] : rawC
  const bm = state.unreadBaseM && state.unreadBaseM[pinId] !== undefined ? state.unreadBaseM[pinId] : rawM
  const dC = Math.max(0, rawC - bc)
  const dM = Math.max(0, rawM - bm)
  return { dC, dM, dU: dC > 0 || dM > 0 }
}

function shouldBumpLiveAct(prevTotal, total, prevAt, nowAt) {
  return prevTotal !== undefined && total > prevTotal && prevAt > 0 && nowAt > prevAt
}

function isUsernameFallbackName(url, name) {
  const um = String(url || '').match(/#@([-\w]+)/)
  if (!um) return false
  const fallback = decodeURIComponent(um[1]).replace(/[_\.]+/g, ' ')
  return String(name || '').trim() === fallback || String(name || '').trim() === um[1]
}

// Заголовки, которые мессенджеры ставят сами (вкладка, шапка сервиса): только
// их и пустое имя можно переписать удалённым названием чата. Любое другое имя
// считается пользовательским — в том числе унаследованное от ручной правки в
// старых сборках без titleCustom (например «Astra Linux» у Телемоста).
function shouldAutoRenameTitle(svcId, title, url) {
  const t = String(title || '').trim()
  const generic = /^(telegram web|mattermost|telemost|яндекс чат|веб-версия max|max|чат|чаты|новый чат|messenger|dialogs)$/i.test(t)
  if (svcId !== 'tg') return !t || generic
  if (!t) return true
  if (isUsernameFallbackName(url, t)) return true
  return generic
}

function setRowBadge(row, r) {
  const b = row.querySelector('.row-badge')
  if (!b) return
  const mentions = Math.max(0, Math.floor(Number(r.mentions) || 0))
  const count = Math.max(0, Math.floor(Number(r.count) || 0))
  // Отдельные @-метки умеют Mattermost (mention_count), Telegram (красные бейджи
  // диалогов) и Телемост (флаг hasUnreadMentions в React-пропсах строки).
  // У MAX отдельного счётчика упоминаний нет: только число непрочитанных.
  const pinId = row.dataset ? row.dataset.pin : ''
  const pin = (state.cfg && Array.isArray(state.cfg.pinned))
    ? state.cfg.pinned.find(p => p && p.id === pinId)
    : null
  const mentionService = !!pin && (pin.serviceId === 'mm' || pin.serviceId === 'tg' || pin.serviceId === 'ydx')
  const separateMentions = !!(state.cfg && state.cfg.favoritesMentionBadge === true)
  // Отдельное значение упоминаний показываем только у сервиса, который его
  // действительно отдаёт (MM/TG/YDX). MAX считает один общий счётчик, поэтому
  // его «упоминания» — не источник: число непрочитанных не подменяется на @N.
  const sourcedMentions = mentionService && mentions > 0
  // Настройка включена: красный бейдж — ВСЕГДА число непрочитанных, упоминания
  // рисуются отдельным компактным бейджем. Выключена: прежнее поведение — @N
  // на месте числа, но только там, где для упоминаний есть источник.
  const show = (!separateMentions && sourcedMentions)
    ? '@' + mentions
    : (count > 0 ? String(count) : (r.unread ? '•' : ''))
  b.classList.toggle('hidden', !show)
  b.textContent = show
  b.classList.toggle('mention', !separateMentions && sourcedMentions)
  const mBadge = row.querySelector('.row-mentions')
  if (mBadge) {
    const showMentions = separateMentions && sourcedMentions
    mBadge.classList.toggle('hidden', !showMentions)
    mBadge.textContent = showMentions ? '@' + mentions : ''
    if (mBadge.dataset) mBadge.dataset.mentions = showMentions ? String(mentions) : ''
    mBadge.title = showMentions ? 'Упоминания: ' + mentions : ''
  }
}

// Аватарка чата в строке избранного: <img> из кэша экстрактора или
// монограмма (первая буква названия, цвет — хэш названия). Появляется
// в строке сразу, картинка подменяет монограмму, когда экстрактор
// притащит data-URL из webview мессенджера.
// Аватар из шапки пин-вьюхи (для TG-пинов вне отрисованного списка)
// Serialized into TG pin guests: URL alone can lead a stale SPA header.
function __chatHubTgViewOwns(pinUrl) {
  try {
    const wanted = new URL(pinUrl), live = new URL(location.href)
    if (wanted.origin !== live.origin || wanted.pathname !== live.pathname ||
        wanted.hash.toLowerCase() !== live.hash.toLowerCase()) return false
    const peer = document.querySelector('.top .peer-title[data-peer-id], .topbar .peer-title[data-peer-id], .chat-info .peer-title[data-peer-id]')
    const owner = peer && peer.getAttribute('data-peer-id')
    if (!owner) return false
    const key = wanted.hash.slice(1)
    if (/^-?\d+$/.test(key)) return key === owner
    if (!/^@[A-Za-z0-9_]+$/.test(key)) return false
    const peers = new Set(Array.from(document.querySelectorAll('a.row-clickable')).filter(r =>
      String(r.getAttribute('href') || '').toLowerCase() === wanted.hash.toLowerCase())
      .map(r => r.getAttribute('data-peer-id')).filter(Boolean))
    return peers.size === 1 && peers.has(owner)
  } catch { return false }
}

async function grabAvatarFromPinView(wv, pinUrl) {
  // аватар берём ТОЛЬКО если вьюха показывает именно этот чат (сверка хэша),
  // иначе в строки уезжала аватарка чужого чата из шапки вьюхи
  const mm = String(pinUrl || '').match(/#([-@A-Za-z0-9_]+)/)
  const want = mm ? mm[1] : ''
  if (!want) return ''
  try {
    return await wv.executeJavaScript(`(async () => {
      const owns = () => (${__chatHubTgViewOwns.toString()})(${JSON.stringify(pinUrl)})
      if (!owns()) return ''
      const img = document.querySelector('.chat-info .avatar img, .top .avatar img, .topbar .avatar img')
      if (!img || !img.src) return ''
      if (img.src.startsWith('data:')) return img.src
      try {
        const b = await fetch(img.src).then(r => r.blob())
        if (!b || !b.size || b.size > 300000) return ''
        const data = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => res(''); fr.readAsDataURL(b) })
        return owns() ? data : ''
      } catch (e) { return '' }
    })()`)
  } catch (e) { return '' }
}

// Авторитетное авторство: последний пузырь в ОТКРЫТОМ чате (is-out — писал я)
async function grabViewLastMsg(wv, pinUrl) {
  const mm = String(pinUrl || '').match(/#([-@A-Za-z0-9_]+)/)
  const want = mm ? mm[1] : ''
  if (!want) return null
  try {
    return await wv.executeJavaScript(`(() => {
      if (!(${__chatHubTgViewOwns.toString()})(${JSON.stringify(pinUrl)})) return null
      const bs = [...document.querySelectorAll('.bubbles .bubble')]
      const b = bs[bs.length - 1]
      if (!b) return null
      const out = b.classList.contains('is-out')
      const nm = b.querySelector('.name, .peer-title')
      let tx = ''
      const mEl = b.querySelector('.message, .translatable-message')
      if (mEl) {
        const cl = mEl.cloneNode(true)
        cl.querySelectorAll('.time, .message-time, .reactions, .reaction, .tail').forEach(x => x.remove())
        tx = String(cl.textContent || '').trim().slice(0, 160)
      }
      if (!tx) return null
      return { out: out, name: nm ? String(nm.textContent || '').trim().slice(0, 40) : '', text: tx }
    })()`)
  } catch (e) { return null }
}

// MAX: последнее сообщение в открытом чате. У пузырей есть
// data-bubbles-variant="incoming|outgoing" — outgoing = писал пользователь.
async function grabViewLastMsgMax(wv, pinUrl) {
  const id = (String(pinUrl || '').match(/\/(-?\d+)(?:[/?#]|$)/) || [])[1] || ''
  if (!id) return null
  try {
    return await wv.executeJavaScript(`(() => {
      const wanted = new URL(${JSON.stringify(pinUrl)}), live = new URL(location.href)
      if (wanted.origin !== live.origin || wanted.pathname !== live.pathname) return null
      const msgs = [...document.querySelectorAll('.message')]
      const m = msgs[msgs.length - 1]
      if (!m) return null
      const variantEl = m.querySelector('[data-bubbles-variant]')
      const variant = variantEl ? variantEl.getAttribute('data-bubbles-variant') : ''
      const out = variant === 'outgoing'
      const nameEl = m.querySelector('.author')
      const name = nameEl ? String(nameEl.textContent || '').trim().replace(/:$/, '').slice(0, 40) : ''
      let tx = ''
      const textEl = m.querySelector('[data-message-markup], .bubbleContent .text')
      if (textEl) {
        const cl = textEl.cloneNode(true)
        cl.querySelectorAll('.meta, .time, .reactions').forEach(x => x.remove())
        tx = String(cl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160)
      }
      if (!tx) return null
      return { out: out, name: name, text: tx, dm: !out && !name }
    })()`)
  } catch (e) { return null }
}

// Фоновый обход: учим авторство последних сообщений в личках (и группах) —
// один раз на чат, дальше из msgAuth. Не трогает открытые пользователем вьюхи
// больше LRU-лимита (trimPinViews) и не печатает ничего в мессенджеры.
async function learnAuthorSweep() {
  if (state.learnBusy) return
  state.learnBusy = true
  try {
    const pins = (state.cfg.pinned || []).filter(p => /web\.telegram\.org|web\.max\.ru/.test(String(p.url || '')))
    const need = pins.filter(p => !(state.msgAuth || {})[p.id] && (state.lastMsgPreview || {})[p.id] && (state.pinViews || {})[p.id])
    const batch = need.slice(0, 4)
    for (const pin of batch) {
      try {
        const pv = state.pinViews[pin.id]
        if (!pv) continue
        const isMax = /web\.max\.ru/.test(String(pin.url || ''))
        const lb = isMax ? await grabViewLastMsgMax(pv, pin.url) : await grabViewLastMsg(pv, pin.url)
        if (!lb || !lb.text) continue
        state.msgAuth = state.msgAuth || {}
        state.msgAuth[pin.id] = { ...lb }
        state.lastMsgPreview[pin.id] = restorePreviewAuthor(state.lastMsgPreview[pin.id], lb)
        const row = document.querySelector('.chat-row[data-pin="' + pin.id + '"]')
        if (row) setRowPreview(row.querySelector('.chat-row-preview'), state.lastMsgPreview[pin.id])
        scheduleActSave()
      } catch (e) {}
    }
  } finally { state.learnBusy = false }
}

function setRowAvatar(row, dataUrl) {
  const slot = row.querySelector('.row-avatar')
  if (!slot) return
  const p = state.cfg.pinned.find(x => x.id === row.dataset.pin)
  if (!p) return
  const av = dataUrl || (state.pinAvatars || {})[p.id]
  if (av) {
    if (slot.firstChild && slot.firstChild.tagName === 'IMG') slot.firstChild.src = av
    else slot.innerHTML = '<img alt="">', slot.firstChild.src = av
    slot.style.background = ''
    slot.title = ''
  } else {
    slot.innerHTML = ''
    slot.textContent = Array.from(String(p.title).trim() || '?')[0] || '?'
    slot.style.background = badgeColor(p.title || '?')
  }
}

/* ---------- код, исполняемый ВНУТРИ страниц мессенджеров ---------- */

// Применение CSS-правил как inline-стилей: обходит CSP и специфичность SPA.
// P2-09: правила разбираются один раз на текст CSS; наблюдатель ставится на
// сами панели (корни применённых правил), а не на весь документ; при изменении
// DOM стилизуются только добавленные узлы, а не вся страница; неизменившиеся
// свойства не переписываются. Интервал 3 с и кадр/100 мс остаются страховкой.
function __chatHubApplyCss(css) {
  const text = String(css == null ? '' : css)
  const box = window.__chatHubCssState || (window.__chatHubCssState = {
    css: null, rules: [], roots: [], observer: null, pending: null,
    scratch: undefined, generation: 0
  })
  // addedNodes/removedNodes — это NodeList, а не массив. Проверка только на
  // Array.isArray() оборачивала весь список в [NodeList], цикл с nodeType === 1
  // не находил ни одного узла, и наблюдатель в браузере не применял правила ни
  // к одной вставленной панели (юнит-стенды передавали массив и этого не видели).
  const asList = value => Array.isArray(value)
    ? value
    : (value && typeof value.length === 'number' ? Array.from(value) : (value ? [value] : []))
  const parseRules = source => {
    const rules = []
    for (const chunk of source.split('}')) {
      const brace = chunk.indexOf('{')
      if (brace < 0) continue
      const selectors = chunk.slice(0, brace).trim()
      if (!selectors) continue
      const decls = []
      for (const part of chunk.slice(brace + 1).split(';')) {
        const m = part.match(/^\s*([-a-zA-Z]+)\s*:\s*(.+?)\s*(!important)?\s*$/)
        if (m) decls.push({ name: m[1], value: m[2], priority: m[3] ? 'important' : '', canon: null })
      }
      if (!decls.length) continue
      for (const selector of selectors.split(',')) {
        const one = selector.trim()
        if (one) rules.push({ selector: one, decls })
      }
    }
    return rules
  }
  const scratchStyle = () => {
    if (box.scratch !== undefined) return box.scratch
    try { box.scratch = document.createElement('div').style } catch (e) { box.scratch = null }
    return box.scratch
  }
  // Тот же вид, в котором CSSOM вернёт inline-значение: сравнение отсекает
  // повторную запись 0/0px, #fff/rgb() и других эквивалентных форм.
  const canonical = decl => {
    if (decl.canon !== null) return decl.canon
    const style = scratchStyle()
    if (!style) { decl.canon = ''; return '' }
    try {
      style.setProperty(decl.name, decl.value, decl.priority)
      decl.canon = String(style.getPropertyValue(decl.name) || '')
    } catch (e) { decl.canon = '' }
    return decl.canon
  }
  const sameValue = (el, decl) => {
    let current = '', priority = ''
    try { current = String(el.style.getPropertyValue(decl.name) || '') } catch (e) { return false }
    try { priority = el.style.getPropertyPriority ? String(el.style.getPropertyPriority(decl.name) || '') : '' } catch (e) {}
    if (priority.toLowerCase() !== decl.priority) return false
    const wanted = canonical(decl)
    if (wanted) return current.toLowerCase() === wanted.toLowerCase()
    const norm = value => String(value || '').replace(/\s+/g, '').toLowerCase()
    const zero = value => /^0(?:\.0+)?(?:px|em|rem|%|pt|pc|in|cm|mm|ex|ch|vh|vw|vmin|vmax)?$/.test(value)
    const a = norm(current), b = norm(decl.value)
    return a === b || (zero(a) && zero(b))
  }
  const applyRule = (el, rule) => {
    if (!el || el.nodeType !== 1 || el.isConnected === false || !el.style) return 0
    let writes = 0
    for (const decl of rule.decls) {
      if (sameValue(el, decl)) continue
      try { el.style.setProperty(decl.name, decl.value, decl.priority); writes += 1 } catch (e) {}
    }
    return writes
  }
  // Правило, которое обязано убрать панель с экрана. Пока такое правило не
  // нашло ни одного узла, панель может появиться позже в любом месте
  // документа: наблюдатель обязан оставаться на корне документа, иначе
  // вставка панели пройдёт мимо и останется видимой до 3-секундного тика
  // (ровно этот зазор давал «CSS применён, а #SidebarContainer ещё flex»).
  const hidesPanel = rule => rule.decls.some(decl =>
    (decl.name === 'display' && /^none$/i.test(String(decl.value).trim())) ||
    (decl.name === 'visibility' && /^hidden$/i.test(String(decl.value).trim())) ||
    (decl.name === 'opacity' && /^0(?:\.0+)?$/.test(String(decl.value).trim())))
  const pendingHideSelectors = () => {
    let pending = 0
    for (const rule of box.rules) {
      if (!hidesPanel(rule)) continue
      let nodes = []
      try { nodes = document.querySelectorAll(rule.selector) } catch (e) { nodes = [] }
      if (!nodes.length) pending += 1
    }
    return pending
  }
  // Сколько целей скрывающих правил реально видно в этом документе. Ноль —
  // правила стоят и ни одна панель не просвечивает; >0 — применять ещё раз
  // (или не открывать гейт).
  const visibleHideTargets = () => {
    let leaks = 0
    for (const rule of box.rules) {
      if (!hidesPanel(rule)) continue
      let nodes = []
      try { nodes = document.querySelectorAll(rule.selector) } catch (e) { nodes = [] }
      for (const el of nodes) {
        try {
          if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) continue
          const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
          if (!cs) continue
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || cs.opacity === '0') continue
          leaks += 1
        } catch (e) {}
      }
    }
    return leaks
  }
  // Полный проход — только при установке и по страховочному интервалу.
  const applyAll = () => {
    const roots = []
    for (const rule of box.rules) {
      let nodes = []
      try { nodes = Array.from(document.querySelectorAll(rule.selector)) } catch (e) { nodes = [] }
      for (const el of nodes) {
        applyRule(el, rule)
        if (roots.indexOf(el) < 0) roots.push(el)
      }
    }
    return roots
  }
  // Событие наблюдателя: стилизуем только добавленные узлы (и совпавших
  // потомков), не перебирая документ. true — узел сам попал под правило и
  // становится новым корнем наблюдения (панель появилась позже).
  const applySubtree = node => {
    if (!node || node.nodeType !== 1 || node.isConnected === false) return false
    let self = false
    for (const rule of box.rules) {
      let hit = false
      try { hit = typeof node.matches === 'function' && node.matches(rule.selector) } catch (e) { hit = false }
      if (hit) { applyRule(node, rule); self = true }
      let nodes = []
      try { nodes = Array.from(node.querySelectorAll ? node.querySelectorAll(rule.selector) : []) } catch (e) { nodes = [] }
      for (const el of nodes) applyRule(el, rule)
    }
    return self
  }
  const observeRoots = (roots, needWildcard) => {
    const wanted = []
    for (const el of roots) {
      if (!el || el.nodeType !== 1 || el.isConnected === false) continue
      if (el === document.documentElement || el === document.body) continue
      // Наблюдаем самые узкие панели: если корень содержит другой корень,
      // подписываться на весь его поддерев (ленту) не нужно.
      let coversAnother = false
      for (const other of roots) {
        if (other !== el && other && other.nodeType === 1 && typeof el.contains === 'function' && el.contains(other)) { coversAnother = true; break }
      }
      if (coversAnother) continue
      if (wanted.indexOf(el) < 0) wanted.push(el)
    }
    // Есть скрывающее правило, ещё не нашедшее своей панели: панель появится
    // позже в произвольном месте документа. Наблюдаем корень документа, иначе
    // её вставка пройдёт мимо узких корней и панель останется видимой до
    // страховочного интервала (3 с) — это и был видимый список чатов.
    if (needWildcard) {
      // documentElement может ещё не существовать (вызов до разбора документа):
      // тогда наблюдается сам документ — первая же вставка <html> или панели
      // попадёт в обработчик.
      const host = document.documentElement || document.body || document
      if (host) { wanted.length = 0; wanted.push(host) }
    }
    // Ни одно правило ещё не совпало: панель отрисует SPA уже после dom-ready.
    // Наблюдаем корень документа, чтобы первая же вставка панели была скрыта в
    // микрозадаче наблюдателя — до кадра, в котором она могла бы появиться.
    // Как только панель найдена, корнем становится она: наблюдение документа
    // снимается, наблюдатель остаётся один и с узкой областью.
    if (!wanted.length) {
      const host = document.documentElement || document.body || document
      if (host) wanted.push(host)
    }
    const same = box.roots.length === wanted.length && box.roots.every((el, index) => el === wanted[index])
    if (same && box.observer) return
    if (box.observer) { try { box.observer.disconnect() } catch (e) {} }
    box.roots = wanted
    box.observer = null
    if (!wanted.length || typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(handle)
    for (const el of wanted) {
      try { observer.observe(el, { childList: true, subtree: true }) } catch (e) {}
    }
    box.observer = observer
  }
  const cancelPending = () => {
    if (!box.pending) return
    if (typeof cancelAnimationFrame === 'function') { try { cancelAnimationFrame(box.pending.frame) } catch (e) {} }
    clearTimeout(box.pending.timer)
    box.pending = null
  }
  window.__chatHubCssCancelPending = cancelPending
  // Временный корень наблюдения — сам документ: он означает «ни одна панель ещё
  // не совпала». Найденная панель его заменяет, а не считается уже покрытой.
  const isWildcardRoot = el => !!el && (el === document || el === document.documentElement || el === document.body)
  const handle = mutations => {
    if (!box.rules.length) return
    const job = box.pending
    const added = []
    let removed = false
    for (const mutation of (mutations || [])) {
      if (!mutation || (mutation.type && mutation.type !== 'childList')) continue
      for (const node of asList(mutation.addedNodes)) if (node && node.nodeType === 1) added.push(node)
      if (mutation.removedNodes && mutation.removedNodes.length) removed = true
    }
    if (!added.length && !removed) return
    // Немедленно, в микрозадаче наблюдателя: панель, которую SPA вставила уже
    // после первого применения правил, скрывается в том же задании — до шага
    // отрисовки кадра, поэтому она не попадает ни в один видимый кадр.
    // Перебираются только добавленные узлы (документ не сканируется),
    // неизменившиеся свойства не переписываются (sameValue).
    const matched = []
    for (const node of added) {
      if (applySubtree(node)) matched.push(node)
    }
    if (job) {
      for (const node of matched) if (job.nodes.indexOf(node) < 0) job.nodes.push(node)
      job.removed = job.removed || removed
      return
    }
    if (!matched.length && !removed) return
    const next = { nodes: matched, removed, frame: 0, timer: 0 }
    box.pending = next
    // Кадр/100 мс нужны только для корней наблюдения: стили к этому моменту
    // уже стоят, отложенная работа лишь сужает область наблюдателя.
    const run = () => {
      if (box.pending !== next) return
      cancelPending()
      const roots = []
      for (const node of next.nodes) {
        // Узел внутри уже наблюдаемой панели не становится отдельным корнем;
        // временный корень документа панель не покрывает — она его заменяет.
        let covered = false
        for (const el of box.roots) {
          if (!el || el === node || isWildcardRoot(el)) continue
          if (typeof el.contains === 'function' && el.contains(node)) { covered = true; break }
        }
        if (!covered) roots.push(node)
      }
      if (next.removed) {
        for (const el of box.roots) if (!isWildcardRoot(el) && el.isConnected !== false && roots.indexOf(el) < 0) roots.push(el)
      }
      if (roots.length) {
        const pending = pendingHideSelectors()
        observeRoots(box.roots.concat(roots), pending > 0)
      } else if (next.removed) {
        const pending = pendingHideSelectors()
        observeRoots(box.roots, pending > 0)
      }
    }
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 0)
    next.frame = raf(run)
    next.timer = setTimeout(run, 100)
  }
  if (box.css !== text) {
    box.css = text
    box.rules = parseRules(text)
    box.generation += 1
    cancelPending()
    if (box.observer) { try { box.observer.disconnect() } catch (e) {} }
    box.observer = null
    box.roots = []
  }
  cancelPending()
  const roots = applyAll()
  const pendingHides = pendingHideSelectors()
  observeRoots(roots, pendingHides > 0)
  if (!window.__chatHubCssTimer) {
    // Запасной механизм: SPA может потерять inline-стили между событиями.
    window.__chatHubCssTimer = setInterval(() => {
      observeRoots(applyAll(), pendingHideSelectors() > 0)
    }, 3000)
  }
  // Подтверждение для shell: правила разобраны и стоят в ЭТОМ документе, ни
  // одна цель скрывающих правил не просвечивает, а несовпавшие панели ловит
  // наблюдатель на корне документа. Именно этот ответ, а не факт отсутствия
  // ошибки executeJavaScript, снимает гейт первого кадра.
  const leaks = visibleHideTargets()
  const wildcard = box.roots.some(isWildcardRoot)
  box.lastApply = { at: Date.now(), rules: box.rules.length, leaks, pendingHides, wildcard, generation: box.generation }
  return JSON.stringify({
    ok: box.css === text && box.rules.length > 0 && leaks === 0,
    rules: box.rules.length,
    css: box.css.length,
    leaks,
    pendingHides,
    wildcard,
    generation: box.generation
  })
}

/* Телемост: глобальный рельс Яндекса слева. Его класс — _GlobalBarRoot_b9z08_5
   (плюс .yamb-global-bar), поэтому прежний селектор [class^="GlobalBarRoot"]
   не совпадал. insertCSS в этом Electron до гостя не доходит, поэтому правило
   применяется тем же inline-механизмом __chatHubApplyCss, что и columnCss.

   Второе правило — точечное скрытие промо самого веб-клиента Телемоста (это
   не реклама ChatHub): онбординг-поповер Orb с кнопкой «Попробую», кнопка
   промо в глобальном баре и промо-блок на домашней странице. Скрываются
   только эти собственные промо-элементы клиента; полезные подсказки
   интерфейса не трогаем, поэтому никаких широких [class*=popover]. */
function ydxHideCssFor(serviceId) {
  return serviceId === 'ydx'
    ? [
      '[class*="GlobalBarRoot"], .yamb-global-bar { display: none !important; }',
      '.Orb-OnboardingPopover, .promozavr-anchor-more-button, .yamb-home-hub-page__promo { display: none !important; }'
    ].join('\n')
    : ''
}

function applyYdxHideCss(wv, serviceId, attempt) {
  if (!wv || wv.isConnected === false || typeof wv.executeJavaScript !== 'function') return false
  const css = ydxHideCssFor(serviceId)
  if (!css) return false
  const retry = Number.isFinite(attempt) && attempt > 0 ? attempt : 0
  const epoch = Number(wv.__chatHubNavigationEpoch) || 0
  const box = wv.__chatHubYdxHide || (wv.__chatHubYdxHide = { epoch, applied: false, pending: null, timer: 0 })
  if (box.epoch !== epoch) {
    box.epoch = epoch
    box.applied = false
    box.pending = null
    if (box.timer) { clearTimeout(box.timer); box.timer = 0 }
  }
  // Ручной/повторный запуск в том же поколении не плодит вторую цепочку.
  if (retry === 0 && box.timer) { clearTimeout(box.timer); box.timer = 0 }
  let pending
  try { pending = wv.executeJavaScript('(' + __chatHubApplyCss.toString() + ')(' + JSON.stringify(css) + ')') } catch (e) { return false }
  if (pending && typeof pending.catch === 'function') pending.catch(() => {})
  // Одна цепочка повторов на поколение документа: SPA может отрисовать рельс
  // позже dom-ready, но дублирующие подписки не запускают свои таймеры.
  if (retry < 4 && !box.timer) {
    const expected = epoch
    box.timer = setTimeout(() => {
      box.timer = 0
      if (wv.isConnected === false || (Number(wv.__chatHubNavigationEpoch) || 0) !== expected) return
      applyYdxHideCss(wv, serviceId, retry + 1)
    }, 2500)
  }
  return pending || true
}

// Сервисная вкладка: подписка на обе точки готовности гостя. Функция ничего не
// делает для tg/mm/max — их вид не меняется. Первый запуск делает dom-ready;
// dom-ready и did-finish-load делят одно поколение, поэтому на документ
// приходится максимум один запуск.
function wireYdxHide(wv, serviceId) {
  if (ydxHideCssFor(serviceId) === '') return false
  const run = () => {
    const epoch = Number(wv.__chatHubNavigationEpoch) || 0
    const box = wv.__chatHubYdxHide || (wv.__chatHubYdxHide = { epoch, applied: false, pending: null, timer: 0 })
    if (box.epoch !== epoch) { box.epoch = epoch; box.applied = false; box.pending = null }
    if (box.applied || box.pending) return false
    const pending = applyYdxHideCss(wv, serviceId, 0)
    if (!pending) return false
    if (pending === true) { box.applied = true; return true }
    box.pending = pending
    Promise.resolve(pending).then(() => {
      if (box.epoch !== epoch) return
      box.applied = true
      box.pending = null
    }, () => {
      if (box.epoch !== epoch) return
      box.pending = null
    })
    return true
  }
  try {
    wv.addEventListener('did-start-loading', () => {
      // Своё поколение документа: по нему гасятся запоздавшие ответы прежней
      // загрузки и её цепочка повторов.
      wv.__chatHubNavigationEpoch = (Number(wv.__chatHubNavigationEpoch) || 0) + 1
      const box = wv.__chatHubYdxHide
      if (!box) return
      box.epoch = -1
      box.applied = false
      box.pending = null
      if (box.timer) { clearTimeout(box.timer); box.timer = 0 }
    })
  } catch (e) {}
  try { wv.addEventListener('dom-ready', run) } catch (e) {}
  try { wv.addEventListener('did-finish-load', run) } catch (e) {}
  // Гость ещё грузится: первый запуск делает dom-ready. Немедленный eval до
  // готовности документа был лишним дублем (и обычно падал).
  if (wv.__chatHubDomReady === true) run()
  return true
}

// CSS для пин-вьюхи: собственные правила сервиса плюс скрытие рельса Телемоста.
function columnCssForService(serviceId, ownCss) {
  const own = String(ownCss == null ? '' : ownCss).trim()
  return [own, ydxHideCssFor(serviceId)].filter(Boolean).join('\n')
}

// Хвост ОТКРЫТОЙ переписки MAX: последнее сообщение ленты, а не строка списка.
// В пин-вьюхе нет списка чатов (aside div.item), поэтому экстрактор строк там
// молчит; лента читается теми же классами, что и выгрузка истории:
// .messageWrapper[role], span.text[data-message-markup], .meta, .author .name и
// разделители дня .capsuleSeparator/.systemCapsule.
// Возвращает JSON-строку (транспорт всех гостевых скриптов renderer.js):
//   {ok:true, pathname, text, author|null, time:'HH:MM', date:<текст разделителя>|null, hasText}
// либо {ok:false, code:'NO_MESSAGES'}.
function __chatHubMaxChatTail() {
  const SEPARATORS = '.capsuleSeparator, .systemCapsule, span.capsule'
  const WRAPPERS = '.messageWrapper[role]'
  // Подпись разделителя дня. Служебные капсулы («Непрочитанные», «Чат готов»)
  // дату не меняют: иначе у следующих сообщений день теряется.
  const DATE_LABEL = /^(сегодня|вчера|позавчера|today|yesterday|\d{1,2}\s+[а-яё]+(?:\s+\d{4})?(?:\s*г\.?)?|\d{1,2}\.\d{1,2}(?:\.\d{2,4})?|\d{4}-\d{2}-\d{2})$/i
  let pathname = ''
  try { pathname = String((location && location.pathname) || '') } catch (e) {}
  // Невидимые символы MAX (маркеры направления, BOM) не должны мешать часу.
  const clean = value => String(value == null ? '' : value)
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const isSeparator = node => {
    try {
      return node.matches('.capsuleSeparator') || node.matches('.systemCapsule') || node.matches('span.capsule')
    } catch (e) { return false }
  }
  try {
    let root = null
    for (const selector of ['.history.history--withBottomMargin[data-scale]', '.history']) {
      try { root = document.querySelector(selector); if (root) break } catch (e) {}
    }
    if (!root) root = document.body || document.documentElement
    if (!root) return JSON.stringify({ ok: false, code: 'NO_MESSAGES' })
    let nodes = Array.from(root.querySelectorAll(SEPARATORS + ', ' + WRAPPERS))
    // Другие сборки MAX держат пузырь без обёртки — тогда читаем .message.
    if (!nodes.some(node => !isSeparator(node))) nodes = Array.from(root.querySelectorAll(SEPARATORS + ', .message'))
    let date = null
    let last = null
    for (const node of nodes) {
      if (isSeparator(node)) {
        const label = clean(node.textContent)
        if (label && DATE_LABEL.test(label)) date = label
        continue
      }
      // Текст — только разметка сообщения: .meta того же пузыря в превью не идёт.
      const textEl = node.querySelector('span.text[data-message-markup]') ||
        node.querySelector('[data-message-markup]') || node.querySelector('.bubbleContent .text')
      const text = textEl ? clean(textEl.textContent) : ''
      const authorEl = node.querySelector('.author .name') || node.querySelector('.author')
      const author = authorEl ? clean(authorEl.textContent).replace(/:$/, '') : ''
      let time = ''
      for (const meta of Array.from(node.querySelectorAll('span.meta, div.meta, span.time, .meta .text'))) {
        const clock = /(?:^|[^\d])(\d{1,2}):(\d{2})(?!\d)/.exec(clean(meta.textContent))
        if (!clock) continue
        const hours = Number(clock[1]), minutes = Number(clock[2])
        if (hours > 23 || minutes > 59) continue
        time = (hours < 10 ? '0' : '') + hours + ':' + clock[2]
        break
      }
      // Дата — последний разделитель выше по ленте; дальше её наследуют все.
      last = { text: text, author: author || null, time: time, date: date }
    }
    if (!last) return JSON.stringify({ ok: false, code: 'NO_MESSAGES' })
    return JSON.stringify({
      ok: true, pathname: pathname, text: last.text, author: last.author,
      time: last.time, date: last.date, hasText: last.text !== ''
    })
  } catch (e) {
    return JSON.stringify({ ok: false, code: 'NO_MESSAGES' })
  }
}

// --- MAX: выгрузка истории из той же вкладки, где пользователь залогинен ---
// Окно 9333 больше не нужно: строка списка кликается внутри webview MAX,
// отрисованное окно истории читается там же, в конце возвращается прежний чат.
// Все функции ниже либо исполняются в оболочке (оркестрация), либо сериализуются
// в webview через executeJavaScript (доступ к DOM MAX).

// Идентичность открытого чата — порт live_browser.py (_IDENTITY_SCRIPT):
// ровно одна кнопка профиля, метка начинается с «Открыть профиль », остаток —
// заголовок. Никаких id из pin.url: маршрут после открытия может быть числовым
// peer id или слагом, сравнение идёт только по заголовку.
function __chatHubMaxChatIdentity() {
  let pathname = ''
  let title = ''
  let code = null
  try { pathname = String((location && location.pathname) || '') } catch (e) {}
  try {
    const labels = document.querySelectorAll('button.main[aria-label]')
    if (!labels || labels.length !== 1) code = 'HEADER_MISMATCH'
    else {
      const raw = String(labels[0].getAttribute('aria-label') || '')
      const prefix = 'Открыть профиль '
      if (!raw.startsWith(prefix)) code = 'HEADER_MISMATCH'
      else title = raw.slice(prefix.length).trim()
      if (!code && !title) code = 'HEADER_MISMATCH'
    }
  } catch (e) { code = 'HEADER_MISMATCH' }
  return JSON.stringify({ pathname: pathname, title: title, code: code })
}

// Клик по строке списка MAX — порт live_browser.py (_OPEN_CHAT_SCRIPT):
// production-разметка — button.cell, заголовок — h3.title .name .text, точное
// совпадение после trim. 0 совпадений — CHAT_NOT_FOUND, больше одного —
// MULTIPLE_CHATS: неоднозначную строку не угадываем и не кликаем.
function __chatHubMaxClickRow(name, remoteName) {
  const wanted = String(name == null ? '' : name).trim()
  const remote = String(remoteName == null ? '' : remoteName).trim()
  const norm = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  const titleOf = row => {
    const cell = row.querySelector('h3.title .name .text') || row.querySelector('span.name')
    return cell ? norm(cell.textContent) : ''
  }
  const rows = Array.from(document.querySelectorAll('button.cell'))
  let matches = rows.filter(row => {
    const title = titleOf(row)
    return title && (title === wanted || (remote && title === remote))
  })
  if (!matches.length && wanted) {
    // Локальная подпись длиннее удалённого имени: «Саша Любимый сын» → «Саша».
    const first = wanted.split(/\s+/)[0]
    matches = rows.filter(row => {
      const title = titleOf(row)
      return title && (title === first || wanted.startsWith(title + ' '))
    })
  }
  if (!matches.length) return JSON.stringify({ ok: false, code: 'CHAT_NOT_FOUND' })
  if (matches.length > 1) return JSON.stringify({ ok: false, code: 'MULTIPLE_CHATS' })
  try {
    matches[0].click()
    return JSON.stringify({ ok: true })
  } catch (e) {
    return JSON.stringify({ ok: false, code: 'CHAT_NOT_FOUND' })
  }
}

// Чтение отрисованного окна истории. Ровно один контентный корень (второй матч
// `.history` — обёртка DnD). Обход идёт в порядке документа: разделители дня
// (`div.capsuleSeparator`, дубль `span.systemCapsule`, старый `span.capsule`)
// задают дату всем последующим сообщениям `.messageWrapper[role]`. Пузырь без
// `span.text[data-message-markup]` — вложение, стикер или медиа: он сохраняется
// с безопасной текстовой меткой типа (см. attachmentKindOf), а не отбрасывается.
// withDiag === false — не строить второй DOM-замер: он нужен отчёту один раз, а
// при обходе ленты полный проход по документу на каждом шаге был бы лишней
// работой в живом окне.
function __chatHubMaxReadWindow(withDiag) {
  const MONTHS = {
    'января': 1, 'февраля': 2, 'марта': 3, 'апреля': 4, 'мая': 5, 'июня': 6,
    'июля': 7, 'августа': 8, 'сентября': 9, 'октября': 10, 'ноября': 11, 'декабря': 12
  }
  const isoDate = (year, month, day) => {
    const y = Number(year), m = Number(month), d = Number(day)
    if (!(y >= 1970 && y <= 2200) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null
    const probe = new Date(Date.UTC(y, m - 1, d))
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null
    return String(y) + '-' + (m < 10 ? '0' : '') + m + '-' + (d < 10 ? '0' : '') + d
  }
  // Разделитель дня бывает «19 ноября 2026», «19 ноября», «18.11», «18.11.2026»,
  // «Сегодня»/«Вчера»/«Позавчера», ISO и служебным («Чат готов», «Непрочитанные»);
  // служебный дату не меняет. Относительные подписи считаются от локальной даты
  // запуска чтения, а не от UTC.
  const now = new Date()
  const today = { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() }
  const shiftDay = offset => {
    const probe = new Date(Date.UTC(today.year, today.month - 1, today.day + offset))
    return isoDate(probe.getUTCFullYear(), probe.getUTCMonth() + 1, probe.getUTCDate())
  }
  const parseCapsule = text => {
    const raw = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
    // «Сегодня»/«Вчера»/«Позавчера» — подписи MAX для свежих дней.
    const relative = { 'сегодня': 0, 'вчера': -1, 'позавчера': -2 }[raw.toLowerCase()]
    if (relative !== undefined) return shiftDay(relative)
    const words = /^(\d{1,2})\s+([а-яё]+)\s+(\d{4})(?:\s*г\.?)?$/i.exec(raw)
    if (words) {
      const month = MONTHS[words[2].toLowerCase()]
      return month ? isoDate(words[3], month, words[1]) : null
    }
    // «19 ноября» без года — та же дата текущего года.
    const short = /^(\d{1,2})\s+([а-яё]+)(?:\s*г\.?)?$/i.exec(raw)
    if (short) {
      const month = MONTHS[short[2].toLowerCase()]
      return month ? isoDate(today.year, month, short[1]) : null
    }
    // «18.11» и «18.11.2026» — числовая дата разделителя; без года — текущий год.
    const numeric = /^(\d{1,2})\.(\d{2})(?:\.(\d{4}))?$/.exec(raw)
    if (numeric) return isoDate(numeric[3] || today.year, numeric[2], numeric[1])
    const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(raw)
    return iso ? isoDate(iso[1], iso[2], iso[3]) : null
  }
  // Мета сообщения: у сегодняшних MAX рисует только «18:28» или «ред. 20:21»,
  // у старых — дату «31 мая», «31 мая 2025», «31.05», «31.05.2025».
  // Время важнее: сообщение с часом считается сегодняшним (dayOnly=false),
  // дата без часа — днём без времени (dayOnly=true), полдень не выдумываем.
  const parseMeta = text => {
    const raw = String(text == null ? '' : text)
      // Невидимые символы MAX (маркеры направления, BOM) не должны мешать часу.
      .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
      .replace(/\s+/g, ' ').trim()
    if (!raw) return null
    let time = ''
    const clock = /(?:^|[^\d])(\d{1,2}):(\d{2})(?!\d)/.exec(raw)
    if (clock) {
      const hours = Number(clock[1]), minutes = Number(clock[2])
      if (hours <= 23 && minutes <= 59) time = (hours < 10 ? '0' : '') + hours + ':' + clock[2]
    }
    let date = null
    const words = /(?:^|[^\d])(\d{1,2})\s+([а-яё]+)(?:\s+(\d{4}))?(?![\d])/i.exec(raw)
    if (words) {
      const month = MONTHS[words[2].toLowerCase()]
      if (month) date = isoDate(words[3] || today.year, month, words[1])
    }
    if (!date) {
      const numeric = /(?:^|[^\d])(\d{1,2})\.(\d{2})(?:\.(\d{4}))?(?![\d])/.exec(raw)
      if (numeric) date = isoDate(numeric[3] || today.year, numeric[2], numeric[1])
    }
    if (!time && !date) return null
    return { time: time, date: date }
  }
  // --- Вложения: тип из разметки пузыря, текст — фиксированная метка --------
  // MAX рисует вложение, стикер и медиа без span.text[data-message-markup]:
  // пузырь есть, текста нет. Такой пузырь раньше отбрасывался целиком, поэтому
  // в файл попадала только часть переписки (живой QA: 4 из 6 сообщений за
  // сутки). Тип берётся из разметки, а в текст идёт безопасная метка вида
  // «[вложение: фото]»: alt/title, имена файлов и подписи сервиса — чужой текст,
  // он в выгрузку не попадает.
  const ATTACHMENT_MARKS = {
    'стикер': '[вложение: стикер]',
    'фото': '[вложение: фото]',
    'видео': '[вложение: видео]',
    'аудио': '[вложение: аудио]',
    'файл': '[вложение: файл]',
    'вложение': '[вложение]'
  }
  const attachmentMarker = kind => ATTACHMENT_MARKS[kind] || ATTACHMENT_MARKS['вложение']
  const classTextOf = element => {
    if (!element) return ''
    const raw = typeof element.className === 'string' && element.className
      ? element.className
      : (typeof element.getAttribute === 'function' ? element.getAttribute('class') : '')
    return String(raw == null ? '' : raw).toLowerCase()
  }
  // Служебные поддеревья пузыря (автор с аватаркой, мета со значками доставки)
  // тоже несут img, но вложением сообщения не являются.
  const inServiceSubtree = (element, root) => {
    let parent = element ? (element.parentElement || element.parent) : null
    while (parent && parent !== root) {
      if (/(?:^|\s)(?:author|avatar|meta|time|reaction|reactions)(?:\s|$)/.test(classTextOf(parent))) return true
      parent = parent.parentElement || parent.parent
    }
    return false
  }
  // Пустой тип — не вложение: такой пузырь (например, удалённое сообщение)
  // по-прежнему не выдумываем.
  const attachmentKindOf = node => {
    // .message шире .bubbleContent: вложения бывают его соседом внутри пузыря,
    // а автор с аватаркой лежит выше, в .messageWrapper, и сюда не попадает.
    const scope = node.querySelector('.message') || node.querySelector('.bubbleContent') ||
      node.querySelector('.bubble') || node
    const found = new Set()
    let elements = []
    try { elements = Array.from(scope.querySelectorAll('*')) } catch (e) { elements = [] }
    for (const element of elements) {
      if (inServiceSubtree(element, scope)) continue
      const tag = String(element.tagName || element.tag || '').toLowerCase()
      const cls = classTextOf(element)
      // Порядок проверок внутри элемента важен: стикер и превью видео — тоже
      // img, а файл бывает ссылкой.
      if (/sticker|animoji|emoji/.test(cls)) found.add('стикер')
      else if (tag === 'video' || /video/.test(cls)) found.add('видео')
      else if (tag === 'audio' || /audio|voice/.test(cls)) found.add('аудио')
      else if (/attach-file|(?:^|[\s-])file(?:[\s-]|$)|document/.test(cls)) found.add('файл')
      else if (tag === 'img' || /photo|image|picture|media|preview|thumbnail/.test(cls)) found.add('фото')
      else if (/attach/.test(cls)) found.add('вложение')
    }
    // Конкретный тип важнее общего контейнера .attachments: приоритет
    // фиксирован, поэтому разметка не зависит от порядка обхода.
    for (const kind of ['стикер', 'видео', 'аудио', 'файл', 'фото', 'вложение']) {
      if (found.has(kind)) return kind
    }
    return ''
  }
  // Локальная сегодняшняя дата: час в мете бывает только у сегодняшних сообщений.
  const todayIso = isoDate(today.year, today.month, today.day)
  try {
    const roots = Array.from(document.querySelectorAll('.history.history--withBottomMargin[data-scale]'))
    // Диагностика DOM (только чтение): что реально лежит в корне истории.
    // Нужна, чтобы отличить «капсул нет» от «капсула есть, но текст другой»,
    // не гадая и не повторяя живой прогон. Счётчики и примеры ограничены,
    // чтобы отчёт не раздувался.
    const classNames = node => {
      if (!node) return ''
      const raw = typeof node.className === 'string' && node.className ? node.className : node.getAttribute('class')
      return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim()
    }
    const samples = (nodes, limit) => nodes.slice(0, limit)
      .map(node => String(node.textContent == null ? '' : node.textContent).replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    const collect = selector => roots.reduce((found, root) => found.concat(Array.from(root.querySelectorAll(selector))), [])
    const capsules = collect('span.capsule')
    // Разделители дня новой версии MAX: по ним видно, откуда берётся дата.
    const separators = collect('.capsuleSeparator, .systemCapsule')
    const metas = collect('.meta')
    const diag = {
      roots: roots.length,
      capsuleCount: capsules.length,
      capsuleSamples: samples(capsules, 5),
      separatorCount: separators.length,
      separatorSamples: samples(separators, 5),
      wrapperCount: collect('.messageWrapper[role]').length,
      metaCount: metas.length,
      metaSamples: samples(metas, 3),
      // Полный className каждого .history страницы: видно, какие варианты корня
      // рисует эта версия MAX и нет ли отдельного контейнера под даты.
      historyClasses: Array.from(document.querySelectorAll('.history')).map(classNames)
    }
    // Второй замер: где в этой версии MAX лежит дата. Диагностика не должна
    // ломать чтение — при любой ошибке остаются поля первого замера и пустые
    // вторые, а не MALFORMED_DOM.
    if (withDiag !== false) {
      try {
        const dateAttrs = ['data-date', 'datetime', 'data-day', 'data-timestamp']
        // Текст-дата: относительные подписи, «19 ноября [2026]», «19.11.2026».
        const dateText = /^(сегодня|вчера|позавчера|\d{1,2}\s+[а-яё]+(\s+\d{4})?|\d{2}\.\d{2}\.\d{4})$/i
        const hasDateAttr = node => dateAttrs.some(name => {
          if (typeof node.hasAttribute === 'function') return node.hasAttribute(name)
          return typeof node.getAttribute === 'function' && node.getAttribute(name) != null
        })
        const nodeInfo = (node, limit) => ({
          tag: String(node.tagName || node.tag || '').toLowerCase(),
          cls: classNames(node),
          text: String(node.textContent == null ? '' : node.textContent).replace(/\s+/g, ' ').trim().slice(0, limit)
        })
        // Капсулы по всему документу, а не только внутри выбранного корня.
        const docCapsules = Array.from(document.querySelectorAll('.capsule'))
        // Узлы с датой-текстом или date-атрибутом — первые 8 в порядке документа.
        const dateLikeNodes = []
        for (const node of Array.from(document.querySelectorAll('*'))) {
          if (dateLikeNodes.length >= 8) break
          const text = String(node.textContent == null ? '' : node.textContent).replace(/\s+/g, ' ').trim()
          const textHit = text.length > 0 && text.length <= 40 && dateText.test(text)
          if (!textHit && !hasDateAttr(node)) continue
          dateLikeNodes.push(nodeInfo(node, 40))
        }
        diag.docCapsules = { total: docCapsules.length, texts: samples(docCapsules, 5) }
        diag.dateLikeNodes = dateLikeNodes
        // Прямые дети корня: капсула даты, обёртка сообщения или что-то ещё.
        diag.firstChildren = roots.length
          ? Array.from(roots[0].children || []).slice(0, 25).map(child => nodeInfo(child, 30))
          : []
        // Мета, где есть что-то кроме HH:MM: дата у старых сообщений была бы видна.
        diag.metaWithDate = metas
          .map(node => String(node.textContent == null ? '' : node.textContent).replace(/\s+/g, ' ').trim())
          .filter(text => text && text.replace(/\d{1,2}:\d{2}/g, '').replace(/[\s,;·•—–-]+/g, '') !== '')
          .slice(0, 5)
      } catch (e) {
        diag.docCapsules = diag.docCapsules || { total: 0, texts: [] }
        diag.dateLikeNodes = diag.dateLikeNodes || []
        diag.firstChildren = diag.firstChildren || []
        diag.metaWithDate = diag.metaWithDate || []
      }
    }
    if (roots.length !== 1) return JSON.stringify({ ok: false, code: 'MALFORMED_DOM', diag: diag })
    // Порядок документа: разделитель дня, затем сообщения до следующего раздела.
    // Тег в селекторе не фиксирован: класс разделителя может переехать с div на
    // span, а span.capsule остаётся для других версий MAX.
    const nodes = Array.from(roots[0].querySelectorAll('.capsuleSeparator, .systemCapsule, span.capsule, .messageWrapper[role]'))
    const messages = []
    let date = null
    for (const node of nodes) {
      if (node.matches('.capsuleSeparator') || node.matches('.systemCapsule') || node.matches('span.capsule')) {
        const parsed = parseCapsule(node.textContent)
        if (parsed) date = parsed
        continue
      }
      const texts = node.querySelectorAll('span.text[data-message-markup]')
      const authors = node.querySelectorAll('.author .name')
      // Два текста или два автора в одном пузыре — битая разметка, не угадываем.
      if (texts.length > 1 || authors.length > 1) return JSON.stringify({ ok: false, code: 'MALFORMED_DOM', diag: diag })
      const text = texts.length ? String(texts[0].textContent || '').trim() : ''
      // Пузырь без текстовой разметки — вложение/стикер/медиа. Тип читается из
      // разметки, в текст идёт фиксированная метка: сообщение остаётся в ленте,
      // в порядке и в бюджете лимита/глубины. Нераспознанный пузырь без текста
      // (например, удалённое сообщение) по-прежнему пропускается.
      const attachment = text ? '' : attachmentKindOf(node)
      if (!text && !attachment) continue
      // Мета ищется внутри пузыря: span.meta, div.meta и span.time. Части
      // .meta .text тоже читаем — старые версии MAX держат время в них.
      let time = ''
      let metaDate = null
      for (const meta of Array.from(node.querySelectorAll('span.meta, div.meta, span.time, .meta .text'))) {
        const parsed = parseMeta(meta.textContent)
        if (!parsed) continue
        if (!time && parsed.time) time = parsed.time
        if (!metaDate && parsed.date) metaDate = parsed.date
        if (time && metaDate) break
      }
      // Дата — из последнего разделителя выше по ленте; без разделителя
      // сообщение с часом сегодняшнее (MAX рисует время только у текущего дня).
      // Дата в мете старого сообщения точнее «сегодня» и остаётся запасной.
      // Время есть — день известен точно; дата без времени день знает, а час
      // нет: dayOnly, полночь, не полдень. Ни даты, ни времени — undated.
      const stampDate = date || metaDate || (time ? todayIso : null)
      const dayOnly = !time && stampDate !== null
      // У исходящих MAX не рисует имя: подписываем «Я» только по классу
      // .message--isOut. Входящее без автора остаётся «—», имя не выдумываем.
      const authorName = authors.length ? String(authors[0].textContent || '').trim() : ''
      messages.push({
        text: text || attachmentMarker(attachment),
        author: authorName || (node.querySelector('.message--isOut') !== null ? 'Я' : '—'),
        date: stampDate,
        time: time,
        dayOnly: dayOnly
      })
    }
    if (!messages.length) return JSON.stringify({ ok: false, code: 'HISTORY_EMPTY', diag: diag })
    return JSON.stringify({ ok: true, messages: messages, diag: diag })
  } catch (e) {
    return JSON.stringify({ ok: false, code: 'MALFORMED_DOM' })
  }
}

// --- MAX: лента среди прокручиваемых контейнеров ---------------------------
// Живой CDP-замер: в документе MAX два '.scrollable.scrollListScrollable' —
// индекс 0 список чатов (внутри нет .messageWrapper), индекс 1 лента (есть).
// В узкой правой панели pin-view MAX держит в DOM только окно вокруг scrollTop
// (у НЭСК 6 сообщений из 30), поэтому лента читается прокруткой сверху вниз:
// метрики читаются, позиция двигается отдельной функцией.

// Метрики ленты: сколько прокручиваемых контейнеров, сколько из них с
// сообщениями, запас прокрутки и число обёрток. Прокручиваемых контейнеров нет
// вовсе — разметка без виртуализации (NO_SCROLLERS): покрытие остаётся 'window'.
// Контейнеры есть, а сообщений ни в одном нет — лента не отрисована.
function __chatHubMaxFeedMetrics() {
  let scrollers = []
  try {
    scrollers = Array.from(document.querySelectorAll('.scrollable.scrollListScrollable'))
    for (const node of Array.from(document.querySelectorAll('.scrollable.windowChatScrollListScrollable'))) {
      if (!scrollers.includes(node)) scrollers.push(node)
    }
  } catch (e) { scrollers = [] }
  const hasMessages = node => {
    try { return !!(node && typeof node.querySelector === 'function' && node.querySelector('.messageWrapper')) } catch (e) { return false }
  }
  const feeds = scrollers.filter(hasMessages)
  if (!scrollers.length) return JSON.stringify({ ok: false, code: 'NO_SCROLLERS', scrollers: 0, feeds: 0 })
  if (!feeds.length) return JSON.stringify({ ok: false, code: 'HISTORY_ROOT_MISSING', scrollers: scrollers.length, feeds: 0 })
  // Несколько контейнеров с сообщениями — берём первый по документу: лента одна,
  // а скрытый дубль не должен ломать сбор. index — позиция среди всех
  // '.scrollListScrollable' (в живой разметке 0 — список чатов, 1 — лента).
  const node = feeds[0]
  const index = scrollers.indexOf(node)
  // Число обёрток в текущем окне: по нему видно, сколько MAX отрисовал вокруг
  // scrollTop. Само чтение позицию не меняет.
  let wrapperCount = 0
  try { wrapperCount = node.querySelectorAll('.messageWrapper').length } catch (e) { wrapperCount = 0 }
  // Высота одного пузыря — диагностика отрисовки: у виртуализованной ленты
  // суммарная высота обёрток заметно меньше scrollHeight. Решение об обходе
  // принимает проба окна у низа, а не эта оценка: она зависит от вёрстки.
  let rowHeight = 0
  try {
    const first = node.querySelector('.messageWrapper')
    if (first && typeof first.getBoundingClientRect === 'function') {
      const rect = first.getBoundingClientRect()
      rowHeight = Number(rect && rect.height) || 0
    }
  } catch (e) { rowHeight = 0 }
  const scrollHeight = Number(node.scrollHeight) || 0
  const clientHeight = Number(node.clientHeight) || 0
  return JSON.stringify({
    ok: true,
    scrollers: scrollers.length,
    feeds: feeds.length,
    index: index,
    scrollTop: Number(node.scrollTop) || 0,
    scrollHeight: scrollHeight,
    clientHeight: clientHeight,
    // Запас прокрутки: ноль и меньше — лента целиком в DOM, догружать нечего.
    reserve: Math.max(0, scrollHeight - clientHeight),
    wrapperCount: wrapperCount,
    rowHeight: rowHeight,
    renderedHeight: rowHeight > 0 ? rowHeight * wrapperCount : 0
  })
}

// Снимок стабильного состояния ленты: позиция, высота содержимого и число
// отрисованных обёрток. Виртуализованная лента MAX перерисовывается
// асинхронно, поэтому любое чтение опирается на две одинаковые пробы подряд,
// а не на фиксированную паузу.
function __chatHubMaxFeedState(metrics) {
  if (!metrics || metrics.ok !== true) return null
  return {
    scrollTop: Number(metrics.scrollTop) || 0,
    scrollHeight: Number(metrics.scrollHeight) || 0,
    clientHeight: Number(metrics.clientHeight) || 0,
    wrapperCount: Number(metrics.wrapperCount) || 0,
    rowHeight: Number(metrics.rowHeight) || 0,
    renderedHeight: Number(metrics.renderedHeight) || 0
  }
}

// Ключ отрисованного окна. Прокрутка, после которой окно не изменилось, — не
// прогресс: чтение вернуло прошлый экран, и повторная запись тех же сообщений
// создала бы видимость полного обхода при реально потерянном хвосте.
function __chatHubMaxWindowKey(frame) {
  if (!frame || frame.ok !== true || !Array.isArray(frame.messages)) return ''
  const parts = []
  for (const item of frame.messages) {
    if (!item || typeof item !== 'object') continue
    parts.push([item.date, item.time, item.dayOnly, item.author, item.text].join('\u0001'))
  }
  return parts.join('\u0002')
}

// Живая вьюха: независимый свидетель хвоста. Копия-источник читает ленту
// прокруткой, а видимое окно пользователя уже стоит на свежих сообщениях.
// Читаем его без кликов и без прокрутки; чужая вкладка или другой чат в неё
// не попадают — identity проверяется отдельно.
async function __chatHubMaxPickLiveView(views, exclude, deadline) {
  const list = Array.isArray(views) ? views : []
  const seen = new Set()
  for (const view of list) {
    if (!view || view === exclude || seen.has(view) || view.isConnected === false) continue
    seen.add(view)
    if (typeof view.executeJavaScript !== 'function') continue
    const probe = await __chatHubMaxProbe(view, deadline, 'view_probe')
    if (probe && probe.code === 'MAX_CHAT_TIMEOUT') continue
    if (probe && probe.historyRoots > 0 && /^https?:\/\/web\.max\.ru(\/|$|\?|#)/i.test(String(probe.href || ''))) return view
  }
  return null
}

// Запись позиции ленты. Берём ту же ленту, что и метрики: первый по документу
// '.scrollListScrollable' с .messageWrapper (список чатов сообщений не держит).
// Значение зажимается в [0, scrollHeight - clientHeight], как это сделал бы
// браузер; возвращаются метрики после записи — по ним видно, дошли ли до низа.
function __chatHubMaxScrollFeedTo(top) {
  let scrollers = []
  try {
    scrollers = Array.from(document.querySelectorAll('.scrollable.scrollListScrollable'))
    for (const node of Array.from(document.querySelectorAll('.scrollable.windowChatScrollListScrollable'))) {
      if (!scrollers.includes(node)) scrollers.push(node)
    }
  } catch (e) { scrollers = [] }
  const node = scrollers.find(item => {
    try { return !!(item && typeof item.querySelector === 'function' && item.querySelector('.messageWrapper')) } catch (e) { return false }
  })
  if (!node) return JSON.stringify({ ok: false, code: 'HISTORY_ROOT_MISSING' })
  const scrollHeight = Number(node.scrollHeight) || 0
  const clientHeight = Number(node.clientHeight) || 0
  const max = Math.max(0, scrollHeight - clientHeight)
  const value = Math.min(Math.max(0, Number(top) || 0), max)
  try { node.scrollTop = value } catch (e) {
    return JSON.stringify({ ok: false, code: 'SCROLL_FAILED' })
  }
  let wrapperCount = 0
  try { wrapperCount = node.querySelectorAll('.messageWrapper').length } catch (e) { wrapperCount = 0 }
  return JSON.stringify({
    ok: true,
    scrollTop: Number(node.scrollTop) || value,
    scrollHeight: scrollHeight,
    clientHeight: clientHeight,
    reserve: max,
    wrapperCount: wrapperCount
  })
}

// Переход к новейшему краю ленты. MAX открывает чат на позиции последнего
// прочитанного сообщения: свежая страница при этом не загружена, а в DOM лежит
// только старая страница вокруг якоря. Программный scrollTop к низу её не
// догружает — MAX ждёт явного перехода «В конец» (кнопка появляется, когда
// ниже есть новые сообщения). Без клика сборщик принимает старую страницу за
// всю историю и теряет свежий хвост, хотя верх/низ загруженного набора совпали.
// Кликаем только точную команду «В конец»; «Новые N» ведёт к первому
// непрочитанному, а не к новейшему краю, и для выгрузки не подходит.
function __chatHubMaxJumpToNewest() {
  const normalize = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase()
  const labels = ['в конец', 'to bottom', 'to end']
  let buttons = []
  try { buttons = Array.from(document.querySelectorAll('button, [role="button"]')) } catch (e) { buttons = [] }
  const textOf = node => {
    try { return String(node.textContent == null ? '' : node.textContent).replace(/\s+/g, ' ').trim() } catch (e) { return '' }
  }
  const hasUnread = buttons.some(node => /^новые\s+\d+/i.test(textOf(node)))
  const button = buttons.find(node => {
    try {
      const aria = normalize(typeof node.getAttribute === 'function' ? node.getAttribute('aria-label') : '')
      const title = normalize(typeof node.getAttribute === 'function' ? node.getAttribute('title') : '')
      return labels.includes(aria) || labels.includes(title)
    } catch (e) { return false }
  })
  if (!button) return JSON.stringify({ ok: true, clicked: false, hasUnread: hasUnread })
  try {
    if (typeof button.click !== 'function') return JSON.stringify({ ok: false, code: 'JUMP_UNAVAILABLE', hasUnread: hasUnread })
    button.click()
    return JSON.stringify({ ok: true, clicked: true, hasUnread: hasUnread })
  } catch (e) { return JSON.stringify({ ok: false, code: 'JUMP_FAILED', hasUnread: hasUnread }) }
}

// Прокрутка к верхнему краю с событием scroll: MAX догружает старые страницы
// только на реальное движение вверх. Программный scrollTop без события
// виртуализатор откатывает к якорю, поэтому событие обязательно. Два шага
// нужны, чтобы гарантированно выйти из нижней страницы-якоря.
function __chatHubMaxNudgeFeed() {
  let scrollers = []
  try {
    scrollers = Array.from(document.querySelectorAll('.scrollable.scrollListScrollable'))
    for (const node of Array.from(document.querySelectorAll('.scrollable.windowChatScrollListScrollable'))) {
      if (!scrollers.includes(node)) scrollers.push(node)
    }
  } catch (e) { scrollers = [] }
  const node = scrollers.find(item => {
    try { return !!(item && typeof item.querySelector === 'function' && item.querySelector('.messageWrapper')) } catch (e) { return false }
  })
  if (!node) return JSON.stringify({ ok: false, code: 'HISTORY_ROOT_MISSING' })
  try {
    const fire = () => {
      try { node.scrollTop = 0 } catch (e) {}
      try {
        if (typeof Event === 'function') node.dispatchEvent(new Event('scroll', { bubbles: true }))
      } catch (e) {}
    }
    fire()
    fire()
    return JSON.stringify({ ok: true })
  } catch (e) { return JSON.stringify({ ok: false, code: 'NUDGE_FAILED' }) }
}

// id чата MAX из pin.url (/\.?-?\d+/): в web.max.ru чат адресуется числом.
function __chatHubMaxChatId(url) {
  let pathname = ''
  try { pathname = new URL(String(url == null ? '' : url)).pathname } catch (e) { pathname = String(url == null ? '' : url) }
  const match = /\.?(-?\d+)/.exec(pathname)
  return match ? match[1] : ''
}

// Время сообщения: дата + время, Новосибирск = UTC+7.
// dayOnly — известен только день: полночь и явный флаг, полдень не выдумываем.
function __chatHubMaxStamp(date, time, dayOnly) {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date == null ? '' : date).trim())
  if (!day) return null
  const stamp = day[1] + '-' + day[2] + '-' + day[3]
  if (dayOnly === true) return stamp + 'T00:00:00+07:00'
  const clock = /^(\d{1,2}):(\d{2})$/.exec(String(time == null ? '' : time).trim())
  if (!clock) return null
  const hours = Number(clock[1]), minutes = Number(clock[2])
  if (hours > 23 || minutes > 59) return null
  return stamp + 'T' + (hours < 10 ? '0' : '') + hours + ':' + clock[2] + ':00+07:00'
}

// Эпоха из data-timestamp: секунды или миллисекунды, Новосибирск = UTC+7.
// Это точнее разделителя даты: у сообщений в окне виртуализации дата может
// быть выше видимой части, а атрибут времени есть у самого пузыря.
function __chatHubTgEpochStamp(value) {
  const raw = Number(value)
  if (!Number.isFinite(raw) || raw <= 0) return null
  const ms = raw >= 1e12 ? raw : raw * 1000
  const date = new Date(ms + 7 * 60 * 60 * 1000)
  if (!Number.isFinite(date.getTime())) return null
  return date.toISOString().slice(0, 19) + '+07:00'
}

// Дата из разделителя webk («12 ноября», «12 ноября 2026 г.», «12.11.2026»,
// «Сегодня», «Вчера», «Позавчера») → ISO Новосибирска. Раньше этот текст
// передавался в MAX-парсер, который ждёт YYYY-MM-DD, и все TG-сообщения
// оставались без даты. Год без явного значения — текущий; дата из будущего
// больше чем на сутки относится к прошлому году (окно около Нового года).
function __chatHubTgStamp(dateText, timeText, nowMs) {
  const text = String(dateText == null ? '' : dateText).replace(/\s+/g, ' ').trim()
  const time = String(timeText == null ? '' : timeText).replace(/\s+/g, ' ').trim()
  const nowValue = Number(nowMs) || Date.now()
  const shift = new Date(nowValue + 7 * 60 * 60 * 1000)
  let year = shift.getUTCFullYear()
  let month = shift.getUTCMonth() + 1
  let day = shift.getUTCDate()
  const pad = value => (value < 10 ? '0' : '') + value
  const move = delta => {
    const moved = new Date(Date.UTC(year, month - 1, day + delta))
    year = moved.getUTCFullYear()
    month = moved.getUTCMonth() + 1
    day = moved.getUTCDate()
  }
  if (!text) return null
  if (/^сегодня$/i.test(text)) {
    // текущая дата Новосибирска уже в year/month/day
  } else if (/^вчера$/i.test(text)) {
    move(-1)
  } else if (/^позавчера$/i.test(text)) {
    move(-2)
  } else {
    const dotted = /^(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?$/.exec(text)
    if (dotted) {
      day = Number(dotted[1])
      month = Number(dotted[2])
      if (dotted[3]) year = Number(dotted[3].length === 2 ? '20' + dotted[3] : dotted[3])
    } else {
      const named = /^(\d{1,2})\s+([А-Яа-яЁёA-Za-z]+)(?:\s+(\d{4}))?/.exec(text)
      const months = {
        янв: 1, фев: 2, мар: 3, апр: 4, май: 5, мая: 5, июн: 6, июл: 7,
        авг: 8, сен: 9, окт: 10, ноя: 11, дек: 12,
        jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7,
        aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
      }
      if (!named) return null
      day = Number(named[1])
      month = months[named[2].toLowerCase().slice(0, 3)] || 0
      if (!month) return null
      if (named[3]) year = Number(named[3])
      else {
        // Без года: дата из будущего дальше суток — это прошлый год.
        const guess = Date.UTC(year, month - 1, day)
        if (guess > nowValue + 24 * 60 * 60 * 1000) year -= 1
      }
    }
  }
  if (!(year && month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null
  const base = year + '-' + pad(month) + '-' + pad(day)
  const clock = /^(\d{1,2}):(\d{2})$/.exec(time)
  if (!clock) return { timestamp: base + 'T00:00:00+07:00', dayOnly: true }
  const hours = Number(clock[1])
  if (hours > 23) return { timestamp: base + 'T00:00:00+07:00', dayOnly: true }
  return { timestamp: base + 'T' + pad(hours) + ':' + clock[2] + ':00+07:00', dayOnly: false }
}

// Ссылки из текста: только http(s), без хвостовой пунктуации; парные скобки
// внутри URL (Foo_(bar)) сохраняются.
function __chatHubMaxLinks(text) {
  const links = []
  const strip = value => {
    let link = value.replace(/[.,;:!?»"']+$/, '')
    while (link.endsWith(')') && (link.match(/\(/g) || []).length < (link.match(/\)/g) || []).length) link = link.slice(0, -1)
    while (link.endsWith(']') && (link.match(/\[/g) || []).length < (link.match(/\]/g) || []).length) link = link.slice(0, -1)
    return link
  }
  const found = String(text == null ? '' : text).match(/https?:\/\/[^\s<>"'`]+/gi) || []
  for (const match of found) {
    const link = strip(match)
    if (link && !links.includes(link)) links.push(link)
  }
  return links
}

function __chatHubMaxSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// Ничего из guest eval не должно удерживать следующий pin. Таймаут возвращается
// как данные, а не бросается исключением: так push() публикует ровно один исход.
function __chatHubMaxTimeout(phase) {
  return { ok: false, code: 'MAX_CHAT_TIMEOUT', detail: { phase: String(phase || 'guest') } }
}

function __chatHubMaxWithin(promise, deadline, phase) {
  const limit = Number(deadline) - Date.now()
  if (!Number.isFinite(deadline)) return Promise.resolve(promise)
  if (limit <= 0) return Promise.resolve(__chatHubMaxTimeout(phase))
  return new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(__chatHubMaxTimeout(phase)), limit)
    Promise.resolve(promise).then(finish, () => finish(null))
  })
}

function __chatHubMaxDelay(ms, deadline, phase) {
  if (Number.isFinite(deadline) && Date.now() >= Number(deadline)) return Promise.resolve(__chatHubMaxTimeout(phase))
  return Number.isFinite(deadline)
    ? __chatHubMaxWithin(__chatHubMaxSleep(ms), deadline, phase)
    : __chatHubMaxSleep(ms)
}

// Ожидание переключения — порт live_browser.py (_wait_identity): до 25 попыток
// по 200 мс, на каждой читается identity и сравнивается заголовок. Совпало —
// успех; не совпало за весь бюджет — SWITCH_TIMEOUT с фактическим заголовком,
// чтобы отчёт чата объяснял, что было открыто на самом деле.
async function __chatHubMaxWaitSwitch(wv, expectedTitle, deadline) {
  // Optional fourth argument preserves legacy callers without a generation.
  const current = typeof arguments[3] === 'function' ? arguments[3] : () => true
  const attempts = 25
  const intervalMs = 200
  const wanted = String(expectedTitle == null ? '' : expectedTitle).trim()
  let actual = ''
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!current()) return __chatHubMaxTimeout('fenced')
    const pause = await __chatHubMaxDelay(intervalMs, deadline, 'switch')
    if (!current()) return __chatHubMaxTimeout('fenced')
    if (pause && pause.code === 'MAX_CHAT_TIMEOUT') return pause
    let identity = null
    try {
      if (!current()) return __chatHubMaxTimeout('fenced')
      const pending = wv.executeJavaScript('(' + __chatHubMaxChatIdentity.toString() + ')()')
      const raw = await __chatHubMaxJson(pending, deadline, 'switch')
      if (!current()) return __chatHubMaxTimeout('fenced')
      if (raw && raw.code === 'MAX_CHAT_TIMEOUT') return raw
      identity = raw
    } catch (e) { continue }
    if (!identity || typeof identity !== 'object') continue
    actual = typeof identity.title === 'string' ? identity.title.trim() : ''
    if (wanted && actual === wanted) {
      return {
        ok: true,
        pathname: typeof identity.pathname === 'string' ? identity.pathname : '',
        title: actual
      }
    }
    // Локальная подпись длиннее удалённого: «Саша Любимый сын» → «Саша».
    // Принимаем её как открытый чат, только если она — префикс по границе слова.
    if (wanted && actual && wanted.startsWith(actual + ' ')) {
      return {
        ok: true,
        pathname: typeof identity.pathname === 'string' ? identity.pathname : '',
        title: actual
      }
    }
  }
  return { ok: false, code: 'SWITCH_TIMEOUT', expected: wanted, actual: actual }
}

// --- MAX: префлайт перед обходом чатов -------------------------------------
// Живой дефект: коллектор жёстко читал state.svcViews.max, хотя человек смотрит
// избранный чат в pin-view, а пустая/разлогиненная страница давала «корней 0» и
// маскировалась кодами MALFORMED_DOM/CHAT_NOT_FOUND. Ниже — выбор рабочего окна,
// префлайт сессии, гарантия загрузки страницы и однократный перезагруз ленты.

// Ответ webview: JSON-строка или уже значение; мусор — null (не исключение).
async function __chatHubMaxJson(promise, deadline, phase) {
  try {
    const value = Number.isFinite(deadline)
      ? await __chatHubMaxWithin(promise, deadline, phase || 'guest')
      : await promise
    if (value && value.code === 'MAX_CHAT_TIMEOUT') return value
    return typeof value === 'string' ? JSON.parse(value) : value
  } catch (e) { return null }
}

// Constructing executeJavaScript is itself outside the Promise timeout: a native
// guest can throw synchronously before returning its promise. Keep that boundary
// inside one guarded helper for every preflight and restore call.
async function __chatHubMaxEval(view, fn, deadline, phase, ...args) {
  if (!view || typeof view.executeJavaScript !== 'function') return null
  if (Number.isFinite(deadline) && Date.now() >= deadline) return __chatHubMaxTimeout(phase)
  try {
    const script = '(' + fn.toString() + ')(' + args.map(arg => JSON.stringify(arg)).join(', ') + ')'
    const pending = view.executeJavaScript(script)
    return await __chatHubMaxJson(pending, deadline, phase)
  } catch (e) { return null }
}

// URL окна: getURL() у настоящего webview, src — у ещё не загруженного тега.
function __chatHubMaxViewUrl(view) {
  if (!view) return ''
  try {
    if (typeof view.getURL === 'function') {
      const url = String(view.getURL() || '')
      if (url) return url
    }
  } catch (e) {}
  try {
    if (typeof view.src === 'string' && view.src) return view.src
  } catch (e) {}
  return ''
}

// Проба гостевой страницы: где она и что реально нарисовано. Один вызов на
// кандидата — по нему видно, есть ли лента и строки списка.
function __chatHubMaxProbeView() {
  const count = selector => { try { return document.querySelectorAll(selector).length } catch (e) { return 0 } }
  let href = ''
  try { href = String((location && location.href) || '') } catch (e) {}
  return JSON.stringify({
    href: href,
    historyRoots: count('.history.history--withBottomMargin'),
    rows: count('button.cell')
  })
}

async function __chatHubMaxProbe(view, deadline, phase) {
  if (!view || typeof view.executeJavaScript !== 'function') return null
  try {
    const pending = view.executeJavaScript('(' + __chatHubMaxProbeView.toString() + ')()')
    const info = await __chatHubMaxJson(pending, deadline, phase || 'history_root')
    if (info && info.code === 'MAX_CHAT_TIMEOUT') return info
    if (!info || typeof info !== 'object') return null
    return {
      href: typeof info.href === 'string' ? info.href : '',
      historyRoots: Number(info.historyRoots) || 0,
      rows: Number(info.rows) || 0
    }
  } catch (e) { return null }
}

// Выбор рабочего окна. Подготовленная копия-источник (source === 'export')
// приоритетна всегда: она создана именно для этого пина и не зависит от того,
// какой чат сейчас открыт у человека. Раньше служебная вкладка с уже открытой
// лентой перебивала ещё загружающуюся копию, а после переключения чата лента в
// скрытой служебной вкладке не монтировалась — оба MAX-пина уходили в таймаут.
// Для остальных кандидатов порядок прежний: лента, строки списка, web.max.ru.
// Подключённое, но ещё не загруженное окно (about:blank) не считается мёртвым:
// его грузит гарантия загрузки ниже. Мёртвое — отключённое (isConnected === false).
// Один зависший кандидат не должен съедать общий deadline префлайта. Каждому
// даём короткий локальный бюджет: не больше 2 с и не больше равной доли
// остатка. Тогда после таймаута export-копии живому окну остаётся время на
// ответ, а не немедленный MAX_CHAT_TIMEOUT.
async function __chatHubMaxChooseView(candidates, deadline) {
  const maxProbeBudgetMs = 2000
  const list = Array.isArray(candidates) ? candidates : []
  const valid = list.filter(item => item && item.view && item.view.isConnected !== false &&
    typeof item.view.executeJavaScript === 'function')
  const probed = []
  let firstTimeout = null
  for (let index = 0; index < valid.length; index += 1) {
    const item = valid[index]
    const now = Date.now()
    const remaining = Number.isFinite(deadline) ? Math.max(0, Number(deadline) - now) : Infinity
    const left = valid.length - index
    const fairShare = remaining === Infinity
      ? maxProbeBudgetMs
      : Math.max(1, Math.floor(remaining / left))
    const budget = Math.min(remaining, maxProbeBudgetMs, fairShare)
    const probeDeadline = Number.isFinite(deadline) ? now + budget : deadline
    const probe = await __chatHubMaxProbe(item.view, probeDeadline, 'view_probe')
    if (probe && probe.code === 'MAX_CHAT_TIMEOUT') {
      // Копия могла ещё не ответить из-за загрузки: не роняем весь префлайт,
      // если есть живое окно. Запоминаем таймаут и пробуем следующего
      // кандидата с остатком общего бюджета.
      if (!firstTimeout) firstTimeout = probe
      continue
    }
    probed.push({ view: item.view, source: item.source, pinId: item.pinId, probe: probe })
  }
  const prepared = probed.find(item => item.source === 'export')
  if (prepared) return prepared
  if (!probed.length) return firstTimeout ? { timeout: firstTimeout } : null
  const withHistory = probed.find(item => item.probe && item.probe.historyRoots > 0)
  if (withHistory) return withHistory
  const withRows = probed.find(item => item.probe && item.probe.rows > 0)
  if (withRows) return withRows
  const onMax = probed.find(item => /^https?:\/\/web\.max\.ru(\/|$|\?|#)/i
    .test(String((item.probe && item.probe.href) || __chatHubMaxViewUrl(item.view))))
  if (onMax) return onMax
  return probed[0]
}

// MAX не монтирует ленту чата в скрытой служебной вкладке: клик по строке
// проходит, а корня истории нет, и повторный loadURL не помогает. Перед сбором
// из service делаем вкладку активной — это же действие чинит и последующий
// клик по строке. В тестах/старых сборках activateTab может отсутствовать.
async function __chatHubMaxRevealService() {
  if (typeof activateTab !== 'function') return false
  // Запоминаем видимую секцию: служебный reveal не должен оставлять
  // пользователя на MAX (и не должен молча уводить его из settings/чата).
  let previous = ''
  try {
    const active = typeof document !== 'undefined' && document && typeof document.querySelector === 'function'
      ? document.querySelector('#content section.visible[data-tab]')
      : null
    previous = active && active.dataset ? String(active.dataset.tab || '') : ''
  } catch (e) { previous = '' }
  let activated = false
  try {
    activateTab('svc:max')
    activated = true
    await __chatHubMaxSleep(250)
    return true
  } catch (e) { return false }
  finally {
    if (activated && previous && previous !== 'svc:max') {
      try { activateTab(previous) } catch (e) {}
    }
  }
}

// Гарантия загрузки: окно отсутствует/стоит на about:blank — грузим корень MAX и
// ждём готовности (readyState complete и есть строки списка или экран входа,
// который дальше назовёт префлайт сессии). Бюджет — 15 с, как в требовании.
async function __chatHubMaxEnsureLoaded(wv, deadline) {
  if (!wv) return false
  if (/^https?:\/\/web\.max\.ru(\/|$|\?|#)/i.test(__chatHubMaxViewUrl(wv))) return true
  if (typeof wv.loadURL !== 'function') return false
  try {
    if (Number.isFinite(deadline) && Date.now() >= deadline) return __chatHubMaxTimeout('load')
    const pending = wv.loadURL('https://web.max.ru/')
    const loaded = Number.isFinite(deadline)
      ? await __chatHubMaxJson(pending, deadline, 'load')
      : await pending
    if (loaded && loaded.code === 'MAX_CHAT_TIMEOUT') return loaded
  } catch (e) { return false }
  for (let attempt = 0; attempt < 75; attempt += 1) {
    const pause = await __chatHubMaxDelay(200, deadline, 'load')
    if (pause && pause.code === 'MAX_CHAT_TIMEOUT') return pause
    const info = await __chatHubMaxEval(wv, __chatHubMaxSession, deadline, 'session')
    if (info && info.code === 'MAX_CHAT_TIMEOUT') return info
    if (!info) continue
    if (info.readyState === 'complete' &&
        (Number(info.rows) > 0 || Number(info.cells) > 0 || info.state === 'auth')) return true
  }
  return false
}

// Сколько корней ленты нарисовано сейчас; null — пробу снять не удалось.
async function __chatHubMaxHistoryRoots(wv, deadline) {
  const probe = await __chatHubMaxProbe(wv, deadline, 'history_root')
  if (probe && probe.code === 'MAX_CHAT_TIMEOUT') return probe
  return probe ? probe.historyRoots : null
}

// Прямая навигация export-копии: копия создана с src=pin.url, поэтому клик по
// строке и повторный loadURL того же адреса не нужны — они только перезагружают
// уже открытый чат. Лента может монтироваться дольше первого probe, поэтому
// ждём корень в отдельном бюджете. Проба ограничена 2 с, чтобы одна зависшая
// executeJavaScript не съедала всё ожидание; общий бюджет — historyWaitMs.
async function __chatHubMaxWaitHistory(wv, budgetMs, deadline) {
  const budget = Number(budgetMs) > 0 ? Number(budgetMs) : 10000
  const waitDeadline = Number.isFinite(deadline)
    ? Math.min(Number(deadline), Date.now() + budget)
    : Date.now() + budget
  let lastTimeout = null
  while (Date.now() < waitDeadline) {
    const probeDeadline = Math.min(waitDeadline, Date.now() + 2000)
    const roots = await __chatHubMaxHistoryRoots(wv, probeDeadline)
    if (roots && roots.code === 'MAX_CHAT_TIMEOUT') lastTimeout = roots
    else {
      lastTimeout = null
      if (Number(roots) > 0) return Number(roots)
    }
    if (Date.now() >= waitDeadline) break
    const pause = await __chatHubMaxDelay(250, waitDeadline, 'history_wait')
    if (pause && pause.code === 'MAX_CHAT_TIMEOUT') return pause
  }
  return lastTimeout || 0
}

// Direct navigation is allowed only for an exact pinned MAX numeric path.
function __chatHubMaxPinnedPath(raw) {
  try {
    const url = new URL(String(raw || ''))
    if (url.protocol !== 'https:' || url.hostname !== 'web.max.ru' || url.port || url.username || url.password || url.search || url.hash || !/^\/-?\d+$/.test(url.pathname)) return ''
    return url.pathname
  } catch { return '' }
}

// Однократный перезагруз URL пина после пустой ленты: loadURL и одно ожидание
// появления корня в пределах бюджета (10 с в приложении). Не цикл: вызывается
// ровно один раз на чат.
async function __chatHubMaxReloadHistory(wv, url, budgetMs, deadline) {
  if (!wv || typeof wv.loadURL !== 'function') return 0
  const budget = Number(budgetMs) > 0 ? Number(budgetMs) : 10000
  const reloadDeadline = Number.isFinite(deadline)
    ? Math.min(Number(deadline), Date.now() + budget)
    : Date.now() + budget
  try {
    const pending = wv.loadURL(String(url || 'https://web.max.ru/'))
    const loaded = await __chatHubMaxJson(pending, reloadDeadline, 'history_root')
    if (loaded === null) return 0
    if (loaded && loaded.code === 'MAX_CHAT_TIMEOUT') return loaded
  } catch (e) { return 0 }
  for (;;) {
    const pause = await __chatHubMaxDelay(250, reloadDeadline, 'history_wait')
    if (pause && pause.code === 'MAX_CHAT_TIMEOUT') return pause
    const roots = await __chatHubMaxHistoryRoots(wv, reloadDeadline)
    if (roots && roots.code === 'MAX_CHAT_TIMEOUT') return roots
    if (Number(roots) > 0) return Number(roots)
    if (Date.now() >= reloadDeadline) return 0
  }
}

// Точка входа из main: request — JSON-строка или объект { chats:[{pinId,url,title}], timeoutMs }.
// timeoutMs больше не управляет переключением: бюджет задан в __chatHubMaxWaitSwitch
// (25 попыток по 200 мс, как в проверенном коннекторе MAX).
// Возвращает JSON-строку отчёта; всё выполняется в одном вызове без окон 9333.
async function __chatHubCollectMaxHistory(requestJson) {
  // MAX подгружает историю страницами примерно по 30 обёрток. Полная первая
  // страница — повод проверить прокруткой вверх, есть ли более старые страницы;
  // частичная страница обычно означает конец истории. Это эвристика только для
  // запуска дополнительной проверки: сама полнота по-прежнему доказывается
  // прокруткой/границей глубины, а не числом обёрток.
  const MAX_FEED_PAGE_HINT = 30
  // Отчёт: чаты плюс строки состояния префлайта (session/view/notes) — по ним
  // видно причину пустоты, без догадок.
  const report = { chats: [], restored: false, session: null, view: null, notes: [] }
  let request = null
  // main встраивает JSON.stringify(...) прямо в строку вызова, поэтому на входе
  // может быть и готовая JSON-строка, и уже вычисленный объект.
  try {
    const value = typeof requestJson === 'string' ? JSON.parse(requestJson) : requestJson
    request = value && typeof value === 'object' ? value : null
  } catch (e) { request = null }
  // MAX wire follows the bounded queue/ack shape used by the TG candidate.
  // The worker runs in this shell; no native Promise is physically cancelled.
  if (request && request.action && request._wireWorker !== true) {
    const chat = Array.isArray(request.chats) && request.chats.length === 1 ? request.chats[0] : null
    const pinId = chat && String(chat.pinId)
    if (typeof window === 'undefined' || !chat || !pinId || request.schemaVersion !== 2 || request.scope !== 'all_history' ||
        !Number.isSafeInteger(request.cutoffMs) || typeof request.runId !== 'string' || !request.runId ||
        typeof request.generation !== 'string' || !request.generation) {
      return JSON.stringify({ runId: request.runId || '', error: 'MAX_REQUEST_INVALID' })
    }
    const runs = window.chathubMaxWireRuns || (window.chathubMaxWireRuns = new Map())
    if (!['start', 'poll', 'cancel'].includes(request.action)) return JSON.stringify({ runId: request.runId, error: 'MAX_REQUEST_INVALID' })
    let session = runs.get(pinId)
    if (request.action === 'cancel') {
      if (session && session.runId === request.runId && session.generation === request.generation) {
        session.cancelled = true
        session.queue.length = 0
        const active = window.chathubMaxRunState
        if (active && active.runId === request.runId && active.generation === request.generation) {
          active.active = false
          active.readPrefix = null
          window.chathubMaxRunState = null
        }
      }
      return JSON.stringify({ runId: request.runId, generation: request.generation, cancelled: true })
    }
    if (request.action === 'start') {
      if (session && (session.runId !== request.runId || session.generation !== request.generation)) {
        session.cancelled = true
        if (session.pendingGuest > 0) return JSON.stringify({ runId: request.runId, generation: request.generation, error: 'MAX_PREVIOUS_GUEST_PENDING' })
      }
      if (!session || session.runId !== request.runId || session.generation !== request.generation) {
        session = { runId: request.runId, generation: request.generation, cutoffMs: request.cutoffMs,
          cancelled: false, pendingGuest: 0, queue: [], seq: 0, result: null }
        runs.set(pinId, session)
        const workerRequest = { ...request, action: null, _wireWorker: true }
        Promise.resolve(__chatHubCollectMaxHistory(workerRequest)).then(value => {
          let payload = null
          try { payload = typeof value === 'string' ? JSON.parse(value) : value } catch (e) {}
          const item = payload && Array.isArray(payload.chats) ? payload.chats[0] : null
          session.result = item ? { status: item.status, code: item.code, acquisition: item.acquisition,
            coverage: item.coverage, truncated: item.truncated === true,
            reasons: item.reasons, counts: item.counts, eof: item.eof, snapshot: item.snapshot, dimensions: item.dimensions,
            // Строки сборщика и DOM-диагностика — часть наблюдения, а не
            // доказательство источника: main передаёт их в manifest/report как
            // диагностику. Значение остаётся непрозрачным для протокола.
            ...(Array.isArray(payload.notes) ? { notes: payload.notes } : {}),
            ...(item.diag && typeof item.diag === 'object' ? { diag: item.diag } : {}),
            ...(item.detail && typeof item.detail === 'object' ? { detail: item.detail } : {}) }
            : { status: 'error', code: 'MAX_COLLECT_FAILED', acquisition: 'error' }
        }, () => { session.result = { status: 'error', code: 'MAX_COLLECT_FAILED', acquisition: 'error' } })
      }
    }
    session = runs.get(pinId)
    if (!session || session.runId !== request.runId || session.generation !== request.generation || session.cutoffMs !== request.cutoffMs) {
      return JSON.stringify({ runId: request.runId, generation: request.generation, error: 'MAX_RUN_MISMATCH' })
    }
    if (Number.isSafeInteger(request.ack) && session.queue.length && session.queue[0].seq === request.ack) session.queue.shift()
    if (session.queue.length) return JSON.stringify({ runId: session.runId, generation: session.generation, cutoffMs: session.cutoffMs, batch: session.queue[0] })
    if (session.result) return JSON.stringify({ runId: session.runId, generation: session.generation, cutoffMs: session.cutoffMs, result: session.result })
    await new Promise(resolve => setTimeout(resolve, 50))
    return JSON.stringify({ runId: session.runId, generation: session.generation, cutoffMs: session.cutoffMs, pending: true })
  }
  report.runId = request && typeof request.runId === 'string' ? request.runId : ''
  report.generation = request && typeof request.generation === 'string' ? request.generation : ''
  const list = request && Array.isArray(request.chats) ? request.chats : []
  // MAX получает отдельный бюджет на каждый pin. timeoutMs оставлен как
  // совместимый вход main.js; chatTimeoutMs позволяет тестам и будущим вызовам
  // явно задать именно per-chat deadline.
  const requestedChatTimeout = request && Number(request.chatTimeoutMs)
  const chatTimeoutMs = Math.min(60000, Math.max(100, Number.isFinite(requestedChatTimeout) && requestedChatTimeout > 0 ? requestedChatTimeout : 30000))
  const historyWaitMs = request && Number(request.historyWaitMs) > 0 ? Number(request.historyWaitMs) : 10000
  const progressStats = { done: 0, ok: 0, skipped: 0, errors: 0 }
  // Host-batch calls are isolated per pin; main owns their aggregate progress.
  const notifyProgress = (chat, status) => {
    progressStats.done += 1
    if (status === 'ok') progressStats.ok += 1
    else if (status === 'skipped') progressStats.skipped += 1
    else progressStats.errors += 1
    try {
      if (request && request.hostBatch === true) return
      if (typeof window !== 'undefined' && window.hub && typeof window.hub.mcpPrefetchProgress === 'function') {
        const pending = window.hub.mcpPrefetchProgress({
          service: 'max', pinId: chat && chat.pinId !== undefined ? String(chat.pinId) : '',
          done: progressStats.done, total: list.length, ok: progressStats.ok,
          skipped: progressStats.skipped, errors: progressStats.errors,
          current: String(chat && chat.title != null ? chat.title : '').trim()
        })
        // Progress is observational UI telemetry. Never make a guest batch wait
        // for an IPC bridge that can reject or never settle.
        if (pending && typeof pending.catch === 'function') pending.catch(() => {})
      }
    } catch (e) {}
  }
  const push = async (chat, status, code, messages, detail, diag, coverage, outcome) => {
    const entry = {
      pinId: chat && chat.pinId !== undefined ? chat.pinId : null,
      status: status,
      code: code || null,
      // window — разметка без прокручиваемого контейнера; full — глубина
      // достигнута или запаса прокрутки нет; truncated — возможный срез:
      // ровно 30 обёрток при запасе не меньше 4 px.
      coverage: coverage === 'full' || coverage === 'truncated' ? coverage : 'window',
      truncated: coverage === 'truncated',
      acquisition: status === 'error' ? 'error' : 'unknown',
      eof: { proven: false, method: 'unverified_dom', contractVersion: null },
      snapshot: { proven: false, method: 'unverified_dom' },
      dimensions: { messages: 'unknown', threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' },
      reasons: ['MAX_SOURCE_COMPLETENESS_UNPROVEN'],
      messages: Array.isArray(messages) ? messages : []
    }
    if (outcome && outcome.acquisition === 'complete' && status !== 'error') entry.acquisition = 'complete'
    if (outcome && outcome.acquisition === 'partial') entry.acquisition = 'partial'
    if (outcome && outcome.emptyWindowConfirmed === true) entry.emptyWindowConfirmed = true
    if (outcome && Array.isArray(outcome.reasons)) entry.reasons = entry.reasons.concat(outcome.reasons)
    if (outcome && outcome.counts) entry.counts = outcome.counts
    if (outcome && Array.isArray(outcome.overlapEvidence)) entry.overlapEvidence = outcome.overlapEvidence
    if (outcome && outcome.observationJournal) entry.observationJournal = outcome.observationJournal
    if (detail && typeof detail === 'object') {
      entry.detail = {}
      if (detail.phase) entry.detail.phase = String(detail.phase)
      if (detail.expected !== undefined) entry.detail.expected = String(detail.expected == null ? '' : detail.expected)
      if (detail.actual !== undefined) entry.detail.actual = String(detail.actual == null ? '' : detail.actual)
    }
    if (diag && typeof diag === 'object') entry.diag = diag
    report.chats.push(entry)
    notifyProgress(chat, status)
  }
  const timeoutAll = async timeout => {
    const detail = timeout && timeout.detail && typeof timeout.detail === 'object'
      ? timeout.detail
      : { phase: 'preflight' }
    for (const chat of list) await push(chat, 'error', 'MAX_CHAT_TIMEOUT', null, detail)
  }
  if (!request || request.scope !== 'all_history' || !Number.isSafeInteger(request.cutoffMs) ||
      typeof request.runId !== 'string' || !request.runId) {
    for (const chat of list) await push(chat, 'error', 'MAX_REQUEST_INVALID')
    return JSON.stringify(report)
  }
  // One active shell-side generation per MAX collector. An already issued
  // executeJavaScript promise cannot be cancelled; check this token at every
  // boundary we own and never claim it interrupts a native guest call.
  const runToken = { runId: request.runId, generation: typeof request.generation === 'string' ? request.generation : '', active: true, readPrefix: null }
  const runWindow = typeof window !== 'undefined' ? window : null
  const wireSession = request._wireWorker === true && runWindow && runWindow.chathubMaxWireRuns
    ? runWindow.chathubMaxWireRuns.get(String(list[0] && list[0].pinId)) : null
  if (request._wireWorker === true && (!wireSession || wireSession.runId !== request.runId || wireSession.generation !== request.generation)) return JSON.stringify(report)
  if (runWindow) {
    if (runWindow.chathubMaxRunState) runWindow.chathubMaxRunState.active = false
    runWindow.chathubMaxRunState = runToken
  }
  const runCurrent = () => (!wireSession || (!wireSession.cancelled && runWindow.chathubMaxWireRuns.get(String(list[0].pinId)) === wireSession)) &&
    (!runWindow || (runWindow.chathubMaxRunState === runToken && runToken.active))
  // Keep the guard at the actual invocation boundary even inside older nested
  // helpers, without changing their legacy signatures or serializing callbacks.
  const guardedViews = new WeakMap()
  const guardView = view => {
    if (!view || (typeof view !== 'object' && typeof view !== 'function')) return view
    if (guardedViews.has(view)) return guardedViews.get(view)
    const guarded = new Proxy(view, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (typeof value !== 'function') return value
        if (key === 'executeJavaScript' || key === 'loadURL') {
          return (...args) => runCurrent() ? value.apply(target, args) : Promise.resolve(__chatHubMaxTimeout('fenced'))
        }
        return value.bind(target)
      }
    })
    guardedViews.set(view, guarded)
    guardedViews.set(guarded, guarded)
    return guarded
  }
  // Ровно одна строка состояния сессии на отчёт: «сессия ок», «сессия завершена»
  // или «состояние неизвестно» (последнее не блокирует сбор).
  const setSession = (value, info) => {
    const sessionState = value === 'ok' || value === 'auth' ? value : 'unknown'
    const line = sessionState === 'auth' ? 'MAX: сессия завершена'
      : sessionState === 'ok' ? 'MAX: сессия ок' : 'MAX: состояние неизвестно'
    report.session = {
      state: sessionState,
      readyState: info && info.readyState ? String(info.readyState) : '',
      line: line
    }
    report.notes = report.notes.filter(item => !/^MAX: (сессия |состояние неизвестно)/.test(item))
    report.notes.push(line)
  }
  // Ровно одна строка о рабочем окне: откуда взят DOM и сколько корней ленты.
  const setView = (source, pinId, roots) => {
    const kind = source === 'pin' || source === 'service' || source === 'export' ? source : null
    const line = 'MAX: рабочий webview — ' + (kind === 'pin' ? 'pin' : kind === 'service' ? 'service' : kind === 'export' ? 'export' : 'нет') +
      ', лента: ' + (Number(roots) || 0)
    report.view = { source: kind, pinId: pinId || null, historyRoots: Number(roots) || 0, line: line }
    report.notes = report.notes.filter(item => !/^MAX: рабочий webview — /.test(item))
    report.notes.push(line)
  }
  // Кандидаты в порядке приоритета: активный MAX-пин (сюда смотрит человек),
  // остальные MAX-пины, затем служебная вкладка сервиса. Одно и то же окно
  // дважды не пробуем.
  const appState = typeof state !== 'undefined' && state ? state : null
  const pins = appState && appState.cfg && Array.isArray(appState.cfg.pinned) ? appState.cfg.pinned : []
  const pinViews = appState && appState.pinViews ? appState.pinViews : {}
  const candidates = []
  const seenViews = new Set()
  const addCandidate = (view, source, pinId) => {
    if (!view || seenViews.has(view)) return
    seenViews.add(view)
    candidates.push({ view: guardView(view), source: source, pinId: pinId || null })
  }
  // P2-03: источник этого пина готовится непосредственно перед чтением —
  // отдельная короткоживущая копия. Она приоритетнее живого представления
  // пользователя: выгрузка не перезагружает открытый чат и не зависит от того,
  // докуда человек прокрутил свою вьюху. Если копию подготовить нельзя (старый
  // канал плана, чужой сервис), работает прежний выбор окон.
  const readPinId = list.length === 1 && list[0] && list[0].pinId !== undefined ? String(list[0].pinId) : ''
  const prepared = readPinId && typeof mcpExportSourceAcquire === 'function'
    ? mcpExportSourceAcquire(readPinId) : null
  const activePin = appState && appState.activePinId ? pins.find(pin => pin && pin.id === appState.activePinId) : null
  if (prepared) addCandidate(prepared, 'export', readPinId)
  else if (activePin && activePin.serviceId === 'max') addCandidate(pinViews[activePin.id], 'pin', activePin.id)
  if (!prepared) {
    for (const pin of pins) {
      if (!pin || pin.serviceId !== 'max') continue
      addCandidate(pinViews[pin.id], 'pin', pin.id)
    }
  }
  addCandidate(appState && appState.svcViews ? appState.svcViews.max : null, 'service', null)

  // Живого окна нет вовсе — сбор невозможен, отчёт остаётся схемой.
  const preflightDeadline = Date.now() + chatTimeoutMs
  const picked = await __chatHubMaxChooseView(candidates, preflightDeadline)
  if (!runCurrent()) return JSON.stringify(report)
  if (picked && picked.timeout) {
    setView(null, null, 0)
    setSession('unknown', null)
    await timeoutAll(picked.timeout)
    return JSON.stringify(report)
  }
  if (!picked) {
    setView(null, null, 0)
    setSession('unknown', null)
    for (const chat of list) await push(chat, 'error', 'MAX_VIEW_MISSING')
    return JSON.stringify(report)
  }
  // Живая вьюха — независимый свидетель хвоста. Копия-источник читает ленту
  // прокруткой; если виртуализованный список не успел перерисовать последние
  // сообщения, они есть только в окне, которое видит человек. Список
  // кандидатов — тот же пин, активный пин и служебная вкладка; копия исключена.
  const liveCandidates = []
  if (readPinId && pinViews[readPinId]) liveCandidates.push(guardView(pinViews[readPinId]))
  if (activePin && pinViews[activePin.id]) liveCandidates.push(guardView(pinViews[activePin.id]))
  if (appState && appState.svcViews && appState.svcViews.max) liveCandidates.push(guardView(appState.svcViews.max))
  let liveView = null
  const wv = guardView(picked.view)
  // Служебная вкладка MAX может быть скрыта: без активации MAX не монтирует
  // ленту после клика по строке. Активируем до префлайта и перечитываем пробу,
  // чтобы в отчёте были фактические корни уже видимой вкладки.
  if (picked.source === 'service') {
    const revealed = await __chatHubMaxRevealService()
    if (revealed) {
      const reprobe = await __chatHubMaxProbe(wv, preflightDeadline, 'view_probe')
      if (reprobe && !reprobe.code) picked.probe = reprobe
    }
  }
  // Живую вьюху выбираем один раз на запуск, до любого переключения: её окно —
  // независимый свидетель свежего хвоста и единственный источник, если копия
  // не отрисовала ленту. Проба не трогает чужой чат.
  if (!liveView && liveCandidates.length) {
    liveView = await __chatHubMaxPickLiveView(liveCandidates, wv, Date.now() + Math.min(3000, chatTimeoutMs))
  }
  if (!runCurrent()) return JSON.stringify(report)
  // Гарантия загрузки: about:blank и выгруженная вкладка дают пустой DOM, который
  // иначе выглядит как «корней 0» при живом MAX.
  const wasOnMax = /^https?:\/\/web\.max\.ru(\/|$|\?|#)/i.test(__chatHubMaxViewUrl(wv))
  const ready = await __chatHubMaxEnsureLoaded(wv, preflightDeadline)
  if (!runCurrent()) return JSON.stringify(report)
  if (ready && ready.code === 'MAX_CHAT_TIMEOUT') {
    setView(null, picked.pinId, 0)
    setSession('unknown', null)
    await timeoutAll(ready)
    return JSON.stringify(report)
  }
  if (!ready) {
    setView(null, picked.pinId, 0)
    setSession('unknown', null)
    for (const chat of list) await push(chat, 'error', 'MAX_VIEW_MISSING')
    return JSON.stringify(report)
  }
  // Лента после загрузки: число корней в отчёте должно быть фактическим.
  const viewProbe = wasOnMax ? picked.probe : await __chatHubMaxProbe(wv, preflightDeadline, 'view_probe')
  if (viewProbe && viewProbe.code === 'MAX_CHAT_TIMEOUT') {
    setView(null, picked.pinId, 0)
    setSession('unknown', null)
    await timeoutAll(viewProbe)
    return JSON.stringify(report)
  }
  setView(picked.source, picked.pinId, viewProbe ? viewProbe.historyRoots : 0)
  // Префлайт сессии: экран входа — не «битая разметка» и не «чат не найден».
  // «Неизвестно» (документ не догружен) сбор не блокирует.
  const session = await __chatHubMaxEval(wv, __chatHubMaxSession, preflightDeadline, 'session')
  if (!runCurrent()) return JSON.stringify(report)
  if (session && session.code === 'MAX_CHAT_TIMEOUT') {
    setSession('unknown', null)
    await timeoutAll(session)
    return JSON.stringify(report)
  }
  setSession(session && session.state === 'auth' ? 'auth' : session && session.state === 'ok' ? 'ok' : 'unknown', session)
  if (report.session.state === 'auth') {
    for (const chat of list) await push(chat, 'error', 'MAX_SESSION_LOST')
    return JSON.stringify(report)
  }
  // Only the five primitive fields emitted by the current MAX DOM reader are
  // accepted. Internal messageId/timestamp/links are derived later, not trusted
  // as guest source IDs. Inspect own descriptors without invoking getters.
  function normalizeMaxObservation(value) {
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { record: null, unsupported: true }
      const proto = Object.getPrototypeOf(value)
      let unsupported = proto !== null && Object.getPrototypeOf(proto) !== null
      const descriptors = Object.getOwnPropertyDescriptors(value)
      const allowed = ['text', 'author', 'date', 'time', 'dayOnly']
      const record = Object.create(null)
      for (const key of Reflect.ownKeys(descriptors)) {
        if (typeof key !== 'string' || !allowed.includes(key)) { unsupported = true; continue }
        const descriptor = descriptors[key]
        if (!Object.hasOwn(descriptor, 'value')) { unsupported = true; continue }
        const item = descriptor.value
        const valid = key === 'dayOnly' ? typeof item === 'boolean'
          : (typeof item === 'string' || ((key === 'date' || key === 'time') && item === null))
        if (!valid) { unsupported = true; continue }
        record[key] = item
      }
      for (const key of allowed) if (!Object.hasOwn(record, key)) unsupported = true
      return { record, unsupported }
    } catch (e) { return { record: null, unsupported: true } }
  }
  // DOM-диагностика чтения перед отправкой в отчёт: только известные поля,
  // короткие списки и усечённые однострочные тексты. Это редактирование
  // (redaction) текстовых сэмплов, а не их выбрасывание: без diag нельзя
  // отличить «капсул нет» от «капсула есть, но другой текст».
  function sanitizeMaxDiag(value) {
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
      const num = v => Number.isFinite(v) ? v : 0
      const text = (v, max) => String(v == null ? '' : v)
        .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
      const list = (v, limit, max) => Array.isArray(v) ? v.slice(0, limit).map(x => text(x, max)).filter(Boolean) : []
      const nodes = (v, limit) => Array.isArray(v) ? v.slice(0, limit).map(n => ({
        tag: text(n && n.tag, 20), cls: text(n && n.cls, 120), text: text(n && n.text, 80)
      })) : undefined
      const out = {
        roots: num(value.roots),
        capsuleCount: num(value.capsuleCount),
        capsuleSamples: list(value.capsuleSamples, 5, 80),
        separatorCount: num(value.separatorCount),
        separatorSamples: list(value.separatorSamples, 5, 80),
        wrapperCount: num(value.wrapperCount),
        metaCount: num(value.metaCount),
        metaSamples: list(value.metaSamples, 3, 80),
        historyClasses: list(value.historyClasses, 20, 120)
      }
      if (value.docCapsules && typeof value.docCapsules === 'object') {
        out.docCapsules = { total: num(value.docCapsules.total), texts: list(value.docCapsules.texts, 5, 80) }
      }
      if (Array.isArray(value.dateLikeNodes)) out.dateLikeNodes = nodes(value.dateLikeNodes, 8)
      if (Array.isArray(value.firstChildren)) out.firstChildren = nodes(value.firstChildren, 25)
      if (Array.isArray(value.metaWithDate)) out.metaWithDate = list(value.metaWithDate, 5, 80)
      return out
    } catch (e) { return undefined }
  }
  // Один текст фильтрованного чтения окна: cutoff отсекается внутри гостя, до
  // возврата в оболочку. Тот же скрипт читает и копию-источник, и живую вьюху.
  const readWindowScript = withDiag => '(function __chatHubMaxReadWindow(cutoff,withDiag){try{const read=(' + __chatHubMaxReadWindow.toString() + '), stamp=(' + __chatHubMaxStamp.toString() + '), normalize=(' + normalizeMaxObservation.toString() + '), diagOf=(' + sanitizeMaxDiag.toString() + ');' +
    'const raw=JSON.parse(read(withDiag));const diag=withDiag&&raw&&typeof raw.diag==="object"&&!Array.isArray(raw.diag)?diagOf(raw.diag):undefined;' +
    'if(!raw||raw.ok!==true)return JSON.stringify(diag?{ok:false,code:raw&&raw.code==="HISTORY_EMPTY"?"HISTORY_EMPTY":"MALFORMED_DOM",diag}:{ok:false,code:raw&&raw.code==="HISTORY_EMPTY"?"HISTORY_EMPTY":"MALFORMED_DOM"});' +
    'let excluded=0,unsupported=false;const messages=[];for(const item of Array.isArray(raw.messages)?raw.messages:[]){' +
    'const n=normalize(item);if(n.unsupported)unsupported=true;if(!n.record)continue;const v=n.record;const s=stamp(v.date,v.time,v.dayOnly);const ms=s?Date.parse(s):NaN;' +
    'if(Number.isFinite(ms)&&ms>cutoff){excluded++;continue}messages.push(v)}' +
    'return JSON.stringify(diag?{ok:true,messages,excludedAfterCutoff:excluded,unsupportedFields:unsupported,diag}:{ok:true,messages,excludedAfterCutoff:excluded,unsupportedFields:unsupported})}catch(e){return JSON.stringify({ok:false,code:"MALFORMED_DOM"})}})(' + JSON.stringify(request.cutoffMs) + ',' + JSON.stringify(withDiag) + ')'
  const call = (fn, ...args) => {
    if (!runCurrent()) return Promise.resolve(__chatHubMaxTimeout('fenced'))
    if (fn === __chatHubMaxReadWindow) {
      // Filter inside the guest before its result crosses back into the shell.
      // diag едет только с первым MAX-чатом и только после redaction текстов.
      return wv.executeJavaScript(readWindowScript(args[0] === true))
    }
    return wv.executeJavaScript('(' + fn.toString() + ')(' + args.map(arg => JSON.stringify(arg)).join(', ') + ')')
  }
  const json = __chatHubMaxJson
  const isChatTimeout = value => !!(value && value.code === 'MAX_CHAT_TIMEOUT')
  // Исходный чат запоминаем ДО первого переключения: путь и заголовок.
  const before = await __chatHubMaxEval(wv, __chatHubMaxChatIdentity, preflightDeadline, 'restore')
  if (isChatTimeout(before)) {
    await timeoutAll(before)
    return JSON.stringify(report)
  }
  const original = {
    pathname: before && typeof before.pathname === 'string' ? before.pathname : '',
    title: before && typeof before.title === 'string' ? before.title.trim() : ''
  }
  let diagSeen = false
  // Трасса скроллера — ровно одна на отчёт: у первого MAX-чата, который дошёл
  // до обхода ленты. По ней видно, двигается ли контейнер и меняется ли окно.
  let traceSeen = false
  let identityChanged = false
  for (const chat of list) {
    if (!runCurrent()) return JSON.stringify(report)
    if (identityChanged) { await push(chat, 'error', 'MAX_IDENTITY_CHANGED'); continue }
    const deadline = Date.now() + chatTimeoutMs
    const remaining = () => Math.max(0, deadline - Date.now())
    const evalChat = async (fn, phase, ...args) => {
      if (!runCurrent() || remaining() <= 0) return __chatHubMaxTimeout(!runCurrent() ? 'fenced' : phase)
      let pending
      try { pending = call(fn, ...args) } catch (e) { return null }
      if (wireSession) {
        wireSession.pendingGuest += 1
        Promise.resolve(pending).then(() => { wireSession.pendingGuest -= 1 }, () => { wireSession.pendingGuest -= 1 })
      }
      const value = await json(pending, deadline, phase)
      return runCurrent() ? value : __chatHubMaxTimeout('fenced')
    }
    const timeoutPush = async timeout => push(chat, 'error', 'MAX_CHAT_TIMEOUT', null, timeout && timeout.detail)
    // Ожидание стабилизации ленты по метрикам. Две одинаковые пробы подряд —
    // признак того, что виртуализованный список дорисовал окно (MAX обновляет
    // DOM асинхронно, и чтение сразу после scrollTop возвращает прошлый экран).
    const waitFeedStable = async (budgetMs, minWrappers) => {
      const until = Math.min(deadline, Date.now() + Math.max(200, Number(budgetMs) || 2000))
      let previous = null
      let state = null
      for (;;) {
        const metrics = await evalChat(__chatHubMaxFeedMetrics, 'feed_read')
        if (isChatTimeout(metrics)) return { timeout: metrics }
        if (metrics && metrics.ok !== true && metrics.code === 'HISTORY_ROOT_MISSING') {
          return { ok: false, code: 'HISTORY_ROOT_MISSING', state }
        }
        const next = __chatHubMaxFeedState(metrics)
        if (next) {
          const same = previous && next.scrollTop === previous.scrollTop &&
            next.scrollHeight === previous.scrollHeight && next.wrapperCount === previous.wrapperCount
          previous = next
          state = next
          if (same && (!minWrappers || next.wrapperCount >= minWrappers)) return { ok: true, state }
        }
        if (Date.now() >= until) return { ok: false, state, code: 'MAX_FEED_NOT_READY' }
        // Пауза не должна съедать больше остатка бюджета стабилизации: иначе
        // ожидание отрисовки превращалось бы в MAX_CHAT_TIMEOUT.
        const left = Math.min(150, until - Date.now())
        if (left <= 0) return { ok: false, state, code: 'MAX_FEED_NOT_READY' }
        const pause = await __chatHubMaxDelay(left, deadline, 'feed_read')
        if (isChatTimeout(pause)) return { timeout: pause }
      }
    }
    // MAX открывает чат на якоре последнего прочитанного: новейшая страница
    // может быть не загружена, и программный scrollTop её не догружает. Явный
    // переход «В конец» возвращает ленту на новейший край; ждём смены метрик
    // относительно якоря, затем обычной стабилизации отрисовки.
    const readNewestMs = async () => {
      const raw = await evalChat(__chatHubMaxReadWindow, 'feed_read', false)
      if (isChatTimeout(raw)) return { timeout: raw }
      const frame = sanitizeFrame(raw)
      if (!frame || frame.ok !== true) return { ms: null, frame: null }
      let newest = null
      for (const item of frame.messages) {
        const stamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
        const ms = stamp ? Date.parse(stamp) : NaN
        if (Number.isFinite(ms) && (newest === null || ms > newest)) newest = ms
      }
      return { ms: newest, frame }
    }
    const waitForMetricsChange = async (currentMetrics, budgetMs) => {
      const before = __chatHubMaxFeedState(currentMetrics)
      const until = Math.min(deadline, Date.now() + Math.max(500, Number(budgetMs) || 3000))
      while (Date.now() < until) {
        const left = Math.min(150, until - Date.now())
        if (left <= 0) break
        const pause = await __chatHubMaxDelay(left, deadline, 'feed_read')
        if (isChatTimeout(pause)) return { timeout: pause }
        const probe = await evalChat(__chatHubMaxFeedMetrics, 'feed_read')
        if (isChatTimeout(probe)) return { timeout: probe }
        const next = __chatHubMaxFeedState(probe)
        if (next && (!before || next.scrollTop !== before.scrollTop ||
            next.scrollHeight !== before.scrollHeight || next.wrapperCount !== before.wrapperCount)) return { changed: true }
      }
      return { changed: false }
    }
    const waitAfterJump = async currentMetrics => {
      const waited = await waitForMetricsChange(currentMetrics, 4000)
      if (waited.timeout) return { timeout: waited.timeout }
      const settle = await waitFeedStable(2500, 1)
      if (settle.timeout) return { timeout: settle.timeout }
      const metrics = await evalChat(__chatHubMaxFeedMetrics, 'feed_read')
      if (isChatTimeout(metrics)) return { timeout: metrics }
      const state = __chatHubMaxFeedState(metrics)
      return { metrics: state ? { ok: true, ...state } : currentMetrics }
    }
    // Догрузка старых страниц. В живой вьюхе нужен trusted wheel: MAX
    // игнорирует программный scrollTop на якоре. В тестовом стенде
    // sendInputEvent нет — там работает гостевой scroll-nudge.
    const nudgeFeed = async () => {
      if (wv && typeof wv.sendInputEvent === 'function') {
        let x = 200, y = 300
        try {
          const rect = typeof wv.getBoundingClientRect === 'function' ? wv.getBoundingClientRect() : null
          if (rect && Number(rect.width) > 0 && Number(rect.height) > 0) {
            x = Math.max(1, Math.floor(Number(rect.width) * 0.7))
            y = Math.max(1, Math.floor(Number(rect.height) * 0.5))
          }
        } catch (e) {}
        for (let i = 0; i < 8; i += 1) {
          try {
            wv.sendInputEvent({ type: 'mouseWheel', x, y, deltaX: 0, deltaY: 2000 })
          } catch (e) { return { ok: false } }
          const pause = await __chatHubMaxDelay(150, deadline, 'feed_read')
          if (isChatTimeout(pause)) return { timeout: pause }
        }
        return { ok: true }
      }
      const nudge = await evalChat(__chatHubMaxNudgeFeed, 'feed_read')
      if (isChatTimeout(nudge)) return { timeout: nudge }
      return nudge && nudge.ok === true ? { ok: true } : { ok: false }
    }
    const jumpToNewest = async currentMetrics => {
      let metrics = currentMetrics
      const initial = await readNewestMs()
      if (initial.timeout) return { timeout: initial.timeout }
      const edgeFrames = []
      let newest = initial.ms
      let acted = false
      let sawUnread = false
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const jump = await evalChat(__chatHubMaxJumpToNewest, 'feed_read')
        if (isChatTimeout(jump)) return { timeout: jump }
        const hasUnread = !!(jump && jump.hasUnread)
        if (hasUnread) sawUnread = true
        if (jump && jump.ok === true && jump.clicked === true) {
          acted = true
          const waited = await waitAfterJump(metrics)
          if (waited.timeout) return { timeout: waited.timeout }
          metrics = waited.metrics || metrics
          const after = await readNewestMs()
          if (after.timeout) return { timeout: after.timeout }
          if (after.ms !== null && (newest === null || after.ms > newest)) {
            if (after.frame) edgeFrames.push(after.frame)
            return { clicked: true, metrics, frames: edgeFrames }
          }
        }
        // Без признака новых сообщений лента уже на новейшем крае: лишний
        // раз дёргать её не нужно. Если новые есть, а кнопка не помогла,
        // догружаем старые страницы — после этого «В конец» ведёт на
        // настоящий новейший край, а не на низ загруженного якоря. Признак
        // запоминаем: после клика MAX может снять «Новые N» ещё до того,
        // как новейшая страница реально загрузится.
        if (!sawUnread) break
        const nudge = await nudgeFeed()
        if (nudge.timeout) return { timeout: nudge.timeout }
        if (!nudge.ok) break
        const changed = await waitForMetricsChange(metrics, 3000)
        if (changed.timeout) return { timeout: changed.timeout }
        const settle = await waitFeedStable(2500, 1)
        if (settle.timeout) return { timeout: settle.timeout }
        const probed = await evalChat(__chatHubMaxFeedMetrics, 'feed_read')
        if (isChatTimeout(probed)) return { timeout: probed }
        const state = __chatHubMaxFeedState(probed)
        if (state) metrics = { ok: true, ...state }
        const snap = await readNewestMs()
        if (snap.timeout) return { timeout: snap.timeout }
        if (snap.frame) edgeFrames.push(snap.frame)
      }
      return { clicked: acted, metrics }
    }
    const sanitizeFrame = frame => {
      try {
        if (!frame || typeof frame !== 'object') return null
        const descriptors = Object.getOwnPropertyDescriptors(frame)
        const data = key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], 'value') ? descriptors[key].value : undefined
        // Диагностика чтения — обычный JSON-объект гостя. Пропускаем только
        // плоский объект: экзотические прототипы и массивы в отчёт не идут.
        // Нужна и в отказе: по ней видно, почему лента не разобралась.
        const rawDiag = data('diag')
        // Прототип проверяем по глубине цепочки, а не по идентичности
        // Object.prototype: значение приходит из другого realm (гость), и строгое
        // сравнение там ложно. Класс-инстанс (цепочка глубже) не пропускаем.
        const diagProto = rawDiag && typeof rawDiag === 'object' && !Array.isArray(rawDiag) ? Object.getPrototypeOf(rawDiag) : undefined
        const diag = rawDiag && typeof rawDiag === 'object' && !Array.isArray(rawDiag) &&
          (diagProto === null || Object.getPrototypeOf(diagProto) === null)
          ? rawDiag : undefined
        if (data('ok') !== true) return { ok: false, code: data('code') === 'HISTORY_EMPTY' ? 'HISTORY_EMPTY' : 'MALFORMED_DOM', diag }
        const raw = data('messages')
        if (!Array.isArray(raw)) return { ok: false, code: 'MALFORMED_DOM' }
        const lengthDescriptor = Object.getOwnPropertyDescriptor(raw, 'length')
        const length = lengthDescriptor && lengthDescriptor.value
        if (!Number.isSafeInteger(length) || length < 0 || length > 2048) return { ok: false, code: 'MAX_RESOURCE_LIMIT' }
        const entries = Object.getOwnPropertyDescriptors(raw)
        const extraArrayKeys = Reflect.ownKeys(entries).some(key => key !== 'length' &&
          (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length))
        const suppliedExcluded = data('excludedAfterCutoff')
        let excluded = Number.isSafeInteger(suppliedExcluded) && suppliedExcluded >= 0 && suppliedExcluded <= 100000 ? suppliedExcluded : 0
        let unsupported = extraArrayKeys || data('unsupportedFields') === true || (suppliedExcluded !== undefined && excluded !== suppliedExcluded)
        const messages = []
        for (let index = 0; index < length; index += 1) {
          const descriptor = Object.hasOwn(entries, String(index)) ? entries[String(index)] : null
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) { unsupported = true; continue }
          const normalized = normalizeMaxObservation(descriptor.value)
          if (normalized.unsupported) unsupported = true
          if (!normalized.record) continue
          const item = normalized.record
          const stamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
          const ms = stamp ? Date.parse(stamp) : NaN
          if (Number.isFinite(ms) && ms > request.cutoffMs) { excluded += 1; continue }
          messages.push(item)
        }
        return { ok: true, messages, excludedAfterCutoff: excluded, unsupportedFields: unsupported, diag }
      } catch (e) { return { ok: false, code: 'MALFORMED_DOM' } }
    }
    // Живая вьюха: тот же чат, текущее отрисованное окно. Без прокрутки и
    // кликов — только чтение; чужая identity отбрасывается. expectedTitle
    // нужен там, где переключение не состоялось (копия не открыла чат).
    const readLiveFrame = async expectedTitle => {
      if (!liveView || liveView === wv) return null
      const wanted = String(expectedTitle == null ? (switched && switched.title) || '' : expectedTitle).trim()
      if (!wanted) return null
      const identity = await __chatHubMaxEval(liveView, __chatHubMaxChatIdentity, Math.min(deadline, Date.now() + 1500), 'live_identity')
      if (isChatTimeout(identity) || !identity || identity.code || identity.title !== wanted) return null
      try {
        const pending = liveView.executeJavaScript(readWindowScript(false))
        const value = await __chatHubMaxJson(pending, Math.min(deadline, Date.now() + 2000), 'live_read')
        return sanitizeFrame(value)
      } catch (e) { return null }
    }
    // Нормализация наблюдений в строки файла: один и тот же путь для обхода и
    // для окна живой вьюхи, чтобы формат и cutoff-фильтр не разъезжались.
    const cutoffMs = request && Number.isSafeInteger(request.cutoffMs) ? request.cutoffMs : null
    const buildMessages = items => {
      const pathname = switched && typeof switched.pathname === 'string' ? switched.pathname : ''
      const chatId = __chatHubMaxChatId(chat && chat.url) || pathname
      // id строится от пути открытого чата; если переключение не состоялось —
      // от числового id пина, чтобы id оставались уникальными внутри чата.
      const idBase = pathname || chatId || 'chat'
      const messages = []
      let excluded = 0, uncertain = 0
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index] && typeof items[index] === 'object' ? items[index] : {}
        const text = typeof item.text === 'string' ? item.text : ''
        const timestamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
        const stampMs = timestamp ? Date.parse(timestamp) : NaN
        if (item.dayOnly === true || !Number.isFinite(stampMs)) uncertain += 1
        else if (cutoffMs !== null && stampMs > cutoffMs) { excluded += 1; continue }
        messages.push({
          service: 'max', chatId, messageId: 'max:' + idBase + ':' + index,
          author: typeof item.author === 'string' ? item.author : '',
          timestamp, dayOnly: item.dayOnly === true, text, links: __chatHubMaxLinks(text)
        })
      }
      return { messages, excluded, uncertain }
    }
    // Explicit safety guard; reaching it is partial, never source EOF.
    const maxCollectedOccurrences = 100000
    let steps = 0
    let stopReason = null
    let previousTop = null
    const recentPositions = []
    let stalled = 0
    let firstWindow = null
    let coverage = 'window'
    let scrollerTrace = null
    let timeoutFailure = null
    // Если копия не открыла чат или не отрисовала ленту, живая вьюха того же
    // чата — единственный честный источник: она читается без переключений.
    const pushLiveFallback = async (code, diagValue) => {
      const frame = await readLiveFrame(title)
      if (!frame || frame.ok !== true || !Array.isArray(frame.messages) || !frame.messages.length) return false
      const builtFallback = buildMessages(frame.messages)
      if (!builtFallback.messages.length) return false
      const reasons = ['MAX_LIVE_VIEW_FALLBACK']
      if (code) reasons.push(code)
      if (builtFallback.uncertain) reasons.push('MAX_TIMESTAMP_UNCERTAIN')
      // Wire-режим: main берёт сообщения только из кадров. Окно живой вьюхи
      // отправляется первым кадром, иначе данные остались бы лишь в отчёте.
      if (wireSession) {
        const observationWindow = {
          index: Number(wireSession.published) || 0,
          position: null, positionKind: 'unknown',
          messages: frame.messages.slice(0, 2048),
          excludedAfterCutoff: builtFallback.excluded,
          originalOrderingIncomplete: true,
          unsupportedFields: false
        }
        wireSession.published = observationWindow.index + 1
        wireSession.queue.push({ seq: ++wireSession.seq, messages: builtFallback.messages,
          observationWindow, overlapEvidence: [] })
        while (runCurrent() && wireSession.queue.length >= 1) await new Promise(resolve => setTimeout(resolve, 50))
      }
      await push(chat, 'ok', null, builtFallback.messages, null, diagValue, 'window', {
        acquisition: 'unknown', reasons,
        counts: { saved: builtFallback.messages.length, excludedAfterCutoff: builtFallback.excluded, uncertainTimestamp: builtFallback.uncertain }
      })
      const line = 'MAX: живая вьюха отдала ' + builtFallback.messages.length + ' сообщений вместо ошибки ' + code
      if (!report.notes.includes(line)) report.notes.push(line)
      return true
    }
    const failChat = async (code, detail, diagValue) => {
      if (await pushLiveFallback(code, diagValue)) return
      await push(chat, 'error', code, null, detail, diagValue)
    }
    const title = String(chat && chat.title != null ? chat.title : '').trim()
    if (!title) { await push(chat, 'error', 'CHAT_NOT_FOUND'); continue }
    const expectedPath = __chatHubMaxPinnedPath(chat && chat.url)
    let switched = null
    // Export-копия создана с src=pin.url: если она уже стоит на точном пути
    // пина, клик по строке (в копии списка может не быть) и повторный loadURL
    // того же адреса не нужны. Ждём заголовок и ленту уже открытого чата.
    let directExport = false
    if (picked.source === 'export' && expectedPath) {
      const identity = await evalChat(__chatHubMaxChatIdentity, 'switch')
      if (isChatTimeout(identity)) { await timeoutPush(identity); continue }
      if (identity && identity.pathname === expectedPath) {
        const waited = await __chatHubMaxWaitSwitch(wv, title, deadline, runCurrent)
        if (!runCurrent()) return JSON.stringify(report)
        if (isChatTimeout(waited)) { await timeoutPush(waited); continue }
        if (waited && waited.ok === true && waited.pathname === expectedPath) {
          switched = waited
          directExport = true
        }
      }
    }
    // Переключение — клик по button.cell, как в проверенном коннекторе MAX.
    // Неоднозначность и отсутствие строки — разные коды, клика нет.
    if (!switched) {
      const opened = await evalChat(__chatHubMaxClickRow, 'switch', title,
        typeof maxRemoteTitleFor === 'function'
          ? maxRemoteTitleFor({ id: chat.pinId, url: chat.url })
          : String((state.maxRemoteTitle || {})[chat.pinId] || ''))
      if (isChatTimeout(opened)) { await timeoutPush(opened); continue }
      if (!opened || opened.ok !== true) {
        if (opened && opened.code === 'MULTIPLE_CHATS') { await push(chat, 'error', 'MULTIPLE_CHATS'); continue }
        // Virtualized lists may not contain an authorized pinned chat. Navigate
        // only to its exact MAX path, then verify both pathname and header before
        // reading anything; never guess among ambiguous rows.
        if (!expectedPath || !runCurrent()) { await failChat('CHAT_NOT_FOUND'); continue }
        const roots = await __chatHubMaxReloadHistory(wv, chat.url, historyWaitMs, deadline)
        if (!runCurrent()) return JSON.stringify(report)
        if (isChatTimeout(roots)) { await timeoutPush(roots); continue }
        if (!(Number(roots) > 0)) { await failChat('CHAT_NOT_FOUND'); continue }
        switched = await __chatHubMaxWaitSwitch(wv, title, deadline, runCurrent)
        if (!runCurrent()) return JSON.stringify(report)
        if (isChatTimeout(switched)) { await timeoutPush(switched); continue }
        if (!switched || switched.ok !== true || switched.pathname !== expectedPath) {
          await push(chat, 'error', 'MAX_IDENTITY_CHANGED'); continue
        }
      } else {
        switched = await __chatHubMaxWaitSwitch(wv, title, deadline, runCurrent)
      }
    }
    if (!runCurrent()) return JSON.stringify(report)
    if (isChatTimeout(switched)) { await timeoutPush(switched); continue }
    if (!switched || switched.ok !== true) {
      await failChat('SWITCH_TIMEOUT', {
        expected: title,
        actual: switched && typeof switched.actual === 'string' ? switched.actual : ''
      })
      continue
    }
    // MAX дорисовывает ленту после внутренней навигации не мгновенно: короткая
    // пауза только при реальной смене пути, чтобы не прочитать прошлое окно.
    if (switched.pathname && switched.pathname !== original.pathname) {
      const pause = await __chatHubMaxDelay(250, deadline, 'switch')
      if (!runCurrent()) return JSON.stringify(report)
      if (isChatTimeout(pause)) { await timeoutPush(pause); continue }
    }
    // Лента могла не отрисоваться вовсе. Один перезагруз URL пина и одно
    // повторное ожидание (не цикл): пустая лента — отдельный код, а не
    // MALFORMED_DOM/CHAT_NOT_FOUND.
    let roots = await __chatHubMaxHistoryRoots(wv, deadline)
    if (!runCurrent()) return JSON.stringify(report)
    if (isChatTimeout(roots)) { await timeoutPush(roots); continue }
    // Прямая export-навигация уже открыла чат: даём ленте домонтироваться,
    // не перезагружая тот же URL. Перезагруз остаётся запасным путём.
    if (roots === 0 && directExport) {
      roots = await __chatHubMaxWaitHistory(wv, historyWaitMs, deadline)
      if (!runCurrent()) return JSON.stringify(report)
      if (isChatTimeout(roots)) { await timeoutPush(roots); continue }
    }
    if (roots === 0) roots = await __chatHubMaxReloadHistory(wv, chat && chat.url, historyWaitMs, deadline)
    if (!runCurrent()) return JSON.stringify(report)
    if (isChatTimeout(roots)) { await timeoutPush(roots); continue }
    if (roots === 0) {
      await failChat('HISTORY_ROOT_MISSING')
      continue
    }
    // Лента: в документе MAX два '.scrollable.scrollListScrollable' — список
    // чатов (индекс 0, без сообщений) и лента (индекс 1, с .messageWrapper).
    // Контейнеров нет вовсе — прежнее однооконное чтение (разметка без
    // виртуализации), покрытие остаётся 'window'.
    // Ждём отрисовку: сразу после переключения виртуализованный список отдаёт
    // прошлое окно или пустой контейнер, и первое чтение теряет сообщения.
    let feedMetrics = await evalChat(__chatHubMaxFeedMetrics, 'feed_read')
    if (isChatTimeout(feedMetrics)) { await timeoutPush(feedMetrics); continue }
    // NO_SCROLLERS — разметка без прокручиваемого контейнера (legacy): ждать
    // нечего. Пустой/недорисованный контейнер — наоборот, повод подождать.
    if (feedMetrics && feedMetrics.code !== 'NO_SCROLLERS' &&
        (!feedMetrics.ok || Number(feedMetrics.wrapperCount) === 0)) {
      const settle = await waitFeedStable(feedMetrics && feedMetrics.code === 'HISTORY_ROOT_MISSING' ? 1500 : 4000, 1)
      if (settle.timeout) { await timeoutPush(settle.timeout); continue }
      if (settle.ok) feedMetrics = { ok: true, ...settle.state }
      else feedMetrics = await evalChat(__chatHubMaxFeedMetrics, 'feed_read')
      if (isChatTimeout(feedMetrics)) { await timeoutPush(feedMetrics); continue }
    }
    if (feedMetrics && feedMetrics.ok !== true && feedMetrics.code === 'HISTORY_ROOT_MISSING') {
      await failChat('HISTORY_ROOT_MISSING')
      continue
    }
    // Чат мог открыться на якоре последнего прочитанного: в DOM старая
    // страница, а новейшие сообщения не загружены. До чтения уходим на
    // новейший край явной командой «В конец», иначе обход примет старую
    // страницу за всю историю и потеряет свежий хвост.
    let newestEdgeFrames = []
    if (feedMetrics && feedMetrics.ok === true) {
      const jump = await jumpToNewest(feedMetrics)
      if (jump.timeout) { await timeoutPush(jump.timeout); continue }
      if (jump.metrics) feedMetrics = jump.metrics
      if (Array.isArray(jump.frames)) newestEdgeFrames = jump.frames
    }
    const measured = !!(feedMetrics && feedMetrics.ok === true)
    // A DOM boundary or legacy depth cannot prove source EOF/snapshot, но саму
    // границу глубины main передаёт (windowStartMs): по ней видно, что окно
    // дошло до запрошенной глубины, и обход можно не продолжать.
    const windowStartMs = request && Number.isFinite(request.windowStartMs) ? Number(request.windowStartMs) : null
    // DOM-диагностику берём только у первого прочитанного MAX-чата: она
    // отвечает на вопрос «какие капсулы и мета реально в DOM».
    let diag = null
    // Only a unique proper suffix/prefix alignment with at least two distinct
    // full-record anchors is used. A whole-window match or multiple alignments
    // is ambiguous, so all observations are retained. This is a model-based
    // inference, not proof of MAX source identity or snapshot consistency.
    const collected = []
    const overlapEvidence = []
    const observationWindows = []
    let excludedWindowObservations = 0
    let unsupportedFieldsSeen = false
    let observedPosition = null
    let previousWindow = null
    let observedCount = 0
    let observedChars = 0
    let ambiguousOverlap = false
    const keyOf = item => JSON.stringify([item.date, item.time, item.dayOnly, item.author, item.text])
    // Дедуп по содержимому: даже если перекрытие окон не доказано (ambiguousOverlap),
    // одно и то же сообщение не должно попасть в выгрузку дважды. Совпадение
    // ключа при неподтверждённом перекрытии остаётся честным сигналом неполноты.
    const seenKeys = new Set()
    const addWindow = windowData => {
      const rawItems = Array.isArray(windowData && windowData.messages) ? windowData.messages : []
      const items = rawItems.filter(item => item && typeof item === 'object')
      observedCount += rawItems.length
      const excluded = Number.isSafeInteger(windowData && windowData.excludedAfterCutoff) ? windowData.excludedAfterCutoff : 0
      excludedWindowObservations += excluded
      if (windowData && windowData.unsupportedFields === true) unsupportedFieldsSeen = true
      observationWindows.push({ index: observationWindows.length, position: observedPosition,
        positionKind: observedPosition === null ? 'unknown' : 'scroll_reply', messages: rawItems.slice(),
        excludedAfterCutoff: excluded, originalOrderingIncomplete: excluded > 0,
        unsupportedFields: !!(windowData && windowData.unsupportedFields === true) })
      let overlap = 0
      if (previousWindow && items.length) {
        const prev = previousWindow.map(keyOf)
        const next = items.map(keyOf)
        const matches = []
        for (let n = 1; n <= Math.min(prev.length, next.length); n += 1) {
          if (prev.slice(prev.length - n).every((key, index) => key === next[index])) matches.push(n)
        }
        if (matches.length === 1 && matches[0] < prev.length && matches[0] < next.length &&
            new Set(next.slice(0, matches[0])).size >= 2) {
          overlap = matches[0]
          overlapEvidence.push(items.slice(0, overlap))
        } else {
          ambiguousOverlap = true
        }
      }
      // Хвост окна после доказанного перекрытия: то, что уже видели по ключу
      // содержимого, второй раз в выгрузку не идёт.
      for (const item of items.slice(overlap)) {
        const key = keyOf(item)
        if (seenKeys.has(key)) { ambiguousOverlap = true; continue }
        seenKeys.add(key)
        collected.push(item)
      }
      previousWindow = items
    }
    runToken.readPrefix = () => {
      const pathname = typeof switched.pathname === 'string' ? switched.pathname : ''
      const chatId = __chatHubMaxChatId(chat && chat.url) || pathname
      const messages = []
      for (let index = 0; index < collected.length; index += 1) {
        const item = collected[index]
        const timestamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
        const ms = timestamp ? Date.parse(timestamp) : NaN
        if (item.dayOnly !== true && Number.isFinite(ms) && ms > request.cutoffMs) continue
        const text = typeof item.text === 'string' ? item.text : ''
        messages.push({ service: 'max', chatId, messageId: 'max:' + pathname + ':' + index,
          author: typeof item.author === 'string' ? item.author : '', timestamp,
          dayOnly: item.dayOnly === true, text, links: __chatHubMaxLinks(text) })
      }
      const eligibleEvidence = overlapEvidence.map(window => window.filter(item => {
        const stamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
        const ms = stamp ? Date.parse(stamp) : NaN
        return item.dayOnly === true || !Number.isFinite(ms) || ms <= request.cutoffMs
      }))
      return { pinId: chat.pinId, messages, overlapEvidence: eligibleEvidence,
        observationJournal: { schemaVersion: 1, identity: 'unproven', cutoffMs: request.cutoffMs,
          cutoffFiltered: true, excludedCountsAreObservations: true, windows: observationWindows.slice() },
        coverage: 'truncated', truncated: true,
        status: 'ok', acquisition: 'partial', reasons: ['MAX_INTERRUPTED', 'MAX_OVERLAP_UNPROVEN']
          .concat(ambiguousOverlap ? ['MAX_OVERLAP_AMBIGUOUS'] : [])
          .concat(unsupportedFieldsSeen ? ['MAX_UNSUPPORTED_FIELDS'] : []),
        eof: { proven: false, method: 'unverified_dom', contractVersion: null },
        snapshot: { proven: false, method: 'unverified_dom' } }
    }
    const publishWindow = async (fromIndex, evidenceIndex) => {
      if (!wireSession) return true
      while (runCurrent() && wireSession.queue.length >= 1) await new Promise(resolve => setTimeout(resolve, 50))
      if (!runCurrent()) return false
      const pathname = typeof switched.pathname === 'string' ? switched.pathname : ''
      const chatId = __chatHubMaxChatId(chat && chat.url) || pathname
      const messages = []
      for (let index = fromIndex; index < collected.length; index += 1) {
        const item = collected[index]
        const timestamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
        const ms = timestamp ? Date.parse(timestamp) : NaN
        if (item.dayOnly !== true && Number.isFinite(ms) && ms > request.cutoffMs) continue
        const text = typeof item.text === 'string' ? item.text : ''
        messages.push({ service: 'max', chatId, messageId: 'max:' + pathname + ':' + index,
          author: typeof item.author === 'string' ? item.author : '', timestamp,
          dayOnly: item.dayOnly === true, text, links: __chatHubMaxLinks(text) })
      }
      const evidence = overlapEvidence.slice(evidenceIndex).map(window => window.filter(item => {
        const stamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
        const ms = stamp ? Date.parse(stamp) : NaN
        return item.dayOnly === true || !Number.isFinite(ms) || ms <= request.cutoffMs
      }))
      wireSession.queue.push({ seq: ++wireSession.seq, messages,
        observationWindow: observationWindows[observationWindows.length - 1], overlapEvidence: evidence })
      wireSession.published = observationWindows.length
      return true
    }
    // Чтение окна, дождавшись перерисовки. previousKey — окно прошлого шага:
    // пока ключ не изменился, лента показывает прошлый экран, и повторное
    // чтение не считается прогрессом. Бюджет ограничен, чтобы зависший
    // виртуализатор не держал шаг до общего таймаута чата.
    const readStableFrame = async (previousKey, requireChange, budgetMs) => {
      const until = Math.min(deadline, Date.now() + (Number(budgetMs) > 0 ? Number(budgetMs) : 4000))
      let frame = null
      let state = null
      for (;;) {
        const withDiag = !diagSeen
        const stable = await waitFeedStable(1200, 1)
        if (stable.timeout) return { timeout: stable.timeout }
        if (stable.ok) state = stable.state
        const raw = await evalChat(__chatHubMaxReadWindow, 'feed_read', withDiag)
        if (isChatTimeout(raw)) return { timeout: raw }
        frame = sanitizeFrame(raw)
        if (withDiag && frame && frame.ok === true && frame.diag && typeof frame.diag === 'object') {
          diag = frame.diag
          diagSeen = true
        }
        if (frame && frame.ok === true) {
          // Виртуализованная лента обязана показать другое окно после
          // прокрутки; полностью отрисованная законно показывает то же самое.
          if (!requireChange || !previousKey || __chatHubMaxWindowKey(frame) !== previousKey) return { frame, state }
        }
        if (Date.now() >= until) return { frame, state, stale: true }
        const left = Math.min(150, until - Date.now())
        if (left <= 0) return { frame, state, stale: true }
        const pause = await __chatHubMaxDelay(left, deadline, 'feed_read')
        if (isChatTimeout(pause)) return { timeout: pause }
      }
    }
    // Добавление сообщений кадра без перекрытия: только новые ключи содержимого.
    // Порядок collected остаётся порядком обхода; мост ниже всё равно строит
    // единое хронологическое окно.
    const appendUnseen = frame => {
      const items = Array.isArray(frame && frame.messages) ? frame.messages : []
      let added = 0
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const key = keyOf(item)
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        collected.push(item)
        added += 1
      }
      return added
    }
    // Кадр обхода: наблюдение в журнал + новые сообщения. Отдельно от addWindow,
    // потому что при догрузке старых страниц перекрытие с предыдущим окном
    // намеренно не вычисляется — оно не доказывает ни непрерывность, ни разрыв.
    const appendFrame = frame => {
      const rawItems = Array.isArray(frame && frame.messages) ? frame.messages : []
      const added = appendUnseen(frame)
      observedCount += rawItems.length
      const excluded = Number.isSafeInteger(frame && frame.excludedAfterCutoff) ? frame.excludedAfterCutoff : 0
      excludedWindowObservations += excluded
      if (frame && frame.unsupportedFields === true) unsupportedFieldsSeen = true
      let chars = Infinity
      try { chars = JSON.stringify(rawItems).length } catch (e) {}
      observedChars += chars
      if (added > 0) {
        observationWindows.push({ index: observationWindows.length, position: observedPosition,
          positionKind: observedPosition === null ? 'unknown' : 'scroll_reply', messages: rawItems.slice(),
          excludedAfterCutoff: excluded, originalOrderingIncomplete: excluded > 0,
          unsupportedFields: !!(frame && frame.unsupportedFields === true) })
      }
      return added
    }
    // MAX может держать в DOM все уже загруженные сообщения, поэтому совпадение
    // окна у верха и низа ещё не доказывает конец истории: старые страницы
    // догружаются только при движении вверх от нижнего края. Проверяем это
    // отдельным проходом снизу вверх. Рост окна — доказательство, что история
    // была недогружена; отсутствие роста оставляет прежний static-результат.
    const loadOlderHistory = async () => {
      const outcome = { grew: false, topReached: false, depthReached: false, stopReason: null, steps: 0, timeout: null, aborted: false }
      const bottom = await evalChat(__chatHubMaxScrollFeedTo, 'scroll', Number.MAX_SAFE_INTEGER)
      if (isChatTimeout(bottom)) { outcome.timeout = bottom; return outcome }
      const bottomSettle = await waitFeedStable(2500, 1)
      if (bottomSettle.timeout) { outcome.timeout = bottomSettle.timeout; return outcome }
      let stagnant = 0
      let stuck = 0
      let topNudges = 0
      for (let step = 0; step < 400; step += 1) {
        outcome.steps = step + 1
        const metrics = await evalChat(__chatHubMaxFeedMetrics, 'feed_read')
        if (isChatTimeout(metrics)) { outcome.timeout = metrics; return outcome }
        if (!metrics || metrics.ok !== true) { outcome.stopReason = 'MAX_METRICS_UNAVAILABLE'; break }
        const read = await readStableFrame('', false, 1500)
        if (read.timeout) { outcome.timeout = read.timeout; return outcome }
        const frame = read.frame
        if (!frame || frame.ok !== true) {
          outcome.stopReason = frame && frame.code === 'MAX_RESOURCE_LIMIT' ? 'MAX_RESOURCE_LIMIT' : 'MAX_WINDOW_UNAVAILABLE'
          break
        }
        const frameLength = Array.isArray(frame.messages) ? frame.messages.length : 0
        let frameChars = Infinity
        try { frameChars = JSON.stringify(frame.messages || []).length } catch (e) {}
        if (frameLength > 2048 || observedCount + frameLength > maxCollectedOccurrences ||
            frameChars > 1000000 || observedChars + frameChars > 20000000) {
          outcome.stopReason = 'MAX_RESOURCE_LIMIT'
          break
        }
        const before = collected.length, evidenceBefore = overlapEvidence.length
        const added = appendFrame(frame)
        if (added > 0) {
          outcome.grew = true
          stagnant = 0
          if (!await publishWindow(before, evidenceBefore)) { outcome.aborted = true; return outcome }
        } else stagnant += 1
        if (Number.isFinite(windowStartMs)) {
          let oldest = null
          for (const item of frame.messages) {
            const stamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
            const ms = stamp ? Date.parse(stamp) : NaN
            if (Number.isFinite(ms) && (oldest === null || ms < oldest)) oldest = ms
          }
          if (oldest !== null && oldest <= windowStartMs) { outcome.depthReached = true; break }
        }
        const top = Number(metrics.scrollTop) || 0
        const height = Number(metrics.clientHeight) || 0
        if (top <= 0) {
          // Верх достигнут: два одинаковых чтения закрывают обход. Если до
          // этого страницы росли, один контрольный цикл вниз-вверх проверяет,
          // не осталось ли ещё незагруженной страницы у верхней границы.
          if (stagnant >= 2) {
            if (outcome.grew && topNudges < 2) {
              topNudges += 1
              stagnant = 0
              const down = await evalChat(__chatHubMaxScrollFeedTo, 'scroll', Number(metrics.scrollHeight) || 0)
              if (isChatTimeout(down)) { outcome.timeout = down; return outcome }
              const downSettle = await waitFeedStable(1200, 1)
              if (downSettle.timeout) { outcome.timeout = downSettle.timeout; return outcome }
              const up = await evalChat(__chatHubMaxScrollFeedTo, 'scroll', 0)
              if (isChatTimeout(up)) { outcome.timeout = up; return outcome }
              observedPosition = up && Number.isFinite(up.scrollTop) ? up.scrollTop : 0
              const upSettle = await waitFeedStable(1200, 1)
              if (upSettle.timeout) { outcome.timeout = upSettle.timeout; return outcome }
              continue
            }
            outcome.topReached = true
            break
          }
        } else {
          const nextTop = Math.max(0, top - height * 0.85)
          const moved = await evalChat(__chatHubMaxScrollFeedTo, 'scroll', nextTop)
          if (isChatTimeout(moved)) { outcome.timeout = moved; return outcome }
          const afterTop = moved && Number.isFinite(moved.scrollTop) ? moved.scrollTop : null
          observedPosition = afterTop
          // Пока позиция движется вверх, отсутствие новых сообщений — не
          // застой: MAX догружает страницу ближе к верхней границе.
          if (afterTop !== null && afterTop >= top - 0.5) stuck += 1
          else stuck = 0
          if (stuck >= 3) { outcome.stopReason = 'MAX_SCROLL_STALLED'; break }
          const settle = await waitFeedStable(1200, 1)
          if (settle.timeout) { outcome.timeout = settle.timeout; return outcome }
        }
      }
      return outcome
    }
    // Хвост из живой вьюхи: сообщения, которых нет в окне копии. Дубликаты
    // отсекаются тем же ключом содержимого, что и перекрытие окон.
    let liveMerged = 0
    let liveFallback = false
    let fallbackCause = null
    const mergeLiveTail = async () => {
      const frame = await readLiveFrame(switched && switched.title)
      if (!frame || frame.ok !== true) return
      if (!collected.length) {
        fallbackCause = stopReason
        firstWindow = frame
        addWindow(frame)
        liveFallback = true
        stopReason = null
        coverage = 'window'
        if (!await publishWindow(0, 0)) return
        return
      }
      const before = collected.length, evidenceBefore = overlapEvidence.length
      addWindow(frame)
      liveMerged = collected.length - before
      if (liveMerged > 0) await publishWindow(before, evidenceBefore)
    }
    let scanCoveredWindow = false
    let emptyWindowConfirmed = false
    if (measured) {
      // Исходная позиция: после обхода вернём её (best effort).
      const originalTop = Number(feedMetrics.scrollTop) || 0
      // В узкой панели в DOM только окно вокруг scrollTop — начинаем с начала.
      const reset = await evalChat(__chatHubMaxScrollFeedTo, 'scroll', 0)
      if (isChatTimeout(reset)) { await timeoutPush(reset); continue }
      observedPosition = reset && Number.isFinite(reset.scrollTop) ? reset.scrollTop : null
      // Ждём перерисовку на верхнюю позицию: иначе первое чтение вернёт окно,
      // которое было на экране до прокрутки.
      const startSettle = await waitFeedStable(2500, 1)
      if (startSettle.timeout) { await timeoutPush(startSettle.timeout); continue }
      // Метрики до первого шага: позиция, высоты ленты и окна, число обёрток.
      let traceBefore = null
      let traceAfter = null
      if (!traceSeen) {
        const startMetrics = await evalChat(__chatHubMaxFeedMetrics, 'feed_read')
        if (isChatTimeout(startMetrics)) { await timeoutPush(startMetrics); continue }
        if (startMetrics && startMetrics.ok === true) traceBefore = startMetrics
      }
      let reachedBottom = false
      let staticState = null
      let previousKey = ''
      let feedMode = 'unknown'
      let firstFrameDone = false
      let probeWindowKey = ''
      let probeWindowFrame = null
      // Проверка виртуализации: окно на верхней позиции и окно у низа. Одно и
      // то же окно — лента отрисована целиком, обход не нужен. Разное — в DOM
      // только окно вокруг scrollTop, и каждый шаг обязан дождаться
      // перерисовки, иначе чтение возвращает прошлый экран.
      // Первое окно сохраняем сразу: даже если лента исчезнет на прокрутке,
      // прочитанное не теряется.
      const firstRead = await readStableFrame('', false)
      if (firstRead.timeout) timeoutFailure = firstRead.timeout
      const firstState = firstRead.state
      const firstFrame = firstRead.frame
      const firstKey = firstFrame && firstFrame.ok === true ? __chatHubMaxWindowKey(firstFrame) : ''
      if (!timeoutFailure && firstFrame && firstFrame.ok === true) {
        firstWindow = firstFrame
        previousKey = firstKey
        let firstChars = Infinity
        try { firstChars = JSON.stringify(firstFrame.messages || []).length } catch (e) {}
        if ((Array.isArray(firstFrame.messages) && firstFrame.messages.length > 2048) || firstChars > 1000000) {
          stopReason = 'MAX_RESOURCE_LIMIT'
        } else {
          if (!diagSeen && firstFrame.diag && typeof firstFrame.diag === 'object') {
            diag = firstFrame.diag
            diagSeen = true
          }
          observedChars += firstChars
          const firstCollected = collected.length, firstEvidence = overlapEvidence.length
          addWindow(firstFrame)
          if (!await publishWindow(firstCollected, firstEvidence)) return JSON.stringify(report)
          // Возврат к началу мог выгрузить новейшую страницу из DOM. Кадр,
          // прочитанный сразу после перехода «В конец», сохраняем до обхода.
          for (const edgeFrame of newestEdgeFrames) {
            const edgeBefore = collected.length, edgeEvidence = overlapEvidence.length
            const edgeAdded = appendFrame(edgeFrame)
            if (edgeAdded > 0 && !await publishWindow(edgeBefore, edgeEvidence)) return JSON.stringify(report)
          }
          firstFrameDone = true
        }
      }
      if (!timeoutFailure && !stopReason && firstKey && firstState && firstState.clientHeight > 0) {
        if (firstState.scrollTop + firstState.clientHeight < firstState.scrollHeight - 2) {
          const probeScroll = await evalChat(__chatHubMaxScrollFeedTo, 'scroll', firstState.scrollHeight)
          if (isChatTimeout(probeScroll)) timeoutFailure = probeScroll
          else {
            const probeSettle = await waitFeedStable(2500, 1)
            if (probeSettle.timeout) timeoutFailure = probeSettle.timeout
            // Ждём именно смену содержимого: у виртуализованной ленты
            // метрики после scrollTop меняются раньше, чем перерисуется окно.
            const probeRead = await readStableFrame(firstKey, true, 1500)
            if (probeRead.timeout) timeoutFailure = probeRead.timeout
            const probeKey = probeRead.frame && probeRead.frame.ok === true ? __chatHubMaxWindowKey(probeRead.frame) : ''
            probeWindowKey = probeKey
            probeWindowFrame = probeRead.frame && probeRead.frame.ok === true ? probeRead.frame : null
            if (probeKey && probeKey !== firstKey) feedMode = 'virtual'
            else if (probeKey && probeKey === firstKey) {
              feedMode = 'static'
              reachedBottom = true
              scanCoveredWindow = true
              staticState = probeRead.state || firstState
            }
          }
        } else {
          feedMode = 'static'
          reachedBottom = true
          scanCoveredWindow = true
          staticState = firstState
        }
      }
      if (feedMode === 'virtual' && !timeoutFailure) {
        const back = await evalChat(__chatHubMaxScrollFeedTo, 'scroll', 0)
        if (isChatTimeout(back)) timeoutFailure = back
        observedPosition = back && Number.isFinite(back.scrollTop) ? back.scrollTop : 0
        // Возврат к началу тоже должен отрисоваться: иначе первый шаг обхода
        // прочитает окно низа, приняв его за начало ленты.
        if (!timeoutFailure) {
          const sync = await readStableFrame('', false, 1500)
          if (sync.timeout) timeoutFailure = sync.timeout
          if (sync.frame && sync.frame.ok === true) {
            const syncKey = __chatHubMaxWindowKey(sync.frame)
            // Окно у верха и у низа совпало после повторного чтения: это не
            // виртуализатор, а целиком отрисованный загруженный набор. Такое
            // бывает, когда между двумя пробами MAX догрузил страницу.
            // Верхнее окно может быть надмножеством нижнего: между пробами
            // MAX догрузил страницу, и теперь весь загруженный набор в DOM.
            const syncKeys = new Set((Array.isArray(sync.frame.messages) ? sync.frame.messages : []).map(keyOf))
            const syncHasProbe = probeWindowFrame && Array.isArray(probeWindowFrame.messages) &&
              sync.frame.messages.length >= probeWindowFrame.messages.length &&
              probeWindowFrame.messages.every(item => syncKeys.has(keyOf(item)))
            if ((syncKey && probeWindowKey && syncKey === probeWindowKey) || syncHasProbe) {
              feedMode = 'static'
              reachedBottom = true
              scanCoveredWindow = true
              staticState = sync.state || firstState
              firstWindow = sync.frame
              const before = collected.length, evidenceBefore = overlapEvidence.length
              const added = appendFrame(sync.frame)
              if (added > 0 && !await publishWindow(before, evidenceBefore)) return JSON.stringify(report)
            } else {
              previousKey = syncKey
            }
          }
        }
      }
      // Совпадение окон у верха и низа не отличает «вся история в DOM» от
      // «загружена только первая страница». У полной страницы MAX проверяем
      // движением вверх, догружаются ли старые страницы.
      if (feedMode === 'static' && reachedBottom && firstFrameDone && !timeoutFailure && !stopReason) {
        const state = staticState || firstState
        const pageFull = state && Number(state.wrapperCount) >= MAX_FEED_PAGE_HINT
        const scrollable = state && Number(state.scrollHeight) > Number(state.clientHeight) + 2
        if (pageFull && scrollable) {
          const load = await loadOlderHistory()
          steps += load.steps
          if (load.aborted) return JSON.stringify(report)
          if (load.grew) {
            // Догрузка отменила прежний static-вывод: покрытие окна теперь
            // определяется только результатом прохода снизу вверх.
            scanCoveredWindow = false
            if (load.timeout) timeoutFailure = load.timeout
            if (load.stopReason) stopReason = load.stopReason
            if (load.depthReached || load.topReached) scanCoveredWindow = true
            reachedBottom = !load.timeout && !load.stopReason && (load.depthReached || load.topReached)
          } else {
            // Старые страницы не появились: прежний static-результат верен.
            reachedBottom = true
            scanCoveredWindow = true
          }
        } else {
          scanCoveredWindow = true
        }
      }
      // Потолок шагов — страховка от бесконечно растущей ленты; обход
      // заканчивается доказанным низом или границей глубины гораздо раньше.
      for (let step = 0; step < 400; step += 1) {
        steps = step + 1
        // Лента отрисована целиком (окно у низа совпало с первым): обхода нет,
        // прочитанное окно уже содержит всю ленту.
        if (step === 0 && firstFrameDone && feedMode === 'static') { reachedBottom = true; break }
        const identity = await evalChat(__chatHubMaxChatIdentity, 'feed_identity')
        if (isChatTimeout(identity)) { timeoutFailure = identity; break }
        if (!identity || identity.code || identity.title !== switched.title || identity.pathname !== switched.pathname) {
          stopReason = 'MAX_IDENTITY_CHANGED'
          identityChanged = true
          break
        }
        const reuseFirst = step === 0 && firstFrameDone
        let frame = reuseFirst ? firstWindow : null
        let read = null
        if (!reuseFirst) {
          read = await readStableFrame(previousKey, feedMode === 'virtual')
          if (read.timeout) { timeoutFailure = read.timeout; break }
          frame = read.frame
        }
        const afterIdentity = await evalChat(__chatHubMaxChatIdentity, 'feed_identity')
        if (isChatTimeout(afterIdentity)) { timeoutFailure = afterIdentity; break }
        if (!afterIdentity || afterIdentity.code || afterIdentity.title !== switched.title || afterIdentity.pathname !== switched.pathname) {
          stopReason = 'MAX_IDENTITY_CHANGED'
          identityChanged = true
          break
        }
        if (step === 0) firstWindow = frame
        if (!frame || frame.ok !== true) { stopReason = frame && frame.code === 'MAX_RESOURCE_LIMIT' ? 'MAX_RESOURCE_LIMIT' : 'MAX_WINDOW_UNAVAILABLE'; break }
        let added = 0
        if (!reuseFirst) {
          const frameKey = __chatHubMaxWindowKey(frame)
          // Окно не изменилось после прокрутки: виртуализатор не дорисовал
          // хвост. Это не конец ленты — это честно неполный обход.
          if (read.stale && previousKey && frameKey === previousKey) { stopReason = 'MAX_WINDOW_UNSTABLE'; break }
          previousKey = frameKey
          const frameLength = Array.isArray(frame.messages) ? frame.messages.length : 0
          let frameChars = Infinity
          try { frameChars = JSON.stringify(frame.messages || []).length } catch (e) {}
          if (frameLength > 2048 || observedCount + frameLength > maxCollectedOccurrences ||
              frameChars > 1000000 || observedChars + frameChars > 20000000) {
            stopReason = 'MAX_RESOURCE_LIMIT'
            break
          }
          if (!diagSeen && frame.diag && typeof frame.diag === 'object') {
            diag = frame.diag
            diagSeen = true
          }
          observedChars += frameChars
          const collectedBefore = collected.length, evidenceBefore = overlapEvidence.length
          const windowBefore = collected.length
          addWindow(frame)
          added = collected.length - windowBefore
          if (!await publishWindow(collectedBefore, evidenceBefore)) return JSON.stringify(report)
        }
        const state = reuseFirst ? firstState : read.state
        if (!state || state.clientHeight <= 0) { stopReason = 'MAX_METRICS_UNAVAILABLE'; break }
        const top = state.scrollTop
        const height = state.clientHeight
        const total = state.scrollHeight
        if (top + height >= total - 2) {
          // Подтверждение низа: после паузы высота могла вырасти (MAX
          // догружает хвост), и преждевременный «низ» терял свежие сообщения.
          const settle = await waitFeedStable(800, 1)
          if (settle.timeout) { timeoutFailure = settle.timeout; break }
          const after = settle.state
          if (!after || after.clientHeight <= 0) { stopReason = 'MAX_METRICS_UNAVAILABLE'; break }
          if (after.scrollHeight <= total + 2 && after.scrollTop + after.clientHeight >= after.scrollHeight - 2) {
            reachedBottom = true
            // Обход шёл сверху вниз от самой старой загруженной точки: низ
            // достигнут, значит запрошенное окно пройдено целиком.
            scanCoveredWindow = true
            break
          }
        }
        if (previousTop !== null && Math.abs(top - previousTop) > 0.5 && recentPositions.some(value => Math.abs(value - top) <= 0.5)) {
          stopReason = 'MAX_SCROLL_CYCLE'
          break
        }
        recentPositions.push(top)
        if (recentPositions.length > 12) recentPositions.shift()
        // Застой — только когда не двигается ни позиция, ни окно.
        stalled = previousTop !== null && top <= previousTop + 0.5 && added === 0 ? stalled + 1 : 0
        previousTop = top
        if (stalled >= 3) { stopReason = 'MAX_SCROLL_STALLED'; break }
        const moved = await evalChat(__chatHubMaxScrollFeedTo, 'scroll', top + height * 0.9)
        if (isChatTimeout(moved)) { timeoutFailure = moved; break }
        observedPosition = moved && Number.isFinite(moved.scrollTop) ? moved.scrollTop : null
        if (step === 0 && traceBefore && !traceAfter) {
          const afterMetrics = await evalChat(__chatHubMaxFeedMetrics, 'feed_read')
          if (isChatTimeout(afterMetrics)) { timeoutFailure = afterMetrics; break }
          traceAfter = afterMetrics && afterMetrics.ok === true ? afterMetrics : state
        }
      }
      // Preserve a prefix if the guest times out after a successful window.
      // This does not cancel an already running executeJavaScript promise.
      if (timeoutFailure) {
        if (collected.length === 0) {
          await mergeLiveTail()
          if (!collected.length) {
            if (remaining() > 0) await evalChat(__chatHubMaxScrollFeedTo, 'scroll', originalTop)
            await timeoutPush(timeoutFailure)
            continue
          }
        }
        stopReason = 'MAX_CHAT_TIMEOUT'
      }
      if (stopReason && collected.length === 0) {
        await mergeLiveTail()
        if (!collected.length) {
          if (!identityChanged && runCurrent() && remaining() > 0) await evalChat(__chatHubMaxScrollFeedTo, 'scroll', originalTop)
          await push(chat, 'error', stopReason, null, null, diag)
          continue
        }
      }
      // Первое окно не прочиталось — прежние коды, частичной выдачи нет.
      if (!firstWindow || firstWindow.ok !== true) {
        await mergeLiveTail()
        if (!collected.length) {
          const failure = stopReason || (firstWindow && firstWindow.code === 'HISTORY_EMPTY' ? 'HISTORY_EMPTY' : 'MALFORMED_DOM')
          if (!identityChanged && remaining() > 0) await evalChat(__chatHubMaxScrollFeedTo, 'scroll', originalTop)
          await push(chat, 'error', failure, null, null, diag)
          continue
        }
      }
      // Обход дошёл до низа/глубины, но хвост мог остаться только в живом
      // окне: объединяем его до подсчёта покрытия и диапазона.
      if (!liveFallback) await mergeLiveTail()
      // Самый старый timestamp собранного: по нему видно, дошла ли выгрузка
      // до границы глубины.
      let oldest = null
      for (const item of collected) {
        const stamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
        if (!stamp) continue
        const ms = Date.parse(stamp)
        if (!Number.isFinite(ms)) continue
        if (oldest === null || ms < oldest) oldest = ms
      }
      const reachedDepth = Number.isFinite(windowStartMs) && oldest !== null && oldest <= windowStartMs
      // Дойденный низ ленты или подтверждённая граница глубины — доказанная
      // полнота окна. Иначе это возможный срез, и «полным» его называть нельзя.
      if (!liveFallback) coverage = !stopReason && (reachedBottom || reachedDepth) ? 'full' : 'truncated'
      // Пустое окно глубины: обход покрыл запрошенный диапазон, все собранные
      // сообщения старше окна (или новее cutoff), недоказуемых дат нет. Флаг
      // отдельный от coverage: мост должен отличить доказанную пустоту от
      // «сообщений нет, но источник не дочитан».
      if (Number.isFinite(windowStartMs) && scanCoveredWindow && collected.length) {
        let inWindow = false
        let uncertain = false
        for (const item of collected) {
          const stamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
          const ms = stamp ? Date.parse(stamp) : NaN
          if (item.dayOnly === true || !Number.isFinite(ms)) { uncertain = true; break }
          if (ms >= windowStartMs && ms <= request.cutoffMs) { inWindow = true; break }
        }
        if (!inWindow && !uncertain) emptyWindowConfirmed = true
      }
      if (traceBefore && !traceSeen) {
        const after = traceAfter || traceBefore
        scrollerTrace = 'MAX: лента top=' + (Number(traceBefore.scrollTop) || 0) +
          '/sh=' + (Number(traceBefore.scrollHeight) || 0) +
          '/ch=' + (Number(traceBefore.clientHeight) || 0) +
          ' wraps=' + (Number(traceBefore.wrapperCount) || 0) +
          ' → top=' + (Number(after.scrollTop) || 0) +
          '/wraps=' + (Number(after.wrapperCount) || 0) + ', шагов ' + steps + ', собрано ' + collected.length
      }
      if (!identityChanged && remaining() > 0) await evalChat(__chatHubMaxScrollFeedTo, 'scroll', originalTop)
    } else {
      const identity = await evalChat(__chatHubMaxChatIdentity, 'feed_identity')
      if (isChatTimeout(identity)) { await timeoutPush(identity); continue }
      if (!identity || identity.code || identity.title !== switched.title || identity.pathname !== switched.pathname) {
        identityChanged = true
        await push(chat, 'error', 'MAX_IDENTITY_CHANGED')
        continue
      }
      const rawFirst = await evalChat(__chatHubMaxReadWindow, 'feed_read', !diagSeen)
      if (isChatTimeout(rawFirst)) { await timeoutPush(rawFirst); continue }
      firstWindow = sanitizeFrame(rawFirst)
      const afterIdentity = await evalChat(__chatHubMaxChatIdentity, 'feed_identity')
      if (isChatTimeout(afterIdentity)) { await timeoutPush(afterIdentity); continue }
      if (!afterIdentity || afterIdentity.code || afterIdentity.title !== switched.title || afterIdentity.pathname !== switched.pathname) {
        identityChanged = true
        await push(chat, 'error', 'MAX_IDENTITY_CHANGED')
        continue
      }
      if (!diagSeen && firstWindow && firstWindow.diag && typeof firstWindow.diag === 'object') {
        diag = firstWindow.diag
        diagSeen = true
      }
      if (!firstWindow || firstWindow.ok !== true) {
        // Окно не прочиталось: живая вьюха того же чата — независимый шанс.
        await mergeLiveTail()
        if (!collected.length) {
          const failure = firstWindow && firstWindow.code === 'HISTORY_EMPTY' ? 'HISTORY_EMPTY' :
            firstWindow && firstWindow.code === 'MAX_RESOURCE_LIMIT' ? 'MAX_RESOURCE_LIMIT' : 'MALFORMED_DOM'
          await push(chat, failure === 'HISTORY_EMPTY' ? 'skipped' : 'error', failure, null, null, diag)
          continue
        }
      } else {
        let singleChars = Infinity
        try { singleChars = JSON.stringify(firstWindow.messages || []).length } catch (e) {}
        if ((Array.isArray(firstWindow.messages) && firstWindow.messages.length > 2048) || singleChars > 1000000) {
          await push(chat, 'error', 'MAX_RESOURCE_LIMIT')
          continue
        }
        addWindow(firstWindow)
        if (!await publishWindow(0, 0)) return JSON.stringify(report)
        // Метрик ленты нет (нечего прокручивать, документ не отдал размеры):
        // прочитано ровно одно окно. Это не доказанный конец ленты, но и не срез —
        // честное состояние «окно».
        coverage = 'window'
        // Живая вьюха дополняет и одиночное окно: разметка без виртуализации
        // тоже может держать в DOM не весь хвост.
        if (!liveFallback) await mergeLiveTail()
      }
    }
    // Диапазон — по нормализованным timestamp: дата берётся из локальной части
    // (+07:00), а не из UTC, иначе полночь уезжает на предыдущий день.
    let rangeFrom = null
    let rangeTo = null
    for (const item of collected) {
      const stamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
      if (!stamp) continue
      if (rangeFrom === null || stamp < rangeFrom) rangeFrom = stamp
      if (rangeTo === null || stamp > rangeTo) rangeTo = stamp
    }
    const range = rangeFrom && rangeTo ? rangeFrom.slice(0, 10) + '—' + rangeTo.slice(0, 10) : '—'
    const noteLine = 'MAX: собрано ' + collected.length + ' сообщений, шагов ' + steps + ', диапазон ' + range + ', покрытие: ' + coverage
    if (!report.notes.includes(noteLine)) report.notes.push(noteLine)
    if (scrollerTrace) {
      if (!report.notes.includes(scrollerTrace)) report.notes.push(scrollerTrace)
      traceSeen = true
    }
    const built = buildMessages(collected)
    const messages = built.messages
    const excludedAfterCutoff = excludedWindowObservations + built.excluded
    const uncertainTimestamp = built.uncertain
    const reasons = ['MAX_OVERLAP_UNPROVEN']
    if (unsupportedFieldsSeen) reasons.push('MAX_UNSUPPORTED_FIELDS')
    if (ambiguousOverlap) reasons.push('MAX_OVERLAP_AMBIGUOUS')
    if (cutoffMs === null) reasons.push('MAX_CUTOFF_UNAVAILABLE')
    if (uncertainTimestamp) reasons.push('MAX_TIMESTAMP_UNCERTAIN')
    if (stopReason) reasons.push(stopReason)
    // Хвост из живой вьюхи — не доказательство полноты, но и не потеря:
    // в отчёте видно, что окно сшито из двух независимых наблюдений.
    if (liveMerged > 0 && coverage === 'full') coverage = 'truncated'
    if (liveMerged > 0) reasons.push('MAX_LIVE_VIEW_MERGED')
    if (liveFallback) reasons.push('MAX_LIVE_VIEW_FALLBACK')
    if (fallbackCause && fallbackCause !== stopReason && !reasons.includes(fallbackCause)) reasons.push(fallbackCause)
    const eligibleEvidence = overlapEvidence.map(window => window.filter(item => {
      const stamp = __chatHubMaxStamp(item.date, item.time, item.dayOnly)
      const ms = stamp ? Date.parse(stamp) : NaN
      return item.dayOnly === true || !Number.isFinite(ms) || cutoffMs === null || ms <= cutoffMs
    }))
    await push(chat, 'ok', null, messages, null, diag, coverage, {
      acquisition: emptyWindowConfirmed ? 'complete' : (stopReason ? 'partial' : (coverage === 'full' ? 'complete' : 'unknown')), reasons,
      counts: { saved: messages.length, excludedAfterCutoff, uncertainTimestamp }, overlapEvidence: eligibleEvidence,
      ...(emptyWindowConfirmed ? { emptyWindowConfirmed: true } : {}),
      observationJournal: { schemaVersion: 1, identity: 'unproven', cutoffMs: request.cutoffMs,
        cutoffFiltered: true, excludedCountsAreObservations: true, windows: observationWindows.slice() }
    })
  }
  // Вернуть чат, который был открыт до выгрузки: тот же клик по button.cell и
  // проверка заголовка. Ошибки восстановления не валят отчёт. Восстановление
  // тоже ограничено: зависший guest не должен отменять уже завершённый batch.
  try {
    if (original.title && !identityChanged && runCurrent()) {
      const restoreDeadline = Date.now() + chatTimeoutMs
      let current = null
      try {
        current = await json(call(__chatHubMaxChatIdentity), restoreDeadline, 'restore')
      } catch (e) { current = null }
      if (current && current.code === 'MAX_CHAT_TIMEOUT') {
        if (runWindow && runWindow.chathubMaxRunState === runToken) {
          runToken.active = false
          runToken.readPrefix = null
          runWindow.chathubMaxRunState = null
        }
        return JSON.stringify(report)
      }
      if (current && typeof current.title === 'string' && current.title.trim() === original.title) {
        report.restored = true
      } else {
        let back = null
        try { back = await json(call(__chatHubMaxClickRow, original.title, ''), restoreDeadline, 'restore') } catch (e) { back = null }
        if (back && back.ok === true) {
          const waited = await __chatHubMaxWaitSwitch(wv, original.title, restoreDeadline, runCurrent)
          report.restored = !!(waited && waited.ok === true)
        }
      }
    }
  } catch (e) { report.restored = false }
  if (runWindow && runWindow.chathubMaxRunState === runToken) {
    runToken.active = false
    runToken.readPrefix = null
    runWindow.chathubMaxRunState = null
  }
  return JSON.stringify(report)
}

// Точка входа для main: он вызывает сборщик строкой через executeJavaScript,
// поэтому функция обязана быть на window (объявление само туда не попадает).
if (typeof window !== 'undefined') window.__chatHubCollectMaxHistory = __chatHubCollectMaxHistory

/* ---------- Telegram: сбор истории из вкладки ChatHub ----------
   MTProto-коннектору нужны api_id/api_hash, поэтому историю читаем из того же
   webview, где пользователь уже вошёл. Переключение — кликом по строке списка,
   чтение — пузыри и служебные разделители дат. */
function __chatHubTgProbeView() {
  return JSON.stringify({
    href: location.href,
    readyState: document.readyState,
    rows: document.querySelectorAll('a.row-clickable').length,
    listRoots: document.querySelectorAll('.chatlist, .chatlist-parts, #column-left .chatlist').length,
    peer: document.querySelectorAll('.peer-title').length,
    bubbles: document.querySelectorAll('.bubbles .bubble').length
  })
}

function __chatHubTgIdentity() {
  const peer = document.querySelector('.top .peer-title[data-peer-id], .topbar .peer-title[data-peer-id], .chat-info .peer-title[data-peer-id]')
  const titleEl = peer || document.querySelector('.top .peer-title, .topbar .peer-title, .chat-info .peer-title')
  const peerId = peer ? String(peer.getAttribute('data-peer-id') || '') : ''
  return {
    hash: location.hash || '',
    peerId,
    title: titleEl ? String(titleEl.textContent || '').trim() : '',
    docTitle: String(document.title || '').trim()
  }
}

// Read-only разрешение @username в числовой peer через локальное зеркало webk.
// Без подписанного аккаунта/однозначного совпадения личность не доказана —
// вызывающий обязан запретить отправку, а не принимать любой открытый peer.
function __chatHubTgResolveUsername(username) {
  const wanted = String(username == null ? '' : username).replace(/^@/, '').toLowerCase()
  if (!/^[a-z0-9_]+$/i.test(wanted)) return { ok: false, code: 'TG_USERNAME_UNRESOLVED' }
  try {
    const proxy = globalThis.apiManagerProxy
    const root = globalThis.rootScope
    const peers = proxy?.mirrors?.peers
    const account = proxy?.mirrors?.state
    const accountId = String(root?.myId || '')
    if (!/^[1-9]\d*$/.test(accountId) || String(account?.userId) !== accountId ||
        account?.authState?._ !== 'authStateSignedIn' || !peers || !peers[accountId]) {
      return { ok: false, code: 'TG_USERNAME_UNRESOLVED' }
    }
    const matches = []
    for (const key of Object.keys(peers)) {
      const peer = peers[key]
      if (String(peer?.username || '').toLowerCase() !== wanted) continue
      const peerId = String(peer.id || '')
      if (peer._ !== 'user' || !/^[1-9]\d*$/.test(peerId) || peerId !== key) continue
      matches.push(peerId)
    }
    const unique = [...new Set(matches)]
    if (unique.length !== 1) return { ok: false, code: 'TG_USERNAME_UNRESOLVED' }
    return { ok: true, peerId: unique[0], username: wanted, accountId }
  } catch (e) { return { ok: false, code: 'TG_USERNAME_UNRESOLVED' } }
}

/* TG_EMPTY_DEACTIVATED_BEGIN */
// Существует, но не читается: деактивированная базовая группа. webk держит
// такой чат на сервере (getFullChat), но не поднимает peer: строки в списке
// диалогов нет, лента пуста. Это не сбой источника — выгружать нечего.
// Только чтение существующего API сессии: getChatFull, getHistory и локальный
// dialogsStorage. Identity не обходится: чужой открытый peer, чужой account
// или чужой chat id в ответе дают mismatch.
async function __chatHubTgEmptyChatProbe(targetHash) {
  const wanted = String(targetHash == null ? '' : targetHash).replace(/^#/, '').toLowerCase()
  // Базовая группа — это chat с отрицательным peer id. Каналы и люди сюда не
  // относятся: их деактивация не делает чат пустым.
  if (!/^-[1-9][0-9]*$/.test(wanted)) return { applicable: false }
  if (typeof document === 'undefined') return { applicable: false }
  const root = globalThis.rootScope
  const managers = root && root.managers ? root.managers : null
  const accountId = String(root && root.myId || '')
  // Достаточно живой авторизованной сессии: внутренние поля authState у разных
  // сборок webk различаются, поэтому опираемся на myId и managers.apiManager.
  if (!managers || !/^[1-9][0-9]*$/.test(accountId)) return { applicable: false }
  // Открытая лента другого peer — чужая. Нельзя объявлять её пустой целевого.
  const header = document.querySelector('#column-center .top .peer-title[data-peer-id], .top .peer-title[data-peer-id], .topbar .peer-title[data-peer-id], .chat-info .peer-title[data-peer-id]')
  const openPeer = header ? String(header.getAttribute('data-peer-id') || '') : ''
  if (openPeer && openPeer !== wanted) return { mismatch: true }
  const chatId = Math.abs(Number(wanted))
  // webk: PeerId — это число с методами на прототипе. chat_id в getFullChat
  // положительный, peerId в getHistory — отрицательный.
  if (typeof Number.prototype.toPeerId !== 'function') return { applicable: false }
  const chatKey = chatId.toPeerId()
  const peerKey = (-chatId).toPeerId(true)
  // Локальный тип: если зеркало уже знает канал, это не базовая группа.
  const localChats = managers.appChatsManager
  if (localChats && typeof localChats.getChat === 'function') {
    try {
      const local = localChats.getChat(chatId)
      if (local && typeof local._ === 'string' && local._ !== 'chat' && local._ !== 'chatForbidden') return { applicable: false }
    } catch (e) { /* Неизвестный тип не доказывает ни пустоту, ни ошибку. */ }
  }
  // messages.getFullChat — тот же read-only вызов, что в живой диагностике.
  // apiManager.invokeApi возвращает messages.chatFull (chats + full_chat).
  // Fallback: appProfileManager.getChatFull отдаёт только full_chat, поэтому
  // сущность chat берём из локального зеркала.
  const api = managers.apiManager
  let full = null
  if (api && typeof api.invokeApi === 'function') {
    try { full = await api.invokeApi('messages.getFullChat', { chat_id: chatId }) } catch (e) { return { applicable: true, found: false } }
  } else {
    const profiles = managers.appProfileManager || managers.chatsManager
    if (!profiles || typeof profiles.getChatFull !== 'function') return { applicable: false }
    let chatFull = null
    try { chatFull = await profiles.getChatFull(chatKey) } catch (e) { return { applicable: true, found: false } }
    if (!chatFull || typeof chatFull !== 'object') return { applicable: true, found: false }
    let local = null
    try { local = localChats && typeof localChats.getChat === 'function' ? localChats.getChat(chatId) : null } catch (e) { local = null }
    full = { full_chat: chatFull, chats: local ? [local] : [] }
  }
  if (!full || typeof full !== 'object') return { applicable: true, found: false }
  const fullChat = full.full_chat && typeof full.full_chat === 'object' ? full.full_chat : null
  if (fullChat && fullChat.id !== undefined && String(fullChat.id) !== String(chatId)) return { mismatch: true }
  const list = Array.isArray(full.chats) ? full.chats : []
  let chat = null
  for (const item of list) if (item && String(item.id) === String(chatId)) { chat = item; break }
  if (!chat) {
    // Ответ про другой чат — это не доказательство существования целевого.
    if (list.length) return { mismatch: true }
    return { applicable: true, found: false }
  }
  if (chat._ === 'chatForbidden') return { applicable: true, found: false, forbidden: true }
  if (chat._ === 'channel' || chat._ === 'channelForbidden' || chat._ === 'chatEmpty') return { applicable: false }
  if (chat._ !== 'chat') return { mismatch: true }
  const flags = chat.pFlags && typeof chat.pFlags === 'object' ? chat.pFlags : {}
  const deactivated = flags.deactivated === true
  let participants = Number.isSafeInteger(chat.participants_count) ? chat.participants_count : null
  if (participants === null && fullChat && fullChat.participants && Array.isArray(fullChat.participants.participants)) {
    participants = fullChat.participants.participants.length
  }
  // Локальный список диалогов: getDialogOnly — прямое чтение без RPC.
  let dialogAbsent = null
  let topMessageAbsent = null
  const dialogs = managers.dialogsStorage
  if (dialogs && typeof dialogs.getDialogOnly === 'function') {
    try {
      const dialog = await dialogs.getDialogOnly(peerKey)
      if (dialog === undefined || dialog === null) dialogAbsent = true
      else if (dialog && typeof dialog === 'object' && dialog._ === 'dialog') {
        dialogAbsent = false
        topMessageAbsent = !(Number.isSafeInteger(dialog.top_message) && dialog.top_message > 0)
      }
    } catch (e) { dialogAbsent = null; topMessageAbsent = null }
  }
  // История — только чтение: getHistory не помечает чат прочитанным. Пустота
  // подтверждается count=0 или пустым окном; таймаут оставляет null.
  let historyEmpty = null
  const messages = managers.appMessagesManager
  if (messages && typeof messages.getHistory === 'function') {
    try {
      const page = await Promise.race([
        messages.getHistory({ peerId: peerKey, limit: 1 }),
        new Promise(resolve => setTimeout(() => resolve(null), 1500))
      ])
      if (page && typeof page === 'object') {
        if (Number.isSafeInteger(page.count)) historyEmpty = page.count === 0
        else if (Array.isArray(page.history)) historyEmpty = page.history.length === 0
      }
    } catch (e) { historyEmpty = null }
  }
  const emptyProof = deactivated && participants === 0 && (historyEmpty === true || topMessageAbsent === true)
  const absentProof = deactivated && dialogAbsent === true
  return {
    applicable: true, found: true, deactivated, participants,
    dialogAbsent, topMessageAbsent, historyEmpty, emptyProof, absentProof
  }
}
/* TG_EMPTY_DEACTIVATED_END */

// Переключение как у MAX: webk открывает чат по mousedown/mouseup (+click), а не
// по голому row.click() и не по смене location.hash после загрузки (проверено на
// живом клиенте). Список виртуализирован: ищем строку прокруткой.
async function __chatHubTgClickRow(targetHash, targetTitle, scrollSteps) {
  const wanted = String(targetHash == null ? '' : targetHash).replace(/^#/, '').toLowerCase()
  const wantTitle = String(targetTitle == null ? '' : targetTitle).replace(/\s+/g, ' ').trim().toLowerCase()
  const rowTitle = row => {
    const el = row.querySelector('.peer-title')
    // В webk строка может не иметь .peer-title (другая сборка/папка): тогда
    // сравниваем по видимому тексту строки. Элементы без href в выборку не
    // попадают — у них нет адреса чата, и клик по ним ничего не открывает.
    const text = el ? el.textContent : row.textContent
    return String(text || '').replace(/\s+/g, ' ').trim()
  }
  const scan = () => {
    // Живой webk: a.chatlist-chat.rp.row с href="#<peerId>". Рядом может быть
    // одноимённый элемент с пустым href — он не строка чата и не кандидат.
    const rows = Array.from(document.querySelectorAll(
      'a.row-clickable[href^="#"], a.chatlist-chat[href^="#"]'
    )).filter(row => String(row.getAttribute('href') || '').trim().length > 1)
    const peerOf = row => {
      const el = row.querySelector('.peer-title[data-peer-id]')
      const peer = el ? el.getAttribute('data-peer-id') : row.getAttribute('data-peer-id')
      return String(peer || '').toLowerCase()
    }
    if (wanted) {
      const byHref = rows.find(row => String(row.getAttribute('href') || '').toLowerCase().replace(/^#/, '') === wanted)
      if (byHref) return { row: byHref }
      // Строка списка может не нести href в формате пина (архив/папка, другой
      // вид ссылки), но data-peer-id строки — тот же стабильный id.
      const byPeer = rows.find(row => peerOf(row) === wanted)
      if (byPeer) return { row: byPeer }
    }
    if (wantTitle) {
      const exact = rows.filter(row => rowTitle(row).toLowerCase() === wantTitle)
      if (exact.length === 1) return { row: exact[0] }
      if (exact.length > 1) return { multiple: true }
      const partial = rows.filter(row => rowTitle(row).toLowerCase().includes(wantTitle))
      if (partial.length === 1) return { row: partial[0] }
      if (partial.length > 1) return { multiple: true }
    }
    return {}
  }
  let found = scan()
  if (found.multiple) return JSON.stringify({ ok: false, code: 'MULTIPLE_CHATS' })
  let row = found.row
  // Архив/папка: строка целевого чата не в текущем фильтре. Переключаемся на
  // основной список «Все» и повторяем поиск, не меняя identity чата. Код
  // самодостаточен: функция сериализуется в guest, внешние helper'ы недоступны.
  if (!row) {
    const tabs = Array.from(document.querySelectorAll('div.menu-horizontal-div-item'))
    const all = tabs.find(t => t.getAttribute('data-filter-id') === '0') ||
      tabs.find(t => {
        const text = String(t.textContent || '').trim().toLowerCase()
        return text.startsWith('all') || text.startsWith('все')
      })
    if (all) {
      const opts = { bubbles: true, cancelable: true, view: window, button: 0 }
      all.dispatchEvent(new MouseEvent('mousedown', opts))
      all.dispatchEvent(new MouseEvent('mouseup', opts))
      all.dispatchEvent(new MouseEvent('click', opts))
      await new Promise(resolve => setTimeout(resolve, 220))
      found = scan()
      if (found.multiple) return JSON.stringify({ ok: false, code: 'MULTIPLE_CHATS' })
      row = found.row
    }
  }
  if (!row) {
    // Архивный чат: в основном списке его нет. Открываем строку «Archived Chats»
    // (тег ARCHIVE-DIALOG в списке) и повторяем поиск внутри архива.
    const archEl = document.querySelector('ARCHIVE-DIALOG, .chatlist-chat ARCHIVE-DIALOG')
    const archRow = archEl ? (archEl.closest('.chatlist-chat') || archEl) : null
    if (archRow && typeof archRow.dispatchEvent === 'function') {
      const opts = { bubbles: true, cancelable: true, view: window, button: 0 }
      archRow.dispatchEvent(new MouseEvent('mousedown', opts))
      archRow.dispatchEvent(new MouseEvent('mouseup', opts))
      archRow.dispatchEvent(new MouseEvent('click', opts))
      await new Promise(resolve => setTimeout(resolve, 350))
      found = scan()
      if (found.multiple) return JSON.stringify({ ok: false, code: 'MULTIPLE_CHATS' })
      row = found.row
    }
  }
  const steps = Math.max(0, Number(scrollSteps) || 0)
  if (!row && steps > 0) {
    let node = document.querySelector('a.row-clickable[href^="#"], a.chatlist-chat[href^="#"]')
    let scroller = node ? node.parentElement : null
    while (scroller && scroller !== document.body) {
      if (scroller.scrollHeight > scroller.clientHeight + 4) break
      scroller = scroller.parentElement
    }
    if (scroller && scroller !== document.body) {
      scroller.scrollTop = 0
      await new Promise(resolve => setTimeout(resolve, 120))
      for (let step = 0; step <= steps && !row; step += 1) {
        found = scan()
        if (found.multiple) return JSON.stringify({ ok: false, code: 'MULTIPLE_CHATS' })
        row = found.row
        if (row) break
        const before = scroller.scrollTop
        scroller.scrollTop = Math.min(scroller.scrollHeight, before + Math.max(200, scroller.clientHeight * 0.8))
        if (scroller.scrollTop === before) break
        await new Promise(resolve => setTimeout(resolve, 140))
      }
    }
  }
  if (!row) return JSON.stringify({ ok: false, code: 'CHAT_NOT_FOUND' })
  try { row.scrollIntoView({ block: 'center' }) } catch (e) {}
  await new Promise(resolve => setTimeout(resolve, 80))
  const rect = row.getBoundingClientRect()
  if (!rect || rect.width <= 0 || rect.height <= 0) return JSON.stringify({ ok: false, code: 'ROW_NOT_VISIBLE' })
  // Живая проверка webk: чат открывается по mousedown/mouseup (+click), а не по
  // голому row.click(). Это обычные DOM-события — доверенный ввод и перезагрузка
  // вкладки не нужны, белого скелета нет.
  const opts = { bubbles: true, cancelable: true, view: window, button: 0 }
  row.dispatchEvent(new MouseEvent('mousedown', opts))
  row.dispatchEvent(new MouseEvent('mouseup', opts))
  row.dispatchEvent(new MouseEvent('click', opts))
  return JSON.stringify({ ok: true, href: String(row.getAttribute('href') || ''), title: rowTitle(row).slice(0, 80) })
}

function __chatHubTgClickAllChats() {
  const tabs = Array.from(document.querySelectorAll('div.menu-horizontal-div-item'))
  const all = tabs.find(t => t.getAttribute('data-filter-id') === '0') ||
    tabs.find(t => (t.textContent || '').trim().toLowerCase().startsWith('all') ||
      (t.textContent || '').trim().toLowerCase().startsWith('все'))
  if (!all) return JSON.stringify({ ok: false })
  const opts = { bubbles: true, cancelable: true, view: window, button: 0 }
  all.dispatchEvent(new MouseEvent('mousedown', opts))
  all.dispatchEvent(new MouseEvent('mouseup', opts))
  all.dispatchEvent(new MouseEvent('click', opts))
  return JSON.stringify({ ok: true })
}

// Проверка открытия после доверенного клика. Заголовок чата в webk —
// #column-center .top .peer-title[data-peer-id]; hash после клика ставит само
// приложение (#@username), поэтому он тоже признак, но только здесь.
async function __chatHubTgVerifyOpen(targetHash, targetTitle, timeoutMs) {
  const wanted = String(targetHash == null ? '' : targetHash).replace(/^#/, '').toLowerCase()
  const wantTitle = String(targetTitle == null ? '' : targetTitle).replace(/\s+/g, ' ').trim()
  const read = () => {
    const peer = document.querySelector('#column-center .top .peer-title[data-peer-id], .top .peer-title[data-peer-id], .topbar .peer-title[data-peer-id], .chat-info .peer-title[data-peer-id]')
    const titleEl = peer || document.querySelector('#column-center .top .peer-title, .top .peer-title, .topbar .peer-title, .chat-info .peer-title')
    let peerId = peer ? String(peer.getAttribute('data-peer-id') || '') : ''
    if (!peerId) {
      const holder = document.querySelector('#column-center [data-peer-id]')
      if (holder) peerId = String(holder.getAttribute('data-peer-id') || '')
    }
    return {
      peerId,
      title: titleEl ? String(titleEl.textContent || '').trim() : '',
      hash: String(location.hash || '').replace(/^#/, '')
    }
  }
  const limit = Math.max(1000, Number(timeoutMs) || 8000)
  const started = Date.now()
  let now = read()
  while (Date.now() - started <= limit) {
    now = read()
    const idHit = wanted && (now.peerId.toLowerCase() === wanted || now.peerId.toLowerCase() === wanted.replace(/^@/, ''))
    const hashHit = wanted && now.hash.toLowerCase() === wanted
    const titleHit = wantTitle && now.title === wantTitle
    if (idHit || hashHit || titleHit) {
      return JSON.stringify({ ok: true, peerId: now.peerId, title: now.title, hash: now.hash })
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  return JSON.stringify({
    ok: false,
    code: 'SWITCH_TIMEOUT',
    expected: wantTitle || ('#' + wanted),
    actual: now.title || (now.hash ? '#' + now.hash : '')
  })
}

function __chatHubTgReadWindow(feed, peerTitle) {
  const bubbles = Array.from(feed ? feed.querySelectorAll('.bubble') : document.querySelectorAll('.bubbles .bubble'))
  if (!bubbles.length) return { ok: false, code: 'NO_MESSAGES' }
  const messages = []
  const dateSamples = []
  let date = ''
  let serviceCount = 0
  const attrOf = (el, name) => {
    try { return el && typeof el.getAttribute === 'function' ? String(el.getAttribute(name) || '') : '' } catch (e) { return '' }
  }
  const oneLine = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 120)
  const chatTitle = oneLine(peerTitle)
  // webk рендерит имя отправителя не всегда: в личных чатах и каналах его нет
  // вовсе, а в группах повторное имя соседних сообщений скрыто. Пустая ячейка
  // автора — потеря данных, поэтому имя собирается из самого сообщения:
  // DOM-имя, затем peer-id пузыря через локальное зеркало peers, затем «Вы»
  // для исходящих и заголовок открытого чата как последний источник.
  let peersPool = null
  let peersProbed = false
  const peerName = id => {
    if (!id) return ''
    if (!peersProbed) {
      peersProbed = true
      const pools = []
      try {
        const proxy = globalThis.apiManagerProxy
        if (proxy && proxy.mirrors && proxy.mirrors.peers) pools.push(proxy.mirrors.peers)
      } catch (e) {}
      try {
        const root = globalThis.rootScope
        const managers = root && root.managers ? root.managers : null
        const api = managers && (managers.apiManagerProxy || managers.apiManager)
        const mirror = api && api.mirrors
        if (mirror && mirror.peers) pools.push(mirror.peers)
      } catch (e) {}
      for (const pool of pools) if (pool && typeof pool === 'object') { peersPool = pool; break }
    }
    if (!peersPool) return ''
    try {
      const peer = peersPool[id]
      if (!peer || typeof peer !== 'object') return ''
      const title = typeof peer.title === 'string' ? peer.title : ''
      const name = [peer.first_name, peer.last_name].filter(value => typeof value === 'string' && value.trim()).join(' ')
      const username = typeof peer.username === 'string' && peer.username.trim() ? '@' + peer.username.trim() : ''
      return oneLine(title || name || username)
    } catch (e) { return '' }
  }
  // Разделитель даты в webk бывает и .service, и .is-date, а текст — «12 ноября»,
  // «12 ноября 2026», «12.11.2026», «Сегодня». Раньше принимался только первый
  // вид, поэтому сообщения уезжали «без даты».
  const asDate = text => {
    const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
    if (!value) return ''
    if (/^(сегодня|вчера|позавчера)$/i.test(value)) return value
    if (/^\d{1,2}\s+[А-Яа-яЁёA-Za-z]+(\s+\d{4})?(\s*г\.)?$/.test(value)) return value
    if (/^\d{1,2}[./]\d{1,2}([./]\d{2,4})?$/.test(value)) return value
    return ''
  }
  for (const bubble of bubbles) {
    const cls = String(bubble.className || '')
    if (/\bservice\b/.test(cls) || /\bis-date\b/.test(cls)) {
      serviceCount += 1
      const text = String(bubble.textContent || '').replace(/\s+/g, ' ').trim()
      if (dateSamples.length < 6 && text) dateSamples.push(text.slice(0, 30))
      const found = asDate(text)
      if (found) date = found
      continue
    }
    const textEl = bubble.querySelector('.message, .translatable-message')
    let text = ''
    if (textEl) {
      const clone = textEl.cloneNode(true)
      clone.querySelectorAll('.time, .reactions, .reaction, .tail').forEach(node => node.remove())
      text = String(clone.textContent || '').replace(/\s+/g, ' ').trim()
    }
    if (!text && bubble.querySelector('img.media-photo')) text = '[Фото: изображение не выгружено]'
    if (!text) continue
    const timeEl = bubble.querySelector('.time, .message-time')
    const isOut = /\bis-out\b/.test(cls)
    // Автор: DOM-имя → атрибуты пузыря/зеркало → «Вы» → заголовок чата.
    const nameEl = bubble.querySelector('.name')
    let author = oneLine(nameEl ? nameEl.textContent : '')
    if (!author) author = oneLine(attrOf(bubble, 'data-author') || attrOf(bubble, 'data-peer-name'))
    if (!author && !isOut) {
      const holder = bubble.querySelector('[data-peer-id]')
      author = peerName(attrOf(bubble, 'data-peer-id') || (holder ? attrOf(holder, 'data-peer-id') : ''))
    }
    if (!author) author = isOut ? 'Вы' : chatTitle
    // Точное время сообщения: data-timestamp на пузыре или внутри него.
    let ts = null
    try {
      const holder = bubble.querySelector('[data-timestamp]')
      const raw = String(bubble.getAttribute('data-timestamp') ||
        (holder && holder.getAttribute('data-timestamp')) || '')
      const value = Number(raw)
      if (Number.isFinite(value) && value > 0) ts = value
    } catch (e) { ts = null }
    messages.push({
      mid: bubble.getAttribute('data-mid') || '',
      text,
      out: isOut,
      author,
      time: timeEl ? String(timeEl.textContent || '').trim() : '',
      date,
      ts
    })
  }
  if (!messages.length) return { ok: false, code: 'NO_MESSAGES', serviceCount, dateSamples }
  return { ok: true, messages, serviceCount, dateSamples }
}

// Метрики ленты webk: сколько осталось прокрутить вверх (reserve = scrollTop).
function __chatHubTgFeedMetrics() {
  // webk скроллит не .bubbles, а .bubbles-scrollable: именно там меняется
  // scrollTop и догружается история. Фолбэк на .bubbles для старой разметки.
  const node = document.querySelector('.bubbles-scrollable') || document.querySelector('.bubbles')
  if (!node) return JSON.stringify({ ok: false, code: 'NO_MESSAGES' })
  return JSON.stringify({
    ok: true,
    scrollTop: Number(node.scrollTop) || 0,
    scrollHeight: Number(node.scrollHeight) || 0,
    clientHeight: Number(node.clientHeight) || 0,
    reserve: Math.max(0, Number(node.scrollTop) || 0),
    wrapperCount: node.querySelectorAll('.bubble').length
  })
}

// Прокрутка ленты вверх к заданному scrollTop: webk подгружает историю.
function __chatHubTgScrollFeedTo(top) {
  const node = document.querySelector('.bubbles-scrollable') || document.querySelector('.bubbles')
  if (!node) return JSON.stringify({ ok: false, code: 'NO_MESSAGES' })
  const max = Math.max(0, (Number(node.scrollHeight) || 0) - (Number(node.clientHeight) || 0))
  node.scrollTop = Math.min(Math.max(0, Number(top) || 0), max)
  return __chatHubTgFeedMetrics()
}

// Индикатор асинхронной подгрузки истории webk. Список селекторов намеренно
// широкий: разметка меняется между сборками, а пропущенный индикатор снова
// делает результат зависимым от момента старта. Скрытые и нулевые элементы
// загрузкой не считаются, ошибка чтения тоже: сборщик не должен зависать.
function __chatHubTgFeedBusy() {
  try {
    // Индикатор ищем только внутри ленты: постоянные спиннеры остального окна
    // (аватары, панель) раньше держали сбор в бюджете «занято» без причины.
    const root = typeof document !== 'undefined'
      ? (document.querySelector('#column-center .bubbles-scrollable') || document.querySelector('#column-center .bubbles'))
      : null
    if (!root || typeof root.querySelectorAll !== 'function') return { busy: false }
    const selectors = ['.loading', '.bubbles-loading', '[class*="loading"]', '.spinner', '.progress-arc', '.preloader']
    const seen = []
    for (const selector of selectors) {
      let found = []
      try { found = Array.from(root.querySelectorAll(selector)) } catch (e) { found = [] }
      for (const el of found) {
        if (!el || seen.includes(el) || el.isConnected === false) continue
        seen.push(el)
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) continue
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
        if (rect && !(Number(rect.width) > 0) && !(Number(rect.height) > 0)) continue
        if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) continue
        return { busy: true }
      }
    }
    return { busy: false }
  } catch (e) {
    return { busy: false, error: true }
  }
}

// Pick one laid-out feed in the center column. Never silently choose between
// multiple visible feeds: a stale pane can belong to a different conversation.
function __chatHubTgSelectFeed() {
  const primary = Array.from(document.querySelectorAll('#column-center .bubbles-scrollable'))
  const fallback = Array.from(document.querySelectorAll('#column-center .bubbles'))
  const visible = node => {
    if (!node || node.isConnected === false || !(Number(node.clientHeight) > 0)) return false
    const rect = node.getBoundingClientRect()
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false
    const style = getComputedStyle(node)
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse'
  }
  const primaries = [...new Set(primary.filter(visible))]
  const fallbacks = [...new Set(fallback.filter(visible))]
  if (primaries.length > 1) return null
  if (primaries.length === 1) {
    const node = primaries[0]
    // A nested pair is one feed; a separate visible fallback is ambiguous.
    return fallbacks.every(other => other === node ||
      (typeof node.contains === 'function' && node.contains(other)) ||
      (typeof other.contains === 'function' && other.contains(node))) ? node : null
  }
  return fallbacks.length === 1 ? fallbacks[0] : null
}

/* TG_FEED_SELECTOR_END */

/* TG_ALL_HISTORY_ENGINE_BEGIN */

// The driver owns identity validation and navigation. An edge is not EOF.
async function __chatHubTgAllHistoryEngine(request, driver, emit) {
  const seen = new Map()
  // Стабильный mid — один экспортируемый объект. Сигнатуры версий нужны для
  // диагностики (TG_ID_VERSION_CONFLICT), но не должны превращаться в две
  // строки файла с одним source id: виртуальный список webk может показать
  // один mid с разным содержимым на соседних окнах.
  const emittedIds = new Set()
  const excluded = new Map()
  const reasons = []
  const counts = { emitted: 0, undated: 0, excludedAfterCutoff: 0, unidentifiedObservations: 0, omittedOverLimit: 0, omittedInWindow: 0 }
  // Лимит уникальных сообщений на чат — внешний параметр запуска (поле
  // messageLimit в запросе). Значение по умолчанию задаёт граница
  // __chatHubTgAllHistoryWire, здесь только чтение готового числа. Прямой
  // вызов без поля сохраняет прежнее поведение — без лимита.
  const limit = Number.isSafeInteger(request && request.messageLimit) && request.messageLimit > 0
    ? request.messageLimit : null
  // Граница глубины: если скан начался с низа (rewind) и все наблюдения старше
  // окна, лимит сообщений доказывает пустое окно даже без достижения верха.
  // Без границы или при недоказуемой дате пустота не подтверждается.
  const windowStartMs = Number.isSafeInteger(request && request.windowStartMs) ? request.windowStartMs : null
  let windowObserved = false
  let windowUncertain = false
  // Скан идёт от новых к старым: как только после rewind встретилось сообщение
  // старше нижней границы окна, а сообщений внутри окна и недоказуемых дат не
  // было, запрошенное окно доказанно пусто. Ждать верх ленты или лимит не нужно.
  let observedBelowWindow = false
  let emptyWindowConfirmed = false
  // Новейшие `keep` наблюдения окна. Когда у всех есть точная метка времени,
  // решает время (порядок в DOM может быть любым); иначе — хвост окна, так как
  // скан идёт от новых сообщений к старым.
  const selectNewest = (items, keep) => {
    if (keep <= 0) return []
    if (items.length <= keep) return items.slice()
    const dated = items.every(item => typeof item.timestampMs === 'number' && Number.isFinite(item.timestampMs))
    if (!dated) return items.slice(items.length - keep)
    return items.map((item, index) => ({ item, index }))
      .sort((a, b) => (a.item.timestampMs - b.item.timestampMs) || (a.index - b.index))
      .slice(items.length - keep)
      .map(entry => entry.item)
  }
  const result = acquisition => ({
    acquisition,
    eof: { proven: false, method: 'unverified_dom', contractVersion: null },
    snapshot: { proven: false, method: 'unverified_dom' },
    counts, reasons,
    dimensions: { messages: 'unknown', threads: 'unknown', attachments: 'unknown', unsupportedTypes: 'unknown' },
    // Лимит виден в результате: truncated=true только при реальном срезе.
    limit: { messages: limit, truncated: acquisition === 'limited' },
    // Пустое окно глубины: скан шёл снизу вверх, все наблюдения старше окна,
    // недоказуемых дат нет. Это наблюдение движка, а не доказательство EOF.
    ...(emptyWindowConfirmed ? { emptyWindowConfirmed: true } : {})
  })
  if (!request || request.schemaVersion !== 2 || request.scope !== 'all_history' ||
      !Number.isSafeInteger(request.cutoffMs) || typeof request.runId !== 'string' || !request.runId ||
      typeof request.chatKey !== 'string' || !request.chatKey || !driver || typeof emit !== 'function') {
    reasons.push('TG_INVALID_REQUEST')
    return result('error')
  }
  const cancelled = () => !!(request.signal && request.signal.aborted === true)
  const cancelledResult = () => { reasons.push('TG_CANCELLED'); return result('cancelled') }
  // webk подгружает историю асинхронно: одно пустое чтение не доказывает ни
  // конец истории, ни отсутствие прогресса. Каждый шаг без новых сообщений
  // сначала выдерживает полное окно ожидания, и только по его истечении
  // начисляется stall. Те же окна ждут наполнения ленты до первой прокрутки
  // (гидратация) и исчезновения индикатора загрузки. Время берём через
  // driver.now, если драйвер его даёт: это единственная точка подмены для
  // синтетических тестов, в бою работает Date.now.
  const POLL_MS = 400
  const WAIT_MS = 5000
  const HYDRATE_MS = 10000
  const STALL_LIMIT = 5
  // Верх ленты — не доказанный конец истории: webk может догрузить предыдущие
  // сообщения уже после scrollTop=0. Каждое грейс-окно сопровождается толчком
  // прокрутки: без события scroll подгрузка не стартует вовсе. Только три
  // окна без роста закрывают сбор. Окно короче прежнего «слепого» ожидания,
  // потому что теперь оно не пассивное.
  const TOP_GRACE_MS = 1500
  const TOP_GRACE_TRIES = 3
  const BUSY_BUDGET_MS = 30000
  // Потолок времени на один чат: сбор обязан завершиться сам, даже если webk
  // бесконечно перерисовывает ленту. Уже прочитанное уходит в результат.
  const CHAT_BUDGET_MS = 5 * 60 * 1000
  const chatBudget = Number.isSafeInteger(request.chatBudgetMs) && request.chatBudgetMs > 0
    ? Math.min(request.chatBudgetMs, 15 * 60 * 1000) : CHAT_BUDGET_MS
  const now = typeof driver.now === 'function' ? () => Number(driver.now()) : () => Date.now()
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const pause = async ms => {
    const wait = Number.isFinite(ms) && ms > 0 ? ms : POLL_MS
    if (typeof driver.wait === 'function') { try { await driver.wait(wait); return } catch (e) {} }
    if (typeof driver.delay === 'function' && wait >= 1000) { try { await driver.delay(); return } catch (e) {} }
    await sleep(wait)
  }
  let busySpent = 0
  const busyNow = async () => {
    if (typeof driver.busy !== 'function' || busySpent >= BUSY_BUDGET_MS) return null
    try {
      const value = await driver.busy()
      if (value === true || value === false) return value
      return null
    } catch (e) { return null }
  }
  // Ждём исчезновения индикатора загрузки перед прокруткой. Бюджет ограничен,
  // чтобы постоянный ложный селектор не задерживал весь прогон.
  const busyWait = async () => {
    const started = now()
    while (now() - started < WAIT_MS && busySpent < BUSY_BUDGET_MS) {
      if (cancelled()) return
      const busy = await busyNow()
      if (busy !== true) break
      await pause(POLL_MS)
    }
    busySpent += Math.max(0, now() - started)
  }
  let stalls = 0
  let initialEmptyReads = 0
  let observedNonempty = false
  let emitted = 0
  let hydrated = false
  const hydrateUntil = now() + HYDRATE_MS
  let hydrateLast = -1
  let hydrateBusySeen = false
  let waitUntil = 0
  let waitCount = 0
  let waitTop = null
  let atTopWindow = false
  let topGraceLeft = 0
  // Переиспользованная pin-вьюха остаётся там, где её оставил прошлый прогон
  // (обычно scrollTop=0, верх). Тогда второй прогон видит только ранее
  // загруженное окно и выдаёт меньше первого. Перед сбором всегда уходим вниз,
  // к самым новым: дальше идём вверх и проходим всю доступную историю.
  let rewound = false
  if (typeof driver.rewind === 'function') {
    const reset = await driver.rewind()
    if (cancelled()) return cancelledResult()
    if (reset && reset.cancelled) return cancelledResult()
    if (reset && reset.ownerMismatch === true) {
      reasons.push(reset.code === 'FEED_CONTENT_CHANGED' ? 'TG_FEED_CONTENT_CHANGED' : 'TG_FEED_OWNER_MISMATCH')
      return result('error')
    }
    // complete заявляется только когда низ ленты действительно достигнут:
    // иначе первое прочитанное окно — не самые новые сообщения.
    rewound = !!(reset && reset.ok === true && reset.atBottom !== false)
  }
  const chatDeadline = now() + chatBudget
  try {
    for (;;) {
      if (cancelled()) return cancelledResult()
      // Потолок времени чата: результат обязан вернуться сам, без ручной отмены.
      if (now() >= chatDeadline) { reasons.push('TG_CHAT_DEADLINE'); return result(emitted ? 'partial' : 'unknown') }
      const window = await driver.read()
      if (cancelled()) return cancelledResult()
      if (window && window.cancelled) return cancelledResult()
      // The feed could not be proven to belong to the requested peer. Never
      // treat it as this peer's history: keep the already emitted prefix and
      // stop with an explicit reason instead of guessing.
      if (window && window.ownerMismatch === true) {
        reasons.push(window.code === 'FEED_CONTENT_CHANGED' ? 'TG_FEED_CONTENT_CHANGED' : 'TG_FEED_OWNER_MISMATCH')
        return result(emitted ? 'partial' : 'error')
      }
      if (window && window.timeout) { reasons.push('TG_TIMEOUT'); return result(emitted ? 'partial' : 'unknown') }
      if (!window || !Array.isArray(window.messages)) { reasons.push('TG_READ_FAILED'); return result(emitted ? 'partial' : 'error') }
      if (window.identity !== request.chatKey) { reasons.push('TG_IDENTITY_MISMATCH'); return result(emitted ? 'partial' : 'error') }
      // A short bounded grace period permits asynchronous initial loading; it is not EOF.
      if (!observedNonempty && window.messages.length === 0) {
        initialEmptyReads += 1
        if (initialEmptyReads >= 20) { reasons.push('TG_INITIAL_EMPTY_GRACE_EXHAUSTED'); return result('unknown') }
        await pause(1000)
        continue
      }
      if (window.messages.length) observedNonempty = true
      const batch = []
      let newIds = 0
      for (const item of window.messages) {
        if (!item || typeof item !== 'object') { reasons.push('TG_INVALID_MESSAGE'); continue }
        const id = item.mid == null ? '' : String(item.mid)
        let stamp = item.ts === null || item.ts === undefined || item.ts === '' ? null : Number(item.ts)
        if (stamp !== null && Number.isFinite(stamp) && Math.abs(stamp) < 100000000000) stamp *= 1000
        if (!Number.isFinite(stamp) || stamp === null || Math.abs(stamp) > 8640000000000000) stamp = null
        if (stamp === null) windowUncertain = true
        else if (windowStartMs !== null && stamp >= windowStartMs && stamp <= request.cutoffMs) windowObserved = true
        else if (windowStartMs !== null && stamp < windowStartMs) observedBelowWindow = true
        // Compare the complete exposed observation, not just the ID. This is
        // a local observation identity, not proof of a source revision/snapshot.
        const signature = JSON.stringify(item)
        if (stamp !== null && stamp > request.cutoffMs) {
          if (id) {
            let after = excluded.get(id)
            if (!after) { after = new Set(); excluded.set(id, after) }
            if (!after.has(signature)) { after.add(signature); counts.excludedAfterCutoff += 1; newIds += 1 }
            if (seen.has(id) && !reasons.includes('TG_ID_VERSION_CONFLICT')) reasons.push('TG_ID_VERSION_CONFLICT')
          } else {
            counts.excludedAfterCutoff += 1
            if (!reasons.includes('TG_ID_MISSING')) reasons.push('TG_ID_MISSING')
          }
          continue
        }
        let ordinal = 0
        if (id) {
          let versions = seen.get(id)
          if (!versions) { versions = new Map(); seen.set(id, versions) }
          if (versions.has(signature)) continue
          ordinal = versions.size + 1
          versions.set(signature, ordinal)
          if ((ordinal > 1 || excluded.has(id)) && !reasons.includes('TG_ID_VERSION_CONFLICT')) reasons.push('TG_ID_VERSION_CONFLICT')
          // Дедуп по стабильному ID до лимита и сортировки: повторная версия
          // уже виденного mid не занимает место в окне и не удваивает строку.
          if (emittedIds.has(id)) continue
          emittedIds.add(id)
          newIds += 1
        } else {
          counts.unidentifiedObservations += 1
          if (!reasons.includes('TG_ID_MISSING')) reasons.push('TG_ID_MISSING')
        }
        if (stamp === null) counts.undated += 1
        batch.push({
          service: 'tg', chatId: request.chatKey, sourceMessageId: id || null,
          // Один стабильный mid — одна строка; ordinal остаётся в формате id
          // для совместимости, но вторая версия уже отфильтрована выше.
          messageId: id ? 'tg:v3:id:' + id.length + ':' + id + ':' + ordinal : 'tg:v3:missing:' + counts.unidentifiedObservations,
          timestamp: stamp === null ? null : new Date(stamp).toISOString(),
          timestampMs: stamp, text: typeof item.text === 'string' ? item.text : '',
          author: typeof item.author === 'string' ? item.author : '',
          sourceIdUncertain: !id, sourceVersionUncertain: true
        })
      }
      // Глубина: если очередное окно даёт больше, чем осталось до лимита,
      // берём только самые новые его наблюдения и сразу закрываем сбор штатно.
      // Это не ошибка источника и не EOF — причина TG_MESSAGE_LIMIT.
      let truncated = false
      if (limit !== null && batch.length && emitted + batch.length > limit) {
        const selected = selectNewest(batch, Math.max(0, limit - emitted))
        const selectedSet = new Set(selected)
        counts.omittedOverLimit += batch.length - selected.length
        // Точное число отсечённых внутри запрошенного окна: сообщения старше
        // нижней границы и так не попали бы в выгрузку. Без границы окна
        // считаем все отброшенные — окно не ограничено.
        for (const item of batch) {
          if (selectedSet.has(item)) continue
          const stamp = item && item.timestampMs
          if (windowStartMs === null || !Number.isFinite(stamp) || stamp >= windowStartMs) counts.omittedInWindow += 1
        }
        truncated = true
        batch.splice(0, batch.length, ...selected)
      }
      if (batch.length) {
        if (cancelled()) return cancelledResult()
        await emit(batch)
        emitted += batch.length
        counts.emitted = emitted
        if (cancelled()) return cancelledResult()
      }
      if (truncated) {
        reasons.push('TG_MESSAGE_LIMIT')
        // Скан начался с самых новых (rewind до низа) и дошёл только до
        // сообщений старше окна: новее их в этом чате быть не может. Значит
        // запрошенное окно пусто, хотя верх истории и не достигнут.
        if (rewound && windowStartMs !== null && !windowObserved && !windowUncertain) emptyWindowConfirmed = true
        return result('limited')
      }
      // Раннее доказательство пустого окна: rewind поставил скан на самые
      // новые сообщения, и после них встретилась только история старше окна.
      // Дальше могут быть лишь более старые сообщения, поэтому обрыв ленты,
      // owner mismatch или дедлайн после этой точки пустоту не отменяют.
      if (rewound && windowStartMs !== null && observedBelowWindow && !windowObserved && !windowUncertain) {
        emptyWindowConfirmed = true
        return result('complete')
      }
      const count = window.messages.length
      const top = Number.isFinite(window.scrollTop) ? Number(window.scrollTop) : null
      // Гидратация: до первой прокрутки ждём, пока лента наполнится. Готовность:
      // два подряд одинаковых count (400 мс) либо исчезновение индикатора
      // загрузки после того, как он был виден. Дедлайн завершает ожидание, а не
      // отменяет сбор: уже прочитанное окно выгружается как обычно.
      if (!hydrated) {
        const busy = await busyNow()
        if (busy === true) hydrateBusySeen = true
        const stable = hydrateLast >= 0 && count > 0 && count === hydrateLast
        const cleared = hydrateBusySeen && busy === false
        hydrateLast = count
        if (stable || cleared || now() >= hydrateUntil) hydrated = true
        else { await pause(POLL_MS); continue }
      }
      // Новые стабильные ID — прогресс; окно ожидания при этом закрывается,
      // как и грейс на верхней границе: сбор продолжается обычным циклом.
      if (newIds > 0) { stalls = 0; waitUntil = 0; atTopWindow = false; topGraceLeft = 0 }
      // Окно ожидания после прокрутки: считаем от состояния до advance, чтобы
      // увидеть и наш собственный подъём (scrollTop уменьшился), и догрузку
      // webk (окно выросло). Stall начисляется только по истечении окна.
      if (waitUntil > 0) {
        const grew = count > waitCount
        const moved = top !== null && waitTop !== null && top < waitTop
        // На верхней границе подъём — это наш собственный последний шаг, а не
        // догрузка: ждём полное окно именно роста окна; его истечение на верху
        // уходит в грейс-проверку ниже, а не сразу в TG_TOP_REACHED.
        if (!grew && !(moved && !atTopWindow) && now() < waitUntil) { await pause(POLL_MS); continue }
        waitUntil = 0
        if (grew) { stalls = 0; atTopWindow = false; topGraceLeft = 0 }
        else if (atTopWindow) {
          // Верх загруженной ленты — ещё не доказанный конец истории: webk
          // может подгрузить предыдущие сообщения уже после scrollTop=0.
          // Каждый раунд толкаем ленту (событие scroll) и ждём рост окна;
          // только три раунда без роста закрывают сбор как TG_TOP_REACHED.
          if (topGraceLeft > 1) {
            topGraceLeft -= 1
            if (typeof driver.nudge === 'function') { try { await driver.nudge() } catch (e) {} }
            if (cancelled()) return cancelledResult()
            waitUntil = now() + TOP_GRACE_MS
            waitCount = count
            waitTop = top
            await pause(POLL_MS)
            continue
          }
          reasons.push('TG_TOP_REACHED')
          return result(rewound ? 'complete' : 'partial')
        } else if (moved) stalls = 0
        else stalls += 1
      }
      if (stalls >= STALL_LIMIT) { reasons.push('TG_NO_PROGRESS'); return result(emitted ? 'partial' : 'unknown') }
      await busyWait()
      if (cancelled()) return cancelledResult()
      const advance = await driver.advance()
      if (cancelled()) return cancelledResult()
      if (advance && advance.cancelled) return cancelledResult()
      if (advance && advance.ownerMismatch === true) {
        reasons.push(advance.code === 'FEED_CONTENT_CHANGED' ? 'TG_FEED_CONTENT_CHANGED' : 'TG_FEED_OWNER_MISMATCH')
        return result(emitted ? 'partial' : 'error')
      }
      if (advance && advance.timeout) { reasons.push('TG_TIMEOUT'); return result(emitted ? 'partial' : 'error') }
      if (!advance || typeof advance !== 'object') { reasons.push('TG_SCROLL_FAILED'); return result(emitted ? 'partial' : 'error') }
      // A real upward movement can traverse already-mounted messages before new IDs appear.
      if (advance.scrolled === true) stalls = 0
      // atTop: верхняя граница ленты, прокрутка не двигает. Верх не закрывает
      // сбор сразу — ниже два грейс-окна по ~2 с на возможную подгрузку webk.
      atTopWindow = advance.atTop === true
      topGraceLeft = atTopWindow ? TOP_GRACE_TRIES : 0
      // Окно ожидания на следующий шаг открываем сразу после прокрутки: база —
      // последнее прочитанное окно.
      waitUntil = now() + (atTopWindow ? TOP_GRACE_MS : WAIT_MS)
      waitCount = count
      waitTop = top
      await pause(POLL_MS)
    }
  } catch (error) {
    reasons.push('TG_DRIVER_FAILED')
    return result(emitted ? 'partial' : 'error')
  }
}
/* TG_ALL_HISTORY_ENGINE_END */

// Internal v2 wire: bounded unacknowledged batches, one session per pin.
// A pending guest JavaScript promise cannot be physically cancelled.
async function __chatHubTgWaitReady(view, current, budgetMs = 8000) {
  const deadline = Date.now() + Math.min(18000, Math.max(1, budgetMs))
  let navigation = 0
  let failed = false
  const owner = {}
  const onStart = () => { navigation += 1 }
  const onFail = event => { if (!event || event.isMainFrame !== false) failed = true }
  // Electron can reject isLoading synchronously until the guest is attached.
  const isIdle = () => { try { return view.isLoading() === false } catch (e) { return false } }
  try {
    view.addEventListener('did-start-loading', onStart)
    view.addEventListener('did-fail-load', onFail)
    while (current() && !failed && view.isConnected !== false && Date.now() < deadline) {
      if (typeof view.isLoading !== 'function') return null
      if ((!view.dataset || view.dataset.loadedSrc) && isIdle()) {
        let probe = view.__chatHubReadyProbe
        if (!probe) {
          probe = { owner, navigation, epoch: view.__chatHubNavigationEpoch, settled: false, value: null }
          view.__chatHubReadyProbe = probe
          Promise.resolve().then(() => view.executeJavaScript('document.readyState')).then(
            value => { probe.value = value; probe.settled = true },
            () => { probe.settled = true }
          )
        }
        if (probe.settled) {
          if (view.__chatHubReadyProbe === probe) delete view.__chatHubReadyProbe
          if (probe.value === 'complete' && current() && !failed && Date.now() < deadline && view.isConnected !== false &&
              (probe.owner !== owner || probe.navigation === navigation) &&
              probe.epoch === view.__chatHubNavigationEpoch && isIdle()) return { epoch: probe.epoch }
        }
      }
      const pause = Math.min(150, Math.max(0, deadline - Date.now()))
      if (pause) await new Promise(resolve => setTimeout(resolve, pause))
    }
  } catch (e) {
    return null
  } finally {
    try { view.removeEventListener('did-start-loading', onStart) } catch (e) {}
    try { view.removeEventListener('did-fail-load', onFail) } catch (e) {}
  }
  return null
}

async function __chatHubTgRefreshAfterNavigation(view, session, current, budgetMs = 8000) {
  try {
    if (!current() || session.pendingScroll || (session.navigationRecoveries || 0) >= 2) return false
    session.navigationRecoveries = (session.navigationRecoveries || 0) + 1
    const ready = await __chatHubTgWaitReady(view, current, budgetMs)
    if (!current() || !ready || view.isConnected === false || typeof view.isLoading !== 'function' ||
        view.isLoading() !== false || view.__chatHubNavigationEpoch !== ready.epoch) return false
    session.navigationEpoch = ready.epoch
    return true
  } catch (e) { return false }
}

const __chatHubTgRuns = new Map()
// Параметр запуска: предел уникальных сообщений на чат. Значение по умолчанию
// задаётся один раз здесь, на границе приёма запроса; скан получает готовое
// число в engineRequest и ничего не подставляет сам.
const TG_MESSAGE_LIMIT_DEFAULT = 200
function __chatHubTgMessageLimit(value) {
  const raw = typeof value === 'string' && value.trim() ? Number(value) : value
  return Number.isSafeInteger(raw) && raw > 0 ? raw : TG_MESSAGE_LIMIT_DEFAULT
}
// Терпеливое открытие peer: 25 с по умолчанию, настраивается (1..120 с).
// Бюджет не является доказательством личности: hash+peer проверяются заново,
// а атомарный identity guard перед чтением остаётся без изменений.
/* TG_PEER_BUDGET_BEGIN */
const TG_PEER_READY_BUDGET_DEFAULT = 25000
function __chatHubTgPeerBudget(value) {
  const raw = typeof value === 'string' && value.trim() ? Number(value) : value
  return Number.isSafeInteger(raw) && raw > 0 ? Math.min(120000, Math.max(1000, raw)) : TG_PEER_READY_BUDGET_DEFAULT
}
/* TG_PEER_BUDGET_END */
/* TG_PEER_AWAIT_BEGIN */
async function __chatHubTgAwaitPeer(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const budgetMs = Number.isSafeInteger(opts.budgetMs) && opts.budgetMs > 0 ? opts.budgetMs : TG_PEER_READY_BUDGET_DEFAULT
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const current = typeof opts.current === 'function' ? opts.current : () => true
  const probe = typeof opts.probe === 'function' ? opts.probe : null
  const reopen = typeof opts.reopen === 'function' ? opts.reopen : null
  if (!probe) return { ok: false, code: 'TG_PEER_NOT_READY', reopens: 0 }
  const started = now()
  const deadline = started + budgetMs
  let reopens = 0
  let lastReopen = started
  // Отдельный счётчик «тёплых» переоткрытий: страница показывает coherent
  // peer прошлого чата, пока hash ещё старый. Это не готовность и не чужой
  // peer: сначала пробуем переключить строку, identity не ослабляется.
  let staleReopens = 0
  let lastStale = started
  while (current() && now() < deadline) {
    let value = null
    try { value = await probe(Math.max(1, deadline - now())) } catch (e) { value = { failed: true } }
    if (!current()) return { cancelled: true }
    if (value && value.cancelled) return { cancelled: true }
    // Только явное совпадение hash и непустой peerId считается готовностью.
    // timeout/failed/waiting повторяются до бюджета и успехом не являются.
    if (value && value.hashMatch === true && value.peerId && value.peerOk === true) {
      return { ok: true, peerId: String(value.peerId), elapsedMs: now() - started, reopens, staleReopens }
    }
    // Числовой peer уже равен запрошенному id — личность доказана, даже если
    // hash страницы отстал. Это не подмена: peerId сверен с целевым hash.
    if (value && value.peerMatch === true && value.peerId) {
      return { ok: true, peerId: String(value.peerId), elapsedMs: now() - started, reopens, staleReopens, hashLag: value.hashMatch !== true }
    }
    // Coherent старая страница (peer соответствует своему прежнему hash):
    // тёплое переоткрытие строки вместо ложного identity mismatch.
    if (value && value.hashMatch === false && value.peerId && value.coherent === true && reopen) {
      if (staleReopens < 3 && now() - lastStale >= 2500) {
        staleReopens += 1
        lastStale = now()
        try { await reopen() } catch (e) {}
        if (!current()) return { cancelled: true }
      }
      const pause = Math.min(500, Math.max(0, deadline - now()))
      if (pause) await sleep(pause)
      continue
    }
    if (value && value.hashMatch === false && value.peerId) {
      return { ok: false, code: 'TG_IDENTITY_MISMATCH', elapsedMs: now() - started, reopens, staleReopens, last: value }
    }
    // hash совпал, но peerId не равен числовому ID — это не «ещё грузится»,
    // а чужое/несогласованное состояние; identity guard не обходим.
    if (value && value.hashMatch === true && value.peerId && value.peerOk === false) {
      return { ok: false, code: 'TG_IDENTITY_MISMATCH', elapsedMs: now() - started, reopens, last: value }
    }
    // Прогреваем вьюху повторным открытием той же строки по ID, не более 2 раз.
    if (reopen && reopens < 2 && now() - lastReopen >= 5000) {
      reopens += 1
      lastReopen = now()
      try { await reopen() } catch (e) {}
      if (!current()) return { cancelled: true }
      continue
    }
    const pause = Math.min(500, Math.max(0, deadline - now()))
    if (pause) await sleep(pause)
  }
  return { ok: false, code: current() ? 'TG_PEER_NOT_READY' : 'TG_CANCELLED', elapsedMs: now() - started, reopens, staleReopens }
}
/* TG_PEER_AWAIT_END */
/* TG_FEED_BIND_V1_BEGIN */
// Привязка конкретного DOM-узла ленты к peer. webk пересоздаёт pane при
// перерисовке, поэтому замена узла при том же доказанном владельце — не
// признак чужого чата. Перепривязка разрешена только когда владелец
// подтверждён, peer совпадает с сохранённым, а новое окно содержит хотя бы
// один anchor mid прежней привязки. Всё остальное — fail-closed, как раньше.
function __chatHubTgFeedBind(saved, owner, node, peer, runId, cutoffMs, wanted, bound) {
  const want = String(peer == null ? '' : peer)
  if (!owner || owner.ok !== true) return { ok: false, mismatch: true, code: (owner && owner.code) || 'FEED_OWNER_UNPROVEN' }
  if (owner.ownerPeer !== want) return { ok: false, mismatch: true, code: 'FEED_OWNER_MISMATCH' }
  if (bound !== true) return { ok: true, rebind: false, fresh: true }
  if (!saved || saved.node == null) return { ok: false, failed: true }
  if (saved.runId !== runId || saved.cutoffMs !== cutoffMs || saved.peer !== want || saved.wanted !== wanted) {
    return { ok: false, failed: true }
  }
  if (saved.node === node) {
    if (saved.ownerPeer !== owner.ownerPeer || saved.ownerVia !== owner.via) {
      return { ok: false, mismatch: true, code: 'FEED_OWNER_CHANGED' }
    }
    return { ok: true, rebind: false, fresh: false }
  }
  return { ok: true, rebind: true, fresh: false }
}

function __chatHubTgFeedRebind(state, node, owner, messages) {
  if (!state || !node) return false
  if (owner && owner.ok === true && owner.ownerPeer !== undefined &&
      String(owner.ownerPeer) !== String(state.peer)) return false
  const mids = []
  for (const item of Array.isArray(messages) ? messages : []) {
    const mid = item && item.mid ? String(item.mid) : ''
    if (mid && !mids.includes(mid)) mids.push(mid)
    if (mids.length >= 20) break
  }
  if (!mids.length) return false
  const anchors = Array.isArray(state.anchorMids) ? state.anchorMids.map(String) : []
  // Пустой набор anchor — непрерывность не доказана; перепривязка запрещена.
  if (!anchors.length || !mids.some(mid => anchors.includes(mid))) return false
  state.node = node
  if (owner && owner.ok === true) { state.ownerPeer = owner.ownerPeer; state.ownerVia = owner.via }
  state.anchorMids = mids
  return true
}
/* TG_FEED_BIND_V1_END */
/* TG_SOURCE_V1_BEGIN */
// P2-03 × Telegram: где брать DOM для чтения чата.
//
// Копия-источник (P2-03) приоритетна: она не перезагружает и не прокручивает
// представление пользователя. Но короткоживущая вьюха — это второй экземпляр
// webk, который поднимается асинхронно: document.readyState=complete наступает
// раньше, чем приложение создаёт rootScope.managers, appImManager и
// appDialogsManager. До их появления клик по строке списка ничего не открывает,
// и сбор заканчивался TG_PEER_NOT_READY при живом чате в соседней вкладке.
// Поэтому копия допускается к сбору только после полной инициализации webk.
//
// Если копия не поднялась (или показывает страницу входа — значит, в ней нет
// сессии), она снимается, а сбор идёт прежним рабочим путём: представление
// этого же пина. Гарантии P2-03 при этом не теряются — чужие вьюхи не
// трогаются, а активное представление не перезагружается: для него запрещён
// loadURL (reload) и разрешён только переход по строке, который wire и так
// делает для identity.
//
// Выбор запасного источника теперь автоматический и безопасный: скрытую
// пин-вьюху (не activePinId, без класса active) можно читать без вопросов —
// пользователь её не видит; открытое на экране представление не трогается
// вовсе, чат завершается кодом TG_ACTIVE_VIEW_BLOCKED. Прежняя галочка
// «читать открытое представление» убрана: прокрутка видимого чата не должна
// зависеть от настройки, которую легко забыть.
const TG_WEBK_READY_BUDGET_MS = 12000
const TG_WEBK_READY_POLL_MS = 250
const TG_WEBK_READY_MAX_MS = 60000

// Бюджет инициализации копии: параметр запуска (webkReadyMs) важнее умолчания.
// Значение только сокращает/удлиняет ожидание: identity guard и проверки
// владельца ленты не меняются.
function __chatHubTgWebkBudget(request) {
  const raw = request && request.webkReadyMs !== undefined ? request.webkReadyMs : undefined
  const value = typeof raw === 'string' && raw.trim() ? Number(raw) : raw
  return Number.isSafeInteger(value) && value > 0 ? Math.min(TG_WEBK_READY_MAX_MS, value) : TG_WEBK_READY_BUDGET_MS
}

// Гостевая проба: доказательство, что webk-приложение собрано, а не только
// загружен HTML. Функция сериализуется в guest, поэтому самодостаточна.
function __chatHubTgWebkState() {
  const value = { ready: false, readyState: '', href: '', rootScope: false, managers: false, im: false, dialogs: false, rows: 0, folders: 0 }
  try { value.readyState = String(document.readyState || '') } catch (e) {}
  try { value.href = String(location.href || '') } catch (e) {}
  let root = null
  try { root = globalThis.rootScope || null } catch (e) { root = null }
  value.rootScope = !!root
  const managers = root && root.managers ? root.managers : null
  value.managers = !!managers
  let im = null
  let dialogs = null
  try { im = globalThis.appImManager || (managers && managers.appImManager) || null } catch (e) { im = null }
  try { dialogs = globalThis.appDialogsManager || (managers && managers.appDialogsManager) || null } catch (e) { dialogs = null }
  value.im = !!im
  value.dialogs = !!dialogs
  try { value.rows = document.querySelectorAll('a.row-clickable').length } catch (e) { value.rows = 0 }
  try { value.folders = document.querySelectorAll('div.menu-horizontal-div-item').length } catch (e) { value.folders = 0 }
  value.ready = value.readyState === 'complete' && value.rootScope && value.managers && value.im && value.dialogs
  return value
}

// Один замер webk: страница входа распознаётся тем же детектором, что и в
// остальном TG-коде (__chatHubTgAuthScreen), поэтому копия без сессии не
// тратит бюджет и не считается «ещё грузится».
function __chatHubTgWebkProbe(view, waitMs) {
  if (!view || typeof view.executeJavaScript !== 'function') return Promise.resolve(null)
  const source = '(function(){try{const auth=(' + __chatHubTgAuthScreen.toString() + ')();' +
    'const value=(' + __chatHubTgWebkState.toString() + ')();value.auth=auth===true;return value}' +
    'catch(e){return {error:String((e&&e.message)||e)}}})()'
  const ms = Math.max(200, Math.min(4000, Number(waitMs) || 2000))
  let timer = null
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), ms) })
  return Promise.race([Promise.resolve().then(() => view.executeJavaScript(source)), timeout]).then(value => {
    if (timer) clearTimeout(timer)
    if (!value || typeof value !== 'object') return null
    if (String(value.error || '')) return null
    if (value.auth === true) return { ok: false, auth: true, code: 'TG_SESSION_AUTH', state: value }
    return { ok: value.ready === true, code: value.ready === true ? '' : 'TG_WEBK_NOT_READY', state: value }
  }, () => { if (timer) clearTimeout(timer); return null })
}

// Ожидание полной инициализации webk в конкретной вьюхе. Ошибка страницы входа
// прекращает ожидание сразу: повторный опрос её не исправит.
async function __chatHubTgAwaitWebk(view, current, budgetMs) {
  const deadline = Date.now() + Math.min(TG_WEBK_READY_MAX_MS, Math.max(0, Number(budgetMs) || 0))
  let last = null
  for (;;) {
    if (typeof current === 'function' && !current()) return { ok: false, cancelled: true }
    const probe = await __chatHubTgWebkProbe(view, Math.min(2000, Math.max(200, deadline - Date.now())))
    if (probe) {
      if (probe.ok) return probe
      last = probe
      if (probe.code === 'TG_SESSION_AUTH') return probe
    }
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, TG_WEBK_READY_POLL_MS))
  }
  return { ok: false, code: (last && last.code) || 'TG_WEBK_NOT_READY', state: last && last.state }
}

// Копии для этого прогона признаны негодными: следующий пин не ждёт webk заново.
function __chatHubTgCopiesBlocked(runId) {
  if (!runId || typeof state === 'undefined' || !state) return false
  const blocked = state.mcpTgCopyBlocked
  return !!(blocked && blocked.runId === runId)
}

function __chatHubTgBlockCopies(runId, code) {
  if (!runId || typeof state === 'undefined' || !state) return
  state.mcpTgCopyBlocked = { runId, code: code || 'TG_WEBK_NOT_READY', at: Date.now() }
}

// Готовность документа и навигация для выбранной вьюхи. Поведение прежнее:
// адрес выставляется очередью предзагрузки, устаревший документ (dataset уже
// равен адресу пина, а hash другой) один раз перезагружается — кроме активного
// представления: его перезагрузка и есть то, что запрещает P2-03.
async function __chatHubTgPrepareSource(view, pin, current, allowReload) {
  const hash = (String(pin && pin.url || '').match(/#([-@A-Za-z0-9_]+)$/) || [])[1] || ''
  let readyBudget = 8000
  if (pin && pin.url && view.dataset && !view.dataset.loadedSrc) {
    if (typeof enqueueLoad === 'function') enqueueLoad(view, pin.url, true)
    // Голова очереди может съесть восемь секунд до старта этой вьюхи.
    readyBudget = 17000
  }
  // Фактический адрес документа — дешёвое чтение, а не навигация: выполняется
  // всегда. Перезагрузка устаревшего документа (dataset уже равен адресу пина,
  // а hash другой) — только когда она разрешена: активное представление P2-03
  // не перезагружает, переход делает wire по строке списка.
  if (pin && pin.url && view.dataset && view.dataset.loadedSrc && typeof view.executeJavaScript === 'function') {
    let idle = false
    try { idle = typeof view.isLoading !== 'function' || view.isLoading() === false } catch (e) { idle = false }
    if (idle) {
      let currentHash = null
      try {
        const raw = await Promise.race([
          Promise.resolve(view.executeJavaScript('String((location&&location.hash)||"")')),
          new Promise(resolve => setTimeout(() => resolve(null), 1500))
        ])
        if (typeof raw === 'string') currentHash = raw
      } catch (e) { currentHash = null }
      if (allowReload && typeof currentHash === 'string' && currentHash.toLowerCase() !== '#' + hash.toLowerCase() &&
          typeof view.loadURL === 'function') {
        try { view.loadURL(pin.url) } catch (e) {}
        readyBudget = 17000
      }
    }
  }
  const ready = await __chatHubTgWaitReady(view, current, readyBudget)
  if (typeof current === 'function' && !current()) return { cancelled: true }
  if (!ready) return { ok: false, code: 'TG_VIEW_NOT_READY' }
  return { ok: true, epoch: ready.epoch }
}

// Видна ли пин-вьюха пользователю прямо сейчас. Видимой считается только
// выбранный чат (state.activePinId) с классом active: именно его прокрутка
// заметна. Если вьюха скрыта (не выбрана, без класса active или помечена
// hidden), fallback на неё безопасен. Неизвестное состояние — считаем
// видимой: лучше вернуть понятный отказ, чем прокрутить открытый чат.
function __chatHubTgPinViewVisible(pinId, view) {
  if (typeof state === 'undefined' || !state) return true
  if (!pinId) return true
  const activePin = state.activePinId ? String(state.activePinId) : ''
  const matchesActive = !!activePin && activePin === String(pinId)
  const classes = view && view.classList
  const hasClass = name => !!(classes && typeof classes.contains === 'function' && classes.contains(name))
  if (view && (view.hidden === true || hasClass('hidden'))) return false
  // Вкладка «Сборная» может быть не на экране (пользователь в настройках или
  // в мессенджере): активный чат тогда не виден, fallback на него безопасен.
  const pane = view && typeof view.closest === 'function' ? view.closest('section[data-tab]') : null
  if (pane && pane.classList && typeof pane.classList.contains === 'function' && !pane.classList.contains('visible')) return false
  if (!view) return matchesActive
  return matchesActive || hasClass('active')
}

// Выбор источника: копия P2-03 (только после полной инициализации webk), иначе —
// представление этого же пина. Копия создаётся/снимается вызывающим (P2-03).
async function __chatHubTgResolveSource(pinId, pin, current, request) {
  const runId = request && typeof request.runId === 'string' ? request.runId : ''
  let copyCode = ''
  const copy = typeof mcpExportSourceView === 'function' ? mcpExportSourceView(pinId) : null
  if (copy && !__chatHubTgCopiesBlocked(runId)) {
    const prepared = await __chatHubTgPrepareSource(copy, pin, current, false)
    if (prepared.cancelled) return { cancelled: true }
    if (prepared.ok) {
      // document.readyState мало: ждём само приложение webk.
      const webk = await __chatHubTgAwaitWebk(copy, current, __chatHubTgWebkBudget(request))
      if (webk.cancelled) return { cancelled: true }
      if (webk.ok) return { view: copy, source: 'export', epoch: prepared.epoch }
      copyCode = webk.code || 'TG_WEBK_NOT_READY'
    } else {
      copyCode = prepared.code || 'TG_VIEW_NOT_READY'
    }
    // Копия — наша вьюха: снять её можно сразу, не дожидаясь конца прогона.
    if (typeof mcpExportSourceRelease === 'function') { try { mcpExportSourceRelease(pinId) } catch (e) {} }
    __chatHubTgBlockCopies(runId, copyCode)
  }
  // Запасной источник выбирается по видимости, а не по настройке: видимую
  // пользователю вьюху не прокручиваем и не перезагружаем вовсе.
  const existing = typeof state !== 'undefined' && state && state.pinViews ? state.pinViews[pinId] : null
  if (__chatHubTgPinViewVisible(pinId, existing)) {
    return { code: 'TG_ACTIVE_VIEW_BLOCKED' }
  }
  const warm = !!(existing && existing.isConnected !== false && typeof existing.executeJavaScript === 'function')
  const view = warm ? existing : (pin && typeof ensurePinView === 'function' ? ensurePinView(pin) : null)
  if (!view || view.isConnected === false || typeof view.executeJavaScript !== 'function') {
    return { code: copyCode || 'TG_VIEW_NOT_READY' }
  }
  // Горячее представление готовим без лишней навигации (P2-03): сначала
  // фактический адрес, перезагрузка — только устаревшего документа. Видимой
  // вьюхи здесь уже нет (её отклонили выше), но проверяем ещё раз: между
  // проверкой и подготовкой вьюха могла стать активной, и loadURL для неё
  // по-прежнему запрещён.
  const allowReload = !warm || !__chatHubTgPinViewVisible(pinId, view)
  const prepared = await __chatHubTgPrepareSource(view, pin, current, allowReload)
  if (prepared.cancelled) return { cancelled: true }
  if (!prepared.ok) return { code: prepared.code || copyCode || 'TG_VIEW_NOT_READY' }
  // Пока готовили источник, пользователь мог открыть этот чат: прокручивать
  // уже видимую вьюху нельзя, даже если подготовка началась со скрытой.
  if (__chatHubTgPinViewVisible(pinId, view)) return { code: 'TG_ACTIVE_VIEW_BLOCKED' }
  return { view, source: 'pin', epoch: prepared.epoch }
}
/* TG_SOURCE_V1_END */
/* TG_WIRE_BEGIN */
async function __chatHubTgAllHistoryWire(request) {
  const chat = Array.isArray(request.chats) && request.chats.length === 1 ? request.chats[0] : null
  const pinId = chat && String(chat.pinId)
  const invalid = !chat || request.schemaVersion !== 2 || !Number.isSafeInteger(request.cutoffMs) ||
    typeof request.runId !== 'string' || !request.runId || !pinId
  if (invalid) return JSON.stringify({ runId: request.runId || null, error: 'TG_INVALID_REQUEST' })
  const old = __chatHubTgRuns.get(pinId)
  if (request.action === 'cancel') {
    if (old && old.runId === request.runId) old.signal.aborted = true
    return JSON.stringify({ runId: request.runId, cancelled: true })
  }
  if (request.action === 'start') {
    let active = old
    // Тот же runId может прийти повторно после уже выданного result (host
    // retry). Старая сессия — кэш прошлого сбора: абортим и удаляем её, чтобы
    // новый start действительно запустил движок, а не вернул session.result.
    if (active && active.runId === request.runId && active.result) {
      active.signal.aborted = true
      if (__chatHubTgRuns.get(pinId) === active) __chatHubTgRuns.delete(pinId)
      active = null
    }
    if (active && active.runId !== request.runId) {
      active.signal.aborted = true
      // Do not allow a late queued scroll to move a newer run's view.
      if (active.pendingScroll) return JSON.stringify({ runId: request.runId, error: 'TG_PREVIOUS_SCROLL_PENDING' })
    }
    if (!active) {
      const hash = (String(chat.url || '').match(/#([-@A-Za-z0-9_]+)$/) || [])[1] || ''
      const pin = (state.cfg.pinned || []).find(item => String(item.id) === pinId)
      if (!hash || !pin) return JSON.stringify({ runId: request.runId, error: 'TG_VIEW_NOT_READY' })
      const session = { runId: request.runId, cutoffMs: request.cutoffMs, signal: { aborted: false }, queue: [], seq: 0, result: null, pendingScroll: false, peer: '',
        messageLimit: __chatHubTgMessageLimit(request.messageLimit), source: '' }
      __chatHubTgRuns.set(pinId, session)
      const current = () => __chatHubTgRuns.get(pinId) === session && !session.signal.aborted
      // P2-03 × TG: копия-источник допускается к чтению только после полной
      // инициализации webk; не поднялась — читаем скрытое представление этого
      // же пина (чужие вьюхи не трогаются). Открытое на экране представление
      // не трогаем: resolve возвращает TG_ACTIVE_VIEW_BLOCKED.
      const source = await __chatHubTgResolveSource(pinId, pin, current, request)
      if (!current()) return JSON.stringify({ runId: request.runId, cancelled: true })
      if (!source || !source.view) {
        if (__chatHubTgRuns.get(pinId) === session) __chatHubTgRuns.delete(pinId)
        return JSON.stringify({ runId: request.runId, error: (source && source.code) || 'TG_VIEW_NOT_READY' })
      }
      const view = source.view
      if (!view || view.isConnected === false || typeof view.executeJavaScript !== 'function') {
        if (__chatHubTgRuns.get(pinId) === session) __chatHubTgRuns.delete(pinId)
        return JSON.stringify({ runId: request.runId, error: 'TG_VIEW_NOT_READY' })
      }
      session.navigationEpoch = source.epoch
      session.source = source.source
      const guest = async (script, scrolling, timeoutMs = 4000) => {
        if (!current()) return { cancelled: true }
        const stable = () => {
          try { return view.isConnected !== false && view.__chatHubNavigationEpoch === session.navigationEpoch && typeof view.isLoading === 'function' && view.isLoading() === false } catch (e) { return false }
        }
        // Устойчивый кадр сбрасывает счётчик восстановлений: лимит ограничивает
        // серию повторов в одном эпизоде навигации, а не весь прогон. Иначе
        // после двух эпизодов (webk перезагружает документ при переключении
        // чата) любой следующий кадр считался нестабильным, read отдавал null,
        // и здоровая выгрузка закрывалась TG_READ_FAILED на середине.
        if (session.navigationRecoveries && stable()) session.navigationRecoveries = 0
        if (!stable()) {
          const refreshed = await __chatHubTgRefreshAfterNavigation(view, session, current)
          if (!current()) return { cancelled: true }
          if (!refreshed || !stable()) return { failed: true, transient: true }
        }
        if (scrolling) session.pendingScroll = true
        let promise
        try { promise = Promise.resolve(view.executeJavaScript(script)) } catch (e) { promise = Promise.reject(e) }
        if (scrolling) promise.then(() => { session.pendingScroll = false }, () => { session.pendingScroll = false })
        let timer
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({ timeout: true }), Math.min(4000, Math.max(1, timeoutMs))) })
        let value
        try { value = await Promise.race([promise, timeout]) } catch (e) { value = { failed: true, transient: true, guestError: true } }
        clearTimeout(timer)
        if (!current()) return { cancelled: true }
        if (!stable()) {
          if (!scrolling && !(value && value.timeout)) {
            const refreshed = await __chatHubTgRefreshAfterNavigation(view, session, current, 700)
            if (!current()) return { cancelled: true }
            if (refreshed && stable()) return guest(script, false, timeoutMs)
          }
          return { failed: true, transient: true }
        }
        if (typeof value === 'string') { try { value = JSON.parse(value) } catch (e) { return { failed: true } } }
        return value
      }
      // One warm reopen: main list first (folder/archive context), then the row
      // by href or stable data-peer-id. Shared by peer warm-up and owner retry.
      const reopenRow = async () => {
        if (typeof __chatHubTgClickAllChats === 'function') {
          try { await guest('(' + __chatHubTgClickAllChats.toString() + ')()', false, 4000) } catch (e) {}
          await new Promise(resolve => setTimeout(resolve, 200))
        }
        const script = '(' + __chatHubTgClickRow.toString() + ')(' + JSON.stringify(hash) + ',' + JSON.stringify(chat.title || '') + ',12)'
        await guest(script, false, 4000)
      }
      // Patient peer readiness: hash+peer are re-checked, never assumed. The
      // view is warmed by reopening the same row (by ID) at most twice.
      const peerProbeScript = '(function(hash){const x=(' + __chatHubTgIdentity.toString() + ')();' +
        'const h=String(x.hash||"").toLowerCase(),want="#"+String(hash).toLowerCase();' +
        'const peerId=String(x.peerId||"");const numeric=/^-?[0-9]+$/.test(String(hash));' +
        'const peerOk=!!peerId&&(!numeric||peerId===String(hash));' +
        'const peerMatch=!!peerId&&numeric===true&&peerId===String(hash);' +
        'const coherent=!!peerId&&!!x.hash&&(!numeric||String(x.hash||"").replace(/^#/,"").toLowerCase()===peerId);' +
        'return {hashMatch:h===want,peerId:peerId,peerOk:peerOk,peerMatch:peerMatch,coherent:coherent,waiting:h===want&&!peerOk}})(' + JSON.stringify(hash) + ')'
      const peerReady = await __chatHubTgAwaitPeer({
        budgetMs: __chatHubTgPeerBudget(request.peerReadyMs !== undefined ? request.peerReadyMs
          : (state && state.cfg ? state.cfg.mcpTgPeerReadyMs : undefined)),
        current,
        probe: async remaining => {
          const probe = await guest(peerProbeScript, false, Math.min(4000, Math.max(1, remaining)))
          if (!probe) return { failed: true }
          return probe
        },
        reopen: reopenRow
      })
      if (peerReady.cancelled) return JSON.stringify({ runId: request.runId, cancelled: true })
      if (!peerReady.ok) {
        // Peer не поднялся за бюджет. Для деактивированной базовой группы это
        // не сбой: сервер подтверждает существование, но открывать нечего.
        // Проверка read-only и только для TG_PEER_NOT_READY; mismatch и
        // отмена сюда не попадают.
        if (peerReady.code === 'TG_PEER_NOT_READY' && typeof __chatHubTgEmptyChatProbe === 'function') {
          const emptyProbe = await guest('(' + __chatHubTgEmptyChatProbe.toString() + ')(' + JSON.stringify(hash) + ')', false, 4000)
          if (!current()) return JSON.stringify({ runId: request.runId, cancelled: true })
          if (emptyProbe && emptyProbe.mismatch === true) {
            if (__chatHubTgRuns.get(pinId) === session) __chatHubTgRuns.delete(pinId)
            return JSON.stringify({ runId: request.runId, error: 'TG_IDENTITY_MISMATCH' })
          }
          if (emptyProbe && emptyProbe.applicable === true && emptyProbe.found === true && emptyProbe.deactivated === true) {
            // Пустота доказана серверным getFullChat и либо count=0/пустой
            // историей, либо отсутствием диалога в локальном списке.
            const zeroMessages = (emptyProbe.participants === 0 &&
              (emptyProbe.historyEmpty === true || emptyProbe.topMessageAbsent === true)) || emptyProbe.dialogAbsent === true
            if (zeroMessages) {
              if (__chatHubTgRuns.get(pinId) === session) __chatHubTgRuns.delete(pinId)
              return JSON.stringify({
                runId: request.runId, cutoffMs: request.cutoffMs,
                empty: { status: 'ok', count: 0, empty: true, code: 'TG_CHAT_EMPTY_DEACTIVATED', proof: emptyProbe.dialogAbsent === true ? 'dialog_absent' : 'deactivated_empty' }
              })
            }
          }
          // Ответ getFullChat доказал, что чата нет/он недоступен иначе.
          if (emptyProbe && emptyProbe.applicable === true && emptyProbe.found === false) {
            if (__chatHubTgRuns.get(pinId) === session) __chatHubTgRuns.delete(pinId)
            return JSON.stringify({ runId: request.runId, error: 'TG_CHAT_UNAVAILABLE' })
          }
        }
        if (__chatHubTgRuns.get(pinId) === session) __chatHubTgRuns.delete(pinId)
        return JSON.stringify({ runId: request.runId, error: peerReady.code })
      }
      // A complete document may precede the chat peer; never read until the
      // exact hash and peer pass the same identity guard used for scrolling.
      const identityCheck = 'if(document.readyState!=="complete")return {failed:true};const ident=(' + __chatHubTgIdentity.toString() + ')();' +
        'if(String(ident.hash||"").toLowerCase()!=="#"+wanted.toLowerCase())return {mismatch:true};' +
        'if(!ident.peerId)return {waiting:true};' +
        'if((peer&&String(ident.peerId)!==peer)||(/^-?[0-9]+$/.test(wanted)&&String(ident.peerId)!==wanted))return {mismatch:true};'
/* TG_FEED_OWNER_V1_BEGIN */
// TG_FEED_OWNER_V1. A laid-out feed may be read only for the peer the DOM ties
// it to. webk exposes the open chat id on the pane container in some builds and
// only on the .top .peer-title[data-peer-id] header in others — the same split
// __chatHubTgVerifyOpen already handles for navigation. Proof order:
//   1. the feed or an ancestor carries data-peer-id: it must equal the header
//      peer. A different value is a mismatch, never a silent rebind;
//   2. .bubble[data-peer-id] inside the feed: every exposed value must match;
//   3. otherwise the single-pane contract: the nearest common ancestor of the
//      unique identity header and this feed holds exactly one peer header and
//      one feed. webk mounts one chat pane per open peer and replaces it on a
//      switch, so that pane is the ownership unit for header and bubbles;
//   4. a synthetic document without element links cannot express ownership, so
//      the legacy selection contract applies there. A real document always has
//      parentElement/querySelectorAll, so this branch is unreachable live.
// Every other outcome fails closed: an unproven feed must not look like data.
      function __chatHubTgFeedOwner(node, wanted) {
        const want = String(wanted == null ? '' : wanted)
        if (!node || !want) return { ok: false, code: 'FEED_OWNER_UNPROVEN' }
        const peerOf = el => {
          try { return el && typeof el.getAttribute === 'function' ? String(el.getAttribute('data-peer-id') || '') : '' } catch (e) { return '' }
        }
        const linked = typeof node.closest === 'function' || !!node.parentElement
        if (!linked || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
          return { ok: true, via: 'legacy-fixture', ownerPeer: want }
        }
        let bubbles = []
        try { bubbles = typeof node.querySelectorAll === 'function' ? Array.from(node.querySelectorAll('.bubble[data-peer-id]')) : [] } catch (e) { bubbles = [] }
        const bubblePeers = [...new Set(bubbles.map(peerOf).filter(Boolean))]
        // data-peer-id на пузыре в группах — отправитель, а не владелец ленты:
        // разные значения там нормальны и mismatch не доказывают. Пузырь
        // подтверждает владение только когда его peer совпадает с чатом
        // (каналы и личные чаты); всё остальное решает проверка панели ниже.
        const bubbleMatch = bubblePeers.length === 1 && bubblePeers[0] === want
        let owner = null
        if (typeof node.closest === 'function') {
          try { owner = node.closest('[data-peer-id]') } catch (e) { owner = null }
        } else {
          let walk = node.parentElement || null
          while (walk && !peerOf(walk)) walk = walk.parentElement || null
          owner = walk
        }
        if (owner) {
          const value = peerOf(owner)
          if (!value) return { ok: false, code: 'FEED_OWNER_UNPROVEN', ownerPeer: '' }
          if (value !== want) return { ok: false, code: 'FEED_OWNER_MISMATCH', ownerPeer: value }
          return { ok: true, via: 'owner-attr', ownerPeer: value }
        }
        if (bubbleMatch) return { ok: true, via: 'bubble-attr', ownerPeer: bubblePeers[0] }
        const headers = []
        const collect = selector => {
          let found = []
          try { found = Array.from(document.querySelectorAll(selector)) } catch (e) { found = [] }
          for (const el of found) if (!headers.includes(el) && peerOf(el)) headers.push(el)
        }
        collect('#column-center .top .peer-title[data-peer-id]')
        collect('#column-center .topbar .peer-title[data-peer-id]')
        collect('#column-center .chat-info .peer-title[data-peer-id]')
        if (!headers.length) return { ok: false, code: 'FEED_OWNER_UNPROVEN' }
        const headerPeers = [...new Set(headers.map(peerOf))]
        if (headerPeers.length > 1) return { ok: false, code: 'FEED_OWNER_AMBIGUOUS', ownerPeer: headerPeers.join(',') }
        if (headerPeers[0] !== want) return { ok: false, code: 'FEED_OWNER_MISMATCH', ownerPeer: headerPeers[0] }
        const header = headers[0]
        const nested = (a, b) => a === b ||
          (a && typeof a.contains === 'function' && a.contains(b)) ||
          (b && typeof b.contains === 'function' && b.contains(a))
        if (nested(header, node)) return { ok: false, code: 'FEED_OWNER_UNPROVEN' }
        let pane = header.parentElement || null
        while (pane && !(typeof pane.contains === 'function' && pane.contains(node))) pane = pane.parentElement || null
        if (!pane || (typeof document.body !== 'undefined' && pane === document.body) ||
            (typeof document.documentElement !== 'undefined' && pane === document.documentElement)) {
          return { ok: false, code: 'FEED_OWNER_UNPROVEN' }
        }
        let paneHeaders = []
        try { paneHeaders = Array.from(pane.querySelectorAll('.peer-title[data-peer-id]')).filter(peerOf) } catch (e) { paneHeaders = [] }
        const panePeers = [...new Set(paneHeaders.map(peerOf))]
        if (panePeers.length !== 1 || panePeers[0] !== want) return { ok: false, code: 'FEED_OWNER_MISMATCH', ownerPeer: panePeers.join(',') }
        let others = []
        try {
          others = Array.from(pane.querySelectorAll('.bubbles-scrollable, .bubbles')).filter(el => {
            if (el === node || nested(el, node)) return false
            // Скрытые остатки прежней разметки в той же панели — не вторая
            // лента: учитываем только реально показанные.
            if (el.isConnected === false || !(Number(el.clientHeight) > 0)) return false
            const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
            if (rect && (!(Number(rect.width) > 0) || !(Number(rect.height) > 0))) return false
            const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
            return !(style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'))
          })
        } catch (e) { others = [] }
        if (others.length) return { ok: false, code: 'FEED_OWNER_AMBIGUOUS' }
        return { ok: true, via: 'pane-contract', ownerPeer: want }
      }
      /* TG_FEED_OWNER_V1_END */
      // Persist the concrete DOM node in the guest. The host's bound flag makes
      // a document replacement fail closed instead of silently binding anew.
      // The owner proof runs on every call, including the first one, so a pane
      // that already belongs to another peer is rejected before any read.
      const feedCheck = 'const node=(' + __chatHubTgSelectFeed.toString() + ')();if(!node)return {failed:true};' +
        'const owner=(' + __chatHubTgFeedOwner.toString() + ')(node,String(ident.peerId));' +
        'if(!owner||!owner.ok)return {ownerMismatch:true,ownerCode:(owner&&owner.code)||"FEED_OWNER_UNPROVEN"};' +
        'const key="__chatHubTgBoundFeedV1";const saved=globalThis[key];const peerNow=String(ident.peerId);' +
        'const bind=(' + __chatHubTgFeedBind.toString() + ')(saved,owner,node,peerNow,runId,cutoffMs,wanted,bound);' +
        'if(!bind.ok)return bind.mismatch?{ownerMismatch:true,ownerCode:bind.code||"FEED_OWNER_MISMATCH"}:{failed:true};' +
        'if(bind.fresh){globalThis[key]={node,runId,cutoffMs,peer:peerNow,wanted,ownerPeer:owner.ownerPeer,ownerVia:owner.via}}' +
        'const value=(' + __chatHubTgReadWindow.toString() + ')(node,String(ident.title||""));' +
        'const state=globalThis[key];' +
        'let contentChanged=false;const windowMids=[];' +
        'if(value.ok){for(const item of value.messages){const mid=item&&item.mid?String(item.mid):"";if(mid&&!windowMids.includes(mid))windowMids.push(mid);if(windowMids.length>=20)break}}' +
        'if(bind.rebind){if(!(' + __chatHubTgFeedRebind.toString() + ')(state,node,owner,value.ok?value.messages:[]))return {failed:true}}' +
        'if(bound&&state&&state.anchorMids&&state.anchorMids.length&&value.ok){contentChanged=!windowMids.some(mid=>state.anchorMids.includes(mid))}' +
        // Терминатор обязателен: к feedCheck дописываются ещё инструкции
        // (return/const) без перевода строки, и без `;` получалось
        // `...windowMidsreturn {...}` — SyntaxError во всём гостевом скрипте.
        // Тогда executeJavaScript отклонялся, rewind/read отдавали failed, и
        // выгрузка одного здорового TG-чата заканчивалась TG_READ_FAILED.
        'if(state&&windowMids.length)state.anchorMids=windowMids;'
      // Якоря теперь скользящие: контракт непрерывности — пересечение с
      // предыдущим прочитанным окном, а не с окном привязки. webk пересоздаёт
      // срез ленты при подгрузке истории, поэтому прежний «первый» набор
      // исчезал штатно и давал ложный FEED_CONTENT_CHANGED на стабильном чате.
      // Расхождение якорей теперь сигнал перечитать окно, а не отказ: владение
      // лентой уже доказано owner-проверкой и identity guard.
      const readScript = '((wanted,peer,runId,cutoffMs,scope,bound)=>{' + identityCheck + feedCheck +
        'return {runId,cutoffMs,scope,peer:peerNow,contentChanged,scrollTop:Number(node.scrollTop)||0,messages:value.ok?value.messages:[]}})(' + JSON.stringify(hash) + ','
      const moveScript = '((wanted,peer,runId,cutoffMs,scope,bound)=>{' + identityCheck + feedCheck +
        'const before=Number(node.scrollTop)||0;node.scrollTop=before-(Number(node.clientHeight)||0)*0.9;const after=Number(node.scrollTop)||0;if(after===before)node.dispatchEvent(new Event("scroll"));return {runId,cutoffMs,scope,moved:true,scrolled:after<before,atTop:after===0,scrollTop:after,scrollHeight:Number(node.scrollHeight)||0,clientHeight:Number(node.clientHeight)||0}})(' + JSON.stringify(hash) + ','
      // Переиспользованная вьюха может стоять наверху: перед сбором уходим вниз,
      // к самым новым сообщениям, и только потом идём вверх. atBottom — низ
      // загруженной ленты; драйвер повторяет попытку, пока webk дописывает низ.
      const rewindScript = '((wanted,peer,runId,cutoffMs,scope,bound)=>{' + identityCheck + feedCheck +
        'const sh=Number(node.scrollHeight)||0,ch=Number(node.clientHeight)||0;const max=Math.max(0,sh-ch);node.scrollTop=max;const top=Number(node.scrollTop)||0;if(top===0)node.dispatchEvent(new Event("scroll"));return {runId,cutoffMs,scope,rewound:true,atBottom:top>=max-4||sh<=ch+8,scrollTop:top,scrollHeight:sh,clientHeight:ch}})(' + JSON.stringify(hash) + ','
      // Верх ленты: webk догружает историю по событию прокрутки. На scrollTop=0
      // само по себе событие не возникает, поэтому каждый раунд ожидания
      // «трогает» ленту, иначе подгрузка никогда не стартует и сбор закрывается
      // TG_TOP_REACHED с первым (коротким) окном.
      const nudgeScript = '((wanted,peer,runId,cutoffMs,scope,bound)=>{' + identityCheck + feedCheck +
        'const sh=Number(node.scrollHeight)||0,ch=Number(node.clientHeight)||0;node.scrollTop=1;node.scrollTop=0;' +
        'try{node.dispatchEvent(new Event("scroll",{bubbles:true}))}catch(e){}' +
        'return {runId,cutoffMs,scope,nudged:true,scrollTop:Number(node.scrollTop)||0,scrollHeight:sh,clientHeight:ch}})(' + JSON.stringify(hash) + ','
      const wireArgs = () => JSON.stringify(session.peer) + ',' + JSON.stringify(session.runId) + ',' + JSON.stringify(session.cutoffMs) + ',"all_history",' + JSON.stringify(session.feedBound === true) + ')'
      // Owner mismatch is often a stale pane, not a foreign chat. Bounded retries:
      // reopen the same row, re-verify hash+peer, reset the feed binding, then
      // re-read. A third mismatch keeps the error code; identity never relaxes.
      const retryOwnerOnce = async () => {
        const used = Number(session.ownerRetries) || 0
        if (used >= 2) return false
        session.ownerRetries = used + 1
        session.feedBound = false
        try { await guest('try{delete globalThis.__chatHubTgBoundFeedV1}catch(e){};true', false, 1500) } catch (e) {}
        await reopenRow()
        const deadline = Date.now() + 6000
        while (current() && Date.now() < deadline) {
          const probe = await guest(peerProbeScript, false, Math.min(3000, Math.max(1, deadline - Date.now())))
          if (probe && ((probe.hashMatch === true && probe.peerOk === true) || probe.peerMatch === true)) {
            // Дать webk смонтировать ленту заново, иначе следующий кадр снова
            // увидит прежнюю панель и повторит тот же отказ.
            await new Promise(resolve => setTimeout(resolve, 250))
            return true
          }
          await new Promise(resolve => setTimeout(resolve, 250))
        }
        return false
      }
      const driver = {
        async read() {
          const deadline = Date.now() + 6000
          let contentMiss = 0
          let transientMiss = 0
          while (current() && Date.now() < deadline) {
            const value = await guest(readScript + wireArgs(), false, Math.max(1, deadline - Date.now()))
            if (!current()) return { cancelled: true }
            if (!value || value.timeout || value.cancelled) return value
            if (value.ownerMismatch) {
              if (await retryOwnerOnce()) return driver.read()
              return { ownerMismatch: true, code: value.ownerCode || 'FEED_OWNER_MISMATCH' }
            }
            // Кадр навигации/перезагрузки webk — не приговор источнику: пока
            // окно не истекло, повторяем чтение, иначе одна неустойчивая
            // секунда закрывала здоровую выгрузку кодом TG_READ_FAILED.
            if (value.failed && value.transient === true) {
              transientMiss += 1
              if (transientMiss > 8) return null
              const pause = Math.min(200, Math.max(0, deadline - Date.now()))
              if (pause) await new Promise(resolve => setTimeout(resolve, pause))
              continue
            }
            if (value.failed) return null
            if (value.mismatch) return { identity: '', messages: [] }
            if (value.waiting) {
              const pause = Math.min(200, Math.max(0, deadline - Date.now()))
              if (pause) await new Promise(resolve => setTimeout(resolve, pause))
              continue
            }
            if (value.runId !== session.runId || value.cutoffMs !== session.cutoffMs || value.scope !== 'all_history') return null
            // webk пересоздал срез ленты: перечитываем окно, а не теряем данные.
            // Две попытки на перечитывание, затем окно принимается как есть —
            // владение лентой уже доказано owner-проверкой и identity guard.
            if (value.contentChanged === true && contentMiss < 2) {
              contentMiss += 1
              const pause = Math.min(200, Math.max(0, deadline - Date.now()))
              if (pause) await new Promise(resolve => setTimeout(resolve, pause))
              continue
            }
            if (!session.peer) session.peer = String(value.peer || '')
            session.feedBound = true
            return { identity: hash, messages: value.messages, scrollTop: value.scrollTop }
          }
          return current() ? { timeout: true } : { cancelled: true }
        },
        async advance() {
          // Нестабильный кадр — временный: две ограниченные попытки, затем
          // прежний отказ. Отмена и чужая лента по-прежнему решаются сразу.
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const value = await guest(moveScript + wireArgs(), true)
            if (!value) return null
            if (value.ownerMismatch) {
              if (await retryOwnerOnce()) return driver.advance()
              return { ownerMismatch: true, code: value.ownerCode || 'FEED_OWNER_MISMATCH' }
            }
            if (value.failed && value.transient === true && attempt < 2) {
              await new Promise(resolve => setTimeout(resolve, 150))
              continue
            }
            if (value.failed || value.mismatch || value.waiting) return null
            if (!value.timeout && !value.cancelled && (value.runId !== session.runId || value.cutoffMs !== session.cutoffMs || value.scope !== 'all_history')) return null
            return value
          }
          return null
        },
        // Allow webk's asynchronous history fetch to settle before declaring no progress.
        delay: () => new Promise(resolve => setTimeout(resolve, 2000)),
        // Мелкий шаг опроса: окна ожидания считают время сами, а драйвер только
        // выдерживает паузу между чтениями.
        wait: ms => new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0))),
        // Ставим ленту вниз, к самым новым. Возвращает ok только при доказанной
        // привязке к тому же peer; иначе движок не вправе объявлять complete.
        // webk дописывает низ асинхронно, поэтому низ перепроверяется: пока
        // scrollTop не у края, попытка повторяется (ограниченно).
        async rewind() {
          let last = null
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const value = await guest(rewindScript + wireArgs(), true, 4000)
            if (!value) return last ? { ok: true, atBottom: false, ...last } : { ok: false, code: 'TG_SCROLL_FAILED' }
            if (value.cancelled) return { cancelled: true }
            if (value.timeout) return last ? { ok: true, atBottom: false, ...last } : { ok: false, code: 'TG_TIMEOUT' }
            if (value.ownerMismatch) {
              if (await retryOwnerOnce()) return driver.rewind()
              return { ok: false, ownerMismatch: true, code: value.ownerCode || 'TG_FEED_OWNER_MISMATCH' }
            }
            if (value.failed && value.transient === true) {
              // Навигация webk во время установки ленты: повторяем в пределах
              // тех же четырёх попыток, а не отдаём TG_READ_FAILED сразу.
              await new Promise(resolve => setTimeout(resolve, 200))
              continue
            }
            if (value.failed || value.mismatch || value.waiting) return { ok: false, code: 'TG_READ_FAILED' }
            if (value.runId !== session.runId || value.cutoffMs !== session.cutoffMs || value.scope !== 'all_history') {
              return { ok: false, code: 'TG_RUN_MISMATCH' }
            }
            if (!session.peer) session.peer = String(value.peer || '')
            session.feedBound = true
            last = { scrollTop: value.scrollTop, scrollHeight: value.scrollHeight, clientHeight: value.clientHeight }
            if (value.atBottom === true) return { ok: true, atBottom: true, ...last }
            await new Promise(resolve => setTimeout(resolve, 250))
          }
          return { ok: true, atBottom: false, ...last }
        },
        // Толчок у верхней границы: без события прокрутки webk не догружает
        // историю. Только чтение/ожидание наверху оставляло сбор с первым окном.
        async nudge() {
          const value = await guest(nudgeScript + wireArgs(), true, 2500)
          if (!value) return false
          if (value.cancelled || value.timeout) return false
          if (value.ownerMismatch) {
            if (await retryOwnerOnce()) return driver.nudge()
            return false
          }
          if (value.failed || value.mismatch || value.waiting) return false
          return value.nudged === true
        },
        // Индикатор загрузки webk. null — селектор не прочитан; это не «занято».
        busy: async () => {
          const value = await guest('(' + __chatHubTgFeedBusy.toString() + ')()', false, 2000)
          if (!value || typeof value.busy !== 'boolean') return null
          return value.busy
        }
      }
      const engineRequest = { schemaVersion: 2, scope: 'all_history', cutoffMs: request.cutoffMs, runId: request.runId, chatKey: hash, signal: session.signal,
        messageLimit: session.messageLimit, windowStartMs: request.windowStartMs }
      Promise.resolve(__chatHubTgAllHistoryEngine(engineRequest, driver, async batch => {
        while (current() && session.queue.length >= 2) await new Promise(resolve => setTimeout(resolve, 50))
        if (current()) session.queue.push({ seq: ++session.seq, messages: batch })
      })).then(value => { session.result = value }, () => {
        session.result = { acquisition: 'error', reasons: ['TG_ENGINE_FAILED'], eof: { proven: false }, snapshot: { proven: false } }
      })
    }
  }
  const session = __chatHubTgRuns.get(pinId)
  if (!session || session.runId !== request.runId || session.cutoffMs !== request.cutoffMs) return JSON.stringify({ runId: request.runId, error: 'TG_RUN_MISMATCH' })
  if (Number.isSafeInteger(request.ack) && session.queue.length && session.queue[0].seq === request.ack) session.queue.shift()
  if (session.queue.length) return JSON.stringify({ runId: session.runId, cutoffMs: session.cutoffMs, batch: session.queue[0] })
  if (session.result) {
    const result = session.result
    // Результат одноразовый: host retry обязан стартовать новый сбор, а не
    // получить тот же объект из кэша. Удаляем сессию до ответа.
    if (__chatHubTgRuns.get(pinId) === session) __chatHubTgRuns.delete(pinId)
    return JSON.stringify({ runId: session.runId, cutoffMs: session.cutoffMs, result })
  }
  await new Promise(resolve => setTimeout(resolve, 50))
  return JSON.stringify({ runId: session.runId, cutoffMs: session.cutoffMs, source: session.source || '', pending: true })
}
/* TG_WIRE_END */

async function __chatHubCollectTelegramHistory(requestJson) {
  const report = { chats: [], restored: false, notes: [] }
  let request = null
  try {
    const value = typeof requestJson === 'string' ? JSON.parse(requestJson) : requestJson
    request = value && typeof value === 'object' ? value : null
  } catch (e) { request = null }
  if (request && request.scope === 'all_history') {
    // P2-03: DOM-источник этого пина готовится прямо перед чтением. Копия
    // создаётся только для пина из подтверждённого плана; MM/YDX сюда не
    // попадают вовсе — они читаются коннектором.
    const single = Array.isArray(request.chats) && request.chats.length === 1 ? request.chats[0] : null
    // Копии уже признаны негодными в этом прогоне (webk в них не поднялся):
    // второй экземпляр webk не создаём вовсе — пин читается из представления.
    const copiesBlocked = typeof __chatHubTgCopiesBlocked === 'function' && __chatHubTgCopiesBlocked(request.runId)
    if (single && single.pinId !== undefined && (!request.action || request.action === 'start') &&
        !copiesBlocked && typeof mcpExportSourceAcquire === 'function') {
      try { mcpExportSourceAcquire(String(single.pinId)) } catch (e) {}
    }
    return __chatHubTgAllHistoryWire(request)
  }
  const list = request && Array.isArray(request.chats) ? request.chats : []
  const chatTimeoutMs = Math.min(60000, Math.max(2000, Number(request && request.chatTimeoutMs) || 30000))
  const progressStats = { done: 0, ok: 0, skipped: 0, errors: 0 }
  const notifyProgress = (chat, status) => {
    progressStats.done += 1
    if (status === 'ok') progressStats.ok += 1
    else if (status === 'skipped') progressStats.skipped += 1
    else progressStats.errors += 1
    try {
      // Host-level batching isolates one executeJavaScript call per pin and
      // publishes the aggregate counter from main. Do not emit a misleading
      // 1/1 guest event in that mode.
      if (request && request.hostBatch === true) return
      if (typeof window !== 'undefined' && window.hub && typeof window.hub.mcpPrefetchProgress === 'function') {
        const pending = window.hub.mcpPrefetchProgress({
          service: 'tg', pinId: chat && chat.pinId !== undefined ? String(chat.pinId) : '',
          done: progressStats.done, total: list.length, ok: progressStats.ok,
          skipped: progressStats.skipped, errors: progressStats.errors,
          current: String(chat && chat.title != null ? chat.title : '').trim()
        })
        if (pending && typeof pending.catch === 'function') pending.catch(() => {})
      }
    } catch (e) {}
  }
  const push = async (chat, status, code, messages, detail, coverage) => {
    const entry = {
      pinId: chat && chat.pinId !== undefined ? chat.pinId : null,
      status,
      code: code || null,
      coverage: coverage || 'window',
      messages: Array.isArray(messages) ? messages : [],
      ...(detail && typeof detail === 'object' ? { detail } : {})
    }
    report.chats.push(entry)
    notifyProgress(chat, status)
  }

  // Префлайт: webk иногда остаётся пустым скелетом — строк списка нет, hash
  // не открывает чат. Раньше в этом состоянии каждый пин получал
  // SWITCH_TIMEOUT после полного таймаута; теперь сначала ищем живое окно и
  // при пустоте отвечаем одним понятным кодом на всю выгрузку.
  const candidates = []
  const activePin = (state.cfg.pinned || []).find(pin => pin.id === state.activePinId && pin.serviceId === 'tg')
  if (activePin && state.pinViews[activePin.id]) candidates.push({ view: state.pinViews[activePin.id], source: 'pin' })
  if (state.svcViews.tg) candidates.push({ view: state.svcViews.tg, source: 'service' })
  // Любой вызов гостевой страницы ограничен по времени: замороженная вкладка
  // иначе не отвечает никогда, и «Выгрузка идёт…» висит без конца.
  const withTimeout = (promise, ms, code) => new Promise(resolve => {
    let settled = false
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value) }
    const timer = setTimeout(() => finish({ ok: false, code: code || 'TG_VIEW_FROZEN' }), Math.max(1, Number(ms) || 5000))
    Promise.resolve(promise).then(value => finish(value), () => finish({ ok: false, code: code || 'TG_VIEW_FROZEN' }))
  })
  const probe = async view => {
    try {
      const raw = await withTimeout(view.executeJavaScript('(' + __chatHubTgProbeView.toString() + ')()'), 4000, 'TG_VIEW_FROZEN')
      if (!raw || (raw.ok === false && raw.code === 'TG_VIEW_FROZEN')) return null
      const value = typeof raw === 'string' ? JSON.parse(raw) : raw
      return value && typeof value === 'object' ? value : null
    } catch (e) { return null }
  }
  const checked = []
  for (const candidate of candidates) {
    const view = candidate.view
    if (!view || view.isConnected === false || typeof view.executeJavaScript !== 'function') continue
    const info = await probe(view)
    if (info) checked.push({ view, source: candidate.source, info })
  }
  const onTelegram = checked.filter(item => String(item.info.href || '').startsWith('https://web.telegram.org'))
  const chosen = onTelegram.find(item => Number(item.info.rows) > 0) ||
    onTelegram.find(item => Number(item.info.bubbles) > 0) ||
    null
  if (!chosen) {
    const detail = checked.length
      ? checked.map(item => item.source + ': rows=' + (Number(item.info.rows) || 0) + ', ready=' + String(item.info.readyState || '?')).join('; ')
      : 'нет доступных вьюх'
    const code = onTelegram.length ? 'TG_VIEW_NOT_READY' : 'TG_VIEW_MISSING'
    for (const chat of list) await push(chat, 'error', code)
    report.notes.push('TG: ' + code + ' — ' + detail)
    return JSON.stringify(report)
  }
  const wv = chosen.view
  const info = chosen.info
  report.notes.push('TG: рабочий webview — ' + chosen.source + ', строк ' + (Number(info.rows) || 0) +
    ', ready=' + String(info.readyState || '?') + ', bubbles=' + (Number(info.bubbles) || 0))
  const call = (fn, ...args) => wv.executeJavaScript('(' + fn.toString() + ')(' + args.map(arg => JSON.stringify(arg)).join(', ') + ')')
  let chatDeadline = 0
  const remainingChatMs = () => Math.max(0, chatDeadline - Date.now())
  const chatTimeout = phase => ({ ok: false, code: 'TG_CHAT_TIMEOUT', detail: { phase } })
  const json = async (promise, ms, phase = 'guest') => {
    const remaining = remainingChatMs()
    if (remaining <= 0) return chatTimeout(phase)
    try {
      const value = await withTimeout(promise, Math.min(Number(ms) || 8000, remaining), 'TG_VIEW_FROZEN')
      if (value && value.ok === false && value.code === 'TG_VIEW_FROZEN' && remainingChatMs() <= 0) return chatTimeout(phase)
      return typeof value === 'string' ? JSON.parse(value) : value
    } catch (e) { return null }
  }

  const before = await json(call(__chatHubTgIdentity), 5000)
  const original = before && before.hash ? { hash: before.hash, title: before.title } : null

  let diagSent = false
  for (const chat of list) {
    chatDeadline = Date.now() + chatTimeoutMs
    const hash = (String(chat && chat.url || '').match(/#([-@A-Za-z0-9_]+)/) || [])[1] || ''
    if (!hash) { await push(chat, 'error', 'BAD_CHAT_ID'); continue }
    const pin = (state.cfg.pinned || []).find(item => String(item.id) === String(chat.pinId))
    if (!pin) { await push(chat, 'error', 'TG_PIN_MISSING'); continue }
    const wv = typeof ensurePinView === 'function' ? ensurePinView(pin) : null
    if (!wv) { await push(chat, 'error', 'TG_VIEW_MISSING'); continue }
    // executeJavaScript бросает синхронно до dom-ready: сначала ждём событие,
    // а вызовы делаем через evalView, чтобы синхронный брос не ушёл в main.
    const evalView = (view, script) => {
      try { return view.executeJavaScript(script) } catch (e) { return Promise.reject(e) }
    }
    let ready = wv.__chatHubDomReady === true
    if (!ready) {
      const waitMs = Math.min(8000, remainingChatMs())
      if (waitMs > 0) {
        ready = await new Promise(resolve => {
          let done = false
          let timer = null
          const onReady = () => { wv.__chatHubDomReady = true; finish(true) }
          const finish = value => {
            if (done) return
            done = true
            if (timer) clearTimeout(timer)
            try {
              if (typeof wv.removeEventListener === 'function') wv.removeEventListener('dom-ready', onReady)
            } catch (e) {}
            resolve(value)
          }
          try {
            wv.addEventListener('dom-ready', onReady, { once: true })
            timer = setTimeout(() => finish(false), waitMs)
          } catch (e) { finish(false) }
        })
      }
    }
    if (!ready) {
      const code = remainingChatMs() <= 0 ? 'TG_CHAT_TIMEOUT' : 'TG_VIEW_NOT_READY'
      await push(chat, 'error', code, [], code === 'TG_CHAT_TIMEOUT' ? { phase: 'dom-ready' } : null)
      continue
    }
    let read = null
    while (remainingChatMs() > 0) {
      read = await json(evalView(wv, '(' + __chatHubTgReadWindow.toString() + ')()'), 4000, 'read')
      if (read && read.ok === true) break
      if (read && read.code === 'NO_MESSAGES' || read && read.code === 'TG_CHAT_TIMEOUT') break
      const pause = Math.min(700, remainingChatMs())
      if (pause <= 0) break
      await new Promise(resolve => setTimeout(resolve, pause))
    }
    // Пустое окно за период — не ошибка: чат просто пропускается, как у MM/MAX.
    if (!read || read.ok !== true) {
      if (read && read.code === 'NO_MESSAGES') { await push(chat, 'skipped', 'no_messages'); continue }
      if (read && read.code === 'TG_CHAT_TIMEOUT' || remainingChatMs() <= 0) {
        await push(chat, 'error', 'TG_CHAT_TIMEOUT', [], { phase: 'read' })
        continue
      }
      await push(chat, 'error', 'TG_VIEW_NOT_READY')
      continue
    }
    const chatId = hash
    // Листаем ленту вверх: webk рендерит только окно, поэтому читаем его шагами
    // и склеиваем по data-mid, пока не дойдём до начала периода или до 60 шагов.
    const collected = read.messages.slice()
    const seen = new Set(collected.map(item => item.mid ||
      (item.date + '|' + item.time + '|' + item.author + '|' + item.text.slice(0, 80))))
    const windowStartMs = request && Number.isFinite(request.windowStartMs) ? request.windowStartMs : null
    const oldestOf = items => {
      let oldest = null
      for (const item of items) {
        const stamp = __chatHubTgEpochStamp(item.ts) || (__chatHubTgStamp(item.date, item.time, Date.now()) || {}).timestamp
        if (!stamp) continue
        const ms = Date.parse(stamp)
        if (Number.isFinite(ms) && (oldest === null || ms < oldest)) oldest = ms
      }
      return oldest
    }
    let coverage = 'window'
    let steps = 1
    let chatTimedOut = false
    let timeoutPhase = 'metrics'
    let metrics = await json(evalView(wv, '(' + __chatHubTgFeedMetrics.toString() + ')()'), 4000, 'metrics')
    if (metrics && metrics.code === 'TG_CHAT_TIMEOUT') {
      chatTimedOut = true
    }
    if (metrics && metrics.ok === true) {
      let reserve = Number(metrics.reserve) || 0
      const oldest = oldestOf(collected)
      coverage = reserve <= 4 || (oldest !== null && windowStartMs !== null && oldest <= windowStartMs) ? 'full' : 'window'
      while (coverage !== 'full' && steps < 60 && remainingChatMs() > 0) {
        const top = Math.max(0, (Number(metrics.scrollTop) || 0) - (Number(metrics.clientHeight) || 0) * 0.9)
        const moved = await json(evalView(wv, '(' + __chatHubTgScrollFeedTo.toString() + ')(' + top + ')'), 4000, 'scroll')
        if (moved && moved.code === 'TG_CHAT_TIMEOUT') { chatTimedOut = true; timeoutPhase = 'scroll'; break }
        const pause = Math.min(400, remainingChatMs())
        if (pause <= 0) { chatTimedOut = true; timeoutPhase = 'scroll'; break }
        await new Promise(resolve => setTimeout(resolve, pause))
        const next = await json(evalView(wv, '(' + __chatHubTgReadWindow.toString() + ')()'), 4000, 'scroll')
        if (!next || next.ok !== true) {
          if (next && next.code === 'TG_CHAT_TIMEOUT') { chatTimedOut = true; timeoutPhase = 'scroll' }
          break
        }
        for (const item of next.messages) {
          const key = item.mid || (item.date + '|' + item.time + '|' + item.author + '|' + item.text.slice(0, 80))
          if (!seen.has(key)) { seen.add(key); collected.push(item) }
        }
        steps += 1
        metrics = await json(evalView(wv, '(' + __chatHubTgFeedMetrics.toString() + ')()'), 4000, 'scroll')
        if (!metrics || metrics.ok !== true) {
          if (metrics && metrics.code === 'TG_CHAT_TIMEOUT') { chatTimedOut = true; timeoutPhase = 'scroll' }
          break
        }
        reserve = Number(metrics.reserve) || 0
        const oldestNow = oldestOf(collected)
        if (reserve <= 4 || (oldestNow !== null && windowStartMs !== null && oldestNow <= windowStartMs)) coverage = 'full'
      }
      if (steps >= 60 && coverage !== 'full') coverage = 'truncated'
    }
    if (remainingChatMs() <= 0) { chatTimedOut = true; timeoutPhase = timeoutPhase || 'guest' }
    if (chatTimedOut && coverage !== 'full') coverage = collected.length ? 'truncated' : 'window'
    if (coverage === 'full' || coverage === 'truncated') {
      report.notes.push('TG: ' + String(chat && chat.title || hash) + ' — собрано ' + collected.length +
        ' сообщений, шагов ' + steps + ', покрытие: ' + coverage)
    }
    const messages = []
    let withTs = 0
    for (let index = 0; index < collected.length; index += 1) {
      const item = collected[index]
      // data-timestamp точнее разделителя: при виртуализации дата может быть
      // выше окна, а атрибут времени есть у самого пузыря.
      const fromAttr = __chatHubTgEpochStamp(item.ts)
      let stamp = fromAttr
      let dayOnly = false
      if (!stamp) {
        const parsed = __chatHubTgStamp(item.date, item.time, Date.now())
        stamp = parsed ? parsed.timestamp : null
        dayOnly = parsed ? parsed.dayOnly === true : false
      }
      if (fromAttr) withTs += 1
      messages.push({
        service: 'tg',
        chatId,
        messageId: item.mid || ('tg:' + chatId + ':' + index),
        author: item.author || (item.out ? 'Я' : '—'),
        timestamp: stamp,
        dayOnly: dayOnly,
        text: item.text,
        links: __chatHubMaxLinks(item.text)
      })
    }
    if (!diagSent) {
      const dates = Array.isArray(read.dateSamples) ? read.dateSamples.slice(0, 4).join(' | ') : ''
      report.notes.push('TG диагностика: service=' + (Number(read.serviceCount) || 0) +
        ', ts=' + withTs + '/' + messages.length + ', даты: ' + (dates || '—'))
      diagSent = true
    }
    if (chatTimedOut) {
      await push(chat, 'error', 'TG_CHAT_TIMEOUT', messages, { phase: timeoutPhase }, coverage)
      continue
    }
    await push(chat, messages.length ? 'ok' : 'skipped', messages.length ? null : 'NO_MESSAGES', messages, null, coverage)
  }

  try {
    // Сбор идёт в скрытых вьюхах пинов, вкладку пользователя не трогаем.
    report.restored = false
  } catch (e) { report.restored = false }

  report.notes.push('TG: собрано ' + report.chats.reduce((sum, chat) => sum + (chat.messages || []).length, 0) + ' сообщений')
  return JSON.stringify(report)
}

if (typeof window !== 'undefined') window.__chatHubCollectTelegramHistory = __chatHubCollectTelegramHistory

/* ---------- настройка вида чата справа (CSS + зум) ---------- */

/* Гейт первого кадра. Гость начинает грузить мессенджер сразу, а columnCss
   применяется только на dom-ready: до этого в кадре успевает появиться
   панель/список чатов (жалоба «при открытии из избранного мелькает панель»).
   Вьюха создаётся прозрачной (класс css-pending, styles.css: opacity 0
   !important, без visibility/display — виртуальный список обязан рендериться)
   и становится видимой только после ПОДТВЕРЖДЁННОГО применения правил в
   текущем документе: __chatHubApplyCss возвращает ok/rules/leaks, а не просто
   «ошибки не было». Ошибка или отклонённый executeJavaScript гейт не снимают.

   Страховка: 4 с — первая проверка. Если гость жив (дал документ и не упал),
   но правила ещё не подтверждены, гейт продлевается шагами по 2 с до 12 с:
   показывать список чатов раньше нельзя. Открываем раньше подтверждения
   только действительно зависшего гостя — did-fail-load/крах рендерера (там
   показывать уже нечего, кроме страницы ошибки) или жёсткий предел 12 с
   (иначе чат останется невидимым навсегда). */

// Гейт нужен только там, где есть что применять (columnCss сервиса или
// скрытие рельса Телемоста): без правил скрывать кадр незачем.
function pinFirstFrameGateNeeded(serviceId) {
  return !!columnCssForService(serviceId, (state.cfg.columnCss || {})[serviceId])
}

// Правила подтверждены именно для текущего документа: epoch совпал, ответ
// гостя получен после применения и ни одна скрываемая панель не просвечивает.
function pinFirstFrameConfirmed(wv) {
  if (!wv) return false
  const epoch = Number(wv.__chatHubNavigationEpoch) || 0
  return Number(wv.__chatHubCssConfirmedEpoch) === epoch && wv.__chatHubDomReady === true
}

function holdPinFirstFrame(wv) {
  // Константы внутри функции: тестовые харнессы исполняют ровно этот срез
  // исходника, без модульной области видимости renderer.js.
  const FIRST_FRAME_MS = 4000
  const FIRST_FRAME_EXTEND_MS = 2000
  const FIRST_FRAME_MAX_MS = 12000
  if (!wv || !wv.classList) return false
  const epoch = Number(wv.__chatHubNavigationEpoch) || 0
  // Повторный hold в том же документе (syncChatSelection/перерисовка списка)
  // не перезаводит срок: иначе жёсткий предел можно отодвигать бесконечно.
  if (wv.classList.contains('css-pending') && wv.__hubFirstFrameSinceEpoch === epoch) return true
  clearTimeout(wv.__hubFirstFrameTimer)
  wv.__hubFirstFrameToken = (Number(wv.__hubFirstFrameToken) || 0) + 1
  wv.__hubFirstFrameSinceEpoch = epoch
  wv.__hubFirstFrameSince = Date.now()
  wv.classList.add('css-pending')
  const token = wv.__hubFirstFrameToken
  wv.__hubFirstFrameTimer = setTimeout(() => firstFrameWatchdog(wv, token, FIRST_FRAME_EXTEND_MS, FIRST_FRAME_MAX_MS), FIRST_FRAME_MS)
  return true
}

// Страховочный таймер не открывает вьюху «просто так»: он смотрит, подтверждены
// ли правила, и продлевает гейт, пока гость жив. Ранний выход — только для
// явно зависшего гостя (did-fail-load/краш) и жёсткого предела.
function firstFrameWatchdog(wv, token, extendMs, maxMs) {
  if (!wv || !wv.classList || wv.__hubFirstFrameToken !== token) return
  if (!wv.classList.contains('css-pending')) return
  const epoch = Number(wv.__chatHubNavigationEpoch) || 0
  if (Number(wv.__chatHubCssConfirmedEpoch) === epoch) { releasePinFirstFrame(wv, 'css'); return }
  if (wv.__hubFirstFrameStuck === true) { releasePinFirstFrame(wv, 'stuck'); return }
  const held = Date.now() - (Number(wv.__hubFirstFrameSince) || Date.now())
  if (held >= maxMs) { releasePinFirstFrame(wv, 'hard-cap'); return }
  wv.__hubFirstFrameTimer = setTimeout(() => firstFrameWatchdog(wv, token, extendMs, maxMs), extendMs)
}

function releasePinFirstFrame(wv, reason) {
  if (!wv || !wv.classList) return
  clearTimeout(wv.__hubFirstFrameTimer)
  delete wv.__hubFirstFrameTimer
  wv.__hubFirstFrameToken = (Number(wv.__hubFirstFrameToken) || 0) + 1
  delete wv.__hubFirstFrameSinceEpoch
  delete wv.__hubFirstFrameSince
  wv.__chatHubFirstFrameReleasedBy = String(reason || 'css')
  wv.classList.remove('css-pending')
}

// Ответ гостя __chatHubApplyCss: JSON-строка (или уже разобранный объект).
// true/undefined от старых вызовов подтверждением НЕ считаются.
function parseCssConfirmation(answer) {
  if (!answer) return null
  if (typeof answer === 'object') return answer
  if (typeof answer !== 'string') return null
  try {
    const parsed = JSON.parse(answer)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (e) { return null }
}

function cssConfirmationOk(confirmation, cssLength) {
  if (!confirmation || confirmation.ok !== true) return false
  if (!(Number(confirmation.rules) > 0)) return false
  if (Number(confirmation.css) !== Number(cssLength)) return false
  if (Number(confirmation.leaks) !== 0) return false
  // Несовпавшие скрывающие правила безопасны только с наблюдателем на корне
  // документа: поздняя вставка панели будет скрыта до кадра.
  if (Number(confirmation.pendingHides) > 0 && confirmation.wildcard !== true) return false
  return true
}

async function applyColumnTweaks(wv, p, attempt) {
  attempt = Number.isFinite(attempt) && attempt > 0 ? attempt : 0
  const svc = state.cfg.services.find(s => s.id === p.serviceId)
  if (!svc) return
  // columnCss — настройка вида чата в «Избранном», а не сервисной вкладки.
  // Если правила применить к svc-вьюхе, список чатов мессенджера скрывается и
  // вкладка выглядит пустой. Для svc-вьюхи не применяем ничего: у Телемоста
  // рельс Яндекса скрывает отдельный wireYdxHide.
  if (state.svcViews && state.svcViews[svc.id] === wv) return
  // Пока новый документ не готов (did-start-loading уже снял флаг), любой
  // принудительный executeJavaScript (страховка cssProbe, did-navigate-in-page)
  // попадает в СТАРЫЙ документ. Его «успех» относится к прошлому epoch и снимать
  // гейт по нему нельзя. Штатный запуск (attempt 0) приходит с dom-ready, где
  // флаг уже true; тестовые стенды зовут его напрямую.
  if (wv.__chatHubDomReady !== true && attempt > 0) return
  const epoch = Number(wv.__chatHubNavigationEpoch) || 0
  // columnCss сервиса + (для Телемоста) скрытие глобального рельса Яндекса:
  // один вызов __chatHubApplyCss держит оба правила в одном интервале/наблюдателе.
  const css = columnCssForService(svc.id, (state.cfg.columnCss || {})[svc.id])
  if (css) {
    // Одна цепочка запусков на поколение документа и текст CSS: dom-ready,
    // did-finish-load и did-navigate-in-page не дублируют повторы друг друга.
    const key = epoch + '\u0000' + css
    let chain = wv.__chatHubColumnCss
    if (!chain || chain.key !== key) {
      if (chain && chain.timer) clearTimeout(chain.timer)
      chain = wv.__chatHubColumnCss = { key, timer: 0, launched: false }
    }
    // attempt > 0 — принудительный запуск (страховочный контроллер cssProbe,
    // переход внутри SPA): он не заводит свою цепочку повторов.
    const forced = attempt > 0
    if (forced || !chain.launched) {
      if (!forced) chain.launched = true
      let applied = false
      // webview.insertCSS в Electron не доходит до гостевой страницы, а <style>-тег
      // проигрывает собственным стилям SPA — применяем правила как inline-стили
      // (работает вопреки CSP). Позднюю отрисовку панели закрывает наблюдатель
      // внутри страницы, поэтому повторять применение из shell не нужно.
      let confirmation = null
      try {
        const answer = await wv.executeJavaScript('(' + __chatHubApplyCss.toString() + ')(' + JSON.stringify(css) + ')')
        confirmation = parseCssConfirmation(answer)
      } catch {
        confirmation = null
      }
      if (wv.__chatHubColumnCss !== chain) return
      // Документ сменился во время вызова — ответ относится к прошлому.
      const sameDocument = (Number(wv.__chatHubNavigationEpoch) || 0) === epoch
      // Снимаем гейт только по подтверждению гостя: ok=true, rules>0,
      // leaks=0, точный текст CSS в этом документе. Ошибка/отклонение
      // executeJavaScript и ответ старого документа — не подтверждение.
      applied = sameDocument && cssConfirmationOk(confirmation, css.length)
      if (applied) {
        // Правила стоят в текущем документе: цепочка повторов не нужна.
        if (!forced) chain.launched = true
        wv.__chatHubCssConfirmedEpoch = epoch
        wv.__chatHubCssConfirmedAt = Date.now()
        wv.__chatHubCssEverConfirmed = true
        // Первое подтверждённое применение открывает вьюху: первый видимый
        // кадр — уже без панели мессенджера (гейт снимается только здесь или
        // страховкой для зависшего гостя).
        releasePinFirstFrame(wv, 'css')
      } else {
        if (!forced) chain.launched = false
        wv.__chatHubCssLastFailure = { at: Date.now(), epoch, reason: confirmation ? 'unconfirmed' : 'eval' }
        // Вызов не дошёл до документа (навигация ещё без контекста): короткий
        // дожим 150/400/900/1800 мс вместо единственной попытки через 2,5 с.
        const backoff = [150, 400, 900, 1800]
        if (attempt < backoff.length && !chain.timer) {
          chain.timer = setTimeout(() => {
            chain.timer = 0
            if (wv.__chatHubColumnCss !== chain || wv.isConnected === false) return
            if ((Number(wv.__chatHubNavigationEpoch) || 0) !== epoch) return
            applyColumnTweaks(wv, p, attempt + 1).catch(() => {})
          }, backoff[attempt])
        }
      }
    }
  }
  const z = Number((state.cfg.zoom || {})[svc.id] || 1)
  if (z && z !== 1) { try { wv.setZoomFactor(z) } catch {} }
  // обновляем имя чата, если мессенджер знает название лучше нас;
  // переименовываем только когда webview действительно показывает этот чат (защита от гонки),
  // в TG имя берём из строки списка, а не из отстающей шапки
  try {
    // MAX не переименовываем: надёжного селектора имени нет, document.title
    // при загрузке — «Веб-версия MAX». Телемост переименовываем: имя открытого
    // чата читается из шапки области чата (.yamb-chat-bar) — это надёжно.
    if (svc.id !== 'max') {
      const name = await getChatNameFor(svc.id, wv, p.url)
      // мусорные названия (заголовок вкладки мессенджера, экран «Присоединиться
      // к команде» — общий заголовок команды Mattermost) не записываем
      const nm = String(name || '').trim()
      const generic = /^(telegram web|веб-версия max|mattermost|max|чаты|чат|новый чат|messenger|dialogs)$/i.test(nm)
        || /^astra team chat/i.test(nm) || /присоедин[ися]*\s*к\s*команд/i.test(nm)
      // username-фолбэк («Astra lin») не является именем чата: пока webk
      // не отдал строку/шапку, пользовательское название не перезаписываем
      const isUsernameFallback = svc.id === 'tg' && isUsernameFallbackName(p.url, nm)
      // titleCustom: имя задал человек в Настройках → Избранное — не перезаписываем
      // его ни шапкой, ни строкой списка. Авто-переименование флаг не ставит.
      if (name && !generic && !isUsernameFallback && !p.titleCustom && shouldAutoRenameTitle(svc.id, p.title, p.url) && name !== p.title && pinMatches(p, svc, wv.getURL(), name)) {
        p.title = name
        const t = document.querySelector('.chat-row[data-pin="' + p.id + '"] .chat-row-title')
        if (t) { t.textContent = name; t.title = p.url }
        const h = document.querySelector('#view-head .view-title')
        if (h && state.cfg.selectedPinId === p.id) { h.textContent = name; h.title = p.url }
        try { const pending = saveConfig(state.cfg); if (pending && typeof pending.catch === 'function') pending.catch(() => {}) } catch (e) {}
      }
    }
  } catch {}
}

/* ---------- настройки ---------- */

// --- вкладка MCP: карточки коннекторов, глубина и выгрузка проектов ---
// Прогресс и отчёт запуска живут в модульном состоянии, а не только в DOM:
// панель настроек пересоздаётся при каждом входе на вкладку, и выгрузка не
// должна из-за этого «исчезать». Подписка на прогресс — одна на весь запуск,
// её жизнь не привязана к жизни панели.
let mcpExportRun = { running: false, startedAt: 0, progress: [], progressRepeat: null, report: null, runId: null, reattached: false, busyElsewhere: false }
let mcpProgressOff = null
// Интервал живого счётчика времени выгрузки: один на запуск, снимается по
// завершении/отмене/пересборке панели.
let mcpRunTicker = null
let mcpQaControlRefresh = null
// P1-02: пока main подтверждает сохранение пути/охвата, запуск и повтор стоят.
let mcpSettingsSaving = false
// Последний краткий план, подтверждённый main: каталог, режим, счётчики,
// лимит и ревизия. UI не хранит собственную «правду» об этих параметрах.
let mcpConfirmedPlan = null
// Номер запроса плана: ответ старого запроса не должен перетирать более новый
// план или только что подтверждённое сохранение.
let mcpPlanEpoch = 0

function normalizeMcpDepth(value) {
  const parsed = typeof value === 'number' ? value : parseInt(value, 10)
  if (!Number.isFinite(parsed)) return 7
  return Math.min(30, Math.max(1, Math.trunc(parsed)))
}

function mcpDepthText(value) {
  return normalizeMcpDepth(value) + ' дн.'
}

/* ---------- лимит сообщений на чат ---------- */
// Числовая схема и нормализация — в renderer-core/message-limit.js: там же
// явно разделены UI-диапазон (10..1000) и диапазон моста (1..10000).
// В renderer остаются UI-подписи, контрол и тонкие обёртки.
const MCP_CHAT_MESSAGE_LIMIT_MIN = ChatHubMessageLimit.MCP_CHAT_MESSAGE_LIMIT_MIN
const MCP_CHAT_MESSAGE_LIMIT_MAX = ChatHubMessageLimit.MCP_CHAT_MESSAGE_LIMIT_MAX
const MCP_CHAT_MESSAGE_LIMIT_STEP = ChatHubMessageLimit.MCP_CHAT_MESSAGE_LIMIT_STEP
const MCP_CHAT_MESSAGE_LIMIT_DEFAULT = ChatHubMessageLimit.MCP_CHAT_MESSAGE_LIMIT_DEFAULT
const MCP_CHAT_MESSAGE_LIMIT_SAVED = 'Лимит сохранён'
const MCP_CHAT_MESSAGE_LIMIT_UNSAVED = 'Не удалось сохранить лимит — оставлено прежнее значение'

// Недопустимое значение (0, 5000, NaN, мусорная строка) не попадает ни в
// конфиг, ни в запрос: возвращаем прежнее допустимое, иначе 200.
function normalizeMcpChatMessageLimit(value, fallback = MCP_CHAT_MESSAGE_LIMIT_DEFAULT) {
  return ChatHubMessageLimit.normalizeMcpChatMessageLimit(value, fallback)
}

// Число, которое уйдёт в ближайшую выгрузку: читается из конфига в момент
// запуска, поэтому новое значение работает без перезапуска.
function mcpChatExportLimit(cfg) {
  return ChatHubMessageLimit.mcpChatExportLimit(cfg)
}

// Тело запроса выгрузки. Лимит есть всегда; режим одного чата добавляет свои
// поля и не меняет контракт лимита. Режим 'pins' — повтор только упавших чатов.
// Список нормализуется здесь: только строки, без дублей, не больше 500.
function normalizeMcpPinIds(value) {
  const ids = []
  const seen = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= 500) break
  }
  return ids
}

function mcpChatExportRequest(cfg, qa = null) {
  const request = { chatMessageLimit: mcpChatExportLimit(cfg) }
  const opts = qa && typeof qa === 'object' ? qa : null
  if (opts && opts.mode === 'one-tg' && opts.pinId) {
    request.mode = 'one-tg'
    request.pinId = String(opts.pinId)
  } else if (opts && opts.mode === 'pins') {
    // Режим остаётся явным даже при пустом списке: main вернёт безопасный
    // PINS_EMPTY и не превратит повтор в общий ALL-прогон.
    request.mode = 'pins'
    request.pinIds = normalizeMcpPinIds(opts.pinIds)
  }
  return request
}

/* P1-02: подтверждённые параметры выгрузки принадлежат main */
// Причина блокировки из плана main, а не из локального state.cfg.
function mcpPlanBlockedReason(plan) {
  if (!plan || typeof plan !== 'object' || plan.ok !== true) return ''
  const code = typeof plan.blocked === 'string' ? plan.blocked : ''
  if (code === 'EXPORT_DIR_MISSING') return 'укажите папку'
  if (code === 'EXPORT_DIR_FORBIDDEN') return 'папка внутри профиля ChatHub'
  if (code === 'NO_PROJECTS') return plan.exportAll === true ? 'в избранном нет чатов' : 'нет чатов с проектом'
  return ''
}

// Человеческая строка подтверждённого плана: каталог, режим, счётчики,
// глубина, лимит и ревизия. Пользователь видит ровно то, что применит main.
function mcpPlanSummaryText(plan) {
  if (!plan || typeof plan !== 'object' || plan.ok !== true) return ''
  const dir = typeof plan.dir === 'string' && plan.dir.trim() ? plan.dir.trim() : 'каталог не выбран'
  const mode = plan.mode === 'all' ? 'все чаты' : (plan.mode === 'pins' ? 'выбранные чаты' : 'только проекты')
  const counts = plan.counts && typeof plan.counts === 'object' ? plan.counts : {}
  const parts = ['mm', 'max', 'tg', 'ydx'].map(service => {
    const value = Number.isSafeInteger(counts[service]) ? counts[service] : 0
    return mcpServiceName(service) + ' ' + value
  })
  const depth = Number.isInteger(plan.depthDays) ? ' · глубина ' + plan.depthDays + ' дн.' : ''
  const limit = Number.isSafeInteger(plan.limit) ? plan.limit : 0
  const revision = typeof plan.revision === 'string' && plan.revision ? plan.revision : '—'
  return 'План: ' + dir + ' · ' + mode + ' · ' + parts.join(', ') + depth + ' · лимит ' + limit + ' · ревизия ' + revision
}

function mcpPlanHintText(plan) {
  if (!plan || typeof plan !== 'object' || plan.ok !== true) return ''
  const reason = mcpPlanBlockedReason(plan)
  if (reason) return 'Выгрузка недоступна: ' + reason
  const total = Number.isSafeInteger(plan.total) ? plan.total : 0
  return 'Готово: чатов по плану main — ' + total
}

// Причина отказа сохранения — коротко и рядом с конкретным полем.
function mcpSettingsRefusalText(result, field) {
  const code = result && typeof result.code === 'string' ? result.code : ''
  if (code === 'EXPORT_SCOPE_EMPTY') return 'Нельзя сузить охват: в избранном нет чатов с проектом'
  if (code === 'EXPORT_DIR_FORBIDDEN') return 'Эта папка внутри профиля ChatHub или путь не абсолютный'
  if (code === 'EXPORT_BUSY') return 'Выгрузка уже идёт — дождитесь окончания'
  if (code === 'EXPORT_SETTINGS_WRITE_FAILED') return 'Не удалось сохранить настройки — оставлено прежнее значение'
  const message = result && typeof result.message === 'string' ? result.message.trim() : ''
  if (message) return message
  if (code === 'EXPORT_SETTINGS_INVALID' || code === 'EXPORT_PLAN_FAILED') return 'Не удалось проверить параметры выгрузки'
  return field === 'dir' ? 'Папка не сохранена' : 'Охват не сохранён'
}

function mcpSetFieldStatus(node, text) {
  if (!node) return
  node.textContent = text || ''
  node.hidden = !text
}

// Подтверждённый план из сохранения/запуска важнее любого ещё летящего
// запроса плана: увеличиваем эпоху, чтобы старый ответ не откатил значения.
function mcpAcceptConfirmedPlan(plan) {
  if (!plan || typeof plan !== 'object' || plan.ok !== true) return
  mcpPlanEpoch++
  mcpApplyConfirmedPlan(plan)
}

// Свежий план от main не получен: прежний подтверждённый план относится к
// другим параметрам (например, к старому каталогу внутри профиля) и не должен
// показывать отказ, которого уже нет. Запуск всё равно сначала перечитает
// план у main (mcpConfirmBeforeRun), поэтому сброс не ослабляет проверку.
function mcpDropConfirmedPlan() {
  mcpConfirmedPlan = null
  mcpPlanEpoch++
  const planLine = mcpPanelNode('mcp-plan')
  if (planLine) planLine.textContent = ''
  if (typeof mcpSyncRunControls === 'function') mcpSyncRunControls()
}

// Применяет подтверждённые main значения к state и живым полям. Вызывается
// после сохранения и при обновлении плана: расхождение с UI исключено.
function mcpApplyConfirmedPlan(plan) {
  if (!plan || typeof plan !== 'object' || plan.ok !== true) return
  mcpConfirmedPlan = plan
  if (state && state.cfg) {
    if (typeof plan.dir === 'string') state.cfg.mcpExportDir = plan.dir
    if (typeof plan.exportAll === 'boolean') state.cfg.mcpExportAll = plan.exportAll
    if (Number.isSafeInteger(plan.limit)) state.cfg.mcpExportChatMessageLimit = plan.limit
  }
  const dirInput = mcpPanelNode('mcp-export-dir')
  if (dirInput) dirInput.value = typeof plan.dir === 'string' ? plan.dir : ''
  const openBtn = mcpPanelNode('mcp-open-dir')
  if (openBtn) openBtn.disabled = !String(plan.dir || '').trim()
  const allInput = mcpPanelNode('mcp-export-all')
  if (allInput) allInput.checked = plan.exportAll === true
  if (Number.isSafeInteger(plan.limit)) {
    const limitInput = mcpPanelNode('mcp-chat-message-limit')
    if (limitInput) limitInput.value = String(plan.limit)
    const limitLabel = mcpPanelNode('mcp-chat-message-limit-value')
    if (limitLabel) limitLabel.textContent = String(plan.limit)
    const limitStatus = mcpPanelNode('mcp-chat-message-limit-status')
    if (limitStatus) limitStatus.textContent = ''
  }
  // Глубина — тоже подтверждённый main параметр: именно её значение входит в
  // ревизию. Пока пользователь тянет ползунок, живое значение не перебиваем —
  // после отпускания onchange перечитает подтверждённый план.
  const depthInput = mcpPanelNode('mcp-depth')
  const depthDragging = !!(depthInput && typeof document !== 'undefined' && document && document.activeElement === depthInput)
  if (Number.isInteger(plan.depthDays) && !depthDragging) {
    if (state && state.cfg) state.cfg.mcpExportDepthDays = plan.depthDays
    if (depthInput) {
      depthInput.value = String(plan.depthDays)
      if (typeof depthInput.setAttribute === 'function') depthInput.setAttribute('aria-valuetext', mcpDepthText(plan.depthDays))
    }
    const depthLabel = mcpPanelNode('mcp-depth-label')
    if (depthLabel) depthLabel.textContent = mcpDepthText(plan.depthDays)
  }
  const planLine = mcpPanelNode('mcp-plan')
  if (planLine) planLine.textContent = mcpPlanSummaryText(plan)
  if (typeof mcpSyncRunControls === 'function') mcpSyncRunControls()
}

// Краткий план у main — единственный источник каталога, режима, счётчиков,
// лимита и ревизии. Ошибка не прячется: остаётся последний подтверждённый план.
async function mcpRefreshPlan(request = null) {
  const api = window.hub || {}
  if (typeof api.mcpExportPlan !== 'function') return null
  const epoch = ++mcpPlanEpoch
  let plan
  try { plan = await api.mcpExportPlan(request || undefined) } catch { return null }
  if (epoch !== mcpPlanEpoch) return null
  if (!plan || plan.ok !== true) return null
  mcpApplyConfirmedPlan(plan)
  return plan
}

// После записи параметра ползунком строка плана перечитывается у main: старое
// подтверждённое значение лимита и прежняя ревизия больше не выдаются за
// актуальные. Ошибка чтения не отменяет сохранение — остаётся прошлый план.
function mcpRefreshPlanAfterSettings() {
  try {
    return Promise.resolve(mcpRefreshPlan()).catch(() => null)
  } catch (error) {
    return Promise.resolve(null)
  }
}

// Сохранение пути/охвата: main подтверждает значения и возвращает план.
// Старые сборки без канала сохраняют общий конфиг, но состояние меняется
// только после успеха — оптимистичной записи нет.
async function mcpCommitExportSettings(patch) {
  const api = window.hub || {}
  const next = { ...state.cfg, ...patch }
  if (typeof api.mcpSaveExportSettings === 'function') {
    let result
    try { result = await queueConfigSave(() => api.mcpSaveExportSettings(patch)) }
    catch (error) {
      return { ok: false, code: 'EXPORT_SETTINGS_FAILED', message: mcpShortText(error), plan: null }
    }
    if (result && typeof result === 'object' && result.ok === true) {
      // main подтвердил патч: обновляем снимок, чтобы следующие записи не
      // отправляли устаревшие разделы повторно.
      state.confirmedCfg = { ...(state.confirmedCfg || {}), ...cloneConfigForSave(patch) }
    }
    return result && typeof result === 'object' ? result : { ok: false, code: 'EXPORT_SETTINGS_FAILED' }
  }
  await saveConfig(next)
  // Старый канал не подтверждает план: не подменяем mcpConfirmedPlan локальной
  // догадкой, чтобы подсказка и доступность оставались прежними.
  return { ok: true, plan: null }
}

// Перед стартом спрашиваем у main краткий план. Смена ревизии означает, что
// подтверждённые параметры изменились: запуск останавливается, план
// обновляется, пользователь нажимает кнопку ещё раз.
async function mcpConfirmBeforeRun(exportRequest) {
  const api = window.hub || {}
  if (typeof api.mcpExportPlan !== 'function') return { ok: true, request: exportRequest, legacy: true }
  const scope = exportRequest && exportRequest.mode === 'pins'
    ? { mode: 'pins', pinIds: exportRequest.pinIds }
    : (exportRequest && exportRequest.mode === 'one-tg' ? { mode: 'one-tg', pinId: exportRequest.pinId } : {})
  let plan
  try { plan = await api.mcpExportPlan(scope) } catch (error) {
    return { ok: false, code: 'EXPORT_PLAN_FAILED', message: mcpShortText(error) }
  }
  if (!plan || plan.ok !== true) {
    return { ok: false, code: plan && plan.code ? plan.code : 'EXPORT_PLAN_FAILED' }
  }
  const previous = mcpConfirmedPlan
  mcpAcceptConfirmedPlan(plan)
  if (previous && typeof previous.revision === 'string' && previous.revision && previous.revision !== plan.revision) {
    return { ok: false, code: 'EXPORT_PLAN_CHANGED', plan }
  }
  const request = { ...exportRequest, chatMessageLimit: plan.limit, revision: plan.revision }
  return { ok: true, plan, request }
}
/* P1-02 end */

// Строка настроек выгрузки: подпись, бегунок 10..1000 шагом 10, живое число и
// короткий безопасный статус. Сохранение оптимистичное: значение применяется к
// следующей выгрузке сразу, а при ошибке записи бегунок и конфиг возвращаются к
// прежнему значению — UI не обещает того, что не сохранилось.
function mcpChatLimitControl(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const el = typeof opts.el === 'function' ? opts.el : mcpEl
  const apply = typeof opts.apply === 'function' ? opts.apply : () => {}
  const save = typeof opts.save === 'function' ? opts.save : null
  let committed = normalizeMcpChatMessageLimit(opts.value)
  const label = el('label', {
    class: 'mcp-label',
    text: 'Лимит сообщений на чат',
    attrs: { for: 'mcp-chat-message-limit' }
  })
  const input = el('input', {
    id: 'mcp-chat-message-limit',
    class: 'mcp-range',
    type: 'range',
    min: String(MCP_CHAT_MESSAGE_LIMIT_MIN),
    max: String(MCP_CHAT_MESSAGE_LIMIT_MAX),
    step: String(MCP_CHAT_MESSAGE_LIMIT_STEP),
    value: String(committed),
    title: 'Сколько самых новых сообщений сохранять на чат после фильтра по глубине',
    attrs: {
      'aria-label': 'Лимит сообщений на чат',
      'aria-valuemin': String(MCP_CHAT_MESSAGE_LIMIT_MIN),
      'aria-valuemax': String(MCP_CHAT_MESSAGE_LIMIT_MAX)
    }
  })
  const valueLabel = el('span', {
    id: 'mcp-chat-message-limit-value',
    class: 'mcp-depth-label',
    text: String(committed),
    attrs: { 'aria-live': 'polite' }
  })
  const status = el('span', {
    id: 'mcp-chat-message-limit-status',
    class: 'mcp-run-hint',
    text: '',
    attrs: { role: 'status', 'aria-live': 'polite' }
  })
  const row = el('div', { class: 'mcp-row mcp-depth' }, [label, input, valueLabel, status])
  // Перетаскивание показывает кандидата, но конфиг не трогает.
  const show = value => {
    input.value = String(value)
    valueLabel.textContent = String(value)
  }
  input.oninput = () => {
    show(normalizeMcpChatMessageLimit(input.value, committed))
    status.textContent = ''
  }
  input.onchange = () => {
    // Подтверждённое значение живёт в state (его обновляет план main), а не
    // только в локальной переменной контрола: иначе после смены плана слайдер
    // и конфиг разошлись бы.
    const confirmed = typeof state !== 'undefined' && state && state.cfg
      ? normalizeMcpChatMessageLimit(state.cfg.mcpExportChatMessageLimit, committed)
      : committed
    committed = confirmed
    const next = normalizeMcpChatMessageLimit(input.value, committed)
    if (next === committed) { show(next); return }
    const previous = committed
    committed = next
    show(next)
    status.textContent = ''
    // Применяем сразу: следующая выгрузка уже возьмёт новое число.
    apply(next)
    let result
    try { result = typeof save === 'function' ? save(next) : null } catch (error) { result = null }
    if (result === null || result === undefined) {
      committed = previous
      show(previous)
      apply(previous)
      status.textContent = MCP_CHAT_MESSAGE_LIMIT_UNSAVED
      return
    }
    Promise.resolve(result).then(() => {
      status.textContent = MCP_CHAT_MESSAGE_LIMIT_SAVED
    }, () => {
      committed = previous
      show(previous)
      apply(previous)
      status.textContent = MCP_CHAT_MESSAGE_LIMIT_UNSAVED
    })
  }
  return { row, input, valueLabel, status }
}

function mcpShortText(value) {
  const raw = value && typeof value.message === 'string' ? value.message : String(value || '')
  const text = raw.replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, 160) : 'неизвестная ошибка'
}

function mcpServiceName(service) {
  if (service === 'mm') return 'Mattermost'
  if (service === 'max') return 'MAX'
  if (service === 'tg') return 'Telegram'
  if (service === 'ydx') return 'Яндекс Телемост'
  return service ? 'Сервис ' + service : 'Сервис'
}

function mcpConnectorStatusText(service, status) {
  if (!status || typeof status !== 'object') return 'ошибка: нет ответа'
  if (status.code) return 'ошибка: ' + String(status.code)
  if (status.installed !== true) return 'не установлен'
  if (!Array.isArray(status.tools) || !status.tools.length) return 'не настроен'
  return 'готов'
}

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpErrorExplanation(code) { return ChatHubReportVerdict.mcpErrorExplanation(code) }

// Человеческое объяснение кодов кнопки «Открыть папку».
function mcpOpenDirErrorText(result) {
  const code = result && typeof result.code === 'string' ? result.code : ''
  switch (code) {
    case 'EXPORT_DIR_MISSING': return 'Папка выгрузки не выбрана. Нажмите «Выбрать папку…».'
    case 'EXPORT_DIR_FORBIDDEN': return 'Эту папку открывать нельзя: она внутри профиля ChatHub. Выберите другую.'
    case 'EXPORT_DIR_NOT_FOUND': return 'Папка выгрузки не найдена: выберите её заново.'
    case 'OPEN_DIR_FAILED': return 'Не удалось открыть папку в проводнике. Проверьте путь и права доступа.'
    default: return 'Не удалось открыть папку выгрузки.'
  }
}

// Человеческое объяснение кодов установки, подключения и проверки коннектора.
function mcpConnectorErrorText(code) {
  switch (code) {
    case 'CONNECTOR_NOT_FOUND': return 'Файл коннектора не найден. Установите пакет или выберите каталог, где он уже распакован.'
    case 'CONNECTOR_PACKAGE_MISSING': return 'Исходники коннектора не найдены в mcp-connectors/<service>. Положите пакет туда и повторите установку.'
    case 'CONNECTOR_SUPERSEDED': return 'Коннектор уже установлен другим способом. Повторите действие.'
    case 'CONNECTOR_NOT_READY': return 'Коннектор этого сервиса ещё не готов.'
    case 'TOKEN_MISSING': return 'Токен Яндекса не найден в Windows SecretStore (yandex-telemost-oauth-token). Проверьте секрет и повторите.'
    case 'TOKEN_EXPIRED': return 'Срок жизни токена Яндекса истёк. Запустите выгрузку заново, чтобы прочитать секрет.'
    case 'CONNECTOR_UNTRUSTED': return 'Коннектор установлен без проверки доверия. Переустановите или подключите его заново.'
    case 'CONNECTOR_TRUST_MISMATCH': return 'Файл или настройки коннектора изменились после установки. Запуск запрещён — переустановите коннектор.'
    case 'CONNECTOR_TRUST_UNVERIFIABLE': return 'Не удалось проверить файл коннектора (нет доступа или файл отсутствует). Запуск запрещён.'
    case 'MCP_ENV_FORBIDDEN': return 'Настройки коннектора содержат запрещённую переменную окружения. Переустановите коннектор.'
    case 'CONNECTOR_SPAWN': return 'Не удалось запустить коннектор. Проверьте, что файл на месте и не заблокирован.'
    case 'CONNECTOR_EXIT': return 'Коннектор завершился с ошибкой. Подробности — в журнале приложения.'
    case 'PROBE_TIMEOUT': return 'Коннектор не ответил за 45 секунд. Проверьте его настройки и повторите.'
    case 'TOOLS_MISMATCH': return 'Коннектор отвечает, но нужных инструментов нет: похоже, это другая версия.'
    case 'PROTOCOL_ERROR': return 'Коннектор нарушил протокол MCP.'
    case 'MCP_ERROR': return 'Коннектор вернул ошибку на безвредный запрос.'
    case 'REGISTRY_UNSAFE_COMMAND': return 'Файл лежит вне разрешённых каталогов. Такой коннектор подключать нельзя.'
    case 'REGISTRY_INVALID': return 'Файл реестра коннекторов повреждён. Установите коннектор заново.'
    case 'REGISTRY_WRITE_FAILED': return 'Не удалось сохранить реестр коннекторов.'
    case 'NOT_INSTALLED': return 'Коннектор не установлен. Сначала нажмите «Установить/Обновить».'
    case 'CANCELLED': return 'Выбор каталога отменён.'
    case 'INVALID_SERVICE': return 'Неизвестный сервис.'
    case 'CONNECTOR_INSTALL_FAILED':
    case 'CONNECT_FAILED':
    case 'PROBE_FAILED': return 'Действие не выполнено. Подробности — в журнале приложения.'
    default: return code ? 'Код: ' + code + '.' : 'Действие не выполнено.'
  }
}

// Одна строка журнала по действию с карточкой коннектора.
function mcpConnectorActionLine(service, action, result) {
  const name = mcpServiceName(service)
  const phrases = action === 'install'
    ? { done: 'установка прошла', fail: 'установка не удалась' }
    : action === 'connect'
      ? { done: 'подключение прошло', fail: 'подключение не удалось' }
      : { done: 'проверка прошла', fail: 'проверка не удалась' }
  if (result && result.ok === true) {
    let count = Array.isArray(result.tools) ? result.tools.length : 0
    if (!count && result.entry && Array.isArray(result.entry.tools)) count = result.entry.tools.length
    return name + ': ' + phrases.done + (count ? ', инструментов: ' + count : '')
  }
  const code = result && typeof result.code === 'string' ? result.code : ''
  return name + ': ' + phrases.fail + '. ' + mcpConnectorErrorText(code)
}

function mcpExportBlockedReason(cfg) {
  const dir = cfg && typeof cfg.mcpExportDir === 'string' ? cfg.mcpExportDir.trim() : ''
  if (!dir) return 'укажите папку'
  const pins = cfg && Array.isArray(cfg.pinned) ? cfg.pinned : []
  // Режим «все чаты»: проект не обязателен, чаты без него пойдут отдельными файлами.
  if (cfg && cfg.mcpExportAll === true) {
    return pins.length ? '' : 'в избранном нет чатов'
  }
  const hasProject = pins.some(pin => pin && typeof pin.mcpProject === 'string' && pin.mcpProject.trim() !== '')
  if (!hasProject) return 'нет чатов с проектом'
  return ''
}

// Подсказка рядом с кнопкой выгрузки: та же причина, что и в title, но
// человеческим текстом и всегда на виду — без наведения на кнопку.
// Словарь держим внутри функции: renderer-харнессы вырезают функции по одной.
function mcpRunHintText(cfg) {
  const reason = mcpExportBlockedReason(cfg)
  if (reason === 'укажите папку') return 'Укажите папку выгрузки'
  if (reason === 'нет чатов с проектом') return 'Заполните проект хотя бы у одного чата в Избранном'
  if (reason === 'в избранном нет чатов') return 'В «Избранном» нет чатов'
  if (!reason && cfg && cfg.mcpExportAll === true) return 'Готово: все чаты избранного'
  return reason ? 'Выгрузка недоступна: ' + reason : 'Готово к выгрузке'
}

function mcpBaseName(value) {
  const text = typeof value === 'string' ? value : ''
  const parts = text.split(/[\\/]/)
  return parts[parts.length - 1] || ''
}

function mcpChatStatusText(status) {
  if (status === 'ok') return 'ок'
  if (status === 'skipped') return 'пропущен'
  if (status === 'error') return 'ошибка'
  if (status === 'bad_project') return 'неверный проект'
  return status ? String(status) : 'без статуса'
}

function mcpCoverageText(coverage) {
  if (coverage === 'full') return 'полное по данным источника'
  if (coverage === 'truncated') return 'неполное или не подтверждено'
  if (coverage === 'window') return 'окно'
  if (coverage === 'empty') return 'пусто (подтверждено)'
  return coverage ? String(coverage) : '—'
}

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpChatReasonText(chat) { return ChatHubReportVerdict.mcpChatReasonText(chat) }

// Итог отчёта — три исхода вместо двух: полный успех, частичный успех (файлы
// записаны, но часть чатов не выгрузилась) и провал. Мост ставит ok:false при
// любой ошибке чата, поэтому сам ok ещё не отвечает на вопрос «есть ли файлы».
function mcpReportLines(report) {
  if (!report || typeof report !== 'object') return ['Отчёт не получен.']
  const files = Array.isArray(report.files) ? report.files : []
  const chats = Array.isArray(report.chats) ? report.chats : []
  const errors = Array.isArray(report.errors) ? report.errors : []
  const topCode = typeof report.code === 'string' ? report.code : ''
  // Исключение моста или renderer: данных отчёта нет вовсе — печатаем исходный
  // текст/код, как раньше. Отчёт buildReport всегда несёт chats или errors,
  // поэтому этот путь не перекрывает частичный успех с записанными файлами.
  if (report.ok === false && !files.length && !chats.length && !errors.length) {
    // Ошибка, пойманная в renderer, несёт исходный текст исключения: показываем
    // его так же, как раньше, но теперь он ещё и переживает пересборку панели.
    if (typeof report.message === 'string' && report.message.trim()) {
      return ['Выгрузка не выполнена: ' + report.message.trim()]
    }
    const head = topCode ? 'Выгрузка не выполнена: ' + topCode + '.' : 'Выгрузка не выполнена.'
    return [head + ' ' + mcpErrorExplanation(topCode)]
  }

  // Название чата для строки проблемы: пин из «Избранного» по pinId. Пина нет —
  // печатаем сам pinId, а не теряем строку.
  const pinTitleOf = pinId => {
    if (pinId === null || pinId === undefined || String(pinId).trim() === '') return 'чат без пина'
    const pins = typeof state !== 'undefined' && state && state.cfg && Array.isArray(state.cfg.pinned)
      ? state.cfg.pinned
      : []
    for (const pin of pins) {
      if (!pin || String(pin.id) !== String(pinId)) continue
      if (typeof pin.title === 'string' && pin.title.trim()) return pin.title.trim()
    }
    return 'пин ' + pinId
  }

  // Человеческая причина по коду чата — общая функция mcpChatReasonText.
  const reasonOf = mcpChatReasonText

  const problemChats = chats.filter(chat => chat && chat.status === 'error')
  const skippedChats = chats.filter(chat => chat && chat.status === 'skipped')

  // Ошибки, уже показанные строкой проблемного чата, второй раз не печатаем:
  // у чата есть название, у дубля — только код. Остаются ошибки записи файлов.
  const seenChatCodes = new Map()
  for (const chat of problemChats) {
    const code = chat && chat.code ? String(chat.code) : ''
    seenChatCodes.set(code, (seenChatCodes.get(code) || 0) + 1)
  }
  const extraErrors = []
  for (const error of errors) {
    const code = error && error.code ? String(error.code) : ''
    const left = seenChatCodes.get(code) || 0
    if (left > 0) { seenChatCodes.set(code, left - 1); continue }
    const message = error && error.message ? String(error.message) : ''
    if (code || message) extraErrors.push('Ошибка: ' + [code, message].filter(Boolean).join(' — '))
  }

  const lines = []
  // Первая строка подробного отчёта — тот же вердикт, что и в заголовке панели:
  // состояния «проверено», «до лимита», «полнота не подтверждена», «пропущено».
  const verdict = mcpReportVerdict(report)
  lines.push(verdict.detail)

  // Перечень проблем — по названию чата, а не только по коду: так его ищут в «Избранном».
  if (problemChats.length) {
    lines.push('Проблемные чаты:')
    for (const chat of problemChats) {
      const code = chat && chat.code ? String(chat.code) : ''
      const reason = reasonOf(chat)
      lines.push('• ' + mcpServiceName(chat && chat.service) + ' — «' + pinTitleOf(chat && chat.pinId) +
        '» — ' + (code || 'ошибка') + (reason ? ': ' + reason : ''))
    }
  }
  // Пропуски — отдельной строкой: их не смешиваем с ошибками и не считаем проблемой.
  if (skippedChats.length) lines.push('Пропущено: ' + skippedChats.length)

  if (files.length) {
    lines.push('Файлы (' + files.length + '):')
    for (const file of files) {
      const name = mcpBaseName(file && file.path) || 'без имени'
      const project = String(file && file.project ? file.project : '').trim()
      const count = Number.isFinite(file && file.count) ? file.count : 0
      lines.push('• ' + name + (project ? ' — проект ' + project : '') + ', сообщений: ' + count)
    }
  }

  // Проверка покрытия по сервисам: сколько чатов пошло в выгрузку и что вышло.
  const stats = new Map()
  for (const chat of chats) {
    const service = chat && chat.service ? String(chat.service) : 'unknown'
    if (!stats.has(service)) stats.set(service, { total: 0, ok: 0, error: 0, skipped: 0, messages: 0 })
    const stat = stats.get(service)
    stat.total += 1
    if (chat && chat.status === 'ok') {
      stat.ok += 1
      if (Number.isFinite(chat.count)) stat.messages += chat.count
    } else if (chat && chat.status === 'error') stat.error += 1
    else if (chat && chat.status === 'skipped') stat.skipped += 1
  }
  if (stats.size) {
    const favCounts = new Map()
    const pins = typeof state !== 'undefined' && state && state.cfg && Array.isArray(state.cfg.pinned) ? state.cfg.pinned : []
    for (const pin of pins) {
      const service = pin && pin.serviceId ? String(pin.serviceId) : 'unknown'
      favCounts.set(service, (favCounts.get(service) || 0) + 1)
    }
    lines.push('Проверка по сервисам:')
    for (const [service, stat] of stats) {
      const fav = favCounts.get(service) || 0
      const favPart = fav ? ' из ' + fav + ' избранных' : ''
      lines.push('• ' + mcpServiceName(service) + ': чатов ' + stat.total + favPart +
        ' — ок ' + stat.ok + ', ошибок ' + stat.error + ', пропущено ' + stat.skipped +
        ', сообщений ' + stat.messages)
    }
  }
  let undated = 0
  let depthExcluded = 0
  let depthUndated = 0
  // Глубина карточки — из фактически записанного файла (depth_days), а не из
  // текущих настроек. Если файлов с depthDays нет — прежний путь по чатам.
  let depthDays = mcpReportDepthDays(report)
  let incomplete = report.truncated === true
  if (!chats.length) {
    lines.push('Чатов в отчёте нет.')
  } else {
    lines.push('Чаты (' + chats.length + '):')
    for (const chat of chats) {
      const service = mcpServiceName(chat && chat.service)
      const status = mcpChatStatusText(chat && chat.status)
      const code = chat && chat.code ? ', код ' + chat.code : ''
      const coverage = chat && chat.coverage ? ', покрытие: ' + mcpCoverageText(chat.coverage) : ''
      const count = Number.isFinite(chat && chat.count) ? ', сообщений: ' + chat.count : ''
      const noDate = Number.isFinite(chat && chat.undated) ? chat.undated : 0
      if (noDate > 0) undated += noDate
      const depthInfo = chat && chat.depth && typeof chat.depth === 'object' ? chat.depth : null
      if (depthInfo) {
        if (Number.isFinite(depthInfo.excluded)) depthExcluded += depthInfo.excluded
        if (Number.isFinite(depthInfo.undated)) depthUndated += depthInfo.undated
        if (!depthDays && Number.isInteger(depthInfo.days)) depthDays = Math.max(depthDays, depthInfo.days)
      }
      if (chat && (chat.coverage === 'truncated' || chat.coverage === 'window')) incomplete = true
      const reason = chat && (chat.status === 'error' || chat.status === 'skipped') ? reasonOf(chat) : ''
      const codes = Array.isArray(chat && chat.reasons) ? chat.reasons.filter(code => typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code)).slice(0, 12) : []
      lines.push('• ' + service + ' — ' + status + code + coverage + count +
        (noDate > 0 ? ', без даты: ' + noDate : '') + (codes.length ? ', причины: ' + codes.join(', ') : '') + (reason ? ' — ' + reason : ''))
      const dims = chat && chat.dimensions && typeof chat.dimensions === 'object' ? chat.dimensions : null
      if (dims) {
        const value = key => ['complete', 'unknown', 'partial', 'error', 'cancelled'].includes(dims[key]) ? dims[key] : 'unknown'
        lines.push('  Треды: ' + value('threads') + '; вложения: ' + value('attachments') + '; неподдерживаемые типы: ' + value('unsupportedTypes'))
      }
    }
  }
  // Строки сборщика MAX (сессия, рабочий webview, «собрано …», трасса
  // скроллера): отдельный блок после списка чатов, каждая строка своей строкой.
  const notes = (Array.isArray(report.notes) ? report.notes : [])
    .filter(line => typeof line === 'string' && line.trim())
    .map(line => line.trim())
  if (notes.length) {
    lines.push('Заметки сборщика MAX:')
    for (const note of notes) lines.push(note)
  }
  // DOM-диагностика MAX: одна строка на весь отчёт — только у первого чата,
  // который её принёс. Без diag строка не появляется вовсе.
  const diagChat = chats.find(chat => chat && chat.service === 'max' && chat.diag && typeof chat.diag === 'object')
  if (diagChat) {
    const diag = diagChat.diag
    const count = value => Number.isFinite(value) ? value : 0
    const quotes = list => {
      const texts = (Array.isArray(list) ? list : []).filter(text => typeof text === 'string' && text.trim())
      return texts.length ? texts.map(text => '«' + text + '»').join(', ') : '—'
    }
    lines.push('MAX диагностика: корней ' + count(diag.roots) + ', капсул ' + count(diag.capsuleCount) +
      ', примеры: ' + quotes(diag.capsuleSamples) + ', мета: ' + quotes(diag.metaSamples))
    // Второй замер (только если поля пришли): классы всех .history, капсулы по
    // документу, узлы с датой, прямые дети корня, мета с датой. Три компактные
    // строки: не больше 8 узлов в строке, остальное — «+N».
    if (diag.docCapsules || Array.isArray(diag.dateLikeNodes) ||
        Array.isArray(diag.firstChildren) || Array.isArray(diag.metaWithDate)) {
      const nodeName = node => String(node && node.tag ? node.tag : '?') +
        (node && node.cls ? '.' + String(node.cls).trim().replace(/\s+/g, '.') : '')
      const nodes = (items, limit) => {
        const found = (Array.isArray(items) ? items : []).filter(node => node && typeof node === 'object')
        const shown = found.slice(0, limit)
          .map(node => nodeName(node) + ' «' + String(node.text == null ? '' : node.text) + '»')
        return shown.length ? shown.join(', ') + (found.length > limit ? ', +' + (found.length - limit) : '') : '—'
      }
      const docCapsules = diag.docCapsules && typeof diag.docCapsules === 'object' ? diag.docCapsules : {}
      lines.push('MAX диагностика 2: .history: ' + quotes(diag.historyClasses) +
        '; капсул в документе: ' + count(docCapsules.total) + ', тексты: ' + quotes(docCapsules.texts))
      lines.push('MAX диагностика 2: узлы с датой: ' + nodes(diag.dateLikeNodes, 8) +
        '; мета с датой: ' + quotes(diag.metaWithDate))
      lines.push('MAX диагностика 2: первые дети: ' + nodes(diag.firstChildren, 8))
    }
  }
  if (undated > 0) lines.push('Сообщений без даты: ' + undated + '. Они сохранены, но их время неизвестно.')
  // Окно глубины: сколько отсечено и сколько сохранено с недоказуемой датой.
  // Отдельная строка не даёт принять ограничение пользователя за ошибку.
  if (depthExcluded > 0 || depthUndated > 0) {
    lines.push('Глубина: ' + (depthDays ? depthDays + ' дн.' : 'окно') +
      (depthExcluded > 0 ? '; исключено старше окна: ' + depthExcluded : '') +
      (depthUndated > 0 ? '; без доказуемой даты: ' + depthUndated : '') +
      '. Ограничение глубины — не ошибка.')
  }
  if (files.length && chats.some(chat => chat && chat.service === 'tg')) lines.push('Telegram: файлы изображений не выгружаются; обнаруженное фото без текста отмечается в MD.')
  if (incomplete && verdict.state !== 'verified' && verdict.state !== 'limit' && verdict.state !== 'depth') {
    lines.push('Полнота истории не подтверждена или выгрузка прервана; сведения о тредах, вложениях и типах проверяйте в отчёте.')
  }
  // Окно MAX могло быть закрыто или сеанс завершён: один совет на весь отчёт,
  // а не повтор человеческой строки на каждый чат.
  const maxWindowDown = chats.some(chat => chat && chat.service === 'max' &&
    (chat.code === 'NO_CDP' || chat.code === 'HEADER_MISMATCH'))
  if (maxWindowDown) {
    lines.push('Окно MAX не открыто или сеанс завершён — запустите Start-MAX-Window.cmd и войдите')
  }
  // Ошибки без своего чата (например, запись файла): отдельная строка, чтобы
  // не потерять причину и не смешать её с перечнем проблемных чатов.
  for (const line of extraErrors) lines.push(line)
  // Диагностика вердикта — в свёрнутом полном отчёте, а не в заголовке:
  // состояние и три источника истины (ok/complete/truncated) видно при разборе.
  if (verdict.diagnostics) lines.push(verdict.diagnostics)
  return lines
}

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpProblemSeverity(code) { return ChatHubReportVerdict.mcpProblemSeverity(code) }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpReportProblemChats(report) { return ChatHubReportVerdict.mcpReportProblemChats(report) }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpChatIsOk(chat) { return ChatHubReportVerdict.mcpChatIsOk(chat) }

// Отчёт каждого запуска стоит отдельно: предыдущие тоталы не мержатся.
// Функция оставлена совместимым швом для старых стендов и всегда молчит:
// смёрженных отчётов больше нет.
function mcpRetryMergeNote(report) { return '' }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpReportExtraErrors(report) { return ChatHubReportVerdict.mcpReportExtraErrors(report) }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpCodeTally(entries) { return ChatHubReportVerdict.mcpCodeTally(entries) }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpReportLimitValue(report) { return ChatHubReportVerdict.mcpReportLimitValue(report) }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpReportMessages(report) { return ChatHubReportVerdict.mcpReportMessages(report) }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpIsProofCode(code) { return ChatHubReportVerdict.mcpIsProofCode(code) }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpReportProofNote(report) { return ChatHubReportVerdict.mcpReportProofNote(report) }

// INFO-строка про лимит: показывается отдельно от проблем и не считается ошибкой.
function mcpReportLimitInfo(report) {
  const chats = report && Array.isArray(report.chats) ? report.chats : []
  const limited = chats.filter(chat => chat && chat.limited === true)
  if (!limited.length) return ''
  const limit = mcpReportLimitValue(report)
  const omitted = limited.reduce((sum, chat) => sum + (Number.isFinite(chat && chat.omitted) ? chat.omitted : 0), 0)
  return 'Лимит сообщений' + (limit ? ' ' + limit + ' на чат' : ' пользователя') + ': ограничено чатов ' +
    limited.length + (omitted > 0 ? ', не вошло сообщений ' + omitted : '') + '. Это не ошибка.'
}

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpReportFileCheck(report) { return ChatHubReportVerdict.mcpReportFileCheck(report) }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpMergeFileOutcomes(base, retry) { return ChatHubReportVerdict.mcpMergeFileOutcomes(base, retry) }

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpReportVerdict(report) { return ChatHubReportVerdict.mcpReportVerdict(report) }

// Компактная сводка под вердиктом: файлы, сообщения и успешные чаты по сервисам.
function mcpReportSummaryLine(report) {
  if (!report || typeof report !== 'object') return ''
  const files = Array.isArray(report.files) ? report.files : []
  const chats = Array.isArray(report.chats) ? report.chats : []
  const stats = new Map()
  let skipped = 0
  for (const chat of chats) {
    const service = chat && chat.service ? String(chat.service) : 'unknown'
    if (!stats.has(service)) stats.set(service, { total: 0, ok: 0 })
    const stat = stats.get(service)
    stat.total += 1
    // «ок» — только полностью прочитанный чат: частичное чтение сюда не идёт.
    if (mcpChatIsOk(chat)) stat.ok += 1
    if (chat && chat.status === 'skipped') skipped += 1
  }
  const parts = ['Файлов: ' + files.length, 'Сообщений: ' + mcpReportMessages(report)]
  for (const [service, stat] of stats) parts.push(mcpServiceName(service) + ' ' + stat.ok + '/' + stat.total + ' ок')
  if (skipped) parts.push('Пропущено: ' + skipped)
  return parts.join(' · ')
}

// Строка прогресса: только служебные поля события, без текста переписок.
function mcpProgressLine(event) {
  if (!event || typeof event !== 'object') return ''
  const service = mcpServiceName(event.service)
  const code = event.code ? ' (' + event.code + ')' : ''
  switch (event.event) {
    case 'prefetch_progress': {
      const safe = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
      const current = typeof event.current === 'string' ? event.current.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
      return service + ': ' + safe(event.done) + '/' + safe(event.total) + ' · ок ' + safe(event.ok) +
        ' · пропущено ' + safe(event.skipped) + ' · ошибок ' + safe(event.errors) + ' · сейчас: ' + (current || '—')
    }
    case 'chat_started': return service + ': читаю чат…'
    case 'chat_done': return service + ': готово, сообщений ' + (Number.isFinite(event.count) ? event.count : 0)
    case 'chat_skipped': return service + ': пропущен' + code
    case 'chat_failed': return service + ': ошибка' + code
    case 'file_written': return 'Проект ' + (event.project || '—') + ': файл записан, сообщений ' + (Number.isFinite(event.count) ? event.count : 0)
    case 'file_failed': return 'Проект ' + (event.project || '—') + ': файл не записан' + code
    case 'connector_stderr': {
      // Схлопнутая серия одинаковых диагностических строк: main присылает
      // repeat, чтобы журнал не забивался десятками копий одной строки.
      const repeat = Number.isFinite(event.repeat) && event.repeat > 1 ? ' (×' + event.repeat + ')' : ''
      // Код ошибки остаётся в строке: серию с code/error не схлопываем.
      return service + ': диагностическое сообщение коннектора' + repeat + code
    }
    case 'fatal': return 'Выгрузка прервана.'
    default: return ''
  }
}

// Небольшой конструктор узлов: разметка собирается DOM-ом, без innerHTML,
// чтобы содержимое отчёта никогда не становилось HTML.
function mcpEl(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key === 'dataset') for (const [name, item] of Object.entries(value)) node.dataset[name] = item
    else if (key === 'attrs') for (const [name, item] of Object.entries(value)) node.setAttribute(name, item)
    else node[key] = value
  }
  for (const child of children) node.appendChild(child)
  return node
}

// Живой узел панели ищем в документе при каждом событии: после пересборки
// настроек старый список отделён, и писать в него нельзя.
function mcpPanelNode(id) {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return null
  return document.getElementById(id) || null
}

// Журнал прогресса в памяти: лимит 300 строк, старые вытесняются.
function mcpProgressRemember(line) {
  mcpExportRun.progress.push(line)
  if (mcpExportRun.progress.length > 300) {
    mcpExportRun.progress.splice(0, mcpExportRun.progress.length - 300)
  }
}

// Добавляет строку в живой список панели; если панели нет — строка остаётся
// только в памяти и появится при возврате на вкладку.
function mcpProgressAppend(line) {
  const node = mcpPanelNode('mcp-progress')
  if (!node) return
  node.appendChild(mcpEl('li', { class: 'mcp-progress-line', text: line }))
  while (node.children.length > 300) node.removeChild(node.children[0])
  mcpProgressSync()
}

// Счётчик серии обновляет последнюю строку журнала и её живой узел, но только
// если это всё ещё та же строка: панель могла быть пересобрана или вытеснена
// лимитом 300.
function mcpProgressReplaceLast(previous, next) {
  const node = mcpPanelNode('mcp-progress')
  const last = node && node.lastElementChild ? node.lastElementChild : null
  if (last && String(last.textContent || '') === previous) last.textContent = next
}

/* renderer-core/report-verdict.js: реализация вынесена, глобальное имя сохранено. */
function mcpFormatDuration(ms, mode) { return ChatHubReportVerdict.mcpFormatDuration(ms, mode) }

// Краткая строка текущего шага: во время прогона показываем ровно одну строку,
// весь журнал живёт в свёрнутом <details>. Счётчик времени идёт от startedAt.
function mcpRunningStatusLine(run) {
  const source = run && Array.isArray(run.progress) ? run.progress : []
  let last = ''
  for (let i = source.length - 1; i >= 0; i--) {
    const line = typeof source[i] === 'string' ? source[i].trim() : ''
    if (line) { last = line; break }
  }
  const clipped = last.length > 160 ? last.slice(0, 157) + '…' : last
  const startedAt = run && Number.isFinite(run.startedAt) && run.startedAt > 0 ? run.startedAt : 0
  if (!startedAt) return 'Выгрузка идёт…' + (clipped ? ' ' + clipped : '')
  const clock = ' ' + mcpFormatDuration(Date.now() - startedAt, 'clock')
  return 'Выгрузка идёт…' + clock + (clipped ? ' · ' + clipped : '')
}

// Живой счётчик: интервал обновляет только текст уже нарисованной строки
// статуса. Снимается по завершении, отмене (строка заменяется отчётом) и при
// пересборке панели — старый интервал не переживает свой узел.
function mcpRunTickerStop() {
  if (mcpRunTicker === null) return
  try { if (typeof clearInterval === 'function') clearInterval(mcpRunTicker) } catch (e) {}
  mcpRunTicker = null
}

function mcpRunTickerStart(run) {
  mcpRunTickerStop()
  const source = run && typeof run === 'object' ? run : (typeof mcpExportRun === 'object' && mcpExportRun ? mcpExportRun : null)
  if (!source || source.running !== true) return
  if (typeof setInterval !== 'function') return
  if (!Number.isFinite(source.startedAt) || source.startedAt <= 0) return
  mcpRunTicker = setInterval(() => {
    const live = typeof mcpExportRun === 'object' && mcpExportRun ? mcpExportRun : source
    const status = mcpPanelNode('mcp-run-status')
    if (!status || live.running !== true) { mcpRunTickerStop(); return }
    status.textContent = mcpRunningStatusLine(live)
  }, 1000)
}

// Сводка журнала прогресса: живёт в summary свёрнутого блока, чтобы счётчик
// строк был виден без раскрытия.
function mcpProgressSync() {
  const summary = mcpPanelNode('mcp-progress-summary')
  const run = mcpExportRun && typeof mcpExportRun === 'object' ? mcpExportRun : null
  const count = run && Array.isArray(run.progress) ? run.progress.length : 0
  if (summary) summary.textContent = 'Полный лог прогресса (' + count + ')'
  const status = mcpPanelNode('mcp-run-status')
  if (status && run && run.running === true) status.textContent = mcpRunningStatusLine(run)
}

// Свёрнутый блок журнала прогресса: один видимый summary, строки — внутри.
function mcpProgressBlock(run) {
  const progress = run && Array.isArray(run.progress) ? run.progress : []
  const details = mcpEl('details', { id: 'mcp-progress-details', class: 'mcp-progress-details' })
  details.appendChild(mcpEl('summary', {
    id: 'mcp-progress-summary',
    class: 'mcp-progress-summary',
    text: 'Полный лог прогресса (' + progress.length + ')'
  }))
  const list = mcpEl('ul', { id: 'mcp-progress', class: 'mcp-progress', attrs: { 'aria-live': 'polite' } })
  for (const line of progress) list.appendChild(mcpEl('li', { class: 'mcp-progress-line', text: String(line) }))
  details.appendChild(list)
  return details
}

// Старт нового прогона: журнал очищается, свёрнутый блок снова виден.
// keep=true — повторная выгрузка: строки журнала остаются, сверху добавляется
// строка «Повторная выгрузка: K чатов — отдельный отчёт этого запуска».
function mcpProgressReset(keep) {
  const details = mcpPanelNode('mcp-progress-details')
  if (details) details.hidden = false
  const node = mcpPanelNode('mcp-progress')
  if (node && keep !== true) node.textContent = ''
  mcpProgressSync()
}

// Во время прогона в области отчёта — только одна строка статуса; полный журнал
// лежит в свёрнутом блоке прогресса панели.
function renderMcpRunning(host, run) {
  if (!host) return
  host.textContent = ''
  host.appendChild(mcpEl('div', {
    id: 'mcp-run-status',
    class: 'mcp-run-status',
    text: mcpRunningStatusLine(run),
    attrs: { 'aria-live': 'polite' }
  }))
  // Пересборка панели: старый интервал снимается, новый стартует от startedAt.
  if (typeof mcpRunTickerStart === 'function') mcpRunTickerStart(run)
}

// Журнал прогресса с схлопыванием подряд идущих одинаковых подписей диагностики.
// main копит только точные копии строки stderr, а подпись в renderer у всех
// строк общая: живой прогон давал сорок строк «Mattermost: диагностическое
// сообщение коннектора». Считаем серию здесь, в пределах одного запуска
// выгрузки (mcpExportRun.progressRepeat), и обновляем одну строку счётчиком.
// Ошибки с code/error не схлопываем: их текст должен оставаться видимым.
function mcpProgressPush(event) {
  const line = mcpProgressLine(event)
  if (!line) return ''
  const collapsible = !!(event && event.event === 'connector_stderr' && !event.code && !event.error)
  const run = mcpExportRun && typeof mcpExportRun === 'object' ? mcpExportRun : null
  if (!collapsible || !run || !Array.isArray(run.progress)) {
    mcpProgressRemember(line)
    mcpProgressAppend(line)
    return line
  }
  // Подпись без счётчика: серии сравниваются по ней, а не по готовой строке.
  const base = mcpProgressLine(Object.assign({}, event, { repeat: 0 }))
  const step = Number.isFinite(event.repeat) && event.repeat > 1 ? event.repeat : 1
  const series = run.progressRepeat && run.progressRepeat.base === base ? run.progressRepeat : null
  if (series) {
    series.count += step
    const next = base + ' (×' + series.count + ')'
    // Строка ещё хвостовая — обновляем её на месте, новой не добавляем.
    if (run.progress.length && run.progress[run.progress.length - 1] === series.line) {
      run.progress[run.progress.length - 1] = next
      mcpProgressReplaceLast(series.line, next)
      series.line = next
      return ''
    }
  }
  // Новая серия: первая строка без счётчика, повторные — с (×N).
  const next = { base: base, count: step, line: step > 1 ? base + ' (×' + step + ')' : base }
  run.progressRepeat = next
  mcpProgressRemember(next.line)
  mcpProgressAppend(next.line)
  return next.line
}

// Подписка создаётся один раз на запуск: пересборка панели её не снимает и не
// дублирует. Снимается только по завершении (успех, ошибка, отмена).
// P2-04: событие принадлежит запуску по runId. Событие с чужим идентификатором
// (запоздалое из прошлого запуска или из другого окна) не меняет статус.
function mcpProgressEventIsCurrent(event) {
  const run = mcpExportRun && typeof mcpExportRun === 'object' ? mcpExportRun : null
  if (!run || run.running !== true) return false
  const eventRunId = typeof event.runId === 'string' ? event.runId : ''
  const runId = typeof run.runId === 'string' ? run.runId : ''
  // Пустой runId — синтетический журнал без идентификатора: сравнивать нечего.
  return eventRunId === '' || runId === '' || eventRunId === runId
}

function mcpExportSubscribe() {
  if (mcpProgressOff) return
  if (!window.hub || typeof window.hub.onMcpProgress !== 'function') return
  mcpProgressOff = window.hub.onMcpProgress(event => {
    if (!event || typeof event !== 'object') return
    const run = mcpExportRun && typeof mcpExportRun === 'object' ? mcpExportRun : null
    if (!run) return
    if (event.event === 'export_started') {
      // Идентификатор берём только у своего запуска и только один раз: чужой
      // старт не должен переписать состояние текущего окна.
      if (run.running && !run.runId && typeof event.runId === 'string' && event.runId) run.runId = event.runId
      return
    }
    if (event.event === 'export_finished') {
      // Явное завершение получает только окно, восстановившее статус после
      // перезагрузки: у инициатора финал приходит ответом IPC.
      mcpExportFinishReattached(event)
      return
    }
    if (!mcpProgressEventIsCurrent(event)) return
    // Строка считается с учётом схлопывания серии stderr; повтор серии ничего
    // не добавляет в журнал, только обновляет счётчик уже записанной строки.
    mcpProgressPush(event)
  })
}

// Восстановленное окно не получало ответа IPC: закрываем запуск по событию
// main. Отчёт прошлого документа недоступен — говорим это прямо, а не
// показываем пустой успех.
function mcpExportFinishReattached(event) {
  const run = mcpExportRun && typeof mcpExportRun === 'object' ? mcpExportRun : null
  if (!run || run.running !== true || run.reattached !== true) return
  if (!mcpProgressEventIsCurrent(event)) return
  run.running = false
  run.reattached = false
  run.busyElsewhere = false
  // Отчёт этого запуска ушёл в прежний документ: старый отчёт не выдаём за него.
  run.report = null
  const code = typeof event.code === 'string' ? event.code : ''
  const cancelled = code === 'EXPORT_CANCELLED'
  mcpExportUnsubscribe()
  const reportNode = mcpPanelNode('mcp-report')
  setMcpReport(reportNode, [
    cancelled
      ? 'Выгрузка отменена; отчёт остался в прежнем запуске.'
      : (event.ok === true
        ? 'Выгрузка завершена, пока окно было перезагружено. Отчёт остался в прежнем запуске — повторите выгрузку, чтобы получить новый.'
        : 'Выгрузка завершилась с ошибкой' + (code ? ' (' + code + ')' : '') + '; отчёт остался в прежнем запуске.')
  ])
  mcpSyncRunControls()
  mcpRenderRunResult()
}

function mcpExportUnsubscribe() {
  if (!mcpProgressOff) return
  try { mcpProgressOff() } catch {}
  mcpProgressOff = null
}

// P2-04: оболочку можно перезагрузить во время выгрузки («Сохранить и
// перезапустить», обновление страницы). Состояние запуска живёт в main, поэтому
// панель спрашивает его при сборке: активный запуск восстанавливается вместе с
// запретом на второй, а не теряется вместе с документом.
async function mcpExportStatusSnapshot() {
  if (!window.hub || typeof window.hub.mcpExportStatus !== 'function') return null
  try { return await window.hub.mcpExportStatus() } catch (error) { return null }
}

async function mcpExportRestoreStatus() {
  const run = mcpExportRun && typeof mcpExportRun === 'object' ? mcpExportRun : null
  if (!run || run.running === true) return null
  const status = await mcpExportStatusSnapshot()
  // Пока шёл запрос, окно могло начать свой запуск: ответ уже неактуален и не
  // должен ни перезаписать состояние, ни заблокировать кнопку.
  if (run.running === true) return null
  if (!status || status.active !== true) {
    if (run.busyElsewhere === true) {
      run.busyElsewhere = false
      mcpSyncRunControls()
    }
    return status
  }
  if (status.owner === true && typeof status.runId === 'string' && status.runId) {
    run.running = true
    run.reattached = true
    run.busyElsewhere = false
    run.runId = status.runId
    run.startedAt = Number.isFinite(status.startedAt) && status.startedAt > 0 ? status.startedAt : Date.now()
    if (!Array.isArray(run.progress)) run.progress = []
    run.progressRepeat = null
    const line = 'Выгрузка уже идёт — состояние запуска восстановлено после перезагрузки окна.'
    mcpProgressRemember(line)
    mcpProgressAppend(line)
    mcpExportSubscribe()
  } else {
    // Запуск живёт в другом окне: прогресс и отмена нам не принадлежат, но и
    // второй запуск поверх него не начинаем.
    run.busyElsewhere = true
  }
  mcpSyncRunControls()
  mcpRenderRunResult()
  return status
}

// Повторная выгрузка (mode='pins') не продолжает предыдущий отчёт: база нужна
// только чтобы не гасить панель во время прогона, а итог — отчёт этого запуска.
// Обычный запуск (ALL, one-tg, пустой mode) начинает с чистого листа.
function isMcpRetryRequest(request) {
  return !!(request && request.mode === 'pins' && Array.isArray(request.pinIds))
}

/* P2-03: подготовка выгрузки не трогает представления вне плана */
// Состав плана по пинам: запрос (повтор/один чат) может сузить план, но не
// расширить его. Без подтверждённого плана список пуст — готовить нечего.
function mcpExportPlanPinIds(request, plan) {
  const confirmed = plan && typeof plan === 'object' && plan.ok === true ? plan : null
  // Поле pinIds есть — состав плана известен точно (пустой массив тоже ответ).
  // Поля нет (старый main) — ограничения по составу нет, решает только сервис.
  const hasPlanned = !!(confirmed && Array.isArray(confirmed.pinIds))
  const planned = hasPlanned ? normalizeMcpPinIds(confirmed.pinIds) : []
  const req = request && typeof request === 'object' ? request : {}
  if (req.mode === 'pins') {
    const wanted = normalizeMcpPinIds(req.pinIds)
    return hasPlanned ? wanted.filter(id => planned.includes(id)) : wanted
  }
  if (req.mode === 'one-tg') {
    const id = typeof req.pinId === 'string' ? req.pinId.trim() : ''
    if (!id) return []
    return hasPlanned && !planned.includes(id) ? [] : [id]
  }
  return planned
}

// DOM-источник нужен только Telegram и MAX. Mattermost и Телемост читаются
// коннектором в main: их представления не перезагружаются и не уничтожаются.
function mcpExportDomService(serviceId) {
  return serviceId === 'tg' || serviceId === 'max'
}

// Пины плана, которым действительно нужен DOM-источник в окне-оболочке.
function mcpExportDomPinIds(request, plan) {
  const ids = mcpExportPlanPinIds(request, plan)
  if (!ids.length) return []
  const pins = typeof state !== 'undefined' && state && state.cfg && Array.isArray(state.cfg.pinned)
    ? state.cfg.pinned : []
  const byId = new Map()
  for (const pin of pins) {
    const id = pin && typeof pin.id === 'string' ? pin.id : ''
    if (id) byId.set(id, pin)
  }
  return ids.filter(id => {
    const pin = byId.get(id)
    return !!pin && mcpExportDomService(String(pin.serviceId || ''))
  })
}

// Разрешён ли короткоживущий источник: запись жива, её сервис читается из DOM
// и — когда main отдал состав плана — пин входит в подтверждённый план.
function mcpExportSourceAllowed(pinId) {
  const id = typeof pinId === 'string' ? pinId.trim() : ''
  if (!id || typeof state === 'undefined' || !state) return false
  const pins = state.cfg && Array.isArray(state.cfg.pinned) ? state.cfg.pinned : []
  const pin = pins.find(item => item && String(item.id) === id)
  if (!pin || !mcpExportDomService(String(pin.serviceId || ''))) return false
  const plan = typeof mcpConfirmedPlan !== 'undefined' ? mcpConfirmedPlan : null
  if (plan && typeof plan === 'object' && plan.ok === true && Array.isArray(plan.pinIds)) {
    return plan.pinIds.some(value => String(value) === id)
  }
  return true
}

function mcpExportSourceView(pinId) {
  const id = typeof pinId === 'string' ? pinId.trim() : ''
  if (!id || typeof state === 'undefined' || !state) return null
  const views = state.mcpExportViews
  const view = views && typeof views === 'object' ? views[id] : null
  return view && view.isConnected !== false ? view : null
}

function mcpExportSourceRelease(pinId) {
  const id = typeof pinId === 'string' ? pinId.trim() : ''
  if (!id || typeof state === 'undefined' || !state) return false
  const views = state.mcpExportViews
  const view = views && typeof views === 'object' ? views[id] : null
  if (!view) return false
  delete views[id]
  // Общий путь уничтожения: снять из очереди, освободить загрузчик, убрать
  // из DOM. Копия выгрузки не имеет собственного быстрого пути.
  destroyHubWebview(view)
  return true
}

function mcpExportSourceReleaseAll(keepId = '') {
  if (typeof state === 'undefined' || !state) return 0
  const views = state.mcpExportViews
  if (!views || typeof views !== 'object') return 0
  let released = 0
  for (const id of Object.keys(views)) {
    if (keepId && id === keepId) continue
    if (mcpExportSourceRelease(id)) released++
  }
  return released
}

// Источник готовится непосредственно перед чтением пина и живёт только на
// время прогона. Это отдельная невидимая вьюха (копия), поэтому живое
// представление пользователя — включая активный чат — не перезагружается и не
// теряет позицию прокрутки. webk держит scrollable.loadedAll.top внутри вьюхи,
// поэтому свежая копия даёт полный проход истории, как прежняя перезагрузка.
function mcpExportSourceAcquire(pinId) {
  const id = typeof pinId === 'string' ? pinId.trim() : ''
  if (!id || typeof state === 'undefined' || !state) return null
  const ready = mcpExportSourceView(id)
  if (ready) return ready
  if (!mcpExportSourceAllowed(id)) return null
  // Копия одна на прогон: предыдущий источник снимается до создания нового.
  mcpExportSourceReleaseAll(id)
  const pin = (state.cfg && Array.isArray(state.cfg.pinned) ? state.cfg.pinned : [])
    .find(item => item && String(item.id) === id)
  const services = state.cfg && Array.isArray(state.cfg.services) ? state.cfg.services : []
  const svc = pin ? services.find(item => item && item.id === pin.serviceId) : null
  if (!pin || !svc || typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return null
  // Копия-источник создаётся общей фабрикой: та же партиция, заглушение,
  // поколение документа и роль export в метриках. Навигация сразу — очередь
  // предзагрузки копии не нужна, двойной src дал бы лишнюю перезагрузку.
  const view = createHubWebview({
    role: 'export',
    id: id,
    serviceId: svc.id,
    partition: svc.partition,
    className: 'chat-webview',
    src: String(pin.url || ''),
    backgroundThrottling: (state.serviceMemoryPolicy && state.serviceMemoryPolicy.backgroundThrottling) ? '' : 'no'
  })
  if (!view) return null
  // Копия проходит тот же путь готовности, что и живое представление: поколение
  // документа и dom-ready — часть контракта ожидания (__chatHubTgWaitReady и
  // stable() в TG-wire). Без них у копии виден только document.readyState.
  view.__chatHubDomReady = false
  view.__chatHubNavigationEpoch = 0
  try {
    view.addEventListener('did-start-loading', () => {
      view.__chatHubDomReady = false
      view.__chatHubNavigationEpoch = Number(view.__chatHubNavigationEpoch || 0) + 1
    })
    view.addEventListener('dom-ready', () => {
      view.__chatHubDomReady = true
      // Тот же CSS колонок, что у живого представления: копия обязана видеть
      // ту же разметку, иначе клик по строке списка ищет скрытый элемент.
      if (typeof applyColumnTweaks === 'function') { try { applyColumnTweaks(view, pin) } catch (e) {} }
    })
  } catch (e) {}
  // Навигация уже задана src при создании: повторная постановка в очередь
  // предзагрузки (enqueueLoad) перезапустила бы документ и удвоила холодный
  // старт webk — именно он и не успевал подняться до сбора.
  if (view.dataset) view.dataset.loadedSrc = String(pin.url || '')
  // Класс без active: копия прозрачна и не принимает клики, но остаётся
  // разложенной — виртуализованной ленте нужен реальный layout.
  if (view.dataset) view.dataset.mcpExportSource = id
  const stack = typeof document.getElementById === 'function' ? document.getElementById('chat-view-stack') : null
  if (stack && typeof stack.appendChild === 'function') stack.appendChild(view)
  const views = state.mcpExportViews && typeof state.mcpExportViews === 'object'
    ? state.mcpExportViews : (state.mcpExportViews = {})
  views[id] = view
  // Гость копии — тот же профиль сервиса: сессия уже открыта, вход не нужен.
  return view
}
/* P2-03 end */

function mcpPrepareExportRun(run, request) {
  const target = run && typeof run === 'object' ? run : {}
  const retry = isMcpRetryRequest(request)
  // P2-03: подготовка прогона не трогает вьюхи. DOM-источники готовятся
  // лениво — в момент чтения конкретного пина, — поэтому отказ main на любой
  // стадии (план, ревизия, пустой повтор) не перезагружает и не уничтожает
  // ни одного представления.
  const base = retry && target.report && typeof target.report === 'object' ? target.report : null
  const keptProgress = retry && Array.isArray(target.progress) ? target.progress.slice() : []
  target.running = true
  target.startedAt = Date.now()
  target.progress = keptProgress
  target.progressRepeat = retry ? target.progressRepeat : null
  target.report = retry ? base : null
  target.retry = retry
  target.runId = null
  target.reattached = false
  target.busyElsewhere = false
  let line = ''
  if (retry) {
    // Отчёт повторного запуска — только его собственный: суммы предыдущего
    // прогона не переносятся и не складываются с новыми.
    const ids = normalizeMcpPinIds(request && request.pinIds)
    line = 'Повторная выгрузка: ' + ids.length + ' чатов — отдельный отчёт этого запуска.'
    target.progress.push(line)
  }
  return { retry, base, line }
}

// Единый запуск выгрузки для основной кнопки и для повтора ошибок: состояние,
// подписка и отрисовка отчёта живут в одном месте. Запрос уже содержит лимит,
// а для повтора — mode='pins' и pinIds. Перед стартом main подтверждает план;
// смена ревизии останавливает запуск.
async function mcpRunExportRequest(exportRequest) {
  if (!exportRequest || mcpExportRun.running === true) return null
  // Выгрузка в другом окне: второй запуск не начинаем до её завершения.
  if (mcpExportRun.busyElsewhere === true) return null
  if (typeof mcpSettingsSaving !== 'undefined' && mcpSettingsSaving === true) return null
  // План запрашиваем только когда канал есть: старые сборки и харнессы без
  // mcpExportPlan сохраняют прежний синхронный старт.
  const hasPlanApi = !!(window.hub && typeof window.hub.mcpExportPlan === 'function')
  const confirmed = typeof mcpConfirmBeforeRun === 'function' && hasPlanApi
    ? await mcpConfirmBeforeRun(exportRequest)
    : { ok: true, request: exportRequest }
  if (!confirmed || confirmed.ok !== true) {
    const reportNode = typeof mcpPanelNode === 'function' ? mcpPanelNode('mcp-report') : null
    if (confirmed && confirmed.code === 'EXPORT_PLAN_CHANGED') {
      if (typeof setMcpReport === 'function') setMcpReport(reportNode, ['Параметры выгрузки изменились — план обновлён. Проверьте его и запустите снова.'])
    } else if (confirmed && confirmed.code) {
      const message = typeof mcpShortText === 'function' ? mcpShortText(confirmed.message || confirmed.code) : String(confirmed.message || confirmed.code)
      if (typeof setMcpReport === 'function') setMcpReport(reportNode, ['Выгрузка недоступна: ' + message])
    }
    if (typeof mcpSyncRunControls === 'function') mcpSyncRunControls()
    return null
  }
  exportRequest = confirmed.request || exportRequest
  const prepared = mcpPrepareExportRun(mcpExportRun, exportRequest)
  // Одна подписка на запуск; панель может пересоздаваться сколько угодно.
  mcpExportSubscribe()
  mcpSyncRunControls()
  // Повтор не стирает журнал предыдущего прогона — только добавляет свою строку.
  mcpProgressReset(prepared.retry)
  if (prepared.line) mcpProgressAppend(prepared.line)
  mcpRenderRunResult()
  let report
  try {
    report = await window.hub.mcpExport(exportRequest)
  } catch (error) {
    const code = error && typeof error.code === 'string' && error.code ? error.code : 'EXPORT_FAILED'
    report = { ok: false, code, message: mcpShortText(error) }
  }
  // Ревизия могла измениться между планом и стартом: main вернул свежий план,
  // запуск не начат. Показываем это как остановку с обновлением плана.
  if (report && typeof report === 'object' && report.code === 'EXPORT_PLAN_STALE') {
    if (report.plan && typeof mcpAcceptConfirmedPlan === 'function') mcpAcceptConfirmedPlan(report.plan)
    report = { ok: false, code: 'EXPORT_PLAN_STALE', message: 'Параметры выгрузки изменились — план обновлён. Проверьте его и запустите снова.' }
  }
  try {
    // Отчёт каждого запуска самостоятелен: тоталы предыдущего прогона не
    // мержатся, даже если это повтор упавших чатов (total 111/120 → только
    // чаты этого запуска). Прогресс и журнал могут продолжаться, отчёт — нет.
  } finally {
    // Успех, ошибка и отмена завершают запуск одинаково: состояние сбрасывается,
    // подписка и живой счётчик снимаются, живые кнопки и отчёт обновляются.
    // Длительность считается от старта этого запуска: у повтора она своя.
    const startedAt = Number.isFinite(mcpExportRun.startedAt) && mcpExportRun.startedAt > 0
      ? mcpExportRun.startedAt : 0
    if (report && typeof report === 'object' && startedAt) {
      try { report.durationMs = Math.max(0, Date.now() - startedAt) } catch (e) {}
    }
    mcpExportRun.report = report
    mcpExportRun.running = false
    // P2-03: короткоживущие источники снимаются вместе с прогоном. Чтение
    // завершено (main ответил), поэтому копии больше не нужны.
    if (typeof mcpExportSourceReleaseAll === 'function') {
      try { mcpExportSourceReleaseAll() } catch (e) {}
    }
    if (typeof mcpRunTickerStop === 'function') mcpRunTickerStop()
    mcpExportUnsubscribe()
    mcpSyncRunControls()
    mcpRenderRunResult()
  }
  return report
}

// Повтор только перечисленных pinId (упавшие чаты). Пустой список не запускает
// ничего: полный ALL вместо повтора недопустим.
async function mcpRetryFailedPins(pinIds) {
  if (mcpExportRun.running === true) return null
  const ids = normalizeMcpPinIds(pinIds)
  if (!ids.length) return null
  return mcpRunExportRequest(mcpChatExportRequest(state.cfg, { mode: 'pins', pinIds: ids }))
}

// Кнопки панели и подсказка всегда отражают текущее состояние запуска.
// Доступность запуска считается по подтверждённому плану main, а не по
// локальной копии настроек; до первого плана остаётся прежняя проверка.
function mcpApplyRunControls(runBtn, cancelBtn, runHint) {
  if (!runBtn) return
  const running = mcpExportRun && mcpExportRun.running === true
  // Запуск в другом окне: кнопка выгрузки заблокирована, но кнопка отмены
  // здесь не показывается — отмена принадлежит владельцу.
  const busyElsewhere = !running && mcpExportRun && mcpExportRun.busyElsewhere === true
  const saving = typeof mcpSettingsSaving !== 'undefined' && mcpSettingsSaving === true
  const plan = typeof mcpConfirmedPlan !== 'undefined' ? mcpConfirmedPlan : null
  const planReason = typeof mcpPlanBlockedReason === 'function' ? mcpPlanBlockedReason(plan) : ''
  const reason = plan && plan.ok === true ? planReason : mcpExportBlockedReason(state.cfg)
  runBtn.disabled = running || busyElsewhere || saving || reason !== ''
  runBtn.title = running
    ? 'Выгрузка идёт…'
    : (busyElsewhere ? 'Выгрузка идёт в другом окне — дождитесь её завершения'
      : (saving ? 'Сохраняем параметры выгрузки…'
        : (reason ? 'Выгрузка недоступна: ' + reason : 'Собрать Markdown-файлы по проектам из избранного')))
  // Повтор ошибок доступен только когда в отчёте есть привязанные к чатам ошибки
  // и никакая выгрузка не идёт.
  const retryBtn = mcpPanelNode('mcp-retry-errors')
  if (retryBtn) retryBtn.disabled = running || busyElsewhere || saving || retryBtn.dataset.hasPins !== '1'
  // Подсказка обновляется вместе с кнопкой: причина всегда на виду.
  if (runHint) {
    if (busyElsewhere) runHint.textContent = 'Выгрузка идёт в другом окне — прогресс и отмена принадлежат ему.'
    else if (saving) runHint.textContent = 'Сохраняем параметры выгрузки…'
    else if (plan && plan.ok === true && typeof mcpPlanHintText === 'function') runHint.textContent = mcpPlanHintText(plan)
    else if (typeof mcpRunHintText === 'function') runHint.textContent = mcpRunHintText(state.cfg)
  }
  if (cancelBtn) {
    // «Отменить» активна, как только становится видимой; клик по ней во время
    // запуска не должен снова включать её из updateRun.
    const wasHidden = cancelBtn.hidden === true
    cancelBtn.hidden = !running
    if (!running || wasHidden) cancelBtn.disabled = false
  }
}

// Завершение может прийти, когда панель уже пересобрана: обновляем именно
// живые кнопки, а не те, что были захвачены обработчиком запуска.
function mcpSyncRunControls() {
  mcpApplyRunControls(
    mcpPanelNode('mcp-export-run'),
    mcpPanelNode('mcp-cancel'),
    mcpPanelNode('mcp-run-hint')
  )
  if (typeof mcpQaControlRefresh === 'function') mcpQaControlRefresh()
}

// Отчёт и статус рисуем только если панель есть в документе; иначе состояние
// остаётся в mcpExportRun и восстановится при возврате на вкладку.
function mcpRenderRunResult() {
  const report = mcpPanelNode('mcp-report')
  if (!report) return
  // Во время любого прогона (включая повтор поверх прошлого отчёта) в области
  // отчёта живёт одна строка статуса со счётчиком; отчёт вернётся по завершении.
  if (mcpExportRun.running) {
    renderMcpRunning(report, mcpExportRun)
    return
  }
  if (typeof mcpRunTickerStop === 'function') mcpRunTickerStop()
  if (mcpExportRun.report) renderMcpReport(report, mcpExportRun.report)
}

// Диагностика MCP в одноимённой вкладке настроек: коннекторы, папка/глубина
// выгрузки, последний отчёт и его копирование.
function renderMcpDiagnostics(sec) {
  const host = sec.querySelector('#mcp-diag-rows')
  if (!host) return
  const lines = []
  const dir = state.cfg && typeof state.cfg.mcpExportDir === 'string' && state.cfg.mcpExportDir.trim()
    ? state.cfg.mcpExportDir.trim()
    : 'не выбрана'
  lines.push('Папка выгрузки: ' + dir)
  // Full-history attempt: source limitations and incomplete results are reported.
  const run = mcpExportRun || { running: false, report: null }
  if (run.report) {
    const verdict = mcpReportVerdict(run.report)
    lines.push('Последняя выгрузка: ' + verdict.text)
    // Состояние и три источника истины (ok/complete/truncated) — в диагностике,
    // чтобы разбор не зависел от текста заголовка.
    lines.push('Состояние: ' + verdict.label + '. ' + verdict.diagnostics)
  } else {
    lines.push('Выгрузка в этой сессии ещё не запускалась')
  }
  host.textContent = lines.join('\n')

  const api = window.hub || {}
  for (const service of ['tg', 'max']) {
    const line = document.createElement('div')
    line.textContent = (service === 'tg' ? 'Telegram' : 'MAX') + ': встроенное чтение из вкладки ChatHub'
    host.appendChild(line)
  }
  if (typeof api.mcpConnectorStatus === 'function') {
    for (const service of ['mm', 'ydx']) {
      const name = service === 'mm' ? 'Mattermost' : 'Яндекс Телемост'
      api.mcpConnectorStatus(service).then(status => {
        const line = document.createElement('div')
        line.textContent = name + ': ' + mcpConnectorStatusText(service, status) +
          (status && status.path
            ? ' (' + status.path + ', ' + (status.mode || '') + ', инструментов ' + (status.tools || []).length + ')'
            : '')
        host.appendChild(line)
      }).catch(error => {
        const line = document.createElement('div')
        line.textContent = name + ': ошибка проверки — ' + mcpShortText(error)
        host.appendChild(line)
      })
    }
  }

  const copyBtn = sec.querySelector('#copy-mcp-report')
  if (copyBtn) {
    copyBtn.disabled = !run.report
    copyBtn.onclick = async () => {
      const text = run.report ? mcpReportLines(run.report).join('\n') : ''
      if (!text) return
      try {
        await navigator.clipboard.writeText(text)
        copyBtn.textContent = 'Скопировано'
        setTimeout(() => { copyBtn.textContent = '📋 Скопировать отчёт выгрузки' }, 1500)
      } catch (e) {}
    }
  }
}

function renderMcpSettings(host) {
  host = host || document.getElementById('mcp-rows')
  if (!host) return
  host.textContent = ''
  // Заголовок секции — «Выгрузка чатов» (вкладка строится по H3).
  const previous = host.previousElementSibling
  if (previous && previous.tagName === 'H3') previous.textContent = 'Выгрузка чатов'
  else host.before(mcpEl('h3', { text: 'Выгрузка чатов' }))
  const dir = state.cfg && typeof state.cfg.mcpExportDir === 'string' ? state.cfg.mcpExportDir : ''

  const dirLabel = mcpEl('label', { class: 'mcp-label', text: 'Папка выгрузки', attrs: { for: 'mcp-export-dir' } })
  const dirInput = mcpEl('input', {
    id: 'mcp-export-dir',
    class: 'mcp-path',
    type: 'text',
    value: dir,
    placeholder: 'не выбрана',
    attrs: { readonly: 'readonly', 'aria-label': 'Папка выгрузки' }
  })
  const chooseBtn = mcpEl('button', {
    id: 'mcp-choose-dir',
    class: 'btn',
    type: 'button',
    text: 'Выбрать папку…',
    attrs: { 'aria-label': 'Выбрать папку для выгрузки' }
  })
  // Открывает папку в проводнике. Адрес не передаётся: main берёт сохранённый
  // mcpExportDir и отказывает, если папки нет или она внутри профиля.
  const openBtn = mcpEl('button', {
    id: 'mcp-open-dir',
    class: 'btn',
    type: 'button',
    text: 'Открыть папку',
    disabled: !String(dir || '').trim(),
    title: 'Открыть папку выгрузки в проводнике',
    attrs: { 'aria-label': 'Открыть папку выгрузки в проводнике' }
  })
  const dirStatus = mcpEl('span', {
    id: 'mcp-dir-status',
    class: 'mcp-run-hint',
    text: '',
    hidden: true,
    attrs: { role: 'status', 'aria-live': 'polite' }
  })
  const dirRow = mcpEl('div', { class: 'mcp-row' }, [dirLabel, dirInput, chooseBtn, openBtn, dirStatus])

  // Глубина выгрузки: окно depthDays от cutoff запуска. Main передаёт ту же
  // границу (windowStartMs) сборщику MAX/TG, а мост отсекает по ней сообщения
  // до применения лимита. Значение — целое 1..30, живёт в конфиге.
  const depth = normalizeMcpDepth(state.cfg && state.cfg.mcpExportDepthDays)
  const depthLabel = mcpEl('label', { class: 'mcp-label', text: 'Глубина выгрузки', attrs: { for: 'mcp-depth' } })
  const depthInput = mcpEl('input', {
    id: 'mcp-depth',
    class: 'mcp-range',
    type: 'range',
    min: '1',
    max: '30',
    step: '1',
    value: String(depth),
    title: 'Сколько дней истории выгружать: сообщения старше окна не попадут в файл',
    attrs: { 'aria-valuetext': mcpDepthText(depth), 'aria-describedby': 'mcp-depth-note' }
  })
  const depthValue = mcpEl('span', { id: 'mcp-depth-label', class: 'mcp-depth-label', text: mcpDepthText(depth), attrs: { 'aria-live': 'polite' } })
  const depthRow = mcpEl('div', { class: 'mcp-row mcp-depth' }, [depthLabel, depthInput, depthValue])

  const historyNote = mcpEl('div', { id: 'mcp-depth-note', text: 'Цель — история за выбранную глубину; внутри окна на чат сохраняются самые новые сообщения из лимита. Проектные MD сохраняются частями по чатам с общим номером запуска. Ограничения источников могут сократить выгрузку; проверяйте отчёт.' })

  // Бегунок лимита сообщений на чат: значение живёт в конфиге рядом с
  // mcpExportAll и попадает в каждый запуск выгрузки.
  const chatLimit = mcpChatLimitControl({
    el: mcpEl,
    value: state.cfg && state.cfg.mcpExportChatMessageLimit,
    apply: value => { if (state.cfg) state.cfg.mcpExportChatMessageLimit = value },
    // Пока лимит подтверждается main, запуск и повтор стоят: значение ещё не
    // стало частью подтверждённого плана. Повторное чтение плана main после
    // успешной записи возвращает в строку плана новый лимит и ревизию, а не
    // прежнее подтверждённое значение.
    save: () => {
      mcpSettingsSaving = true
      if (typeof mcpSyncRunControls === 'function') mcpSyncRunControls()
      let result
      try { result = saveConfig(state.cfg) } catch (error) {
        mcpSettingsSaving = false
        if (typeof mcpSyncRunControls === 'function') mcpSyncRunControls()
        throw error
      }
      return Promise.resolve(result)
        .then(value => mcpRefreshPlanAfterSettings()
          .catch(() => null)
          .then(() => value))
        .finally(() => {
          mcpSettingsSaving = false
          if (typeof mcpSyncRunControls === 'function') mcpSyncRunControls()
        })
    }
  })

  const cards = mcpEl('div', { class: 'mcp-cards' })
  for (const [service, title] of [['mm', 'Mattermost'], ['max', 'MAX'], ['tg', 'Telegram'], ['ydx', 'Яндекс Телемост']]) {
    const status = mcpEl('span', {
      id: 'mcp-status-' + service,
      class: 'mcp-status',
      text: service === 'tg' || service === 'max' ? 'Встроенное чтение' : 'проверяем…'
    })
    const actions = mcpEl('div', { class: 'mcp-actions' })
    // MAX и Telegram читаются из вкладки ChatHub, коннектор не нужен — кнопки
    // установки/подключения/проверки им не рисуем вообще.
    if (service !== 'tg' && service !== 'max') {
      // Одна основная кнопка для человека: подключение само проверит коннектор,
      // при необходимости поставит его и попросит токен.
      actions.appendChild(mcpEl('button', {
        id: 'mcp-token-' + service,
        class: 'btn primary',
        type: 'button',
        text: 'Подключить',
        title: 'Поставит коннектор при необходимости, попросит токен и проверит его'
      }))
      // Редкие действия не мозолят глаза: они под «Дополнительно».
      const advanced = mcpEl('details', { class: 'mcp-advanced' }, [
        mcpEl('summary', { text: 'Дополнительно…' }),
        mcpEl('div', { class: 'mcp-advanced-actions' }, [
          mcpEl('button', {
            id: 'mcp-install-' + service,
            class: 'btn',
            type: 'button',
            text: 'Установить/Обновить',
            disabled: true
          }),
          mcpEl('button', {
            id: 'mcp-connect-' + service,
            class: 'btn',
            type: 'button',
            text: 'Подключить существующий',
            disabled: true
          }),
          mcpEl('button', {
            id: 'mcp-probe-' + service,
            class: 'btn',
            type: 'button',
            text: 'Проверить',
            disabled: true
          })
        ])
      ])
      actions.appendChild(advanced)
    }
    const children = [mcpEl('h4', { class: 'mcp-card-title', text: title }), status, actions]
    // Одна подсказка под карточкой: зачем токен и где он НЕ лежит.
    const hintText = typeof connectorTokenHint === 'function' ? connectorTokenHint(service) : ''
    if (hintText) children.push(mcpEl('p', { id: 'mcp-token-hint-' + service, class: 'mcp-card-hint', text: hintText }))
    cards.appendChild(mcpEl('article', { class: 'mcp-card', dataset: { mcpCard: service } }, children))
  }

  const exportAllInput = mcpEl('input', {
    id: 'mcp-export-all',
    type: 'checkbox',
    attrs: { 'aria-label': 'Выгрузить все чаты из избранного' }
  })
  const exportAllStatus = mcpEl('span', {
    id: 'mcp-scope-status',
    class: 'mcp-run-hint',
    text: '',
    hidden: true,
    attrs: { role: 'status', 'aria-live': 'polite' }
  })
  const exportAllRow = mcpEl('label', { class: 'mcp-export-all' }, [
    exportAllInput,
    mcpEl('span', { text: ' Выгрузить все чаты из избранного (без проекта — отдельным файлом)' }),
    exportAllStatus
  ])
  // P2-03 × TG: запасной источник выбирается автоматически по видимости.
  // Копия-источник приоритетна; если webk в ней не поднялся, читается только
  // скрытая пин-вьюха. Открытый на экране чат не трогается — заметного
  // пользователю выбора «прокрутить открытое представление» больше нет.
  const runBtn = mcpEl('button', { id: 'mcp-export-run', class: 'btn primary', type: 'button', text: 'Выгрузить проекты в MD' })
  // Подсказка всегда видна: пользователь понимает, почему кнопка неактивна,
  // не наводя на неё курсор.
  const runHint = mcpEl('span', {
    id: 'mcp-run-hint',
    class: 'mcp-run-hint',
    text: typeof mcpRunHintText === 'function' ? mcpRunHintText(state.cfg) : '',
    attrs: { 'aria-live': 'polite' }
  })
  // P1-02: строка подтверждённого плана main — каталог, режим, счётчики,
  // лимит и ревизия. Показывается рядом с кнопкой запуска.
  const planLine = mcpEl('div', {
    id: 'mcp-plan',
    class: 'mcp-run-hint',
    text: typeof mcpConfirmedPlan !== 'undefined' && mcpConfirmedPlan && typeof mcpPlanSummaryText === 'function'
      ? mcpPlanSummaryText(mcpConfirmedPlan) : '',
    attrs: { role: 'status', 'aria-live': 'polite' }
  })
  const cancelBtn = mcpEl('button', { id: 'mcp-cancel', class: 'btn', type: 'button', text: 'Отменить', hidden: true })
  const runRow = mcpEl('div', { class: 'mcp-run' }, [runBtn, runHint, cancelBtn])
  const report = mcpEl('div', { id: 'mcp-report', class: 'mcp-report', attrs: { role: 'status', 'aria-live': 'polite' } })

  // Восстанавливаем сохранённый запуск: панель могла быть пересоздана посреди
  // выгрузки или уже после её завершения. Данные берём из модульного состояния,
  // а не из прежнего DOM.
  const run = mcpExportRun || { running: false, progress: [], report: null }
  // Полный журнал прогресса — свёрнутый блок: во время прогона сверху видна одна
  // строка статуса, все строки открываются по клику.
  const progressBlock = mcpProgressBlock(run)
  if (!Array.isArray(run.progress) || !run.progress.length) progressBlock.hidden = true
  // Живой прогон важнее прошлого отчёта: во время повтора показываем строку
  // статуса со счётчиком, а смёрженный отчёт — по завершении.
  if (run.running) renderMcpRunning(report, run)
  else if (run.report) renderMcpReport(report, run.report)
  mcpApplyRunControls(runBtn, cancelBtn, runHint)
  // P2-04: активный запуск принадлежит main. После перезагрузки оболочки панель
  // восстанавливает «Выгрузка идёт…» и запрет на второй запуск, а не считает,
  // что выгрузки нет.
  if (typeof mcpExportRestoreStatus === 'function') mcpExportRestoreStatus()

  host.appendChild(mcpEl('fieldset', { class: 'setting-group mcp-settings', dataset: { settingGroup: 'mcp' } }, [
    mcpEl('legend', { text: 'Выгрузка в Markdown' }),
    dirRow, depthRow, historyNote, chatLimit.row, cards, exportAllRow, runRow, planLine, report, progressBlock
  ]))
}

function setMcpReport(host, lines) {
  if (!host) return
  host.textContent = ''
  for (const line of Array.isArray(lines) ? lines : []) {
    host.appendChild(mcpEl('div', { class: 'mcp-report-line', text: String(line) }))
  }
}

// Компактный список проблемных чатов и кнопка повтора под отчётом. В список
// входят ошибки статуса и частичные чтения; лимит сообщений и proof-пометки
// остаются в INFO-строке и полном отчёте. Кнопка несёт только pinId проблемных
// чатов и неактивна, пока идёт любой запуск.
function mcpAppendRetryErrors(host, report) {
  const problems = mcpReportProblemChats(report)
  if (!host || !problems.length) return null
  const ids = []
  const seen = new Set()
  for (const entry of problems) {
    if (!entry.pinId || seen.has(entry.pinId)) continue
    seen.add(entry.pinId)
    ids.push(entry.pinId)
  }
  const block = mcpEl('div', { id: 'mcp-retry-errors-block', class: 'mcp-retry' })
  block.appendChild(mcpEl('div', {
    class: 'mcp-report-line mcp-retry-title',
    text: 'Проблемные чаты (' + problems.length + '):'
  }))
  for (const entry of problems) {
    const title = entry.title ? '«' + entry.title + '»' : 'без названия'
    // «ошибка» — статус error, «частично» — чат прочитан не полностью.
    const partial = entry.severity === 'warning' || entry.code === 'TG_READ_FAILED' || entry.code === 'YDX_TEXT_MISSING'
    block.appendChild(mcpEl('div', {
      class: 'mcp-report-line mcp-retry-line',
      text: '• ' + mcpServiceName(entry.service) + ' — ' + title + ' — ' + (partial ? 'частично' : 'ошибка') +
        ' — ' + (entry.code || 'ошибка')
    }))
  }
  const retryBtn = mcpEl('button', {
    id: 'mcp-retry-errors',
    class: 'btn mcp-retry-btn',
    type: 'button',
    text: 'Повторить проблемные (' + problems.length + ')',
    disabled: mcpExportRun.running === true || ids.length === 0,
    dataset: { hasPins: ids.length ? '1' : '0' },
    title: ids.length ? 'Повторно выгрузить только проблемные чаты' : 'Нет привязки к чату для повтора'
  })
  retryBtn.onclick = async () => {
    if (retryBtn.disabled) return
    retryBtn.disabled = true
    await mcpRetryFailedPins(ids)
  }
  block.appendChild(retryBtn)
  host.appendChild(block)
  return block
}

// Отчёт: сверху вердикт, под ним компактная сводка, проблемы и только потом —
// полный отчёт в свёрнутом <details>. Длинные причины и заметки сборщика
// остаются внизу и не мешают главному ответу «выгрузилось или нет».
function renderMcpReport(host, report) {
  if (!host) return
  host.textContent = ''
  const verdict = mcpReportVerdict(report)
  host.appendChild(mcpEl('div', {
    id: 'mcp-verdict',
    class: 'mcp-verdict mcp-verdict-' + verdict.level,
    text: verdict.text,
    attrs: { style: mcpVerdictStyle(verdict.level) }
  }))
  if (verdict.note) {
    host.appendChild(mcpEl('div', {
      id: 'mcp-verdict-note',
      class: 'mcp-verdict-note',
      text: verdict.note
    }))
  }
  const retryNote = mcpRetryMergeNote(report)
  if (retryNote) {
    host.appendChild(mcpEl('div', {
      id: 'mcp-retry-merge-note',
      class: 'mcp-retry-merge-note',
      text: retryNote
    }))
  }
  const summary = mcpReportSummaryLine(report)
  if (summary) host.appendChild(mcpEl('div', { id: 'mcp-summary', class: 'mcp-summary', text: summary }))
  // Лимит сообщений — INFO-строка: это не ошибка и не замечание.
  const limitInfo = mcpReportLimitInfo(report)
  if (limitInfo) host.appendChild(mcpEl('div', { id: 'mcp-limit-info', class: 'mcp-limit-info', text: limitInfo }))
  mcpAppendRetryErrors(host, report)
  const details = mcpEl('details', { id: 'mcp-report-details', class: 'mcp-report-details' })
  details.appendChild(mcpEl('summary', {
    id: 'mcp-report-summary',
    class: 'mcp-report-summary',
    text: 'Полный отчёт'
  }))
  const body = mcpEl('div', { id: 'mcp-report-full', class: 'mcp-report-full' })
  for (const line of mcpReportLines(report)) {
    body.appendChild(mcpEl('div', { class: 'mcp-report-line', text: String(line) }))
  }
  details.appendChild(body)
  host.appendChild(details)
}

// Мягкая рамка вердикта: цвет задаётся уровнем, остальное наследуется от панели.
function mcpVerdictStyle(level) {
  const base = 'padding:6px 10px;border-radius:6px;border-left:4px solid;font-weight:600;font-size:14px;line-height:1.35;'
  if (level === 'ok') return base + 'border-color:#2e7d32;background:#e8f5e9;color:#1b5e20;'
  if (level === 'warn') return base + 'border-color:#f9a825;background:#fff8e1;color:#7a5c00;'
  return base + 'border-color:#c62828;background:#fdecea;color:#8e1b1b;'
}

// Чип состояния: текст, цвет и подсказка считаются в renderer-core
// (connector-token.js), здесь только запись в DOM.
function applyMcpConnectorChip(node, service, status, token) {
  if (!node) return
  const chip = typeof connectorTokenChip === 'function'
    ? connectorTokenChip(service, status, token)
    : { text: (status && status.installed === true ? 'Установлен' : 'Не установлен'), level: 'off', title: '' }
  node.textContent = chip.text
  node.className = 'mcp-status mcp-status-' + (chip.level || 'off')
  if (chip.title) node.title = chip.title
  else node.removeAttribute('title')
}

function refreshMcpConnectorStatuses(root) {
  if (!root || typeof root.querySelector !== 'function') return
  const api = window.hub || {}
  for (const service of ['mm', 'max', 'tg', 'ydx']) {
    const node = root.querySelector('#mcp-status-' + service)
    if (!node) continue
    if (service === 'tg' || service === 'max') {
      // MAX и Telegram выгружаются из вкладки ChatHub, коннектор для экспорта не нужен.
      applyMcpConnectorChip(node, service, { installed: true, tools: ['builtin'] }, null)
      continue
    }
    node.textContent = 'проверяем…'
    node.className = 'mcp-status mcp-status-off'
    node.title = ''
    if (typeof api.mcpConnectorStatus !== 'function') {
      applyMcpConnectorChip(node, service, null, null)
      node.textContent = 'Ошибка: проверка недоступна'
      node.className = 'mcp-status mcp-status-err'
      continue
    }
    // Статус коннектора и статус токена читаются вместе: чип «Нужен токен»
    // зависит от обоих, а не от одного реестра.
    const tokenQuery = typeof api.mcpConnectorTokenStatus === 'function'
      ? Promise.resolve().then(() => api.mcpConnectorTokenStatus(service)).catch(() => null)
      : Promise.resolve(null)
    Promise.all([Promise.resolve().then(() => api.mcpConnectorStatus(service)), tokenQuery])
      .then(([status, token]) => {
        applyMcpConnectorChip(node, service, status, token)
        if (status && status.code) node.title = String(status.code)
      })
      .catch(error => {
        node.textContent = 'Ошибка: ' + mcpShortText(error)
        node.className = 'mcp-status mcp-status-err'
      })
  }
}

// Диалог ввода токена. Секрет не покидает поле до нажатия «Проверить и
// сохранить»: main сам проверяет его коннектором и только потом пишет в
// secrets.json. Ни значение, ни его часть в журнал панели не попадают.
function showConnectorTokenDialog(service, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const api = window.hub || {}
  const title = typeof serviceTitle === 'function' ? serviceTitle(service) : mcpServiceName(service)
  return new Promise(resolve => {
    const overlay = mcpEl('div', { class: 'annotation-dialog-backdrop', id: 'connector-token-backdrop' })
    const card = mcpEl('section', {
      class: 'annotation-dialog connector-token-dialog',
      id: 'connector-token-dialog',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'connector-token-title' }
    })
    card.appendChild(mcpEl('h2', { id: 'connector-token-title', text: 'Подключение ' + title }))
    card.appendChild(mcpEl('p', { text: 'Токен нужен один раз. Он не попадёт в файл конфигурации и в журналы.' }))
    const steps = typeof connectorTokenSteps === 'function' ? connectorTokenSteps(service) : []
    if (steps.length) {
      const list = mcpEl('ol', { class: 'connector-token-steps' })
      for (const step of steps) {
        const item = mcpEl('li')
        for (const part of step) {
          if (part && typeof part.code === 'string') item.appendChild(mcpEl('code', { text: part.code }))
          else if (part && typeof part.text === 'string') item.appendChild(document.createTextNode(part.text))
        }
        list.appendChild(item)
      }
      card.appendChild(list)
    }
    const field = mcpEl('div', { class: 'connector-token-field' })
    const input = mcpEl('input', {
      id: 'connector-token-input',
      type: 'password',
      placeholder: service === 'mm' ? 'Вставьте токен MMAUTHTOKEN' : 'Вставьте OAuth-токен Яндекса',
      autocomplete: 'off',
      spellcheck: 'false'
    })
    const reveal = mcpEl('button', { class: 'btn', type: 'button', text: 'Показать', attrs: { 'aria-pressed': 'false' } })
    reveal.onclick = () => {
      const shown = input.type === 'text'
      input.type = shown ? 'password' : 'text'
      reveal.textContent = shown ? 'Показать' : 'Скрыть'
      reveal.setAttribute('aria-pressed', shown ? 'false' : 'true')
    }
    field.append(input, reveal)
    card.appendChild(field)
    const statusLine = mcpEl('div', { class: 'connector-token-status', attrs: { role: 'status', 'aria-live': 'polite' } })
    card.appendChild(statusLine)
    const actions = mcpEl('div', { class: 'annotation-dialog-actions' })
    const cancel = mcpEl('button', { class: 'btn', type: 'button', text: 'Отмена' })
    const save = mcpEl('button', { class: 'btn primary', type: 'button', text: 'Проверить и сохранить' })
    actions.append(cancel, save)
    card.appendChild(actions)
    // Предупреждение о способе хранения — прямо в диалоге, до ввода.
    const storageNote = mcpEl('p', {
      class: 'connector-token-note',
      text: typeof connectorTokenStorageNote === 'function'
        ? connectorTokenStorageNote(opts.protection, opts.warning)
        : 'Токен хранится отдельно от файла настроек.'
    })
    card.appendChild(storageNote)
    overlay.appendChild(card)

    let settled = false
    let saving = false
    const close = value => {
      if (settled) return
      settled = true
      overlay.removeEventListener('keydown', onKey)
      overlay.remove()
      setTimeout(() => resolve(value), 0)
    }
    const setStatus = (text, level) => {
      statusLine.textContent = text
      statusLine.className = 'connector-token-status' + (level ? ' connector-token-status-' + level : '')
    }
    const busy = value => {
      saving = value
      save.disabled = value
      cancel.disabled = value
      input.disabled = value
      reveal.disabled = value
    }
    const submit = async () => {
      if (saving) return
      const value = String(input.value || '').trim()
      if (!value) {
        setStatus(typeof connectorTokenErrorText === 'function' ? connectorTokenErrorText({ code: 'TOKEN_EMPTY' }) : 'Вставьте токен.', 'err')
        input.focus()
        return
      }
      if (typeof api.mcpConnectorTokenSet !== 'function') {
        setStatus('Проверка недоступна в этой сборке.', 'err')
        return
      }
      busy(true)
      setStatus('Проверяем токен коннектором…', '')
      try {
        const result = await api.mcpConnectorTokenSet(service, value)
        if (result && result.ok === true) {
          // Значение из поля больше не нужно: оно уже в защищённом файле.
          input.value = ''
          const who = result.user ? ', пользователь ' + result.user : ''
          setStatus('Проверка пройдена' + who + '. Токен сохранён.', 'ok')
          storageNote.textContent = typeof connectorTokenStorageNote === 'function'
            ? connectorTokenStorageNote(result.protection, result.warning)
            : storageNote.textContent
          save.textContent = 'Готово'
          busy(false)
          save.onclick = () => close({ ok: true, user: result.user || '' })
          if (typeof opts.onSaved === 'function') {
            try { opts.onSaved(result) } catch {}
          }
          return
        }
        const text = typeof connectorTokenErrorText === 'function'
          ? connectorTokenErrorText(result || {})
          : 'Проверка не удалась.'
        setStatus(text, 'err')
      } catch (error) {
        setStatus('Проверка не выполнена: ' + mcpShortText(error), 'err')
      } finally {
        if (!settled && save.textContent !== 'Готово') busy(false)
      }
    }
    const onKey = event => {
      if (event.key === 'Escape' && !saving) {
        event.preventDefault()
        close(null)
      }
      if (event.key === 'Enter' && event.target === input && !saving) {
        event.preventDefault()
        submit()
      }
    }
    overlay.addEventListener('keydown', onKey)
    overlay.addEventListener('click', event => {
      if (event.target === overlay && !saving) close(null)
    })
    cancel.onclick = () => { if (!saving) close(null) }
    save.onclick = submit
    // «Удалить токен» — только если он уже сохранён: очистка не должна быть
    // скрытой, но и мешать первому вводу не обязана.
    if (opts.present === true && typeof api.mcpConnectorTokenClear === 'function') {
      const clear = mcpEl('button', { class: 'btn connector-token-clear', type: 'button', text: 'Удалить сохранённый токен' })
      clear.onclick = async () => {
        if (saving) return
        busy(true)
        try {
          const result = await api.mcpConnectorTokenClear(service)
          if (result && result.ok === true) {
            setStatus('Сохранённый токен удалён.', 'ok')
            if (typeof opts.onCleared === 'function') { try { opts.onCleared() } catch {} }
          } else {
            setStatus(typeof connectorTokenErrorText === 'function' ? connectorTokenErrorText(result || {}) : 'Не удалось удалить токен.', 'err')
          }
        } catch (error) {
          setStatus('Не удалось удалить токен: ' + mcpShortText(error), 'err')
        } finally {
          busy(false)
        }
      }
      actions.insertBefore(clear, cancel)
    }
    document.body.appendChild(overlay)
    input.focus()
  })
}

function initMcpSettings(sec) {
  if (!sec) return
  const root = sec.querySelector('.settings') || sec
  const dirInput = root.querySelector('#mcp-export-dir')
  const chooseBtn = root.querySelector('#mcp-choose-dir')
  const openBtn = root.querySelector('#mcp-open-dir')
  const depthInput = root.querySelector('#mcp-depth')
  const depthLabel = root.querySelector('#mcp-depth-label')
  const runBtn = root.querySelector('#mcp-export-run')
  const runHint = root.querySelector('#mcp-run-hint')
  const dirStatus = root.querySelector('#mcp-dir-status')
  const scopeStatus = root.querySelector('#mcp-scope-status')
  const cancelBtn = root.querySelector('#mcp-cancel')
  const progress = root.querySelector('#mcp-progress')
  const report = root.querySelector('#mcp-report')
  if (!dirInput || !chooseBtn || !runBtn) return

  dirInput.value = state.cfg && typeof state.cfg.mcpExportDir === 'string' ? state.cfg.mcpExportDir : ''
  // Кнопка «Открыть папку» активна только при непустом пути: остальное решает
  // main (существование каталога и запрет на профиль).
  const syncOpenDir = () => {
    if (!openBtn) return
    openBtn.disabled = !(state.cfg && typeof state.cfg.mcpExportDir === 'string' && state.cfg.mcpExportDir.trim())
  }
  syncOpenDir()

  // Ползунок пишет только целое число дней; сохранение идёт через общий фасад.
  if (depthInput) {
    const depth = normalizeMcpDepth(state.cfg && state.cfg.mcpExportDepthDays)
    depthInput.value = String(depth)
    if (depthLabel) depthLabel.textContent = mcpDepthText(depth)
    if (typeof depthInput.setAttribute === 'function') depthInput.setAttribute('aria-valuetext', mcpDepthText(depth))
    // Последняя запись глубины: план перечитывается только после её подтверждения,
    // иначе ответ main придёт со старым значением и строка плана соврёт.
    let depthSave = null
    depthInput.oninput = () => {
      const value = normalizeMcpDepth(depthInput.value)
      depthInput.value = String(value)
      state.cfg.mcpExportDepthDays = value
      if (depthLabel) depthLabel.textContent = mcpDepthText(value)
      if (typeof depthInput.setAttribute === 'function') depthInput.setAttribute('aria-valuetext', mcpDepthText(value))
      depthSave = Promise.resolve(saveConfig(state.cfg))
      depthSave.catch(() => {})
    }
    // Отпускание ползунка: главное — обновить строку плана подтверждённым
    // значением main (глубина входит в отпечаток запуска).
    depthInput.onchange = () => {
      const pendingSave = depthSave || Promise.resolve(true)
      pendingSave.then(() => mcpRefreshPlanAfterSettings(), () => mcpRefreshPlanAfterSettings())
    }
  }

  // Пересборка панели не трогает подписку запуска: она живёт в модульной
  // переменной и снимается только по завершении выгрузки.
  let qaScope = null, qaSelect = null, qaPlanOk = false, qaEpoch = 0
  const updateRun = () => {
    mcpApplyRunControls(runBtn, cancelBtn, runHint)
    if (!qaScope) return
    const saving = typeof mcpSettingsSaving !== 'undefined' && mcpSettingsSaving === true
    qaScope.disabled = mcpExportRun.running || saving || state.cfg.mcpExportAll === true
    qaSelect.disabled = mcpExportRun.running || saving || !qaScope.checked
    if (exportAllInput) exportAllInput.disabled = mcpExportRun.running || saving || qaScope.checked
    if (qaScope.checked) runBtn.disabled = mcpExportRun.running || saving || !qaPlanOk || !String(state.cfg.mcpExportDir || '').trim()
  }
  // Режим «все чаты»: хранится в конфиге, влияет на доступность кнопки и на manifest.
  const exportAllInput = root.querySelector('#mcp-export-all')
  if (exportAllInput) {
    exportAllInput.checked = state.cfg.mcpExportAll === true
    exportAllInput.onchange = async () => {
      if (qaScope && qaScope.checked && exportAllInput.checked) { exportAllInput.checked = false; return }
      if (typeof mcpSettingsSaving !== 'undefined' && mcpSettingsSaving) {
        // Пока предыдущее сохранение не подтверждено, новое значение не применяем.
        exportAllInput.checked = state.cfg.mcpExportAll === true
        return
      }
      const previous = state.cfg.mcpExportAll === true
      const next = exportAllInput.checked === true
      if (next === previous) { updateRun(); return }
      mcpSettingsSaving = true
      mcpSetFieldStatus(scopeStatus, '')
      updateRun()
      try {
        const saved = await mcpCommitExportSettings({ mcpExportAll: next })
        if (!saved || saved.ok !== true) {
          // main отказал: возвращаем подтверждённый охват и причину рядом с полем.
          if (saved && saved.plan) mcpAcceptConfirmedPlan(saved.plan)
          state.cfg.mcpExportAll = saved && saved.plan && typeof saved.plan.exportAll === 'boolean'
            ? saved.plan.exportAll : previous
          exportAllInput.checked = state.cfg.mcpExportAll === true
          mcpSetFieldStatus(scopeStatus, mcpSettingsRefusalText(saved, 'scope'))
          setMcpReport(report, ['Охват не изменён: ' + mcpSettingsRefusalText(saved, 'scope') + '.'])
          return
        }
        const plan = saved.plan
        if (plan) mcpAcceptConfirmedPlan(plan)
        state.cfg.mcpExportAll = plan && typeof plan.exportAll === 'boolean' ? plan.exportAll : next
        exportAllInput.checked = state.cfg.mcpExportAll === true
        mcpSetFieldStatus(scopeStatus, '')
      } catch (error) {
        state.cfg.mcpExportAll = previous
        exportAllInput.checked = previous
        mcpSetFieldStatus(scopeStatus, 'Не удалось сохранить охват: ' + mcpShortText(error))
      } finally {
        mcpSettingsSaving = false
        updateRun()
      }
    }
  }

  // Temporary DEV-only control: the selected pin is explicit and previewed by main.
  const qaBox = document.createElement('div')
  qaBox.id = 'qa-visible-tg-scope'
  qaBox.style.cssText = 'border:2px solid #b87900;padding:10px;margin:8px 0'
  const qaLabel = document.createElement('label')
  qaScope = document.createElement('input')
  qaScope.type = 'checkbox'
  qaScope.id = 'qa-one-tg'
  qaLabel.append(qaScope, document.createTextNode(' DEV: только один выбранный Telegram-чат (не ALL) '))
  qaSelect = document.createElement('select')
  qaSelect.id = 'qa-one-tg-select'
  qaSelect.setAttribute('aria-label', 'Выбранный избранный Telegram-чат')
  for (const pin of (state.cfg.pinned || []).filter(p => p && p.serviceId === 'tg')) {
    const option = document.createElement('option')
    option.value = String(pin.id)
    option.textContent = String(pin.title || 'Telegram')
    qaSelect.appendChild(option)
  }
  const qaStatus = document.createElement('div')
  qaStatus.id = 'qa-one-tg-plan'
  qaStatus.setAttribute('role', 'status')
  qaStatus.textContent = 'Чтобы выбрать один чат, сначала снимите ALL.'
  qaBox.append(qaLabel, qaSelect, qaStatus)
  // DEV single-chat controls are detached after verification; normal export uses ALL.
  // Keeping the unchecked control local preserves the shared button-state logic.
  const qaPreview = async () => {
    const version = ++qaEpoch
    qaPlanOk = false
    if (!qaScope.checked) { qaStatus.textContent = 'DEV-режим одного чата выключен.'; updateRun(); return }
    if (state.cfg.mcpExportAll === true || !qaSelect.value) { qaStatus.textContent = 'Выбор недопустим: ALL должен быть выключен.'; updateRun(); return }
    qaStatus.textContent = 'Проверка плана…'
    updateRun()
    let plan
    try { plan = await window.hub.mcpQaTgPlan({ mode: 'one-tg', pinId: qaSelect.value }) } catch { plan = null }
    if (version !== qaEpoch || !qaScope.checked) return
    qaPlanOk = !!plan && plan.ok === true && plan.total === 1 && plan.counts && plan.counts.tg === 1 && plan.counts.mm === 0 && plan.counts.max === 0 && plan.counts.ydx === 0
    qaStatus.textContent = qaPlanOk ? 'План: Telegram 1; Mattermost 0; MAX 0; Яндекс 0.' : 'План не подтверждён. Запуск запрещён.'
    updateRun()
  }
  qaScope.onchange = qaPreview
  qaSelect.onchange = qaPreview
  mcpQaControlRefresh = updateRun

  chooseBtn.onclick = async () => {
    if (chooseBtn.disabled) return
    if (typeof mcpSettingsSaving !== 'undefined' && mcpSettingsSaving) return
    chooseBtn.disabled = true
    const previousDir = typeof state.cfg.mcpExportDir === 'string' ? state.cfg.mcpExportDir : ''
    try {
      const result = await window.hub.mcpChooseDir()
      if (result && result.canceled === false && typeof result.path === 'string' && result.path.trim()) {
        const chosen = result.path.trim()
        // Показываем выбор до подтверждения; в состояние он попадёт только
        // после ответа main — иначе UI обещал бы несохранённый каталог.
        dirInput.value = chosen
        mcpSetFieldStatus(dirStatus, '')
        mcpSettingsSaving = true
        updateRun()
        let saved
        try {
          saved = await mcpCommitExportSettings({ mcpExportDir: chosen })
        } finally {
          mcpSettingsSaving = false
        }
        if (!saved || saved.ok !== true) {
          // Отказ main: возвращаем подтверждённый путь и причину рядом с полем.
          if (saved && saved.plan) mcpAcceptConfirmedPlan(saved.plan)
          state.cfg.mcpExportDir = saved && saved.plan && typeof saved.plan.dir === 'string'
            ? saved.plan.dir : previousDir
          dirInput.value = state.cfg.mcpExportDir
          mcpSetFieldStatus(dirStatus, mcpSettingsRefusalText(saved, 'dir'))
          setMcpReport(report, ['Папка не сохранена: ' + mcpSettingsRefusalText(saved, 'dir') + '.'])
          return
        }
        // P1-02: параметры подтверждает main. Применяем план из ответа
        // сохранения и затем обязательно перечитываем его: ответ мог прийти
        // со старым снимком (каталог ещё «внутри профиля»), а панель не должна
        // показывать отказ, которого уже нет. Свежий план важнее прежнего.
        let plan = saved.plan && saved.plan.ok === true ? saved.plan : null
        if (plan) mcpAcceptConfirmedPlan(plan)
        const refreshed = await mcpRefreshPlanAfterSettings()
        if (refreshed && refreshed.ok === true) plan = refreshed
        state.cfg.mcpExportDir = plan && typeof plan.dir === 'string' ? plan.dir : chosen
        dirInput.value = state.cfg.mcpExportDir
        mcpSetFieldStatus(dirStatus, '')
        // Свежего плана нет — снимаем прежний, чтобы его отказ не выглядел
        // текущим. Запуск всё равно сначала перечитает план у main.
        if (!plan) mcpDropConfirmedPlan()
        setMcpReport(report, ['Папка выгрузки сохранена.'])
      } else if (result && result.canceled === false && result.ok === false) {
        // Main не подтвердил каталог: не сохраняем путь и говорим почему.
        setMcpReport(report, [mcpErrorExplanation(result.code)])
      }
    } catch (error) {
      state.cfg.mcpExportDir = previousDir
      dirInput.value = previousDir
      mcpSetFieldStatus(dirStatus, 'Не удалось сохранить папку: ' + mcpShortText(error))
      setMcpReport(report, ['Не удалось выбрать папку: ' + mcpShortText(error)])
    } finally {
      chooseBtn.disabled = false
      syncOpenDir()
      updateRun()
    }
  }

  if (openBtn) openBtn.onclick = async () => {
    if (openBtn.disabled) return
    const api = window.hub || {}
    if (typeof api.mcpOpenDir !== 'function') {
      setMcpReport(report, ['Открыть папку нельзя: действие недоступно в этой сборке.'])
      return
    }
    openBtn.disabled = true
    try {
      const result = await api.mcpOpenDir()
      if (!result || result.ok !== true) setMcpReport(report, [mcpOpenDirErrorText(result)])
    } catch (error) {
      setMcpReport(report, ['Не удалось открыть папку: ' + mcpShortText(error)])
    } finally {
      syncOpenDir()
    }
  }

  runBtn.onclick = async () => {
    if (runBtn.disabled) return
    if (typeof mcpSettingsSaving !== 'undefined' && mcpSettingsSaving) return
    const qaEnabled = !!qaScope && qaScope.checked === true
    if (qaEnabled && (!qaPlanOk || state.cfg.mcpExportAll !== false || !qaSelect.value)) return
    const plan = typeof mcpConfirmedPlan !== 'undefined' ? mcpConfirmedPlan : null
    const reason = qaEnabled
      ? (String(state.cfg.mcpExportDir || '').trim() ? '' : 'Не выбран каталог')
      : (plan && plan.ok === true ? mcpPlanBlockedReason(plan) : mcpExportBlockedReason(state.cfg))
    if (reason) {
      setMcpReport(report, ['Выгрузка недоступна: ' + reason + '.'])
      updateRun()
      return
    }
    // Ни путей, ни списка чатов: manifest собирает main из своего конфига.
    // Лимит сообщений на чат — часть контракта запуска: renderer передаёт
    // chatMessageLimit, хост превращает его в messageLimit для TG-wire.
    // Перед стартом mcpRunExportRequest сверит ревизию плана с main.
    runBtn.disabled = true
    const exportRequest = mcpChatExportRequest(state.cfg, qaEnabled ? { mode: 'one-tg', pinId: qaSelect.value } : null)
    await mcpRunExportRequest(exportRequest)
    // План мог измениться и остановить запуск — возвращаем живую доступность.
    if (!mcpExportRun.running) updateRun()
  }

  if (cancelBtn) {
    cancelBtn.onclick = async () => {
      if (cancelBtn.disabled) return
      cancelBtn.disabled = true
      try {
        const runId = typeof mcpExportRun.runId === 'string' ? mcpExportRun.runId : ''
        if (!runId) { setMcpReport(report, ['Ожидаем идентификатор запуска для отмены.']); return }
        // P2-04: main отвечает true только если отмена принята. false означает
        // «отменять уже нечего» — это не повод писать «Отмена запрошена».
        const accepted = await window.hub.mcpCancel(runId)
        if (accepted === true) {
          setMcpReport(report, ['Отмена запрошена…'])
          return
        }
        const status = await mcpExportStatusSnapshot()
        if (status && status.active === true && status.owner === true) {
          // Запуск ещё активен, но отмена не принята: он уже завершается.
          setMcpReport(report, ['Отмена не подтверждена: выгрузка уже завершается. Дождитесь итога.'])
        } else if (status && status.active === true) {
          setMcpReport(report, ['Выгрузка выполняется в другом окне — отменить её здесь нельзя.'])
        } else {
          // Подтверждение отмены — итоговый отчёт EXPORT_CANCELLED, а не клик.
          setMcpReport(report, ['Отмена не требуется: выгрузка уже завершена.'])
        }
      } catch (error) {
        setMcpReport(report, ['Не удалось отменить выгрузку: ' + mcpShortText(error)])
      } finally {
        cancelBtn.disabled = false
        if (typeof mcpSyncRunControls === 'function') mcpSyncRunControls()
      }
    }
  }

  // Карточки коннекторов: кнопки включаются, только если main отдал каналы.
  // Яндекс Телемост подключается тем же коннектором избранного, что и остальные.
  const api = window.hub || {}
  const connectorActions = [
    ['install', 'mcpConnectorInstall', 'Взять готовый пакет коннектора и проверить его'],
    ['connect', 'mcpConnectorConnect', 'Выбрать каталог с уже распакованным коннектором'],
    ['probe', 'mcpProbe', 'Проверить соединение, ничего не выгружая']
  ]
  for (const service of ['mm', 'max', 'ydx']) {
    for (const [action, methodName, title] of connectorActions) {
      const button = root.querySelector('#mcp-' + action + '-' + service)
      if (!button) continue
      const method = api[methodName]
      if (typeof method !== 'function') continue
      button.disabled = false
      button.title = title
      button.onclick = async () => {
        if (button.disabled) return
        button.disabled = true
        const details = root.querySelector('#mcp-progress-details')
        if (details) { details.hidden = false; details.open = true }
        try {
          const result = await method(service)
          if (progress) {
            progress.appendChild(mcpEl('li', { class: 'mcp-progress-line', text: mcpConnectorActionLine(service, action, result) }))
          }
          // Установка и подключение меняют реестр — статус перечитываем.
          refreshMcpConnectorStatuses(root)
        } catch (error) {
          if (progress) {
            progress.appendChild(mcpEl('li', {
              class: 'mcp-progress-line',
              text: mcpServiceName(service) + ': действие не выполнено: ' + mcpShortText(error)
            }))
          }
        } finally {
          button.disabled = false
        }
      }
    }
  }

  // Кнопка «Ввести токен»: диалог сам проверяет значение коннектором и только
  // потом просит main сохранить его. Состояние токена читается до открытия,
  // чтобы показать «Удалить сохранённый токен» только когда он есть.
  for (const service of ['mm', 'ydx']) {
    const button = root.querySelector('#mcp-token-' + service)
    if (!button) continue
    button.onclick = async () => {
      if (button.disabled) return
      if (typeof showConnectorTokenDialog !== 'function') return
      button.disabled = true
      try {
        let tokenStatus = null
        if (typeof api.mcpConnectorTokenStatus === 'function') {
          try { tokenStatus = await api.mcpConnectorTokenStatus(service) } catch { tokenStatus = null }
        }
        await showConnectorTokenDialog(service, {
          present: !!(tokenStatus && tokenStatus.present === true),
          protection: tokenStatus && tokenStatus.protection,
          warning: tokenStatus && tokenStatus.warning,
          onSaved: () => refreshMcpConnectorStatuses(root)
        })
      } finally {
        button.disabled = false
        refreshMcpConnectorStatuses(root)
      }
    }
  }

  updateRun()
  // P1-02: при открытии вкладки сверяем поля и доступность запуска с
  // подтверждённым планом main, а не только с локальной копией state.cfg.
  if (typeof mcpRefreshPlan === 'function' && typeof api.mcpExportPlan === 'function') {
    Promise.resolve(mcpRefreshPlan()).catch(() => {})
  }
  refreshMcpConnectorStatuses(root)
  // Повторная проверка при каждом открытии вкладки: коннектор могли поставить
  // уже после построения настроек.
  const tab = sec.querySelector('[data-settings-tab="mcp"]')
  if (tab && typeof tab.addEventListener === 'function') {
    tab.addEventListener('click', () => refreshMcpConnectorStatuses(root))
  }
}

/* ---------- запись настроек: ошибка остаётся рядом с полем ---------- */

// Короткая причина отказа записи: без путей, стеков и содержимого файла.
function configWriteErrorText(error) {
  const code = String((error && error.code) || '').replace(/[^A-Z0-9_]/g, '').slice(0, 32)
  if (code === 'EPERM' || code === 'EACCES') return 'нет доступа к файлу настроек'
  if (code === 'ENOSPC') return 'на диске не осталось места'
  if (code === 'EROFS') return 'файл настроек доступен только для чтения'
  if (code === 'EBUSY') return 'файл настроек занят другим процессом'
  return 'файл настроек не записан' + (code ? ' (' + code + ')' : '')
}

// Точка статуса рядом с конкретным полем: создаётся один раз на элемент и
// переиспользуется, чтобы повторные ошибки не плодили сообщения.
function settingStatusNode(control) {
  if (!control) return null
  if (control.__settingStatus && control.__settingStatus.isConnected !== false) return control.__settingStatus
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null
  const label = typeof control.closest === 'function' ? control.closest('label') : null
  let anchor = label
  if (anchor && anchor.parentElement && anchor.parentElement.classList) {
    // радиокнопка: сообщение встаёт под всей строкой выбора
    if (anchor.parentElement.classList.contains('setting-radio-row')) anchor = anchor.parentElement
    // галочка внутри .form-row: сообщение встаёт под строкой, а не в неё
    else if (anchor.parentElement.classList.contains('form-row')) anchor = anchor.parentElement
  } else if (!anchor) {
    const holder = control.parentElement
    anchor = holder && holder.classList && holder.classList.contains('form-row') ? holder : null
  }
  const parent = anchor ? anchor.parentElement : control.parentElement
  if (!parent) return null
  const node = document.createElement('span')
  node.className = 'setting-status hidden'
  node.setAttribute('role', 'alert')
  node.hidden = true
  if (anchor && typeof parent.insertBefore === 'function') parent.insertBefore(node, anchor.nextSibling)
  else parent.appendChild(node)
  control.__settingStatus = node
  return node
}

// Единая запись текста в точку статуса: пустой текст её прячет.
function setStatusText(node, text) {
  if (!node) return null
  node.textContent = text || ''
  node.hidden = !text
  if (node.classList) {
    if (text) node.classList.remove('hidden')
    else node.classList.add('hidden')
  }
  return node
}

function showSettingStatus(control, text) {
  return setStatusText(settingStatusNode(control), text)
}

function clearSettingStatus(control) {
  const node = control && control.__settingStatus
  if (!node || node.isConnected === false) return
  setStatusText(node, '')
}

// Одна запись настройки: успех снимает прежнюю ошибку у этого поля, отказ
// оставляет причину рядом с полем, а не только во всплывающем сообщении.
// saveConfig вызывается сразу (как и раньше), синхронный отказ тоже ловится.
function saveSettingFrom(control) {
  let pending
  try {
    pending = saveConfig(state.cfg)
  } catch (error) {
    showSettingStatus(control, 'Не сохранено: ' + configWriteErrorText(error))
    if (typeof toast === 'function') toast('Не удалось сохранить настройку', { sticky: true })
    return Promise.resolve(false)
  }
  return Promise.resolve(pending).then(
    () => { clearSettingStatus(control); return true },
    error => {
      showSettingStatus(control, 'Не сохранено: ' + configWriteErrorText(error))
      if (typeof toast === 'function') toast('Не удалось сохранить настройку', { sticky: true })
      return false
    }
  )
}

// Вкладки настроек строятся по явным ключам разметки: каждая панель — это
// <section data-settings-pane="…" data-settings-tab-label="…">. Русский заголовок
// больше не задаёт границы панели, поэтому правка подписи или перенос строки
// в разметке не уводят чужие поля в скрытую вкладку. Кнопка и панель связаны
// через aria-controls/aria-labelledby, стрелки и Home/End переключают вкладки
// и переносят фокус.
function initSettingsTabs(sec) {
  const settings = sec.querySelector('.settings')
  if (!settings) return
  const panes = []
  for (const pane of settings.querySelectorAll('[data-settings-pane]')) {
    const key = String(pane.dataset.settingsPane || '').trim()
    if (!key) continue
    const heading = pane.querySelector('h3')
    const label = String(pane.dataset.settingsTabLabel || (heading ? heading.textContent : '') || key).trim()
    pane.className = 'settings-pane'
    pane.id = 'settings-pane-' + key
    pane.setAttribute('role', 'tabpanel')
    pane.setAttribute('aria-labelledby', 'settings-tab-' + key)
    // Панель сама доступна с клавиатуры: Tab из полосы вкладок ведёт в содержимое.
    pane.setAttribute('tabindex', '0')
    panes.push({ key, label, pane })
  }
  if (!panes.length) return
  const tabs = document.createElement('div')
  tabs.className = 'settings-tabs'
  tabs.setAttribute('role', 'tablist')
  tabs.setAttribute('aria-label', 'Разделы настроек')
  panes[0].pane.before(tabs)
  const tabOf = key => tabs.querySelector('[data-settings-tab="' + key + '"]')
  const focusTab = item => {
    const button = item ? tabOf(item.key) : null
    if (button && typeof button.focus === 'function') {
      try { button.focus() } catch (error) {}
    }
  }
  const select = (key, options) => {
    const target = panes.find(item => item.key === key) || panes[0]
    state.settingsTab = target.key
    for (const item of panes) {
      const active = item === target
      item.pane.classList.toggle('hidden', !active)
      const button = tabOf(item.key)
      if (!button) continue
      button.classList.toggle('active', active)
      button.setAttribute('aria-selected', String(active))
      // Одна вкладка в порядке обхода: Tab входит в полосу, стрелки двигают выбор.
      button.setAttribute('tabindex', active ? '0' : '-1')
    }
    if (options && options.focus === true) focusTab(target)
  }
  for (const item of panes) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'settings-tab'
    button.id = 'settings-tab-' + item.key
    button.dataset.settingsTab = item.key
    button.textContent = item.label
    button.setAttribute('role', 'tab')
    button.setAttribute('aria-controls', 'settings-pane-' + item.key)
    button.setAttribute('aria-selected', 'false')
    button.setAttribute('tabindex', '-1')
    button.onclick = () => select(item.key)
    tabs.appendChild(button)
  }
  // Один обработчик на всю полосу: стрелки двигают выбор по кругу, Home/End —
  // к краям. Фокус переезжает на выбранную вкладку вместе с содержимым.
  tabs.addEventListener('keydown', event => {
    const key = event && event.key
    if (!key) return
    const current = panes.findIndex(item => item.key === state.settingsTab)
    const index = current < 0 ? 0 : current
    let next = -1
    if (key === 'ArrowRight' || key === 'ArrowDown') next = (index + 1) % panes.length
    else if (key === 'ArrowLeft' || key === 'ArrowUp') next = (index - 1 + panes.length) % panes.length
    else if (key === 'Home') next = 0
    else if (key === 'End') next = panes.length - 1
    if (next < 0) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    select(panes[next].key, { focus: true })
  })
  select(panes.some(item => item.key === state.settingsTab) ? state.settingsTab : panes[0].key)
}

function buildSettings(sec) {
  // Каждое открытие вкладки начинает с подтверждённого конфига: черновики
  // прошлого открытия не должны переживать закрытие формы.
  if (typeof discardSettingsDrafts === 'function') discardSettingsDrafts()
  sec.innerHTML = `
    <div class="settings">
      <h2>⚙ Настройки</h2>
      <p class="hint">Файл конфигурации: <code id="cfg-path"></code></p>

      <section class="settings-pane" data-settings-pane="view" data-settings-tab-label="Вид">
      <h3>Вид</h3>
      <fieldset class="setting-group" data-setting-group="layout">
        <legend>Навигация</legend>
        <div class="setting-options setting-radio-row">
          <label><input type="radio" name="layout" value="tabs"> Вкладки сверху</label>
          <label><input type="radio" name="layout" value="sidebar"> Панель слева</label>
        </div>
        <label class="setting-suboption"><input type="checkbox" id="tab-icons"> Показывать иконки на вкладках сверху</label>
        <p class="hint">Панель слева тянется за правый край: шире — значки с надписями, уже — только большие значки мессенджеров.</p>
      </fieldset>
      <fieldset class="setting-group" data-setting-group="unread-badges">
        <legend>Индикаторы непрочитанного</legend>
        <label><input type="checkbox" id="badge-visible"> Показывать счётчики непрочитанных на вкладках</label>
        <label class="setting-suboption"><input type="checkbox" id="fav-badge-always"> У ★ Сборной всегда показывать счётчик новых</label>
        <label class="setting-suboption"><input type="checkbox" id="favorites-mention-badge"> Показывать @упоминания отдельно в избранном</label>
        <p class="hint">Рядом с красным счётчиком появится отдельный бейдж @N. Работает для Mattermost, Telegram и Телемоста — у MAX отдельных меток упоминаний нет, там показывается только число непрочитанных.</p>
        <p class="hint" id="notification-delivery-status" data-notification-delivery="not-connected">${notificationDeliveryStatus().userText}</p>
      </fieldset>
      <fieldset class="setting-group" data-setting-group="favorite-appearance">
        <legend>Отображение строк избранного</legend>
        <div class="setting-options">
          <label><input type="checkbox" id="svcbadge-visible"> Показывать значок мессенджера</label>
          <label><input type="checkbox" id="svcname-visible"> Показывать название мессенджера</label>
        </div>
        <div class="setting-choice">
          <span class="setting-choice-label">Размер аватарки</span>
          <div class="setting-radio-row">
            <label><input type="radio" name="fav-avatar-size" value="large"> Большая</label>
            <label><input type="radio" name="fav-avatar-size" value="medium"> Средняя</label>
            <label><input type="radio" name="fav-avatar-size" value="small"> Маленькая</label>
          </div>
        </div>
        <label><input type="checkbox" id="fav-preview-visible"> Показывать последнее сообщение</label>
        <div class="setting-suboption" data-fav-preview-options>
          <span class="setting-choice-label">Высота сообщения</span>
          <div class="setting-radio-row">
            <label><input type="radio" name="fav-preview-lines" value="1"> Одна строка</label>
            <label><input type="radio" name="fav-preview-lines" value="2"> Две строки</label>
          </div>
        </div>
        <label><input type="checkbox" id="fav-comment-visible"> Показывать комментарии к чатам</label>
        <div class="setting-suboption" data-fav-comment-style-options>
          <span class="setting-choice-label">Вид комментария</span>
          <div class="setting-radio-row">
            <label><input type="radio" name="fav-comment-style" value="muted"> Приглушённый</label>
            <label><input type="radio" name="fav-comment-style" value="title"> Продолжение названия</label>
          </div>
        </div>
        <div class="setting-suboption" data-fav-comment-placement-options>
          <span class="setting-choice-label">Расположение комментария</span>
          <div class="setting-radio-row">
            <label><input type="radio" name="fav-comment-placement" value="inline"> Сразу после названия</label>
            <label><input type="radio" name="fav-comment-placement" value="right"> Справа в строке</label>
          </div>
        </div>
      </fieldset>
      </section>

      <section class="settings-pane" data-settings-pane="theme" data-settings-tab-label="Тема">
      <h3>Тема</h3>
      <div class="form-row">
        <label style="flex:1"><input type="radio" name="theme" value="dark"> Тёмная</label>
        <label style="flex:1"><input type="radio" name="theme" value="light"> Светлая (мм не поддерживается)</label>
      </div>

      </section>

      <section class="settings-pane" data-settings-pane="services" data-settings-tab-label="Мессенджеры">
      <h3>Мессенджеры (вкладки)</h3>
      <div id="svc-rows"></div>
      </section>

      <section class="settings-pane" data-settings-pane="chat-style" data-settings-tab-label="Оформление чатов">
      <h3>Сборная вкладка: скрыть лишнее (CSS)</h3>
      <p class="hint">Применяется только к чату справа в сборной вкладке — прячем боковые панели,
      остаётся лента чата с полем ввода. На вкладки мессенджеров не влияет.</p>
      <div id="css-rows"></div>
      </section>

      <section class="settings-pane" data-settings-pane="zoom" data-settings-tab-label="Масштаб">
      <h3>Масштаб</h3>
      <div id="zoom-rows"></div>
      </section>

      <section class="settings-pane" data-settings-pane="memory" data-settings-tab-label="Память">
      <h3>Память</h3>
      <p class="hint">Быстрый возврат к чатам расходует больше памяти. Если экономить память, возврат к чату может занять несколько секунд.</p>
      <div class="form-row">
        <label>Держать открытыми чатов: <b id="live-views-label"></b></label>
        <input type="range" id="live-views" min="2" max="20" step="1" style="flex:1">
      </div>
      <div class="form-row">
        <label><input type="checkbox" id="pin-bg-active"> Держать недавно открытые чаты готовыми к быстрому возврату</label>
      </div>
      <p class="hint">Если включить эту настройку, возврат к недавно открытым чатам будет быстрее, но памяти потребуется больше. Изменение вступит в силу после перезапуска.</p>
      <div class="form-row">
        <label><input type="checkbox" id="service-background-throttling"> Уменьшать нагрузку от мессенджеров в фоне</label>
      </div>
      <p class="hint">Мессенджеры остаются открытыми, но некоторые фоновые обновления могут приходить с задержкой. Изменение вступит в силу после «Сохранить и перезапустить».</p>
      <div class="form-row">
        <label><input type="checkbox" id="service-idle-unload"> Закрывать мессенджеры без избранных чатов через 15 минут</label>
      </div>
      <p class="hint">Если у мессенджера есть хотя бы один избранный чат, он остаётся открытым, поэтому «Сборная» продолжает получать свежие обновления. Мессенджер без избранных чатов откроется снова при выборе его вкладки. Изменение вступит в силу после «Сохранить и перезапустить».</p>
      <div class="form-row">
        <label><input type="checkbox" id="service-memory-guard"> Перезапускать вкладку мессенджера, если она заняла слишком много памяти</label>
      </div>
      <p class="hint">Пороги: 1,5 ГиБ для одной вкладки мессенджера или 3 ГиБ для всего ChatHub. Сначала закрываются неактивные представления избранного; если закрывать нечего, скрытая вкладка мессенджера перезапускается. Видимый мессенджер и открытый чат не заменяются. Фоновая вкладка может перезагружаться несколько секунд, а неотправленный черновик может быть потерян. Сборщик автоматически переподключится, и обновление избранного продолжится. Изменение вступит в силу после «Сохранить и перезапустить».</p>

      </section>

      <section class="settings-pane" data-settings-pane="favorites" data-settings-tab-label="Избранное">
      <h3>Избранное</h3>
      <fieldset class="setting-group" data-setting-group="priority-polling">
        <legend>Обновление избранного</legend>
        <label><input type="checkbox" id="priority-polling-enabled"> Чаще опрашивать активные чаты</label>
        <label>Число активных чатов: <input type="number" id="priority-polling-count" min="1" max="500" step="1"></label>
        <p class="hint">Самые активные чаты из всех мессенджеров проверяются каждые 5 секунд; остальные — по очереди примерно за 5 минут. Если настройка выключена, проверяются все чаты.</p>
      </fieldset>
      <fieldset class="setting-group" data-setting-group="activity-text-cache">
        <legend>Превью последних сообщений</legend>
        <label><input type="checkbox" id="activity-text-cache"> Сохранять текст превью и автора между запусками</label>
        <p class="hint">По умолчанию между запусками сохраняются только время последнего сообщения и счётчики непрочитанного; текст превью и авторство живут в памяти до закрытия ChatHub. При включении они хранятся только для живых избранных чатов, обрезаются до 300 символов и удаляются через 7 дней без новых сообщений, при удалении чата или отключении настройки.</p>
      </fieldset>
      <div id="pin-rows"></div>

      <div class="form-row">
        <button class="btn danger" id="reset-pins">Очистить избранное</button>
        <span class="setting-status hidden" id="reset-pins-status" role="alert"></span>
      </div>
      <p class="hint">Убирает из «Сборной» все чаты сразу. Действие необратимо, поэтому ChatHub спросит подтверждение.</p>
      </section>

      <section class="settings-pane" data-settings-pane="mcp" data-settings-tab-label="Выгрузка чатов">
      <h3>Выгрузка чатов</h3>
      <div id="mcp-rows"></div>
      </section>

      <section class="settings-pane" data-settings-pane="diagnostics" data-settings-tab-label="Диагностика">
      <h3>Диагностика</h3>
      <div class="form-row">
        <span class="hint" id="max-session-status"></span>
      </div>
      <div class="form-row">
        <span class="hint" id="tg-session-status"></span>
      </div>
      <div class="form-row"><strong>Состояние сеансов</strong></div>
      <div class="hint" id="session-state-rows"></div>
      <div class="form-row">
        <button class="btn" id="refresh-sessions">Обновить состояние сеансов</button>
      </div>
      <div class="form-row"><strong>MCP и выгрузка</strong></div>
      <div class="hint" id="mcp-diag-rows"></div>
      <div class="form-row">
        <button class="btn" id="copy-mcp-report" disabled>📋 Скопировать отчёт выгрузки</button>
      </div>
      <p class="hint">Локальная самопроверка интерфейса и данных (без запуска внешних страниц).
      Отчёт можно скопировать и отправить разработчику.</p>
      <div class="form-row">
        <button class="btn" id="run-selfcheck">🧪 Самопроверка</button>
        <button class="btn" id="copy-selfcheck" disabled>📋 Скопировать отчёт</button>
      </div>
      <pre id="selfcheck-report" style="display:none;max-height:260px;overflow:auto;background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:10px;font:11px/1.5 Consolas,monospace;color:var(--text);white-space:pre-wrap;"></pre>

      </section>

      <section class="settings-pane" data-settings-pane="about" data-settings-tab-label="О программе">
      <h3>О программе</h3>
      <div class="about-box">
        <div class="about-title">ChatHub <span id="about-version"></span></div>
        <p class="hint">Все рабочие мессенджеры в одном окне — Mattermost, Telegram, MAX и Яндекс Телемост —
        плюс сборная вкладка «★» с избранными чатами из всех мессенджеров сразу.</p>
        <details>
          <summary>Как пользоваться</summary>
          <ul class="about-list">
            <li>Вкладки сверху — мессенджеры. Войти достаточно один раз (Telegram и MAX — по QR-коду).</li>
            <li>«↻ К исходной странице» на вкладке мессенджера возвращает к его начальному адресу.
            Если этот адрес уже открыт, страница перезагружается. Стрелка ↻ в открытом чате
            «★ Сборной» возвращает к сохранённому адресу этого чата.</li>
            <li>«⭐ В избранное» на вкладке мессенджера добавляет открытый чат в сборную вкладку.</li>
            <li>«★ Сборная»: избранные чаты слева, переписка справа. 📌 — закрепить наверху,
            ↗ — открыть на вкладке мессенджера, ✕ — убрать из избранного.</li>
            <li>Счётчики на вкладках: всего непрочитанных и @упоминания; на «★ Сборной» — суммы по избранным чатам. Число с «+» означает нижнюю границу: в виртуальном списке могут быть непрочитанные ниже текущей области.</li>
            <li>🔍 «Найти чат…» — поиск по избранным; список сортируется по времени последнего сообщения.</li>
            <li>В меню ⋮ у чата выберите «Добавить комментарий», чтобы сохранить локальную подпись в скобках. По этой подписи тоже работает поиск.</li>
            <li>В портативной сборке данные входа и настройки хранятся в папке <code>data</code> рядом с <code>ChatHub.exe</code>.</li>
          </ul>
        </details>
      </div>
      </section>

      <div class="settings-actions" data-settings-actions>
        <button class="btn primary" id="save-settings">💾 Сохранить и перезапустить</button>
        <span class="setting-status hidden" id="save-settings-status" role="alert"></span>
      </div>
    </div>`

  const priorityEnabled = sec.querySelector('#priority-polling-enabled')
  const priorityCount = sec.querySelector('#priority-polling-count')
  if (priorityEnabled && priorityCount) {
    priorityEnabled.checked = state.cfg.priorityPollingEnabled === true
    priorityCount.value = String(Number.isInteger(state.cfg.priorityPollingCount) ? state.cfg.priorityPollingCount : 50)
    priorityEnabled.onchange = () => {
      state.cfg.priorityPollingEnabled = priorityEnabled.checked
      saveSettingFrom(priorityEnabled)
    }
    priorityCount.onchange = () => {
      const value = Number(priorityCount.value)
      if (!Number.isInteger(value) || value < 1 || value > 500) {
        priorityCount.value = String(state.cfg.priorityPollingCount || 50)
        return
      }
      state.cfg.priorityPollingCount = value
      saveSettingFrom(priorityCount)
    }
  }
  // P2-01: долговременный кэш текста — отдельная опция. Выключение сразу
  // убирает ранее сохранённый текст из конфига; в памяти превью доживают
  // текущую сессию и перезапуск уже не переживают.
  const activityTextCacheCb = sec.querySelector('#activity-text-cache')
  if (activityTextCacheCb) {
    activityTextCacheCb.checked = state.cfg.activityTextCache === true
    activityTextCacheCb.onchange = () => {
      state.cfg.activityTextCache = activityTextCacheCb.checked
      if (!activityTextCacheCb.checked && state.cfg.activity) {
        delete state.cfg.activity.lastMsgPreview
        delete state.cfg.activity.msgAuth
      }
      saveSettingFrom(activityTextCacheCb)
    }
  }
  // «Показывать @упоминания отдельно в избранном»: отдельный бейдж @N рядом
  // с красным счётчиком; применяется сразу, без перезапуска.
  const favMentionCb = sec.querySelector('#favorites-mention-badge')
  if (favMentionCb) {
    favMentionCb.checked = state.cfg.favoritesMentionBadge === true
    favMentionCb.onchange = () => {
      state.cfg.favoritesMentionBadge = favMentionCb.checked
      applyFavoriteMentionBadges()
      saveSettingFrom(favMentionCb)
    }
  }
  const maxStatus = sec.querySelector('#max-session-status')
  if (maxStatus && typeof maxSessionDiagnosticText === 'function') maxStatus.textContent = maxSessionDiagnosticText()
  const tgStatus = sec.querySelector('#tg-session-status')
  if (tgStatus && typeof tgSessionDiagnosticText === 'function') tgStatus.textContent = tgSessionDiagnosticText()
  // «Состояние сеансов»: журнал общий, поэтому блок строится при каждом
  // открытии настроек, а не только по наблюдению MAX.
  if (typeof renderServiceSessionDiagnostics === 'function') renderServiceSessionDiagnostics(sec)
  if (typeof renderMcpDiagnostics === 'function') renderMcpDiagnostics(sec)
  if (typeof probeServiceSessionStates === 'function') probeServiceSessionStates()
  const refreshSessionsBtn = sec.querySelector('#refresh-sessions')
  if (refreshSessionsBtn) refreshSessionsBtn.onclick = () => probeServiceSessionStates()

  window.hub.configPath().then(p => {
      const el = sec.querySelector('#cfg-path')
      if (el) el.textContent = p
    })

    // версия приложения в блоке «О программе» (из package.json через main)
    if (window.hub.getVersion) {
      window.hub.getVersion().then(v => {
        const el = sec.querySelector('#about-version')
        if (el) el.textContent = 'v' + v
      }).catch(() => {})
    }

    // вид: вкладки сверху / панель слева — применяется сразу, без перезапуска
    sec.querySelectorAll('input[name="layout"]').forEach(r => {
      r.checked = (r.value === (state.cfg.layout || 'tabs'))
      r.onchange = () => {
        if (!r.checked) return
        state.cfg.layout = r.value
        applyLayout()
        saveSettingFrom(r)
        toast(r.value === 'sidebar' ? 'Панель слева' : 'Вкладки сверху')
      }
    })
    // счётчики непрочитанных на вкладках: красные и @ — видимость
    const badgeCb = sec.querySelector('#badge-visible')
    if (badgeCb) {
      badgeCb.checked = state.cfg.badgeVisible !== false
      badgeCb.onchange = () => {
        state.cfg.badgeVisible = badgeCb.checked
        applyBadgeVisibility()
        saveSettingFrom(badgeCb)
      }
    }
    const favBadgeCb = sec.querySelector('#fav-badge-always')
    if (favBadgeCb) {
      favBadgeCb.checked = state.cfg.favBadgeAlways === true
      favBadgeCb.onchange = () => {
        state.cfg.favBadgeAlways = favBadgeCb.checked
        applyBadgeVisibility()
        saveSettingFrom(favBadgeCb)
      }
    }
    const tabIconsCb = sec.querySelector('#tab-icons')
    if (tabIconsCb) {
      tabIconsCb.checked = state.cfg.tabIcons === true
      tabIconsCb.onchange = () => {
        state.cfg.tabIcons = tabIconsCb.checked
        applyTabIcons()
        saveSettingFrom(tabIconsCb)
      }
    }
    // значок мессенджера у чатов в избранном — видимость
    const svcCb = sec.querySelector('#svcbadge-visible')
    if (svcCb) {
      svcCb.checked = state.cfg.svcBadgeVisible !== false
      svcCb.onchange = () => {
        state.cfg.svcBadgeVisible = svcCb.checked
        applyBadgeVisibility()
        saveSettingFrom(svcCb)
      }
    }
    const svcNameCb = sec.querySelector('#svcname-visible')
    if (svcNameCb) {
      svcNameCb.checked = state.cfg.svcNameVisible !== false
      svcNameCb.onchange = () => {
        state.cfg.svcNameVisible = svcNameCb.checked
        applyBadgeVisibility()
        saveSettingFrom(svcNameCb)
      }
    }
    sec.querySelectorAll('input[name="fav-avatar-size"]').forEach(input => {
      input.checked = input.value === (['large', 'medium', 'small'].includes(state.cfg.favAvatarSize) ? state.cfg.favAvatarSize : 'large')
      input.onchange = () => {
        if (!input.checked) return
        state.cfg.favAvatarSize = input.value
        applyFavouriteDensity()
        saveSettingFrom(input)
      }
    })
    const previewCb = sec.querySelector('#fav-preview-visible')
    const previewOptions = sec.querySelector('[data-fav-preview-options]')
    const commentVisibleCb = sec.querySelector('#fav-comment-visible')
    const commentStyleOptions = sec.querySelector('[data-fav-comment-style-options]')
    const commentPlacementOptions = sec.querySelector('[data-fav-comment-placement-options]')
    const updateFavoriteControlAvailability = () => {
      const previewEnabled = state.cfg.favPreviewVisible !== false
      sec.querySelectorAll('input[name="fav-preview-lines"]').forEach(input => { input.disabled = !previewEnabled })
      if (previewOptions) previewOptions.classList.toggle('is-disabled', !previewEnabled)
      const commentsEnabled = state.cfg.favCommentVisible !== false
      sec.querySelectorAll('input[name="fav-comment-style"]').forEach(input => { input.disabled = !commentsEnabled })
      sec.querySelectorAll('input[name="fav-comment-placement"]').forEach(input => { input.disabled = !commentsEnabled })
      if (commentStyleOptions) commentStyleOptions.classList.toggle('is-disabled', !commentsEnabled)
      if (commentPlacementOptions) commentPlacementOptions.classList.toggle('is-disabled', !commentsEnabled)
    }
    if (previewCb) {
      previewCb.checked = state.cfg.favPreviewVisible !== false
      previewCb.onchange = () => {
        state.cfg.favPreviewVisible = previewCb.checked
        applyFavouriteDensity()
        updateFavoriteControlAvailability()
        saveSettingFrom(previewCb)
      }
    }
    sec.querySelectorAll('input[name="fav-preview-lines"]').forEach(input => {
      input.checked = String(state.cfg.favPreviewLines === 1 ? 1 : 2) === input.value
      input.onchange = () => {
        if (!input.checked) return
        state.cfg.favPreviewLines = Number(input.value) === 1 ? 1 : 2
        applyFavouriteDensity()
        saveSettingFrom(input)
      }
    })
    if (commentVisibleCb) {
      commentVisibleCb.checked = state.cfg.favCommentVisible !== false
      commentVisibleCb.onchange = () => {
        state.cfg.favCommentVisible = commentVisibleCb.checked
        applyFavouriteDensity()
        renderChatList()
        updateFavoriteControlAvailability()
        saveSettingFrom(commentVisibleCb)
      }
    }
    sec.querySelectorAll('input[name="fav-comment-style"]').forEach(input => {
      input.checked = input.value === (state.cfg.favCommentStyle === 'title' ? 'title' : 'muted')
      input.onchange = () => {
        if (!input.checked) return
        state.cfg.favCommentStyle = input.value === 'title' ? 'title' : 'muted'
        applyFavouriteDensity()
        saveSettingFrom(input)
      }
    })
    sec.querySelectorAll('input[name="fav-comment-placement"]').forEach(input => {
      input.checked = input.value === (state.cfg.favCommentPlacement === 'inline' ? 'inline' : 'right')
      input.onchange = () => {
        if (!input.checked) return
        state.cfg.favCommentPlacement = input.value === 'inline' ? 'inline' : 'right'
        applyFavouriteDensity()
        renderChatList()
        saveSettingFrom(input)
      }
    })
    updateFavoriteControlAvailability()
    // тема: тёмная / светлая — тоже сразу
    sec.querySelectorAll('input[name="theme"]').forEach(r => {
      r.checked = (r.value === (state.cfg.theme || 'dark'))
      r.onchange = () => {
        if (!r.checked) return
        state.cfg.theme = r.value
        applyTheme()
        saveSettingFrom(r)
        toast(r.value === 'light' ? 'Светлая тема' : 'Тёмная тема')
      }
    })

    // кнопка «Самопроверка»: отчёт в pre, копирование в буфер
    const scBtn = sec.querySelector('#run-selfcheck')
    if (scBtn) {
      scBtn.onclick = () => {
        const rep = sec.querySelector('#selfcheck-report')
        const copyBtn = sec.querySelector('#copy-selfcheck')
        const lines = localSelfcheck()
        const fails = lines.filter(l => l.indexOf('FAIL') === 0).length
        rep.textContent = 'Самопроверка ChatHub — ' + new Date().toLocaleString('ru-RU') + '\n' + lines.join('\n') + '\n\nИТОГ: ' + (lines.length - fails) + ' PASS, ' + fails + ' FAIL'
        rep.style.display = 'block'
        if (copyBtn) {
          copyBtn.disabled = false
          copyBtn.onclick = () => {
            const txt = rep.textContent
            try { navigator.clipboard.writeText(txt).then(() => toast('Отчёт скопирован')).catch(() => toast('Не удалось скопировать')) } catch (e) { toast('Не удалось скопировать') }
          }
        }
      }
    }
    renderSvcRows(sec.querySelector('#svc-rows'), sec)
    renderCssRows(sec.querySelector('#css-rows'))
    renderZoomRows(sec.querySelector('#zoom-rows'))
    renderPinRows(sec.querySelector('#pin-rows'))
    // В старых vm-харнессах этой функции нет — тогда секция MCP не строится.
    if (typeof renderMcpSettings === 'function') renderMcpSettings(sec.querySelector('#mcp-rows'))

  // ползунок «чатов в памяти» (LRU): применяется сразу, без перезапуска
  const lvSlider = sec.querySelector('#live-views')
  const lvLabel = sec.querySelector('#live-views-label')
  if (lvSlider && lvLabel) {
    const show = n => { lvLabel.textContent = n }
    lvSlider.min = '2'; lvSlider.max = '20'
    lvSlider.value = String(maxLiveViews())
    show(maxLiveViews())
    lvSlider.oninput = async () => {
      const n = Math.max(2, Math.min(20, parseInt(lvSlider.value, 10) || 8))
      show(n)
      state.cfg.maxLiveViews = n
      // Отказ записи не должен применяться к живым вьюхам молча.
      if (!(await saveSettingFrom(lvSlider))) return
      trimPinViews(state.cfg.selectedPinId)
      renderChatList()
    }
  }
  const pinBg = sec.querySelector('#pin-bg-active')
  if (pinBg) {
    pinBg.checked = state.cfg.pinBackgroundActive === true
    pinBg.onchange = async () => {
      state.cfg.pinBackgroundActive = pinBg.checked
      if (!(await saveSettingFrom(pinBg))) return
      toast(pinBg.checked ? 'Чаты в фоне будут работать в полную силу после перезапуска' : 'Чаты в фоне будут экономить ресурсы после перезапуска')
    }
  }
  // Три независимых переключателя памяти: обработчик пишет ТОЛЬКО значение в
  // state.cfg (и сохраняет его). Живые вьюхи, таймеры, очередь и текущая
  // политика не меняются — режим вступит в силу после «Сохранить и перезапустить».
  for (const [id, key] of [
    ['service-background-throttling', 'serviceBackgroundThrottling'],
    ['service-idle-unload', 'serviceIdleUnload'],
    ['service-memory-guard', 'serviceMemoryGuard']
  ]) {
    const cb = sec.querySelector('#' + id)
    if (!cb) continue
    cb.checked = state.cfg[key] === true
    cb.onchange = async () => {
      state.cfg[key] = cb.checked === true
      await saveSettingFrom(cb)
    }
  }

  // «Сохранить и перезапустить» живёт в постоянной области настроек: кнопка не
  // прячется вместе с вкладками, а причина отказа записи остаётся рядом с ней.
  const saveBtn = sec.querySelector('#save-settings')
  const saveStatus = sec.querySelector('#save-settings-status')
  if (saveBtn) saveBtn.onclick = async () => {
    if (saveBtn.disabled) return
    saveBtn.disabled = true
    try {
      // Черновики Оформления/Масштаба подтверждаются этой кнопкой.
      flushSettingsDrafts()
      await saveConfig(state.cfg)
    } catch (error) {
      // Без сохранённого конфига перезапуск вернул бы прежние значения, поэтому
      // перезапуск отменяется, а текст ошибки остаётся на экране.
      setStatusText(saveStatus, 'Не удалось сохранить: ' + configWriteErrorText(error) + '. Перезапуск отменён.')
      toast('Не удалось сохранить настройки', { sticky: true })
      saveBtn.disabled = false
      return
    }
    setStatusText(saveStatus, '')
    toast('Сохранено, перезапускаю…')
    setTimeout(() => window.location.reload(), 700)
  }
  // «Очистить избранное» — только на вкладке «Избранное» и только после
  // подтверждения: отказ записи возвращает список, чтобы память не расходилась
  // с config.json.
  const resetBtn = sec.querySelector('#reset-pins')
  const resetStatus = sec.querySelector('#reset-pins-status')
  if (resetBtn) resetBtn.onclick = async () => {
    if (resetBtn.disabled) return
    const count = Array.isArray(state.cfg.pinned) ? state.cfg.pinned.length : 0
    if (!count) { toast('В избранном нет чатов'); return }
    if (!confirm('Убрать все чаты из избранного (' + count + ')? Действие нельзя отменить.')) return
    resetBtn.disabled = true
    const previousPins = state.cfg.pinned
    const previousSelected = state.cfg.selectedPinId
    // P2-01: сброс — та же транзакция, что и удаление одной записи: массив,
    // выбор, предпросмотр/авторство, вьюхи и оба списка. Запись конфига — одна.
    try {
      const ids = (Array.isArray(previousPins) ? previousPins : []).map(p => p && p.id).filter(Boolean)
      removePinsTransaction(ids, { persist: false, render: false })
      await saveConfig(state.cfg)
    } catch (error) {
      state.cfg.pinned = previousPins
      state.cfg.selectedPinId = previousSelected
      // Отказ записи возвращает список и оба его представления; данные
      // предпросмотра уже сняты — в config.json они тоже не вернутся.
      try { renderPinRows(sec.querySelector('#pin-rows')) } catch (e) {}
      try { renderChatList() } catch (e) {}
      setStatusText(resetStatus, 'Не удалось очистить: ' + configWriteErrorText(error))
      toast('Не удалось очистить избранное', { sticky: true })
      resetBtn.disabled = false
      return
    }
    setStatusText(resetStatus, '')
    renderPinRows(sec.querySelector('#pin-rows'))
    try { renderChatList() } catch (error) {}
    toast('Избранное очищено')
    resetBtn.disabled = false
  }
  initSettingsTabs(sec)
  if (typeof initMcpSettings === 'function') initMcpSettings(sec)
}

function renderSvcRows(host, settingsRoot) {
  host = host || document.getElementById('svc-rows')
  settingsRoot = settingsRoot || host?.closest?.('section[data-tab="settings"]') || document
  if (!host) return
  host.innerHTML = ''
  state.cfg.services.forEach((s, i) => {
    const row = document.createElement('div')
    row.className = 'form-row'
    row.innerHTML = `
      <input class="f-name" placeholder="Название">
      <input class="f-url" placeholder="https://…">
      <input class="f-proxy" placeholder="прокси (пусто = напрямую). Напр. http://127.0.0.1:18888">
      <button class="icon-btn del" title="Удалить мессенджер">🗑</button>`
    row.querySelector('.f-name').value = s.name
    row.querySelector('.f-url').value = s.url
    row.querySelector('.f-proxy').value = s.proxy || ''
    // P2-02: поля сервиса — черновик. state.cfg (подтверждённый main) меняется
    // только после blur и успешного ответа saveConfig; простой ввод не пишет.
    const draft = { name: String(s.name || ''), url: String(s.url || ''), proxy: String(s.proxy || '') }
    const commit = async field => {
      const input = row.querySelector('.f-' + field)
      const value = field === 'proxy' ? String(input.value).trim() : String(input.value)
      input.value = value
      if (value === String(s[field] || '')) { draft[field] = value; return }
      const candidate = cloneConfigForSave(state.cfg)
      const service = candidate.services.find(item => item.id === s.id)
      if (!service) return
      service[field] = value
      try {
        await saveConfig(candidate)
      } catch (error) {
        input.value = String(s[field] || '')
        draft[field] = input.value
        toast('Не удалось сохранить настройки сервиса')
        return
      }
      s[field] = value
      draft[field] = value
    }
    row.querySelector('.f-name').oninput = e => { draft.name = String(e.target.value) }
    row.querySelector('.f-url').oninput = e => { draft.url = String(e.target.value) }
    row.querySelector('.f-proxy').oninput = e => { draft.proxy = String(e.target.value).trim() }
    row.querySelector('.f-name').onblur = () => commit('name')
    row.querySelector('.f-url').onblur = () => commit('url')
    row.querySelector('.f-proxy').onblur = () => commit('proxy')
    row.querySelector('.del').onclick = () => {
      if (!confirm('Удалить «' + s.name + '» вместе с его избранными чатами?')) return
      // P2-01: сервис, его вкладка/вьюха, избранные записи и их предпросмотр
      // удаляются одной транзакцией; сохранение — по «Сохранить и перезапустить».
      removeServiceTransaction(s.id, { persist: false })
      renderSvcRows(host, settingsRoot)
      renderCssRows(settingsRoot.querySelector('#css-rows'))
      renderZoomRows(settingsRoot.querySelector('#zoom-rows'))
    }
    host.appendChild(row)
  })
}

// Черновики полей «Настройки → Оформление/Масштаб»: применяются к state.cfg
// только по кнопке «Сохранить и перезапустить». Уход со вкладки отбрасывает их.
function registerSettingsDraft(flush) {
  if (!Array.isArray(state.settingsDrafts)) state.settingsDrafts = []
  state.settingsDrafts.push(flush)
}

function flushSettingsDrafts() {
  for (const flush of state.settingsDrafts || []) {
    try { flush() } catch (e) {}
  }
  state.settingsDrafts = []
}

function discardSettingsDrafts() {
  state.settingsDrafts = []
  state.pinDrafts = {}
}

function renderCssRows(host) {
  host = host || document.getElementById('css-rows')
  if (!host) return
  host.innerHTML = ''
  for (const s of state.cfg.services) {
    const row = document.createElement('div')
    row.className = 'css-row'
    const label = document.createElement('label')
    label.textContent = s.name
    const ta = document.createElement('textarea')
    ta.rows = 2
    ta.spellcheck = false
    ta.placeholder = 'например: .sidebar{display:none!important}'
    const confirmed = String((state.cfg.columnCss || {})[s.id] || '')
    let draft = confirmed
    ta.value = confirmed
    ta.oninput = () => { draft = ta.value }
    if (typeof registerSettingsDraft === 'function') registerSettingsDraft(() => {
      if (draft !== confirmed) state.cfg.columnCss[s.id] = draft
    })
    row.appendChild(label)
    row.appendChild(ta)
    host.appendChild(row)
  }
}

function renderZoomRows(host) {
  host = host || document.getElementById('zoom-rows')
  if (!host) return
  host.innerHTML = ''
  for (const s of state.cfg.services) {
    const row = document.createElement('div')
    row.className = 'form-row'
    const label = document.createElement('span')
    label.className = 'zoom-label'
    label.textContent = s.name
    const inp = document.createElement('input')
    inp.type = 'number'
    inp.min = '0.5'
    inp.max = '1.6'
    inp.step = '0.05'
    const confirmed = Number((state.cfg.zoom || {})[s.id]) || 1
    let draft = confirmed
    inp.value = confirmed
    inp.oninput = () => { draft = Number(inp.value) || 1 }
    if (typeof registerSettingsDraft === 'function') registerSettingsDraft(() => {
      const value = Math.max(0.5, Math.min(1.6, Number(draft) || 1))
      if (value !== confirmed) state.cfg.zoom[s.id] = value
    })
    row.appendChild(label)
    row.appendChild(inp)
    host.appendChild(row)
  }
}

// Ошибка записи строки избранного остаётся под этой строкой до успешного
// сохранения: тост исчезает через 2,6 с, а причина должна быть видна.
function setPinRowWriteStatus(host, pinId, text) {
  if (!host || !pinId) return
  const existing = [...host.querySelectorAll('.pin-row-status')]
    .find(item => item.dataset && item.dataset.pin === pinId)
  if (!text) {
    if (existing && typeof existing.remove === 'function') existing.remove()
    return
  }
  let node = existing
  if (!node) {
    node = document.createElement('p')
    node.className = 'pin-row-status'
    node.setAttribute('role', 'alert')
    if (node.dataset) node.dataset.pin = pinId
    const row = [...host.querySelectorAll('.pin-row')]
      .find(item => item.dataset && item.dataset.pin === pinId)
    if (row && row.parentElement && typeof row.parentElement.insertBefore === 'function') {
      row.parentElement.insertBefore(node, row.nextSibling)
    } else {
      host.appendChild(node)
    }
  }
  node.textContent = text
}

function renderPinRows(host) {
  host = host || document.getElementById('pin-rows')
  if (!host) return
  host.innerHTML = ''
  // «Выгрузить список в MD»: локальный список избранного, без чтения
  // мессенджеров. Кнопка стоит под таблицей пинов и при пустом списке тоже:
  // пустая выгрузка — честный файл с count: 0.
  const appendExport = () => {
    const row = document.createElement('div')
    row.className = 'form-row'
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'btn'
    button.id = 'fav-export-md'
    button.textContent = 'Выгрузить список в MD'
    button.onclick = async () => {
      if (button.disabled) return
      button.disabled = true
      try {
        const result = await window.hub.favoritesExport()
        if (result && result.ok === true) {
          const count = Number.isFinite(result.count) ? result.count : 0
          let text = 'Список избранного: ' + count + ' чатов → ' + result.path
          if (result.conflict === true) text += '; файл с тем же именем принадлежал другому приложению, сохранено под свободным именем'
          if (result.readback === 'failed') text += '; файл записан, но проверка чтением не удалась'
          if (result.warning && result.warning.code === 'EXPORT_RECOVERY_CLEANUP_FAILED') {
            text += '; возможно остался recovery: ' + result.warning.recoveryPath
          }
          toast(text)
        } else {
          const code = result && typeof result.code === 'string' ? result.code : ''
          const detail = result && typeof result.detail === 'string' ? result.detail : ''
          toast(favoritesExportErrorText(code) + (detail ? ': ' + detail : ''))
        }
      } catch (error) {
        toast('Не удалось выгрузить список избранного')
      } finally {
        button.disabled = false
      }
    }
    row.appendChild(button)
    host.appendChild(row)
  }
  if (!state.cfg.pinned.length) {
    host.innerHTML = '<p class="hint">Пока ничего в избранном.</p>'
    appendExport()
    return
  }
  const head = document.createElement('div')
  head.className = 'pin-row pin-row-head'
  head.innerHTML = '<span></span><span>Название</span><span>Комментарий</span><span>Комментарий 2 (проект для MCP)</span><span>Ссылка</span><span></span>'
  host.appendChild(head)
  // Записи удалённых избранных не должны переживать свой пин: иначе откат
  // вернул бы значения чата, которого уже нет в конфиге.
  const baseline = state.pinEditBaseline || (state.pinEditBaseline = {})
  const liveIds = new Set(state.cfg.pinned.map(item => item.id))
  for (const key of Object.keys(baseline)) if (!liveIds.has(key)) delete baseline[key]
  state.cfg.pinned.forEach((p, i) => {
    const row = document.createElement('div')
    row.className = 'pin-row'
    if (row.dataset) row.dataset.pin = p.id
    row.innerHTML = `
      <span class="pin-idx"></span>
      <input class="f-title" placeholder="Название чата">
      <input class="f-comment" placeholder="Комментарий (локально)" maxlength="80">
      <input class="f-mcp-project" placeholder="Проект для MCP" maxlength="80" aria-label="Комментарий 2 (проект для MCP)">
      <input class="f-url" readonly>
      <button class="icon-btn del" title="Убрать из избранного" aria-label="Убрать из избранного">✕</button>`
    row.querySelector('.pin-idx').textContent = (i + 1) + '.'
    const titleInput = row.querySelector('.f-title')
    const commentInput = row.querySelector('.f-comment')
    // Служебное локальное поле: только для Настроек → Избранное, в список чатов,
    // превью и поиск не попадает.
    const projectInput = row.querySelector('.f-mcp-project')
    // P2-02: черновик полей строки живёт отдельно от подтверждённого пина.
    // В state.pinDrafts попадают только изменённые поля; p.* меняется после
    // успешного saveConfig. Список чатов показывает черновик, не мутируя p.
    const drafts = state.pinDrafts || (state.pinDrafts = {})
    const pinDraft = drafts[p.id] || (drafts[p.id] = {})
    const draftHas = key => Object.prototype.hasOwnProperty.call(pinDraft, key)
    const draftValue = (key, fallback) => draftHas(key) ? pinDraft[key] : fallback
    const clearDraft = key => { delete pinDraft[key]; if (!Object.keys(pinDraft).length) delete drafts[p.id] }
    titleInput.value = String(draftValue('title', typeof p.title === 'string' ? p.title : ''))
    commentInput.value = String(draftValue('annotation', typeof p.annotation === 'string' ? p.annotation : ''))
    projectInput.value = String(draftValue('mcpProject', typeof p.mcpProject === 'string' ? p.mcpProject : ''))
    row.querySelector('.f-url').value = p.url
    const normalizeTitle = value => String(value).trim()
    const normalizeComment = value => String(value).trim().replace(/\s+/g, ' ').replace(/^\((.*)\)$/, '$1').trim().slice(0, 80)
    // Проект для MCP: trim, схлопывание пробелов, не длиннее 80. Без снятия скобок —
    // это не «комментарий» для искателя, а служебный идентификатор проекта.
    const normalizeProject = value => String(value).trim().replace(/\s+/g, ' ').slice(0, 80)
    // Точка отката — состояние, которое точно лежит в config.json. Живёт только
    // в памяти сессии: правка названия/комментариев локальна и в мессенджер не уходит.
    const snapshot = () => ({
      title: p.title,
      hasTitle: Object.prototype.hasOwnProperty.call(p, 'title'),
      // провенанс названия: ручная правка ставит titleCustom, откат возвращает
      // ровно прежнее состояние ключа (нет ключа → ключа нет)
      titleCustom: p.titleCustom,
      hasTitleCustom: Object.prototype.hasOwnProperty.call(p, 'titleCustom'),
      hasAnnotation: Object.prototype.hasOwnProperty.call(p, 'annotation'),
      annotation: p.annotation,
      hasMcpProject: Object.prototype.hasOwnProperty.call(p, 'mcpProject'),
      mcpProject: p.mcpProject
    })
    if (!baseline[p.id]) baseline[p.id] = snapshot()
    const redrawList = () => { try { renderChatList() } catch (e) {} }
    const syncInputs = () => {
      titleInput.value = String(draftValue('title', typeof p.title === 'string' ? p.title : ''))
      commentInput.value = String(draftValue('annotation', typeof p.annotation === 'string' ? p.annotation : ''))
      projectInput.value = String(draftValue('mcpProject', typeof p.mcpProject === 'string' ? p.mcpProject : ''))
    }
    // Поля таблицы избранного и их ключи в baseline: каждое коммитится и
    // откатывается само по себе.
    const FIELD_KEYS = {
      title: { has: 'hasTitle', value: 'title' },
      annotation: { has: 'hasAnnotation', value: 'annotation' },
      mcpProject: { has: 'hasMcpProject', value: 'mcpProject' }
    }
    // Применяем ровно одно поле: успешно сохранённое другое поле не трогаем.
    const applyField = (field, has, value) => {
      const meta = FIELD_KEYS[field] || FIELD_KEYS.annotation
      if (has) p[meta.value] = value
      else delete p[meta.value]
    }
    // Применяем поле к копии конфига: в main уходит снимок, а не живой объект.
    const applyFieldToConfig = (field, has, value, custom) => {
      const candidate = cloneConfigForSave(state.cfg)
      const item = Array.isArray(candidate.pinned) ? candidate.pinned.find(entry => entry.id === p.id) : null
      if (!item) throw new Error('Favourite no longer exists')
      const meta = FIELD_KEYS[field] || FIELD_KEYS.annotation
      if (has) item[meta.value] = value
      else delete item[meta.value]
      if (field === 'title') {
        if (custom) item.titleCustom = true
        else delete item.titleCustom
      }
      return candidate
    }
    // Коммиты одного пина идут строго по очереди, а номер правки каждого поля
    // позволяет отличить актуальный результат от устаревшего. Оба живут на
    // state: перерисовка строки после ошибки не должна терять ни очередь, ни baseline.
    const commitQueues = state.pinCommitQueues || (state.pinCommitQueues = {})
    const editSeq = state.pinEditSeq || (state.pinEditSeq = {})
    const seqOf = () => editSeq[p.id] || (editSeq[p.id] = { title: 0, annotation: 0, mcpProject: 0 })
    const runEdit = async (field, input, normalize) => {
      const meta = FIELD_KEYS[field] || FIELD_KEYS.annotation
      // Значение и prior берём в момент выполнения: предыдущий коммит этого пина
      // уже завершился и обновил baseline, поэтому устаревшего снимка здесь нет.
      const prior = Object.assign({}, baseline[p.id] || (baseline[p.id] = snapshot()))
      const value = normalize(input.value)
      input.value = value
      const priorHas = Boolean(prior[meta.has])
      const priorValue = prior[meta.value]
      const nextHas = field === 'title' ? true : Boolean(value)
      const changed = nextHas !== priorHas || (nextHas && value !== priorValue)
      if (!changed) {
        clearDraft(field)
        applyField(field, priorHas, priorValue)
        syncInputs()
        redrawList()
        return
      }
      const seq = seqOf()
      const ownEdit = seq[field]
      const isTitle = field === 'title'
      // Ручное название помечается провенансом: его больше не перезапишет
      // авто-переименование при старте. Пустое поле не считается ручным именем —
      // иначе строка навсегда осталась бы без названия.
      const nextCustom = Boolean(isTitle && value)
      let candidate
      try {
        candidate = applyFieldToConfig(field, nextHas, value, nextCustom)
      } catch (error) {
        clearDraft(field)
        syncInputs()
        redrawList()
        toast('Не удалось сохранить изменения')
        return
      }
      // Ждём именно нашу запись в очереди: откат выполняется до того, как
      // следующая сохранённая задача клонирует конфиг. Живой p не меняется до успеха.
      try {
        await saveConfig(candidate)
      } catch (error) {
        // Если для этого поля уже есть более новая правка, устаревший откат
        // затёр бы несохранённый ввод — оставляем черновик, но сообщаем об ошибке.
        if (seq[field] === ownEdit) {
          // Откатываем только своё поле: черновик другого поля мог быть
          // набран во время полёта и не должен исчезнуть.
          clearDraft(field)
          syncInputs()
        }
        redrawList()
        try { renderPinRows(host) } catch (e) {}
        // Причина остаётся под строкой: её не нужно ловить за 2,6 секунды.
        setPinRowWriteStatus(host, p.id, 'Не сохранено: ' + configWriteErrorText(error))
        toast('Не удалось сохранить изменения', { sticky: true })
        return
      }
      // Данные уже в config.json: применяем к живому п. Если пользователь успел
      // набрать более новую правку того же поля, её черновик не трогаем.
      applyField(field, nextHas, value)
      if (isTitle) {
        if (nextCustom) p.titleCustom = true
        else delete p.titleCustom
      }
      if (seq[field] === ownEdit) clearDraft(field)
      setPinRowWriteStatus(host, p.id, '')
      // Данные уже в config.json: в baseline пишем зафиксированное значение коммита,
      // а не текущее p.title/p.annotation — там может быть более поздняя правка.
      const next = Object.assign({}, baseline[p.id] || prior)
      next[meta.has] = nextHas
      next[meta.value] = nextHas ? value : undefined
      // сохранённое ручное имя фиксируем вместе с провенансом: последующий откат
      // не должен «забыть», что имя уже помечено как заданное человеком
      if (isTitle) { next.hasTitleCustom = nextCustom; next.titleCustom = nextCustom ? true : undefined }
      baseline[p.id] = next
      redrawList()
    }
    // Сериализация коммитов одного пина: второй blur не берёт baseline, пока
    // первое сохранение не завершилось.
    const commitEdit = (field, input, normalize) => {
      const previous = commitQueues[p.id] || Promise.resolve()
      const run = previous.then(() => runEdit(field, input, normalize))
      commitQueues[p.id] = run.then(() => {}, () => {})
      return run
    }
    // Черновик строки может быть очищен предыдущим успешным коммитом: объект
    // pinDraft остаётся живым в замыкании, поэтому перед записью возвращаем его
    // в карту state.pinDrafts. Иначе новый ввод после сохранения не доходил бы
    // до списка чатов и до повторной проверки «изменилось ли».
    const keepDraft = () => { drafts[p.id] = pinDraft }
    titleInput.oninput = e => { keepDraft(); pinDraft.title = String(e.target.value); seqOf().title++; redrawList() }
    commentInput.oninput = e => { keepDraft(); pinDraft.annotation = String(e.target.value).slice(0, 80); seqOf().annotation++; redrawList() }
    // Пустой ввод сразу убирает черновик: в config.json не должно появиться mcpProject: "".
    projectInput.oninput = e => {
      keepDraft()
      pinDraft.mcpProject = String(e.target.value).slice(0, 80)
      seqOf().mcpProject++
      redrawList()
    }
    titleInput.onblur = () => commitEdit('title', titleInput, normalizeTitle)
    commentInput.onblur = () => commitEdit('annotation', commentInput, normalizeComment)
    projectInput.onblur = () => commitEdit('mcpProject', projectInput, normalizeProject)
    // Индекс строки замирает на момент отрисовки, а фоновая сортировка
    // (sortFavoritesByActivity) заменяет массив перестановкой и перерисовывает
    // только основной список. Удаляем по стабильному id записи, как removePin,
    // иначе кнопка старой строки убрала бы чужую запись.
    const pinId = p.id
    row.querySelector('.del').onclick = async () => {
      // Записи уже нет в актуальном конфиге — кнопка устарела, ничего не делаем.
      if (!state.cfg.pinned.some(item => item.id === pinId)) return
      // P2-01: общая транзакция — массив, выбор, предпросмотр/авторство,
      // вьюха и оба списка в одном состоянии.
      await removePinsTransaction([pinId])
    }
    host.appendChild(row)
  })
  appendExport()
}

// Понятный текст ошибки выгрузки избранного: коды записи и отмены диалога.
function favoritesExportErrorText(code) {
  if (code === 'CANCELLED') return 'Выгрузка избранного отменена'
  if (code === 'EXPORT_DIR_MISSING') return 'Не удалось выгрузить избранное: папка не найдена'
  if (code === 'EXPORT_DIR_NOT_DIR') return 'Не удалось выгрузить избранное: путь не является папкой'
  if (code === 'EXPORT_DIR_NOT_WRITABLE') return 'Не удалось выгрузить избранное: нет доступа к папке'
  if (code === 'EXPORT_DIR_FORBIDDEN') return 'Не удалось выгрузить избранное: папка внутри профиля ChatHub или путь относительный'
  if (code === 'EXPORT_DIR_NOT_CANONICAL' || code === 'EXPORT_DIR_UNVERIFIED') return 'Не удалось выгрузить избранное: папка подменена ссылкой или не проверяется'
  if (code === 'EXPORT_NAME_INVALID') return 'Не удалось выгрузить избранное: недопустимое имя файла'
  if (code === 'EXPORT_TARGET_FOREIGN' || code === 'EXPORT_PREV_FOREIGN') return 'Не удалось выгрузить избранное: одноимённый файл создан другим приложением'
  return 'Не удалось выгрузить избранное' + (code ? ': ' + code : '')
}

/* ---------- утилиты ---------- */

function badgeColor(name) {
  let h = 0
  for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) % 360
  return 'hsl(' + h + ' 55% 42%)'
}

const escapeHtml = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

let toastTimer = null
// Обычное сообщение исчезает через 2,6 с. Ошибка (sticky) остаётся на экране,
// пока её не сменит следующее сообщение: текст, пропадающий раньше, чем его
// прочли, бесполезен. Роль и вежливое объявление заданы в index.html и здесь
// дублируются для сборок/стендов без этих атрибутов.
function toast(msg, options) {
  const t = document.getElementById('toast')
  if (!t) return
  const sticky = !!(options && options.sticky === true)
  if (typeof t.setAttribute === 'function' && typeof t.getAttribute === 'function') {
    if (t.getAttribute('role') !== 'status') t.setAttribute('role', 'status')
    if (t.getAttribute('aria-live') !== 'polite') t.setAttribute('aria-live', 'polite')
    if (t.getAttribute('aria-atomic') !== 'true') t.setAttribute('aria-atomic', 'true')
  }
  t.textContent = msg
  if (t.classList && typeof t.classList.toggle === 'function') t.classList.toggle('toast-error', sticky)
  t.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = null
  if (sticky) return
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600)
}
