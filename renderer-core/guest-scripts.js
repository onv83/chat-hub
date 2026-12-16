/* ChatHub — renderer-core/guest-scripts.js
   Гостевые экстракторы и их статические помощники (P2-16, этап 3).

   Функции перенесены из renderer.js БЕЗ изменения текста: renderer.js
   сериализует их через Function.prototype.toString() в executeJavaScript,
   поэтому любая правка тела функции — это правка исполняемого кода гостя.
   Имена и контракт прежние; файл подключён в index.html до renderer.js,
   поэтому верхнеуровневые ссылки renderer.js видят те же глобальные функции.

   Здесь только определения. Сборка статического скрипта, кэш на поколение
   документа (P2-08) и реестр UNREAD_EXTRACTORS остаётся в renderer.js.
*/

;(function (root) {
/* ---------- общие помощники гостевых скриптов ---------- */

// Аватарка чата из строки списка мессенджера: <img> строки или
// background-image у аватар-элемента; конвертируется в data-URL ВНУТРИ
// webview (сессия/относительные URL недоступны шеллу). Определяется в
// шелле и пробрасывается в экстракторы обёрткой в pollUnread.
function __chatHubGrabAvatar(el) {
  return (async () => {
    try {
      if (!el) return null
      // 1) Телемост: у чатов без фото аватар — монограмма (буквы на цветном
      //    кругу). Собираем её в SVG data-URL — выглядит как в самом Телемосте.
      const mono = el.querySelector('.Orb-UserPic-Monogram, [class*="onogram"]')
      if (mono) {
        const color = getComputedStyle(mono).backgroundColor
        const text = (mono.textContent || '').trim()
        if (color && color !== 'rgba(0, 0, 0, 0)' && text) {
          const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
          const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><rect width="72" height="72" rx="36" fill="' + esc(color) + '"/><text x="36" y="47" font-family="sans-serif" font-size="26" font-weight="600" fill="#fff" text-anchor="middle">' + esc(text.slice(0, 2)) + '</text></svg>'
          return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
        }
      }
      // 1b) Telegram: аватар чата без фото — div.dialog-avatar с
      //     linear-gradient и буквами ПРЯМО в тексте узла («О», «Пм»).
      //     Собираем SVG: круг цветом первого стопа градиента + буквы.
      const tgAv = el.querySelector('.dialog-avatar')
      if (tgAv && !tgAv.querySelector('img')) {
        const bg = getComputedStyle(tgAv).backgroundImage || ''
        const bgc = getComputedStyle(tgAv).backgroundColor || ''
        const cm = bg.match(/rgba?\([^)]+\)/)
        const ct = (tgAv.textContent || '').trim()
        // цвет: стоп градиента → background-color → палитра по хэшу текста.
        // Раньше при непарсинге в SVG попадал "undefined" и кружок был прозрачный.
        const palette = ['#e17076', '#7bc862', '#e5ca77', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774']
        let col = cm ? cm[1] : ''
        if (!col && bgc && bgc !== 'rgba(0, 0, 0, 0)' && bgc !== 'transparent') col = bgc
        if (!col) { let hsh = 0; for (const ch of ct) hsh = (hsh * 31 + ch.charCodeAt(0)) | 0; col = palette[Math.abs(hsh) % palette.length] }
        if (!/^(#|rgba?\()/.test(col)) col = palette[0]
        if (ct) {
          const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
          const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><rect width="72" height="72" rx="36" fill="' + esc(col) + '"/><text x="36" y="47" font-family="sans-serif" font-size="26" font-weight="600" fill="#fff" text-anchor="middle">' + esc(ct.slice(0, 2)) + '</text></svg>'
          return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
        }
      }
      // 2) картинка строки: ищем аватарный <img> (не первую попавшуюся
      //    иконку-эмодзи) — классы аватаров мессенджеров или первый img
      //    достаточно крупный
      const imgs = Array.from(el.querySelectorAll('img'))
      let img = imgs.find(i => /avatar|photo|userpic/i.test(String(i.className))) || imgs.find(i => i.naturalWidth >= 24)
      const readImageData = async src => {
        try {
          const blob = await fetch(src).then(r => r.blob())
          if (blob && blob.size && blob.size < 300000) {
            const d = await new Promise(res => {
              const fr = new FileReader()
              fr.onload = () => res(fr.result)
              fr.onerror = () => res(null)
              fr.readAsDataURL(blob)
            })
            if (d) return d
          }
        } catch (e) {}
        return null
      }
      // Mattermost keeps sidebar photos loading="lazy" while its service
      // view is hidden. Waiting for the viewport load event never completes;
      // same-origin fetch is safe and does not open/read a chat.
      let lazySameOrigin = false
      try { lazySameOrigin = !!(img && !img.complete && img.loading === 'lazy' && img.src && new URL(img.src, location.href).origin === location.origin) } catch (e) {}
      if (lazySameOrigin) {
        const eager = await readImageData(img.src)
        if (eager) return eager
      }
      // webk лениво грузит аватарки: сразу после прокрутки img ещё пуст —
      // ждём загрузку, иначе нижние чаты оставались без фото
      if (img && !img.complete) {
        await new Promise(res => {
          let done = false
          const fin = () => {
            if (done) return
            done = true
            img.removeEventListener('load', fin)
            img.removeEventListener('error', fin)
            clearTimeout(to)
            res()
          }
          const to = setTimeout(fin, 900)
          img.addEventListener('load', fin)
          img.addEventListener('error', fin)
        })
      }
      if (!img || !img.src) {
        const bgEl = el.querySelector('.dialog-avatar, .UserPic, .Orb-UserPic, .avatar, [class*="avatar"]')
        if (bgEl) {
          const m = String(getComputedStyle(bgEl).backgroundImage || '').match(/url\(["']?(.+?)["']?\)/)
          if (m && m[1] && m[1] !== 'none' && m[1].startsWith('data:')) return m[1]
        }
        return null
      }
      if (img.src.startsWith('data:')) return img.src
      // 3) fetch → data-URL (blob: у TG, same-origin, CORS-дружелюбные CDN)
      const fetched = await readImageData(img.src)
      if (fetched) return fetched
      // 4) canvas: рисуем УЖЕ загруженный <img> (blob: у TG — чистый источник)
      try {
        const c = document.createElement('canvas')
        c.width = img.naturalWidth || 64; c.height = img.naturalHeight || 64
        c.getContext('2d').drawImage(img, 0, 0)
        return c.toDataURL('image/jpeg', 0.85)
      } catch (e) {}
      // 5) кросс-доменный CDN (MAX: i.oneme.ru): перезагружаем копию с
      //    crossOrigin=anonymous — если сервер отдаёт ACAO, canvas чист
      try {
        const d = await new Promise(res => {
          const im = new Image()
          im.crossOrigin = 'anonymous'
          let done = false
          const finish = value => {
            if (done) return
            done = true
            clearTimeout(to)
            im.onload = im.onerror = null
            res(value)
          }
          const to = setTimeout(() => finish(null), 4000)
          im.onload = () => {
            if (done) return
            try {
              const c = document.createElement('canvas')
              c.width = im.naturalWidth || 64; c.height = im.naturalHeight || 64
              c.getContext('2d').drawImage(im, 0, 0)
              finish(c.toDataURL('image/jpeg', 0.85))
            } catch (e) { finish(null) }
          }
          im.onerror = () => finish(null)
          im.src = img.src
        })
        if (d) return d
      } catch (e) {}
      return null
    } catch (e) { return null }
  })()
}

function parseChatTime(text) {
  const t = String(text || '').trim()
  if (!t) return { at: 0, dayOnly: false }
  // [datetime] у MAX — ISO-строка; Date без зоны трактует её как локальное время.
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(t)) {
    const iso = new Date(t)
    return Number.isFinite(iso.getTime()) ? { at: iso.getTime(), dayOnly: false } : { at: 0, dayOnly: false }
  }
  const now = new Date()
  let m
  if ((m = t.match(/^(\d{1,2}):(\d{2})$/))) {
    if (+m[1] > 23 || +m[2] > 59) return { at: 0, dayOnly: false }
    const d = new Date(now); d.setHours(+m[1], +m[2], 0, 0)
    // A message cannot be from later today. A compact clock with a later
    // value therefore belongs to the previous day, not the future.
    if (d.getTime() > now.getTime() + 60000) d.setDate(d.getDate() - 1)
    return { at: d.getTime(), dayOnly: false }
  }
  if (/^(вчера|yesterday)$/i.test(t)) {
    const d = new Date(now); d.setDate(d.getDate() - 1); d.setHours(12, 0, 0, 0)
    return { at: d.getTime(), dayOnly: true }
  }
  const ruDays = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб']
  const enDays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  const tl = t.toLowerCase()
  let di = ruDays.findIndex(d => tl === d)
  if (di < 0) { const ei = enDays.findIndex(d => tl.indexOf(d) === 0); if (ei >= 0) di = ei }
  if (di >= 0 && t.length <= 4) {
    // день недели = не сегодня (сегодня показывается как ЧЧ:ММ) — ближайший прошлый
    const d = new Date(now)
    const diff = ((d.getDay() - di) + 7) % 7 || 7
    d.setDate(d.getDate() - diff); d.setHours(12, 0, 0, 0)
    return { at: d.getTime(), dayOnly: true }
  }
  const monRu = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
  const monEn = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
  const monIdx = w => {
    const wl = w.toLowerCase()
    if (wl.indexOf('мая') === 0) return 4 // «мая» как отдельная форма мая, без сдвига остальных
    const ru = monRu.findIndex(x => wl.indexOf(x) === 0)
    if (ru >= 0) return ru
    return monEn.findIndex(x => wl.indexOf(x) === 0)
  }
  // Resolve yearless dates by calendar day, not by the synthetic noon time.
  // Check components before returning: Date silently normalizes impossible dates.
  const calendarDate = (month, day, year) => {
    const today = new Date(now); today.setHours(12, 0, 0, 0)
    const first = year == null ? now.getFullYear() : year
    // Eight years cover the longest Gregorian leap-day gap at a century.
    const last = year == null ? first - 8 : first
    for (let y = first; y >= last; y--) {
      const d = new Date(0); d.setFullYear(y, month, day); d.setHours(12, 0, 0, 0)
      if (d.getFullYear() !== y || d.getMonth() !== month || d.getDate() !== day) continue
      if (year == null && d > today) continue
      return { at: d.getTime(), dayOnly: true }
    }
    return { at: 0, dayOnly: false }
  }
  if ((m = t.match(/^(\d{1,2})\s+([a-zа-яё]+)\.?$/i)) && monIdx(m[2]) >= 0) {
    return calendarDate(monIdx(m[2]), +m[1])
  }
  if ((m = t.match(/^([a-zа-яё]+)\.?\s+(\d{1,2})$/i)) && monIdx(m[1]) >= 0) {
    return calendarDate(monIdx(m[1]), +m[2])
  }
  if ((m = t.match(/^(\d{1,2})\.(\d{2})(?:\.(\d{2}|\d{4}))?$/))) {
    const yy = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : undefined
    return calendarDate(+m[2] - 1, +m[1], yy)
  }
  // webk в en-локали показывает старые даты как «04/18/2025» (ММ/ДД/ГГГГ)
  if ((m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) {
    return calendarDate(+m[1] - 1, +m[2], +m[3])
  }
  return { at: 0, dayOnly: false }
}

// One short chunk per guest. Only a numeric cursor survives between calls;
// observations/DOM snapshots belong to this response, never become falsely fresh.
// collect() must synchronously copy values or detach rows before the next await.
// mode: 'full' (по умолчанию) — верхнее окно + прогрессивный sweep с возвратом
// позиции; 'top' — только верхнее окно, список остаётся на 0. Top-режим нужен
// TG/MAX с неполным покрытием: новый чат поднимается наверх, но если каждый
// опрос уводит список в середину, наблюдатель и верхнее окно его не видят.
// steps/timeBudget/stepDelay увеличивают покрытие одного прохода для
// partial-сервисов: 20 шагов × 0.8 высоты дочитывают slow-lane строки, чтобы
// весь список обходился за ≤5 мин при каденции SLOW_SWEEP_INTERVAL_MS.
async function __chatHubScanRows(collect, selector, key, allowScroll, mode, steps, timeBudget, stepDelay) {
  const rows = new Map()
  const take = () => { for (const r of collect()) rows.set(r.key, r) }
  take()
  // Исход прохода — отдельно от строк, чтобы хост отличал ПОПЫТКУ от
  // ПОДТВЕРЖДЁННОГО сканирования: didSweep — полное чтение списка реально
  // состоялось, steps — сколько шагов прокрутки сделано, reason — почему
  // остановились. Возвращается навесным полем массива: форма ответа
  // экстракторов (массив строк) не меняется.
  const sweep = { didSweep: false, steps: 0, reason: 'not-started' }
  const done = () => { const list = [...rows.values()]; list.sweep = sweep; return list }
  const focused = () => typeof document.hasFocus === 'function' && document.hasFocus()
  const scans = window.__hubVirtualScans || (window.__hubVirtualScans = {})
  const scan = scans[key] || (scans[key] = { cursor: 0, at: 0, busy: false })
  const topOnly = mode === 'top'
  // Глубина прохода: по умолчанию прежние 16 шагов / 2400 мс / 150 мс на шаг;
  // partial-сервис передаёт увеличенный проход (20 шагов / 3300 мс) в рамках
  // 4.5 с бюджета unread-задачи.
  const stepLimit = Math.max(1, Math.min(64, Math.floor(Number(steps) || 16)))
  const sweepMs = Math.max(1200, Math.min(4200, Number(timeBudget) || 2400))
  const stepWait = Math.max(30, Math.min(1000, Math.floor(Number(stepDelay) || 150)))
  // busy: по этому списку уже идёт другой проход — не двигаем чужую прокрутку.
  // Каждый отказ отдаётся в sweep.reason: хост по нему видит, что прокрутки не было.
  if (!allowScroll) { sweep.reason = 'scroll-disabled'; return done() }
  if (focused()) { sweep.reason = 'focus'; return done() }
  if (scan.busy) { sweep.reason = 'busy'; return done() }
  const c = Array.from(document.querySelectorAll(selector)).find(c => {
    const r = c.getBoundingClientRect(); return r.width > 50 && r.height > 50
  })
  if (!c) { sweep.reason = 'no-list'; return done() }
  scan.busy = true
  const original = c.scrollTop
  let expected = original
  let touched = false
  const safe = () => !focused() && !window.__hubVirtualSweepBlocked && c.isConnected !== false && c.scrollTop === expected
  const move = value => { c.scrollTop = value; expected = c.scrollTop; touched = true; c.dispatchEvent(new Event('scroll', { bubbles: true })) }
  try {
    // Верхнее окно списка читается в КАЖДОМ проходе с прокруткой и ДО проверки
    // 10-секундного троттлинга: новое сообщение поднимает чат на самый верх, а
    // прогрессивный cursor может стоять в десятках тысяч px ниже и дойти до нуля
    // лишь через минуты. Троттлинг экономит только дорогой sweep; верхнее окно —
    // один переход + 150 мс. В full-режиме позиция восстанавливается в finally.
    if (safe() && c.scrollTop !== 0) {
      move(0)
      await new Promise(resolve => setTimeout(resolve, stepWait))
      if (safe()) take()
    }
    // Top-режим остаётся наверху: прогрессивный sweep не выполняется, cursor/at
    // не двигаются, исходная позиция не восстанавливается. Новые сообщения
    // поднимают чат в это окно и читаются каждым опросом.
    if (topOnly) {
      sweep.reason = 'top-only'
    } else if (Date.now() - scan.at < 10000) {
      // Прогрессивный обход — по-прежнему не чаще раза в 10 с на список.
      sweep.reason = 'throttled'
    } else if (!safe()) {
      // Список уже не под нашим контролем (фокус/пользователь/активация вкладки):
      // прокрутку не начинаем и полным обходом это не считаем.
      sweep.reason = 'blocked'
    } else {
      scan.at = Date.now()
      const started = Date.now()
      move(Math.min(scan.cursor, Math.max(0, c.scrollHeight - c.clientHeight)))
      for (let step = 0; step < stepLimit; step++) {
        await new Promise(resolve => setTimeout(resolve, stepWait))
        if (!safe()) { sweep.reason = 'interrupted'; break }
        take()
        sweep.steps++
        const next = Math.min(c.scrollTop + Math.max(1, c.clientHeight * 0.8), Math.max(0, c.scrollHeight - c.clientHeight))
        scan.cursor = next <= c.scrollTop ? 0 : next
        if (next <= c.scrollTop) { sweep.reason = 'bottom'; break }
        if (step === stepLimit - 1) { sweep.reason = 'step-limit'; break }
        if (Date.now() - started >= sweepMs) { sweep.reason = 'budget'; break }
        move(next)
      }
      // Проход состоялся, даже если прокручивать было нечего (весь список уже в
      // окне): это подтверждённое чтение. Прерывание по фокусу/пользователю —
      // покрытие неполное, поэтому didSweep остаётся false.
      sweep.didSweep = sweep.reason !== 'interrupted'
    }
  } finally {
    // Возврат позиции — только в full-режиме и если реально двигали:
    // троттлингованный проход без верхнего окна (список уже на нуле) не должен
    // слать лишний scroll. Top-режим оставляет список на 0 намеренно.
    try { if (!topOnly && touched && safe()) move(original) } finally { scan.busy = false }
  }
  return done()
}

// Optional images cannot consume the unread scheduler's entire 4.5s budget.
async function __chatHubBoundedAvatar(row, budget) {
  if (!row || budget.attempts++ >= 4) return null
  const physical = window.__hubAvatarWork || (window.__hubAvatarWork = { pending: 0 })
  if (physical.pending >= 4) return null
  let lazySameOrigin = false
  try {
    const img = row.querySelector && row.querySelector('img[loading="lazy"][src]')
    lazySameOrigin = !!(img && img.src && new URL(img.src, location.href).origin === location.origin)
  } catch (e) {}
  physical.pending++
  const work = Promise.resolve().then(() => __grabAvatar(row)).finally(() => { physical.pending-- })
  let timer
  try {
    return await Promise.race([work,
      new Promise(resolve => { timer = setTimeout(() => resolve(null), lazySameOrigin ? 700 : 150) })])
  } catch { return null } finally { clearTimeout(timer) }
}

// MAX: строка чата по названию (span.name — НЕ span.text, это текст последнего
// сообщения), число в .indicator = непрочитанные (упоминаний не видно).
// Позиция строки = активность: список MAX отсортирован по свежести.
function formatMaxPreview(text, author) {
  let preview = String(text || '').replace(/\s+/g, ' ').trim()
  const authorRaw = String(author || '').trim().replace(/:$/, '')
  if (authorRaw && preview) {
    const a1 = authorRaw + ':'
    if (preview.indexOf(a1) === 0) preview = preview.slice(a1.length).trim()
    else if (preview.indexOf(authorRaw) === 0) preview = preview.slice(authorRaw.length).trim()
    return authorRaw + ': ' + preview.replace(/^\s+/, '')
  }
  const am = preview.match(/^([^:]{2,40}):\s+/)
  if (am && !/^(https?|ftp|mailto)$/i.test(am[1])) return am[1] + ': ' + preview.slice(am[0].length).trim()
  return preview
}

/* ---------- Mattermost ---------- */

// Mattermost: страница входа (/login) — это не «нет сообщений». Признак —
// поле пароля (или форма логина) БЕЗ рабочего сайдбара. Сами настройки
// аккаунта («Сменить пароль») живут поверх живого списка, поэтому живой
// сайдбар сильнее любого поля пароля: одна пустота признаком разлогина не
// является. Функция сериализуется в гостевой вызов рядом с экстрактором.
function __chatHubMmAuthScreen() {
  try {
    const doc = typeof document !== 'undefined' ? document : null
    if (!doc || typeof doc.querySelector !== 'function') return false
    // Список каналов/личных сообщений рендерится только у авторизованного
    // аккаунта — он сильнее любой оставшейся в DOM формы входа.
    if (doc.querySelector('#SidebarContainer') || doc.querySelector('.SidebarChannelLinkLabel') ||
        doc.querySelector('.sidebar--left') || doc.querySelector('a[href*="/messages/"]')) return false
    if (doc.querySelector('input[type="password"]') || doc.querySelector('input[name="password"]') ||
        doc.querySelector('#loginId') || doc.querySelector('.login-body') || doc.querySelector('.login-page')) return true
    return false
  } catch (e) { return false }
}

// Mattermost: непрочитанные избранных каналов + ВСЕ личные сообщения.
// li.unread = есть непрочитанное; в ЛИЧНЫХ чатах span.badge = число непрочитанных
// сообщений (идёт в count), в каналах = число упоминаний (идёт в mentions).
async function __chatHubMmUnread(favs) {
  // Разлогин: страница входа — не «нет сообщений». Проверяем ДО чтения строк:
  // пустой сайдбар авторизованного аккаунта сюда не попадает.
  if (typeof __chatHubMmAuthScreen === 'function' && __chatHubMmAuthScreen()) {
    return JSON.stringify({ favs: [], auth: true, dmMentions: 0, dmUnread: false })
  }
  const avatarBudget = { attempts: 0 }
  const out = []
  const avatarRows = []
  let dmMentions = 0
  let dmUnread = false
  const root = document.querySelector('#SidebarContainer') || document
  for (const a of root.querySelectorAll('a[href*="/messages/"]')) {
    const li = a.closest('li')
    if (!li) continue
    const b = li.querySelector('.badge')
    const n = b ? parseInt(b.textContent, 10) || 0 : 0
    if (n > 0) dmMentions += n
    if (n > 0 || li.classList.contains('unread')) dmUnread = true
  }
  for (const f of favs) {
    const m = String(f.url).match(/\/(channels|messages)\/([^/?#]+)/) || []
    const kind = m[1]
    const slug = m[2]
    let unread = false
    let count = null
    let mentions = 0
    let found = false
    let avatar = null
    let rowLi = null
    if (slug) {
      const link = root.querySelector('a[href$="/' + kind + '/' + slug + '"]')
      const li = link ? link.closest('li') : null
      if (li) {
        rowLi = li
        found = true
        if (li.classList.contains('unread')) unread = true
        const b = li.querySelector('.badge')
        const n = (b && !/dot/.test(String(b.className))) ? (parseInt(b.textContent, 10) || 0) : 0
        if (kind === 'messages') {
          count = n > 0 ? n : null      // личный чат: бейдж = число новых сообщений
          if (n > 0) unread = true
        } else {
          mentions = n                  // канал: бейдж = число упоминаний
          if (mentions > 0) unread = true
        }
      }
    }
    // MM channels can have no photo at all. Do not spend one of four global
    // avatar slots on such a row; later real profiles must not starve forever.
    if (f.needAvatar && rowLi && rowLi.querySelector('img[src]')) avatarRows.push({ id: f.id, row: rowLi })
    out.push({ id: f.id, unread: unread, count: count, mentions: mentions, found: found, avatar: avatar })
  }
  if (avatarRows.length) {
    const cursor = Number.isSafeInteger(window.__hubMmAvatarCursor) ? window.__hubMmAvatarCursor : 0
    const attempts = Math.min(4, avatarRows.length)
    for (let step = 0; step < attempts; step++) {
      const candidate = avatarRows[(cursor + step) % avatarRows.length]
      const avatar = await __chatHubBoundedAvatar(candidate.row, avatarBudget)
      if (avatar) {
        const result = out.find(r => r.id === candidate.id)
        if (result) result.avatar = avatar
      }
    }
    window.__hubMmAvatarCursor = (cursor + attempts) % avatarRows.length
  }
  return JSON.stringify({ favs: out, dmMentions: dmMentions, dmUnread: dmUnread })
}

/* ---------- Telegram ---------- */

// Telegram (webk): список диалогов виртуализирован и разбит по папкам — в DOM видимых
// строк мало, а закреплённые чаты часто ниже первого экрана. Поэтому: (1) собираем
// все отрендеренные строки; (2) если вкладка сейчас не у пользователя на глазах —
// прокручиваем список до конца и обратно, собирая строки по мере подгрузки
// (полный скан не чаще раза в 20 с — прокрутка заметна); (3) сопоставляем пины
// по числовому peer-id из URL (#-5505486531) и по названию: точное → без
// пунктуации/регистра → вхождение с любой стороны (пины бывают с полным именем
// из шапки, строки — с коротким), при неоднозначности не матчуем.

// Экран входа/QR Telegram: webk при разлогине показывает отдельную страницу
// авторизации и не рендерит список чатов. Живой, но ПУСТОЙ список даёт
// .chatlist-parts или строки a.row-clickable, поэтому одна пустота признаком
// разлогина не является. Функция сериализуется в гостевой вызов рядом с
// остальными помощниками экстрактора.
function __chatHubTgAuthScreen() {
  try {
    const doc = typeof document !== 'undefined' ? document : null
    if (!doc || typeof doc.querySelector !== 'function') return false
    // Список чатов рендерится только у авторизованного аккаунта, поэтому он
    // сильнее любого auth-контейнера: пустой/оставшийся в DOM контейнер входа
    // не должен превращать живую сессию в «требуется вход».
    if (doc.querySelector('.chatlist-parts') || doc.querySelector('a.row-clickable')) return false
    if (doc.querySelector('.auth-pages') || doc.querySelector('#auth-pages')) return true
    return !!(doc.querySelector('canvas') || doc.querySelector('input[type="tel"]'))
  } catch (e) { return false }
}

async function __chatHubTgUnread(favs, allowScroll, options) {
  // Разлогин/QR: страница входа — это не «нет сообщений». Проверяем ДО любой
  // работы со списком и зеркалом; живой пустой список сюда не попадает.
  if (typeof __chatHubTgAuthScreen === 'function' && __chatHubTgAuthScreen()) {
    return JSON.stringify({ favs: [], auth: true, svcTotals: null, observedTotals: null, coverage: { complete: false } })
  }
  // Session-local, read-only webk identity mirror. Alias lookup never calls a
  // manager/RPC, persists an alias, or trusts display names/legacy tgPeerOf.
  const readAliases = () => {
    const aliases = new Map()
    const proxy = globalThis.apiManagerProxy, root = globalThis.rootScope
    const peers = proxy?.mirrors?.peers, account = proxy?.mirrors?.state
    const accountId = String(root?.myId || '')
    if (!/^[1-9]\d*$/.test(accountId) || String(account?.userId) !== accountId ||
        account?.authState?._ !== 'authStateSignedIn' || !peers || !peers[accountId]) return null
    const wanted = new Set(favs.map(f => (String(f.url || '').match(/^https:\/\/web\.telegram\.org\/k\/#@([A-Za-z0-9_]+)$/) || [])[1]?.toLowerCase()).filter(Boolean))
    // Only the username field is inspected to filter the existing identity map;
    // project id/type/photo-presence for requested pins only. No profile dumps.
    for (const key of Object.keys(peers)) {
      const peer = peers[key], username = String(peer?.username || '').toLowerCase()
      if (!wanted.has(username)) continue
      const peerId = String(peer.id || '')
      const valid = peer._ === 'user' && /^[1-9]\d*$/.test(peerId) && peerId === key
      const identity = valid ? { source: 'webk-account-peer', accountId, username, peerId, photoPresent: !!peer.photo } : null
      aliases.set(username, aliases.has(username) ? null : identity)
    }
    return { aliases, peers, account, accountId }
  }
  const aliasSnapshot = readAliases()
  const existingPhotos = window.__hubTgPhotos
  if (existingPhotos && (!aliasSnapshot || existingPhotos.peers !== aliasSnapshot.peers || existingPhotos.account !== aliasSnapshot.account)) {
    existingPhotos.entries.clear()
    existingPhotos.peers = aliasSnapshot?.peers || null
    existingPhotos.account = aliasSnapshot?.account || null
  }
  // Proven webk contract: loadAvatar(Number(peerId), userProfilePhoto, 'photo_small').
  // Downloads only the small photo, never opens a dialog or reads messages.
  // Do not await optional work: completed bytes are consumed on a later poll.
  let photoStarts = 0
  const photoProofs = new Map()
  const metadataAvatar = identity => {
    if (!identity || !aliasSnapshot) return null
    const proxy = globalThis.apiManagerProxy
    const peer = aliasSnapshot.peers[identity.peerId], photo = peer?.photo
    const numberId = Number(identity.peerId)
    if (!Number.isSafeInteger(numberId) || numberId <= 0 || photo?._ !== 'userProfilePhoto' ||
        peer.pFlags?.min || typeof proxy?.loadAvatar !== 'function') return null
    const photoKey = `${photo.photo_id}:${photo.dc_id}`
    if (!/^\d+:\d+$/.test(photoKey)) return null
    const pool = window.__hubTgPhotos || (window.__hubTgPhotos = { pending: new Set(), entries: new Map() })
    // Pending slots survive resets: timeouts/account changes cannot multiply RPCs.
    if (pool.peers !== aliasSnapshot.peers || pool.account !== aliasSnapshot.account) {
      pool.entries.clear(); pool.peers = aliasSnapshot.peers; pool.account = aliasSnapshot.account
    }
    const key = `${identity.accountId}:${identity.username}:${identity.peerId}:${photoKey}`
    const current = () => {
      const now = readAliases(), own = now?.aliases.get(identity.username)
      const live = now?.peers[identity.peerId]
      return now && now.peers === aliasSnapshot.peers && now.account === aliasSnapshot.account &&
        now.accountId === identity.accountId && own?.peerId === identity.peerId &&
        live?.photo?._ === 'userProfilePhoto' && `${live.photo.photo_id}:${live.photo.dc_id}` === photoKey
    }
    if (!current()) return null
    const cached = pool.entries.get(key)
    if (cached && (cached.pending || Date.now() - cached.at < 60000)) {
      if (cached.data) photoProofs.set(identity.username, current)
      return cached.data || null
    }
    if (photoStarts >= 2 || pool.pending.size >= 2) return null
    photoStarts++
    if (pool.entries.size >= 32) {
      const victim = [...pool.entries].find(([, value]) => !value.pending)
      if (!victim) return null
      pool.entries.delete(victim[0])
    }
    const entry = { at: Date.now(), data: null, pending: true }
    pool.entries.set(key, entry)
    const token = {}; pool.pending.add(token)
    ;(async () => {
      let timer, controller
      try {
        const url = await proxy.loadAvatar(numberId, photo, 'photo_small')
        if (!current() || typeof url !== 'string' || !url.startsWith('blob:https://web.telegram.org/')) return
        controller = new AbortController()
        timer = setTimeout(() => controller.abort(), 1500)
        const response = await fetch(url, { signal: controller.signal })
        if (!response.ok) return
        const blob = await response.blob()
        if (!/^image\/(jpeg|png|webp)$/.test(blob.type) || blob.size <= 0 || blob.size > 65536) return
        const bytes = new Uint8Array(await blob.arrayBuffer())
        if (bytes.length !== blob.size || !current() || pool.entries.get(key) !== entry) return
        let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte)
        entry.data = `data:${blob.type};base64,${btoa(binary)}`
      } catch (_) { /* Unknown, not a no-photo claim; retry cooldown remains. */ }
      finally { clearTimeout(timer); entry.pending = false; entry.at = Date.now(); pool.pending.delete(token) }
    })()
    return null
  }
  // Loaded worker src/lib/storages/dialogs.ts: getDialogOnly is a direct
  // this.dialogs[peerId] read. Only user peers are verified here (no forum math).
  // Never retain unread snapshots across polls: an old positive cannot hide a read.
  const dialogPool = window.__hubTgDialogs || (window.__hubTgDialogs = { pending: new Set(), generation: 0 })
  const dialogGeneration = favs.some(f => f.needDialogMetadata === true || f.needMessageMetadata === true) ? ++dialogPool.generation : dialogPool.generation
  const dialogManager = globalThis.rootScope?.managers?.dialogsStorage
  const dialogResults = new Map()
  const messageTimes = new Map(), messageProofs = new Map()
  const messageRequested = new Set()
  const messageProxy = globalThis.apiManagerProxy, messageMirror = messageProxy?.mirrors?.messages
  const numericIdentity = (url, snapshot) => {
    const peerId = (String(url || '').match(/^https:\/\/web\.telegram\.org\/k\/#(-?[1-9]\d*)$/) || [])[1]
    const n = Number(peerId), peer = snapshot?.peers[peerId]
    if (!peer || !Number.isSafeInteger(n) || !n || peer.id !== Math.abs(n) ||
        !(n > 0 ? peer._ === 'user' : ['chat', 'channel'].includes(peer._))) return null
    return { source: 'webk-account-peer', accountId: snapshot.accountId, username: '', peerId, kind: peer._ }
  }
  const ownsDialog = (identity, d) => {
    const peer = d?.peer, n = Number(identity.peerId)
    return d?._ === 'dialog' && (n > 0 ? peer?._ === 'peerUser' && peer.user_id === n :
      identity.kind === 'chat' ? peer?._ === 'peerChat' && peer.chat_id === -n :
      identity.kind === 'channel' && peer?._ === 'peerChannel' && peer.channel_id === -n)
  }
  // Loaded proxy: history key + global-ID routing read ONLY its local mirror.
  // Do not use getMessageByPeer (logs fallback), history, fetch or message RPCs.
  const cachedTime = (identity, d) => {
    if (!messageMirror || messageProxy?.mirrors?.messages !== messageMirror ||
        typeof messageProxy.getHistoryMessagesStorage !== 'function' ||
        typeof messageProxy.getMessageFromStorage !== 'function') return null
    const mid = d.top_message
    if (!Number.isSafeInteger(mid) || mid <= 0) return null
    const key = messageProxy.getHistoryMessagesStorage(Number(identity.peerId))
    const m = messageProxy.getMessageFromStorage(key, mid)
    if (!m || !['message', 'messageService'].includes(m._) || m.mid !== mid ||
        String(m.peerId) !== identity.peerId || !Number.isSafeInteger(m.date) ||
        m.date <= 0 || !Number.isSafeInteger(m.date * 1000)) return null
    const at = m.date * 1000
    if (!Number.isFinite(new Date(at).getTime())) return null
    messageProofs.set(identity.peerId, () => {
      try { return messageProxy === globalThis.apiManagerProxy &&
        messageProxy.mirrors.messages === messageMirror &&
        messageProxy.getMessageFromStorage(key, mid) === m && m.mid === mid &&
        String(m.peerId) === identity.peerId && m.date * 1000 === at }
      catch (_) { return false }
    })
    return { at, dayOnly: false, source: 'webk-top-message-cache',
      accountId: identity.accountId, peerId: identity.peerId, messageId: String(mid) }
  }
  // UI-only projection of one proven current top message; never log/return the
  // cache object, entities, media payloads or unrelated profile fields.
  const cachedPreview = (identity, time) => {
    if (!time || !dialogCurrent(identity) || !messageProofs.get(identity.peerId)?.()) return null
    const key = messageProxy.getHistoryMessagesStorage(Number(identity.peerId))
    const m = messageProxy.getMessageFromStorage(key, Number(time.messageId))
    if (!m || !['message', 'messageService'].includes(m._) || String(m.mid) !== time.messageId ||
        String(m.peerId) !== identity.peerId || !m.pFlags || typeof m.pFlags !== 'object' ||
        ![undefined, true, false].includes(m.pFlags.out)) return null
    const compact = (value, limit) => typeof value === 'string' ? value.slice(0, 4096).replace(/\s+/g, ' ').trim().slice(0, limit) : ''
    const out = m.pFlags?.out === true
    const senderId = Number.isSafeInteger(m.fromId) && m.fromId !== 0 ? String(m.fromId) : ''
    const sender = senderId && aliasSnapshot.peers[senderId]
    let author = out || (identity.peerId === identity.accountId && senderId === identity.accountId) ? 'Вы' : ''
    if (!author && sender && sender.id === Math.abs(Number(senderId))) {
      if (sender._ === 'user' && Number(senderId) > 0) author = compact([compact(sender.first_name, 128), compact(sender.last_name, 128)].filter(Boolean).join(' '), 128) || compact(sender.username, 128)
      else if (Number(senderId) < 0 && ['chat', 'channel'].includes(sender._)) author = compact(sender.title, 128)
    }
    const kind = m._ === 'messageService' ? 'service' : 'message'
    const text = kind === 'service' ? '[Служебное сообщение]' : compact(m.message, 240)
    const mediaType = kind === 'message' ? m.media?._ : ''
    const media = { messageMediaPhoto: '[Фото]', messageMediaDocument: '[Документ]', messageMediaPoll: '[Опрос]', messageMediaGeo: '[Геопозиция]', messageMediaGeoLive: '[Геопозиция]', messageMediaContact: '[Контакт]', messageMediaWebPage: '[Ссылка]' }
    const body = text || media[mediaType] || (mediaType && mediaType !== 'messageMediaEmpty' ? '[Медиа]' : '[Пустое сообщение]')
    if (!dialogCurrent(identity) || !messageProofs.get(identity.peerId)?.()) return null
    return { source: 'webk-top-message-cache', accountId: identity.accountId, peerId: identity.peerId,
      messageId: time.messageId, out, senderId, author, kind: kind === 'service' ? kind : mediaType && mediaType !== 'messageMediaEmpty' ? 'media' : text ? 'text' : 'empty',
      text: body, preview: author ? author + ': ' + body : body }
  }
  const dialogCurrent = identity => {
    const now = readAliases()
    return dialogPool.generation === dialogGeneration && now && aliasSnapshot &&
      now.account === aliasSnapshot.account && now.peers === aliasSnapshot.peers &&
      now.accountId === identity.accountId && (identity.username
        ? now.aliases.get(identity.username)?.peerId === identity.peerId
        : numericIdentity('https://web.telegram.org/k/#' + identity.peerId, now)?.kind === identity.kind) &&
      globalThis.rootScope?.managers?.dialogsStorage === dialogManager
  }
  if (aliasSnapshot && typeof dialogManager?.getDialogOnly === 'function') {
    const requested = new Map()
    for (const f of favs) {
      if (f.needDialogMetadata !== true && f.needMessageMetadata !== true) continue // service view explicitly grants access
      const name = (String(f.url || '').match(/^https:\/\/web\.telegram\.org\/k\/#@([A-Za-z0-9_]+)$/) || [])[1]?.toLowerCase()
      const numeric = numericIdentity(f.url, aliasSnapshot)
      const identity = aliasSnapshot.aliases.get(name) ||
        (f.needMessageMetadata === true || numeric?.kind === 'user' ? numeric : null)
      if (identity && requested.size < 64) {
        requested.set(identity.peerId, identity)
        if (f.needMessageMetadata === true) messageRequested.add(identity.peerId)
      }
    }
    const queue = [...requested.values()], deadline = Date.now() + 800
    const worker = async () => {
      while (queue.length && Date.now() < deadline && dialogPool.pending.size < 2) {
        const identity = queue.shift(), peerId = Number(identity.peerId)
        if (!Number.isSafeInteger(peerId) || !peerId || !dialogCurrent(identity)) continue
        const token = {}; dialogPool.pending.add(token)
        try {
          const d = await dialogManager.getDialogOnly(peerId)
          if (messageRequested.has(identity.peerId) && dialogCurrent(identity) &&
              Date.now() < deadline && ownsDialog(identity, d)) {
            try {
              const time = cachedTime(identity, d)
              if (time) {
                const latest = await dialogManager.getDialogOnly(peerId)
                if (dialogCurrent(identity) && Date.now() < deadline && ownsDialog(identity, latest) &&
                    String(latest.top_message) === time.messageId && messageProofs.get(identity.peerId)?.()) {
                  messageTimes.set(identity.peerId, time)
                }
              }
            } catch (_) { /* Optional timestamp failure cannot suppress unread. */ }
          }
          if (!dialogCurrent(identity) || Date.now() >= deadline || d?._ !== 'dialog' ||
              d.peer?._ !== 'peerUser' || String(d.peer.user_id) !== identity.peerId ||
              !Number.isSafeInteger(d.unread_count) || d.unread_count < 0 ||
              !Number.isSafeInteger(d.unread_mentions_count) || d.unread_mentions_count < 0 ||
              !d.pFlags || typeof d.pFlags !== 'object' ||
              ![undefined, true, false].includes(d.pFlags.unread_mark)) continue
          // unread_mark is an optional true flag: loaded update handler deletes
          // it on read. A missing flags container/counter is NOT a verified zero.
          dialogResults.set(identity.peerId, { count: d.unread_count, mentions: d.unread_mentions_count,
            manualUnread: d.pFlags.unread_mark === true,
            unreadSource: { source: 'webk-dialogsStorage', accountId: identity.accountId,
              peerId: identity.peerId, generation: dialogGeneration, observedAt: Date.now() } })
        } catch (_) { /* Missing/error stays unknown; no reloadConversation fallback. */ }
        finally { dialogPool.pending.delete(token) }
      }
    }
    if (queue.length && dialogPool.pending.size < 2) {
      let timer
      try { await Promise.race([Promise.all([worker(), worker()]), new Promise(resolve => { timer = setTimeout(resolve, 800) })]) }
      finally { clearTimeout(timer); queue.length = 0 }
    }
  }
  const badgeObservation = s => {
    const text = String(s || '').trim()
    if (!text) return { known: true, count: 0, numeric: false, unreadMarker: false, mentionMarker: false }
    if (text === '@') return { known: true, count: 0, numeric: false, unreadMarker: true, mentionMarker: true }
    if (/^[•●]$/.test(text)) return { known: true, count: 0, numeric: false, unreadMarker: true, mentionMarker: false }
    const raw = text.replace(/^@/, '')
    if (!/^\d+$/.test(raw)) return { known: false, count: 0, numeric: false, unreadMarker: false, mentionMarker: false }
    const count = Number(raw)
    if (!Number.isSafeInteger(count) || count < 0) return { known: false, count: 0, numeric: false, unreadMarker: false, mentionMarker: false }
    return { known: true, count, numeric: true, unreadMarker: false, mentionMarker: false }
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const collect = () => {
    const list = []
    const peers = new Map()
    // только реальные строки диалогов (a[href^="#"]); служебные строки —
    // archive-dialog, предложения подарков — пропускаем. Время — .message-time
    // (обёртка .dialog-time-pill есть лишь у закреплённых, у остальных нет).
    document.querySelectorAll('a.row-clickable[href^="#"]').forEach((r, idx) => {
      const rect = typeof r.getBoundingClientRect === 'function' ? r.getBoundingClientRect() : null
      if (rect && (rect.width <= 0 || rect.height <= 0)) return
      try {
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(r) : null
        if (style?.display === 'none' || style?.visibility === 'hidden') return
      } catch {}
      const t = r.querySelector('.peer-title')
      if (!t) return
      const pid = r.getAttribute('data-peer-id') || t.getAttribute('data-peer-id') || ''
      const title = t.textContent.trim()
      if (!pid || !title) return
      const tp = r.querySelector('.message-time')
      const bd = r.querySelector('.dialog-subtitle-badge-unread')
      const badge = badgeObservation(bd ? bd.textContent : '')
      let mentions = 0
      if (bd) {
        const rgb = (getComputedStyle(bd).backgroundColor.match(/\d+/g) || []).map(Number)
        if (String(bd.className).indexOf('danger') >= 0 || (rgb.length > 2 && rgb[0] > 170 && rgb[1] < 110)) {
          if (badge.known && (badge.count > 0 || badge.mentionMarker)) mentions = badge.count || 1
        }
      }
      const pinnedRow = favs.some(f => {
        const hash = String(f.url || '').split('#')[1] || ''
        const alias = aliasSnapshot?.aliases.get(hash.replace(/^@/, '').toLowerCase())
        return hash === pid || alias?.peerId === pid || '#' + hash === r.getAttribute('href')
      })
      // Cache-enabled polls never read sidebar subtitles: those may be drafts.
      const st = pinnedRow && !messageMirror && !favs.some(f => f.needDialogMetadata || f.needMessageMetadata || f.needMessagePreview) ? r.querySelector('.dialog-subtitle') : null
      let preview = st ? String(st.textContent || '').replace(/\s+/g, ' ').trim() : ''
      preview = preview.replace(/^(\d{1,2}:\d{2}|\d{2}\.\d{2}(\.\d{2})?)\s+/, '').slice(0, 90)
      if (/^you:\s*/i.test(preview)) preview = 'Вы: ' + preview.replace(/^you:\s*/i, '')
      // Missing sender metadata remains unknown; a chat title is not evidence.
      if (/^you:\s*/i.test(preview)) preview = 'Вы: ' + preview.replace(/^you:\s*/i, '')
      const observation = {
        pid: pid,
        u: r.getAttribute('href') || '',
        title: title,
        time: tp ? tp.textContent.trim() : '',
        unreadTxt: bd ? bd.textContent.trim() : '',
        badgeKnown: badge.known,
        badgeCount: badge.count,
        badgeNumeric: badge.numeric,
        badgeMarker: badge.unreadMarker,
        mentions: mentions,
        unreadTitle: /unreadPeerTitle/.test(String(t.className)),
        preview: preview,
        idx: idx,
        el: pinnedRow ? (() => {
          const shell = r.cloneNode(false), avatar = r.querySelector('.dialog-avatar')
          if (avatar) shell.appendChild(avatar.cloneNode(true))
          if (t?.cloneNode && shell.appendChild) shell.appendChild(t.cloneNode(true))
          return shell
        })() : null
      }
      const prior = peers.get(pid)
      if (prior) {
        if (prior.unreadTxt !== observation.unreadTxt || prior.mentions !== observation.mentions || prior.unreadTitle !== observation.unreadTitle) prior.ambiguous = true
        return
      }
      peers.set(pid, observation)
      list.push(observation)
    })
    return list.filter(row => !row.ambiguous)
  }
  const avatarBudget = { attempts: 0 }
  const supH = (() => { const s = document.querySelector('.search-super'); return s ? s.getBoundingClientRect().height : 0 })()
  // A lower-bound badge must come from one visible snapshot, not merged
  // virtual windows whose rows may have been recycled during the sweep.
  const observedRows = collect()
  const rows = await __chatHubScanRows(() => collect().map(r => ({ ...r, key: r.pid })), '.chatlist-parts', 'tg',
    allowScroll && !favs.some(f => f.needDialogMetadata === true && /^https:\/\/web\.telegram\.org\/k\/#(?:@[A-Za-z0-9_]+|[1-9]\d*)$/.test(f.url || '')) && supH < 50 && favs.some(f => f.needAvatar || f.needUnread),
    (options && options.scanMode) || 'full',
    Number(options && options.sweepSteps) || 0,
    Number(options && options.sweepBudgetMs) || 0,
    Number(options && options.sweepStepMs) || 0)
  const norm = s => String(s || '').toLowerCase().replace(/[^a-zа-яё0-9]/g, '')
  const out = []
  for (const f of favs) {
    // Canonical numeric IDs and username links never fall back to titles.
    const urlPid = (String(f.url || '').match(/#(-?\d+)$/) || [])[1] || ''
    const username = (String(f.url || '').match(/#(@[A-Za-z0-9_]+)$/) || [])[1] || ''
    // A canonical address outranks stale cache and all title heuristics.
    // Username aliases require direct evidence; a legacy numeric cache alone
    // does not prove that the username still belongs to that peer.
    const aliasName = username.slice(1).toLowerCase()
    const canonicalUsername = /^https:\/\/web\.telegram\.org\/k\/#@[A-Za-z0-9_]+$/.test(f.url || '')
    let identity = canonicalUsername && aliasSnapshot?.aliases.get(aliasName) || null
    const links = username ? rows.filter(x => x.u.toLowerCase() === '#' + username.toLowerCase()) : []
    // Username-пин: строка с другим `#@name` — прямое противоречие, а не
    // «просто нет точного href». Такую строку нельзя принимать и по title:
    // это чужой peer с совпадающим названием.
    const usernameHref = username ? '#' + username.toLowerCase() : ''
    const titleRows = username
      ? rows.filter(x => !(/^#@/i.test(String(x.u || '')) && String(x.u).toLowerCase() !== usernameHref))
      : rows
    const identityScoped = !!username && (!!globalThis.apiManagerProxy || !!f.identityKey)
    const conflict = !!username && (identityScoped && !identity || identity && links.some(x => x.pid !== identity.peerId))
    if (conflict) identity = null
    const pid = urlPid || identity?.peerId || (!username ? String(f.pid || '') : '')
    const matches = conflict ? [] : username && !identity ? links : rows.filter(x => pid && x.pid === pid)
    const uniquePeers = new Set(matches.map(x => x.pid))
    let row = uniquePeers.size === 1 ? matches[0] : null
    let rowExact = !!row // pid = точная идентичность: аватар/совпадение надёжны
    let fuzzyUnique = false // единственный кандидат по словам названия — тоже безопасен для аватара
    // Самоочистка отравленного pid-кэша: строка по pid найдена, но заголовок
    // не пересекается с заголовком пина (ни одного слова >= 4 символов) и pid
    // не из URL пина — кэш устарел/ошибочен, строку не засчитываем
    let pidStale = false
    if (row) {
      const upid = (String(f.url || '').match(/#(-?\d+)/) || [])[1]
      const urlExact = upid && String(upid) === String(row.pid)
      if (f.pid && !urlExact && !username) {
        const ns = s => String(s || '').toLowerCase().replace(/[^a-zа-яё0-9]/g, '')
        const stopW = new Set(['ext', 'int', 'астра', 'astrа', 'astra', 'chat', 'чат', 'группа', 'team', 'test', 'rb', 'vm'])
        const ws = String(f.title || '').split(/[\s|,/()]+/).map(w => ns(w)).filter(w => w.length >= 4 && !stopW.has(w))
        const rn = ns(row.title)
        const ok = !!rn && ws.some(w => rn.indexOf(w) >= 0)
        if (!ok) { pidStale = true; row = null; rowExact = false }
      }
    }
    // Username pin without a verified identity: webk rows carry a numeric
    // href/data-peer-id, so the '#@name' link match finds nothing. The unique
    // exact-title fallback stays safe (duplicates/ambiguity never match) and
    // is evidence-only: it caches no pid and no avatar for a fuzzy row.
    if (!row && !urlPid && !pid && f.title) {
      const ft = String(f.title).trim()
      let cands = titleRows.filter(x => x.title.trim() === ft)
      const exactOnly = cands.length > 0
      if (!cands.length) {
        const nt = norm(ft)
        // прямое вхождение (пин ⊂ строка) — обрезанные заголовки пинов;
        // обратное (строка ⊂ пин) — только для строк из >= 2 слов: одиночное
        // имя («Евгений», «Дмитрий») матчило ЛЮБОЙ пин с этим именем внутри
        if (nt) cands = titleRows.filter(x => { const n = norm(x.title); return n && (n.indexOf(nt) >= 0 || (n.length >= 4 && x.title.trim().indexOf(' ') >= 0 && nt.indexOf(n) >= 0)) })
      }
      if (!cands.length) {
        // пословный fallback: заголовок пина может нести префикс/суффикс
        // («Астра …», «EXT | …»), которого нет в строке TG
        const stop = new Set(['ext', 'int', 'астра', 'astrа', 'astra', 'chat', 'чат', 'группа', 'team', 'test', 'rb', 'vm', 'все'])
        const words = ft.split(/[\s|,/()]+/).map(w => norm(w)).filter(w => w.length >= 3 && !stop.has(w))
        if (words.length) cands = titleRows.filter(x => { const n = norm(x.title); return n && words.every(w => n.indexOf(w) >= 0) })
      }
      if (cands.length === 1) { row = cands[0]; rowExact = exactOnly; fuzzyUnique = !exactOnly }
    }
    let unread = false
    let count = 0
    let mentions = 0
    let rank = 9999
    let time = null
    let found = false
    let avatar = null
    if (row) {
      if (row.badgeKnown) {
        found = true
        rank = row.idx
        if (row.time) time = row.time
        count = row.badgeCount
        mentions = row.mentions
        unread = count > 0 || mentions > 0 || (!row.badgeNumeric && (row.unreadTitle || row.badgeMarker))
      }
      // аватар только при точном совпадении строки: нечёткий матч давал
      // чужое фото (два чата одного человека получали одну аватарку)
      const identityChanged = typeof f.identityKey === 'string' && identity && f.identityKey !== `${identity.accountId}:${identity.username}:${identity.peerId}`
      if ((f.needAvatar || identityChanged) && (rowExact || fuzzyUnique)) avatar = await __chatHubBoundedAvatar(row.el, avatarBudget)
    }
    if (!avatar && f.needAvatar && f.needMetadataAvatar === true && identity) avatar = metadataAvatar(identity)
    // Numeric user IDs use the same verified dialog projection, not DOM presence.
    // Keep this proof separate from username/avatar identity and signed-peer time.
    const numericUser = numericIdentity(f.url, aliasSnapshot)
    const dialogScoped = f.needDialogMetadata === true && (canonicalUsername || /^https:\/\/web\.telegram\.org\/k\/#[1-9]\d*$/.test(f.url || ''))
    const dialogIdentity = identity || (dialogScoped && numericUser?.kind === 'user' ? numericUser : null)
    const dialog = dialogIdentity && dialogCurrent(dialogIdentity) && dialogResults.get(dialogIdentity.peerId)
    if (dialogScoped && !dialog) { found = false; count = 0; mentions = 0; unread = false }
    if (dialog) {
      found = true; count = dialog.count; mentions = dialog.mentions
      unread = count > 0 || mentions > 0 || dialog.manualUnread
    }
    out.push({ id: f.id, dialogScoped, dialogIdentity, identityScoped, identity, unreadSource: dialog?.unreadSource || null, manualUnread: dialog ? dialog.manualUnread : null, unread: unread, count: count, mentions: mentions, rank: rank, time: time, found: found, exact: rowExact, pid: row ? row.pid : null, rowTitle: row ? row.title : '', pidStale: pidStale, avatar: avatar, preview: row ? ((row.preview || '')) : '' })
  }
  // Recheck after every asynchronous collection/avatar phase. Mirror replacement
  // is the webk account-reset boundary; usernames can also change in-place.
  const finalAliases = readAliases()
  const sameAccount = !aliasSnapshot || finalAliases && finalAliases.peers === aliasSnapshot.peers &&
    finalAliases.account === aliasSnapshot.account && finalAliases.accountId === aliasSnapshot.accountId
  const previewDeadline = Date.now() + 800
  for (let i = 0; i < out.length; i++) {
    const r = out[i], current = r.identity && finalAliases?.aliases.get(r.identity.username)
    const photoProof = photoProofs.get(r.identity?.username)
    if (photoProof && !photoProof()) r.avatar = null
    const timeIdentity = r.identity || (!r.identityScoped && numericIdentity(favs[i].url, aliasSnapshot))
    r.messageIdentity = favs[i].needMessageMetadata === true && timeIdentity && dialogCurrent(timeIdentity) ? timeIdentity : null
    r.messageTime = favs[i].needMessageMetadata === true && timeIdentity && dialogCurrent(timeIdentity) && messageProofs.get(timeIdentity.peerId)?.()
      ? messageTimes.get(timeIdentity.peerId) || null : null
    r.previewScoped = favs[i].needMessagePreview === true
    if (r.previewScoped) r.preview = ''
    if (r.previewScoped && r.messageTime && sameAccount && dialogPool.pending.size < 2 && Date.now() < previewDeadline) {
      const token = {}; dialogPool.pending.add(token)
      let timer
      // Recheck top_message AFTER row/avatar awaits and BEFORE touching a body.
      // A timeout retains its physical slot until the local manager call settles.
      try {
        const pending = Promise.resolve().then(() => dialogManager.getDialogOnly(Number(timeIdentity.peerId)))
          .finally(() => dialogPool.pending.delete(token))
        const latest = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, previewDeadline - Date.now())) })])
        if (Date.now() < previewDeadline && dialogCurrent(timeIdentity) && ownsDialog(timeIdentity, latest) &&
            String(latest.top_message) === r.messageTime.messageId) {
          r.previewReady = true
        }
      } catch (_) { /* Unknown preview; never expose cache errors or contents. */ }
      finally { clearTimeout(timer) }
    }
    if (r.dialogIdentity && !dialogCurrent(r.dialogIdentity)) {
      r.dialogIdentity = null
      r.found = false; r.unreadSource = null; r.manualUnread = null
      r.unread = false; r.count = 0; r.mentions = 0
    }
    if (!sameAccount || r.identity && (!current || current.peerId !== r.identity.peerId)) {
      out[i] = { id: r.id, previewScoped: r.previewScoped, dialogScoped: r.dialogScoped, unreadSource: null, manualUnread: null, identityScoped: r.identityScoped, identity: null, found: false, exact: false, pid: null, avatar: null,
        unread: false, count: 0, mentions: 0, rank: 9999, time: null, preview: '' }
    }
  }
  // Later pin confirmations can await: invalidate earlier projections if the
  // account, alias, message cache or generation changed meanwhile.
  for (let i = 0; i < out.length; i++) {
    const r = out[i], identity = r.messageIdentity
    const now = readAliases()
    const accountCurrent = !aliasSnapshot || now && now.peers === aliasSnapshot.peers &&
      now.account === aliasSnapshot.account && now.accountId === aliasSnapshot.accountId
    if (!accountCurrent || r.identity && now?.aliases.get(r.identity.username)?.peerId !== r.identity.peerId) {
      out[i] = { id: r.id, previewScoped: r.previewScoped, identityScoped: r.identityScoped,
        dialogScoped: r.dialogScoped, identity: null, dialogIdentity: null, messageIdentity: null,
        messageTime: null, messagePreview: null, found: false, exact: false, pid: null, preview: '', avatar: null,
        unreadSource: null, unread: false, count: 0, mentions: 0 }
      continue
    }
    if (r.messageTime && (!identity || !dialogCurrent(identity) || !messageProofs.get(identity.peerId)?.())) {
      r.messageTime = null; r.messageIdentity = null
    }
    if (r.dialogIdentity && !dialogCurrent(r.dialogIdentity)) {
      r.dialogIdentity = null; r.found = false; r.unreadSource = null
      r.manualUnread = null; r.unread = false; r.count = 0; r.mentions = 0
    }
    if (r.previewScoped) {
      r.messagePreview = null; r.preview = ''; r.messageId = null
      if (r.previewReady && identity && dialogCurrent(identity) && messageProofs.get(identity.peerId)?.()) {
        try {
          r.messagePreview = cachedPreview(identity, r.messageTime)
          if (r.messagePreview) { r.preview = r.messagePreview.preview; r.messageId = r.messagePreview.messageId }
        } catch (_) { /* Missing contract is unknown; no diagnostic contents. */ }
      }
      delete r.previewReady
    }
  }
  // п.20: суммы по ВСЕМ строкам списка (не только избранному) — на вкладку TG:
  // всего непрочитанных (все бейджи, включая серые заглушенных) и упоминания
  // (красный бейдж webk — упоминание/личное, как в строках избранного)
  let svcTotal = 0
  let svcMentions = 0
  for (const r of observedRows) {
    if (!r.badgeKnown) continue
    svcTotal += r.badgeCount
    svcMentions += r.mentions || 0
  }
  // sweep — исход прохода (didSweep/steps/reason): хост двигает срок полного
  // обхода только по подтверждённому сканированию, а не по запросу.
  return JSON.stringify({ favs: out, svcTotals: null, observedTotals: { total: svcTotal, mentions: svcMentions }, auth: false, coverage: { complete: false }, sweep: rows.sweep })
}

/* ---------- MAX ---------- */

// MAX: состояние сессии по DOM. «Вход есть» — живой профиль (кнопка с
// aria-label в шапке) или строки списка; «нужен вход» — пустой список вместе с
// телефоном/QR/текстом входа; всё прочее, включая недогруженный документ, —
// «неизвестно» (не разлогин). Решение о разлогине принимает хост с антидребезгом.
function __chatHubMaxSession() {
  const count = selector => { try { return document.querySelectorAll(selector).length } catch (e) { return 0 } }
  const out = {
    readyState: String((document && document.readyState) || ''),
    profile: count('button.main[aria-label]'),
    rows: count('aside div.item'),
    cells: count('button.cell'),
    tel: count('input[type=tel]'),
    qr: count('canvas,img[alt*="QR" i]'),
    authWords: false
  }
  // Текст страницы читаем только там, где сессии заведомо не видно.
  if (out.profile === 0 && out.rows === 0) {
    try {
      out.authWords = /войти|вход|отсканируйте|qr-код|номер телефона|код из (sms|сообщения)/i
        .test(String((document.body && document.body.innerText) || ''))
    } catch (e) {}
  }
  out.state = 'unknown'
  if (out.readyState === 'complete') {
    if (out.profile > 0 || out.rows > 0) out.state = 'ok'
    else if (out.cells === 0 && (out.tel > 0 || out.qr > 0 || out.authWords)) out.state = 'auth'
  }
  return out
}

async function __chatHubMaxUnread(favs, allowScroll, options) {
  const avatarBudget = { attempts: 0 }
  // MAX currently exposes only a virtual data-index, not immutable chat ID.
  // Keep no-href coverage until a verified adapter exists, but do not collapse
  // duplicate titles before checking ambiguity (see docs/max-telemost-identities.md).
  const visible = row => {
    const rect = typeof row.getBoundingClientRect === 'function' ? row.getBoundingClientRect() : null
    if (rect && (rect.width <= 0 || rect.height <= 0)) return false
    try {
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(row) : null
      return style?.display !== 'none' && style?.visibility !== 'hidden'
    } catch { return true }
  }
  const rowTokens = new WeakMap()
  let nextRowToken = 0
  // MAX: время строки лежит в .meta, .meta .text, datetime или title. Срезаем
  // невидимые символы и ведущие маркеры доставки (✓, ✔): иначе parseChatTime
  // не видит «17:30» и чат с новым сообщением не поднимается наверх.
  const cleanTime = value => String(value == null ? '' : value)
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/^[\s✓✔✅☑·•]+/, '')
    .trim()
  const attrOf = (el, key) => {
    try { return cleanTime(el && el.getAttribute && el.getAttribute(key)) } catch (e) { return '' }
  }
  const maxRowTime = row => {
    const list = []
    const meta = row.querySelector('.meta')
    if (meta) {
      if (meta.querySelectorAll) for (const part of Array.from(meta.querySelectorAll('.text'))) list.push(cleanTime(part && part.textContent))
      list.push(cleanTime(meta.textContent))
    }
    // Живой замер: время строки может лежать в span.time (svelte-класс) вне
    // обёртки .meta — читаем элемент напрямую, иначе время не разберётся.
    const clockEl = row.querySelector('span.time')
    if (clockEl) list.push(cleanTime(clockEl.textContent))
    const dated = row.querySelector('[datetime]')
    if (dated) { list.push(attrOf(dated, 'datetime')); list.push(attrOf(dated, 'title')) }
    const titled = row.querySelector('[title*=":"]')
    if (titled) list.push(attrOf(titled, 'title'))
    const usable = list.filter(Boolean)
    if (typeof parseChatTime !== 'function') return usable[0] || ''
    // Сначала пробуем строку целиком; если мешает подпись («Доставлено в
    // 17:30») — берём единственный токен ЧЧ:ММ. Дата без времени не годится.
    const pick = text => {
      if (parseChatTime(text).at > 0) return text
      const clock = text.match(/(?:^|[\s·•|])(\d{1,2}:\d{2})(?=$|[\s·•|])/)
      if (clock && parseChatTime(clock[1]).at > 0) return clock[1]
      return ''
    }
    for (const text of usable) {
      const picked = pick(text)
      if (picked) return picked
    }
    return usable[0] || ''
  }
  const collect = () => {
    return Array.from(document.querySelectorAll('aside div.item')).filter(visible).map(r => {
      // Классы внутри строки MAX меняются между сборками (svelte-хэши), поэтому
      // кроме span.name/h3.title читаем и обычный текст строки: первая строка —
      // имя чата, последняя метка вида ЧЧ:ММ — время, число во второй строке — непрочитанные.
      const rawName = (r.querySelector('span.name') || r.querySelector('h3.title'))?.textContent.trim() || ''
      const lines = String(r.innerText || '').split('\n').map(x => x.trim()).filter(Boolean)
      const name = rawName || (lines[0] || '').slice(0, 80)
      let token = rowTokens.get(r)
      if (!token) { token = ++nextRowToken; rowTokens.set(r, token) }
      const preview = String(r.querySelector('span.text.svelte-q2jdqb')?.textContent || '').trim()
        || lines.slice(1).filter(x => !/^\d{1,3}$/.test(x) && !/^\d{1,2}:\d{2}$/.test(x)).join(' ').slice(0, 120)
      const time = String(r.querySelector('.meta')?.textContent || '').trim()
        || (lines.slice().reverse().find(x => /^\d{1,2}:\d{2}$/.test(x)) || '')
      const indicator = Array.from(r.querySelectorAll('.indicator')).map(x => String(x.textContent || '').trim()).join('\u0001')
      // A virtual DOM element may be recycled for a different row. Keep an
      // unchanged physical observation stable, but retain a new element or
      // changed row signature as a separate candidate so ambiguity survives.
      return { key: 'max:' + token + '\u0000' + [name, preview, time, indicator].join('\u0001'), el: r.cloneNode(true) }
    })
  }
  // The tab badge is a lower bound from one simultaneous DOM snapshot. MAX
  // has no immutable row ID, so virtual recycled rows cannot be aggregated.
  const observedCandidates = collect().map(r => r.el)
  // Строки и исход прохода держим раздельно: .map() теряет навесное поле sweep,
  // а хосту нужен именно он (didSweep/steps/reason).
  const scanned = await __chatHubScanRows(collect, '.scrollable.scrollListScrollable', 'max',
    allowScroll && favs.some(f => f.needAvatar || f.needUnread),
    (options && options.scanMode) || 'full',
    Number(options && options.sweepSteps) || 0,
    Number(options && options.sweepBudgetMs) || 0,
    Number(options && options.sweepStepMs) || 0)
  const items = scanned.map(r => r.el)
  const out = []
  const nameOf = item => {
    const el = item.querySelector('span.name') || item.querySelector('h3.title')
    if (el) return el.textContent.trim()
    const lines = String(item.innerText || '').split('\n').map(x => x.trim()).filter(Boolean)
    return (lines[0] || '').slice(0, 80)
  }
  // Сопоставление строки списка с пином. Локальная подпись может быть
  // переименована («Саша Любимый сын»), а в MAX чат называется «Саша»:
  // строгий поиск по title даёт 0 совпадений и строка не обновляется.
  // Порядок: карта реального имени из шапки → точное имя → единственное
  // частичное (строка — префикс локального имени по границе слова). Две и
  // более похожих строки («Саша», «Саша 2») — не угадываем.
  const pickRow = (titles, localTitle, remoteTitle, allowLoose) => {
    const local = String(localTitle == null ? '' : localTitle).trim()
    const remote = String(remoteTitle == null ? '' : remoteTitle).trim()
    const rows = (titles || []).map(title => String(title == null ? '' : title).trim())
    const unique = test => {
      const hits = []
      for (let i = 0; i < rows.length; i++) if (test(rows[i])) hits.push(i)
      return hits.length === 1 ? hits[0] : -1
    }
    let remoteStale = false
    if (remote) {
      const byRemote = unique(title => title === remote)
      if (byRemote >= 0) return { index: byRemote, remoteStale: false }
      remoteStale = true
    }
    if (!local || allowLoose === false) return { index: -1, remoteStale }
    const exact = unique(title => title === local)
    if (exact >= 0) return { index: exact, remoteStale }
    // Кандидаты считаются по первому слову локального имени: «Саша 2» рядом
    // с «Саша» делает выбор неоднозначным, а не «единственным похожим».
    const first = local.split(/\s+/)[0]
    if (!first) return { index: -1, remoteStale }
    const near = []
    for (let i = 0; i < rows.length; i++) {
      const title = rows[i]
      if (!title || title.length < 2) continue
      if (title === first || title.indexOf(first + ' ') === 0) near.push(i)
    }
    if (near.length !== 1) return { index: -1, remoteStale }
    const row = rows[near[0]]
    if (row.length >= local.length || local.indexOf(row) !== 0) return { index: -1, remoteStale }
    if (!/^[\s.,:;·•|/\\-—–]/.test(local.slice(row.length))) return { index: -1, remoteStale }
    return { index: near[0], remoteStale }
  }

  // Only a plain safe integer proves an exact unread count. A rounded or
  // otherwise malformed indicator is an unknown observation, never read=0.
  const countOf = item => {
    // Счётчик непрочитанных в разных сборках MAX лежит в .indicator либо
    // в .counter (у него число часто только в aria-label).
    const badges = Array.from(item.querySelectorAll('.indicator, .counter'))
    if (!badges.length) return 0
    for (const badge of badges) {
      let text = String(badge.textContent || '').trim()
      if (!text) {
        const label = String((badge.getAttribute && badge.getAttribute('aria-label')) || '')
        const digits = label.match(/\d+/)
        text = digits ? digits[0] : ''
      }
      if (!text) continue
      if (!/^\d+$/.test(text)) return null
      const count = Number(text)
      return Number.isSafeInteger(count) && count >= 0 ? count : null
    }
    return 0
  }
  const observedByTitle = new Map(), ambiguousObservedTitles = new Set()
  for (const item of observedCandidates) {
    const title = nameOf(item), count = countOf(item)
    if (!title) continue
    if (count === null) { ambiguousObservedTitles.add(title); continue }
    const prior = observedByTitle.get(title)
    if (!prior) observedByTitle.set(title, { item, count })
    else if (prior.count !== count) ambiguousObservedTitles.add(title)
  }
  const observedItems = [...observedByTitle].filter(([title]) => !ambiguousObservedTitles.has(title)).map(([, row]) => row.item)
  for (const f of favs) {
    let unread = false
    let count = 0
    let rank = 9999
    let time = null
    let avatar = null
    const duplicatePin = favs.some(other => other.id !== f.id && String(other.title).trim() === String(f.title).trim())
    // Локальная подпись пина может быть переименована: «Саша Любимый сын» в
    // «Избранном» против «Саша» в MAX. Сначала карта реального имени из шапки,
    // затем точное имя, затем единственное частичное совпадение.
    const picked = pickRow(items.map(item => nameOf(item)), f.title,
      f.remoteTitle || '', !duplicatePin)
    const idx = picked.index
    const observedCount = idx >= 0 ? countOf(items[idx]) : null
    if (idx >= 0 && observedCount !== null) {
      rank = idx
      // время последнего сообщения («17:30», «пн», «Nov 8»)
      time = maxRowTime(items[idx])
      count = observedCount
      unread = count > 0
      if (f.needAvatar) avatar = await __chatHubBoundedAvatar(items[idx], avatarBudget)
    }
    // текст последнего сообщения — именно span.text.svelte-q2jdqb;
    // числовые бейджи непрочитанных живут в других классах (text--20/indicator)
    const prevEl = idx >= 0 ? (items[idx].querySelector('span.text') || items[idx].querySelector('span.text.svelte-q2jdqb') || null) : null
    let preview = prevEl ? String(prevEl.textContent || '') : ''
    // MAX: у групп есть отдельный span.author («Илья М:»), у части строк
    // автор вшит в начало текста. Формируем единое «Автор: текст».
    const authorEl = idx >= 0 ? items[idx].querySelector('span.author') : null
    preview = formatMaxPreview(preview, authorEl ? authorEl.textContent : '')
    out.push({ id: f.id, found: idx >= 0 && observedCount !== null, unread: unread, count: count, mentions: 0, rank: rank, time: time, avatar: avatar, preview: preview.slice(0, 110), remoteTitleStale: picked.remoteStale })
  }
  // п.20: общая сумма непрочитанных по ВСЕМУ списку MAX — на вкладку.
  // Маркеров упоминаний список MAX не показывает — только общее число.
  let svcTotal = 0
  for (const it of observedItems) {
    const count = countOf(it)
    if (count !== null) svcTotal += count
  }
  return JSON.stringify({
    favs: out, svcTotals: null, observedTotals: { total: svcTotal, mentions: 0 },
    coverage: { complete: false },
    // исход прохода (didSweep/steps/reason) — хост не считает запрос обходом
    sweep: scanned.sweep,
    // состояние сессии отдаём хосту: пустой список при разлогине — не «нет сообщений»
    session: typeof __chatHubMaxSession === 'function' ? __chatHubMaxSession() : null
  })
}

/* ---------- Телемост ---------- */

// Яндекс Чат (Телемост): при разлогине вкладка уходит на страницу входа —
// свою (поле телефона) или паспорта Яндекса (passp-field-*). Список чатов
// рендерится только у авторизованного аккаунта, поэтому он сильнее любого
// поля: живой список с телефонным полем — не разлогин.
function __chatHubYdxAuthScreen() {
  try {
    const doc = typeof document !== 'undefined' ? document : null
    if (!doc || typeof doc.querySelector !== 'function') return false
    if (doc.querySelector('.yamb-chat-list-item') || doc.querySelector('.yamb-chat-bar')) return false
    if (doc.querySelector('input[type="tel"]') || doc.querySelector('input[type="password"]')) return true
    if (doc.querySelector('#passp-field-login') || doc.querySelector('#passp-field-passwd') ||
        doc.querySelector('.passp-auth')) return true
    return false
  } catch (e) { return false }
}

// Яндекс Чат (Телемост): строки списка .yamb-chat-list-item, имя —
// .yamb-chat-list-item__name, время последнего сообщения — .ui-entity-block-date.
// Непрочитанные: контейнер .yamb-chat-list-item__badges — при непрочитанных
// туда рендерится бейдж с числом (aria-labelledby строки ссылается на
// элемент «<id>_unread», в DOM он появляется только с бейджем).
async function __chatHubYdxUnread(favs, allowScroll) {
  // Разлогин: страница входа — не «нет сообщений». Проверяем ДО работы со
  // списком (скролл/React-идентификаторы на странице входа бессмысленны).
  if (typeof __chatHubYdxAuthScreen === 'function' && __chatHubYdxAuthScreen()) {
    return JSON.stringify({ favs: [], auth: true, svcTotals: null, observedTotals: null, coverage: { complete: false } })
  }
  const avatarBudget = { attempts: 0 }
  // Verified Telemost row contract: the row's React owner passes chatId to
  // the list-item component and its select handler. DOM aria IDs are hashes,
  // not chat IDs. Read only that scalar, before cloneNode drops React state.
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
  const validId = new RegExp('^(?:[0-9]+/[0-9]+/' + uuid + '|' + uuid + '_' + uuid + ')$')
  const own = (o, k) => o && Object.getOwnPropertyDescriptor(o, k)?.value
  const branchId = (fiber, row) => {
    if (!fiber || fiber.stateNode !== row) return ''
    let id = ''
    for (let n = fiber.return, depth = 0; n && depth < 12; n = n.return, depth++) {
      if (typeof n.type === 'string') break // never borrow the containing list's state
      const value = own(n.memoizedProps, 'chatId')
      if (value !== undefined) {
        if (typeof value !== 'string' || !validId.test(value) || (id && id !== value)) return ''
        id = value
      }
    }
    return id
  }
  const rowId = row => {
    const keys = Object.keys(row).filter(k => k.startsWith('__reactFiber$'))
    if (keys.length !== 1) return ''
    const fiber = own(row, keys[0]), id = branchId(fiber, row)
    // React keeps both trees. During a recycled-row identity transition neither
    // stale nor work-in-progress identity is authoritative: retain old metadata.
    if (fiber?.alternate && branchId(fiber.alternate, row) !== id) return ''
    return id
  }
  // Verified 3.2.7 sidebar rt -> module 1193 EO: non-draft date is
  // message.timestamp or conversations[chatId].last_timestamp, in microseconds.
  const rowTime = (row, chatId) => {
    if (!chatId) return null
    const fiber = own(row, Object.keys(row).find(k => k.startsWith('__reactFiber$')))
    const branch = root => {
      let date
      for (let n = root?.return, depth = 0; n && depth < 12; n = n.return, depth++) {
        if (typeof n.type === 'string') break
        const props = n.memoizedProps
        if (own(props, 'chatId') !== chatId || !Object.getOwnPropertyDescriptor(props, 'date')) continue
        const value = own(props, 'date')
        if (['date', 'isDraft', 'status'].some(k => {
          const descriptor = Object.getOwnPropertyDescriptor(props, k)
          return descriptor && !Object.prototype.hasOwnProperty.call(descriptor, 'value')
        }) || ![undefined, false].includes(own(props, 'isDraft')) ||
            ![undefined, 'sent', 'seen'].includes(own(props, 'status')) ||
            !Number.isSafeInteger(value) || value < 946684800000000 || value > Date.now() * 1000 ||
            (date !== undefined && date !== value)) return null
        date = value
      }
      return date ?? null
    }
    const date = branch(fiber)
    if (date === null || (fiber.alternate && branch(fiber.alternate) !== date)) return null
    return { at: Math.floor(date / 1000), dayOnly: false, source: 'telemost-row-date', chatId }
  }
  const pinIdentity = url => {
    try {
      const u = new URL(url)
      if (u.origin !== 'https://telemost.yandex.ru' || u.username || u.password) return null
      const m = u.pathname.match(/^\/(chats|user)\/([^/]+)\/?$/)
      if (!m) return null
      const id = decodeURIComponent(m[2])
      if (m[1] === 'chats') return validId.test(id) ? { kind: 'chats', id } : null
      return new RegExp('^' + uuid + '$').test(id) ? { kind: 'user', id } : null
    } catch { return null }
  }
  const visible = row => {
    const rect = typeof row.getBoundingClientRect === 'function' ? row.getBoundingClientRect() : null
    if (rect && (rect.width <= 0 || rect.height <= 0)) return false
    try {
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(row) : null
      return style?.display !== 'none' && style?.visibility !== 'hidden'
    } catch { return true }
  }
  // Телемост держит счётчик непрочитанных не в DOM (в DOM только иконка
  // «уведомления выключены»), а в пропсах React-компонента строки: badge и
  // hasUnreadMentions. Читаем их с ОРИГИНАЛЬНОЙ строки — cloneNode их теряет.
  const reactUnread = (row, chatId) => {
    try {
      const key = Object.keys(row).find(k => k.startsWith('__reactFiber$'))
      if (!key) return null
      let fiber = own(row, key)
      for (let depth = 0; fiber && depth < 14; fiber = fiber.return, depth++) {
        const p = fiber.memoizedProps
        if (p && typeof p === 'object' && (p.chatId === chatId || !chatId) && ('badge' in p || 'hasUnreadMentions' in p)) {
          const badge = Number(p.badge)
          return { badge: Number.isFinite(badge) && badge >= 0 ? badge : 0, mentions: p.hasUnreadMentions === true, muted: p.muted === true }
        }
      }
      return null
    } catch { return null }
  }
  const collect = () => {
    const occurrences = new Map()
    return Array.from(document.querySelectorAll('.yamb-chat-list-item')).filter(visible).map((r, i) => {
      const chatId = rowId(r), base = chatId || 'unknown:' + i
      const occurrence = occurrences.get(base) || 0
      occurrences.set(base, occurrence + 1)
      return { key: base + ':' + occurrence, chatId, messageTime: rowTime(r, chatId), react: reactUnread(r, chatId), el: r.cloneNode(true) }
    })
  }
  const badgeObservation = item => {
    const badge = item?.querySelector('.yamb-chat-list-item__badges')
    const raw = String(badge?.textContent || '').trim()
    if (!raw) return { known: true, count: 0, unread: false }
    if (/^[•●]$/.test(raw)) return { known: true, count: 0, unread: true }
    if (!/^\d+$/.test(raw)) return { known: false, count: 0, unread: false }
    const count = Number(raw)
    if (!Number.isSafeInteger(count) || count < 0) return { known: false, count: 0, unread: false }
    return { known: true, count, unread: count > 0 }
  }
  // The lower-bound badge reflects one current snapshot; a virtual scan may
  // recycle rows before a later chunk is collected. A repeated or unknown
  // chatId cannot contribute twice to a trustworthy lower bound. Conflicting
  // duplicates are omitted rather than trusting DOM order.
  const observedById = new Map(), ambiguousObservedIds = new Set()
  for (const row of collect()) {
    if (!row.chatId) continue
    const observation = row.react
      ? { known: true, count: row.react.badge, unread: row.react.badge > 0 || row.react.mentions }
      : badgeObservation(row.el)
    if (!observation.known) { ambiguousObservedIds.add(row.chatId); continue }
    const prior = observedById.get(row.chatId)
    if (!prior) observedById.set(row.chatId, { row, count: observation.count })
    else if (prior.count !== observation.count) ambiguousObservedIds.add(row.chatId)
  }
  const observedRows = [...observedById].filter(([chatId]) => !ambiguousObservedIds.has(chatId)).map(([, value]) => value.row)
  const rows = await __chatHubScanRows(collect, '.ui-scroller.ui-virtual-list__scroller, .yamb-sidebar__chat-list .ui-virtual-list__scroller', 'ydx',
    allowScroll && favs.some(f => f.needAvatar || f.needUnread))
  const items = rows.map(r => r.el)
  const out = []
  for (const f of favs) {
    let rank = 9999
    let time = null
    let unread = false
    let count = 0
    let avatar = null
    const identity = pinIdentity(f.url)
    const candidates = identity ? rows.map((r, i) => ({ ...r, index: i })).filter(r =>
      identity.kind === 'chats' ? r.chatId === identity.id :
        r.chatId.includes('_') && r.chatId.split('_').includes(identity.id)) : []
    const idx = candidates.length === 1 ? candidates[0].index : -1
    const react = idx >= 0 ? rows[idx].react : null
    const observation = idx >= 0
      ? (react ? { known: true, count: react.badge, unread: react.badge > 0 || react.mentions } : badgeObservation(items[idx]))
      : null
    let mentions = 0
    if (idx >= 0 && observation?.known) {
      rank = idx
      // Displayed date may be a draft timestamp; never promote it to activity.
      count = observation.count
      unread = observation.unread
      if (react && react.mentions) mentions = react.badge > 0 ? react.badge : 1
      if (f.needAvatar) avatar = await __chatHubBoundedAvatar(items[idx], avatarBudget)
    }
    const prevEl2 = idx >= 0 ? (items[idx].querySelector('[id$="_text"]') || items[idx].querySelector('.yamb-chat-list-item__preview, .yamb-chat-list-item__last-message, .ui-entity-block-text')) : null
    out.push({ id: f.id, found: idx >= 0 && observation?.known === true, unread: unread, count: count, mentions: mentions, rank: rank, time: time, messageTime: idx >= 0 && rows[idx].messageTime ? { ...rows[idx].messageTime, canonicalUrl: f.url } : null, avatar: avatar, preview: prevEl2 ? String(prevEl2.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90) : '' })
  }
  // п.20: общая сумма непрочитанных по ВСЕМУ списку Телемоста — на вкладку.
  // Упоминания: строка отдаёт флаг hasUnreadMentions (числа отдельного нет).
  let svcTotal = 0
  let svcMentions = 0
  for (const row of observedRows) {
    if (row.react) {
      svcTotal += row.react.badge
      if (row.react.mentions) svcMentions += row.react.badge > 0 ? row.react.badge : 1
      continue
    }
    const observation = badgeObservation(row.el)
    if (observation.known) svcTotal += observation.count
  }
  // sweep — исход прохода (didSweep/steps/reason), см. __chatHubScanRows.
  return JSON.stringify({ favs: out, svcTotals: null, observedTotals: { total: svcTotal, mentions: svcMentions }, coverage: { complete: false }, sweep: rows.sweep })
}

const api = {
  __chatHubGrabAvatar,
  parseChatTime,
  __chatHubScanRows,
  __chatHubBoundedAvatar,
  formatMaxPreview,
  __chatHubMmAuthScreen,
  __chatHubMmUnread,
  __chatHubTgAuthScreen,
  __chatHubTgUnread,
  __chatHubMaxSession,
  __chatHubMaxUnread,
  __chatHubYdxAuthScreen,
  __chatHubYdxUnread
}
if (typeof module === 'object' && module.exports) module.exports = api
else {
  Object.assign(root, api)
  root.ChatHubGuestScripts = api
}
})(typeof globalThis !== 'undefined' ? globalThis : this)
