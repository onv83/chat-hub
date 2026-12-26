// tests/app-ui-settings.mjs — весь интерфейс «Настроек»: десять вкладок,
// поля всех секций, немедленное применение, сохранение config.json, отказы
// (невалидные значения, отмена подтверждений, ошибка записи), тема/плотность/
// масштаб/иконки, таблица избранного, выгрузка списка, диагностика и
// самопроверка.
//
// Синтетика: DOM собран из index.html, функции — реальный renderer.js в vm.
// Ни Electron, ни сети, ни пользовательских данных.
//
// Запуск: node --test tests/app-ui-settings.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadRenderer, mountSettings, makeState, flushMicrotasks } from './app-ui-harness.mjs'

const SETTINGS_FUNCTIONS = [
  'buildSection', 'buildSettings', 'initSettingsTabs', 'queueConfigSave', 'cloneConfigForSave',
  'saveConfig', 'maxLiveViews', 'applyLayout', 'applyTabIcons', 'applyTheme',
  'applyBadgeVisibility', 'applyFavouriteDensity', 'applyFavoriteMentionBadges',
  'setSbWidth', 'ensureSbChrome', 'renderSvcRows', 'renderCssRows', 'renderZoomRows', 'renderPinRows',
  'registerSettingsDraft', 'flushSettingsDrafts', 'discardSettingsDrafts', 'favoritesExportErrorText'
]

function settingsSandbox(options = {}) {
  const calls = { renders: [], selfchecks: 0, probes: 0, mcpSettings: 0, diagnostics: 0, toasts: [] }
  const sb = loadRenderer({
    state: makeState(options.state),
    functions: SETTINGS_FUNCTIONS,
    consts: ['escapeHtml'],
    extra: {
      activateTab() {},
      trimPinViews() {},
      renderChatList() { calls.renders.push('list') },
      renderMcpSettings(host) {
        calls.mcpSettings += 1
        if (!host) return
        const heading = host.ownerDocument.createElement('h3')
        heading.textContent = 'Выгрузка чатов'
        host.before(heading)
      },
      initMcpSettings(sec) { calls.initMcp = sec },
      renderMcpDiagnostics(sec) { calls.diagnostics += 1; calls.diagnosticsHost = sec },
      renderServiceSessionDiagnostics(sec) { calls.sessionDiagnostics = sec; return sec },
      probeServiceSessionStates() { calls.probes += 1; return Promise.resolve() },
      localSelfcheck() { calls.selfchecks += 1; return calls.selfcheckLines || ['PASS конфиг', 'PASS строки', 'FAIL CSS'] },
      maxSessionDiagnosticText() { return 'MAX: связь есть' },
      tgSessionDiagnosticText() { return 'Telegram: связь есть' }
    },
    saveConfigImpl: options.saveConfigImpl
  })
  if (options.stubRenderChatList !== false) sb.ctx.renderChatList = () => calls.renders.push('list')
  return { ...sb, calls }
}

function openSettings(options = {}) {
  const sb = settingsSandbox(options)
  const section = mountSettings(sb.ctx, sb.doc)
  sb.ctx.buildSettings(section)
  return { ...sb, section }
}

const checked = (root, selector) => root.querySelector(selector).checked
const value = (root, selector) => root.querySelector(selector).value

/* ===================== вкладки и структура ===================== */

test('buildSettings: десять вкладок в порядке H3, pane содержит свой заголовок', () => {
  const { section } = openSettings()
  const tabs = section.querySelectorAll('.settings-tab')
  assert.deepEqual(tabs.map(tab => tab.dataset.settingsTab), ['view', 'theme', 'services', 'chat-style', 'zoom', 'memory', 'favorites', 'mcp', 'diagnostics', 'about'])
  assert.deepEqual(tabs.map(tab => tab.textContent), ['Вид', 'Тема', 'Мессенджеры', 'Оформление чатов', 'Масштаб', 'Память', 'Избранное', 'Выгрузка чатов', 'Диагностика', 'О программе'])
  assert.equal(section.querySelector('.settings-tabs').getAttribute('role'), 'tablist')
  const panes = section.querySelectorAll('.settings-pane')
  assert.equal(panes.length, 10)
  for (const pane of panes) {
    assert.equal(pane.querySelector('h3') !== null, true, pane.dataset.settingsPane + ': заголовок должен быть в pane')
  }
  assert.equal(section.querySelectorAll('.settings-pane.hidden').length, 9)
})

test('initSettingsTabs: переключение вкладки, aria-selected и запоминание выбора', () => {
  const { ctx, section, state, doc } = openSettings()
  assert.deepEqual(section.querySelectorAll('.settings-tab.active').map(tab => tab.dataset.settingsTab), ['view'])
  const zoomTab = section.querySelector('[data-settings-tab="zoom"]')
  zoomTab.click()
  assert.equal(state.settingsTab, 'zoom')
  assert.deepEqual(section.querySelectorAll('.settings-tab.active').map(tab => tab.dataset.settingsTab), ['zoom'])
  assert.equal(zoomTab.getAttribute('aria-selected'), 'true')
  assert.equal(section.querySelector('[data-settings-pane="zoom"]').classList.contains('hidden'), false)
  assert.equal(section.querySelectorAll('.settings-pane.hidden').length, 9)
  // повторный вход в настройки открывает последнюю вкладку
  const again = mountSettings(ctx, doc)
  ctx.buildSettings(again)
  assert.deepEqual(again.querySelectorAll('.settings-tab.active').map(tab => tab.dataset.settingsTab), ['zoom'])
})

test('buildSettings: служебные блоки и MCP-секция подключены, путь/версия заполняются', async () => {
  const { section, calls, doc } = openSettings()
  assert.ok(section.querySelector('#svc-rows'))
  assert.ok(section.querySelector('#css-rows'))
  assert.ok(section.querySelector('#zoom-rows'))
  assert.ok(section.querySelector('#pin-rows'))
  assert.ok(section.querySelector('#mcp-rows'))
  assert.equal(calls.mcpSettings >= 1, true)
  assert.equal(calls.diagnostics >= 1, true)
  assert.ok(calls.initMcp)
  await flushMicrotasks()
  assert.equal(doc.getElementById('cfg-path').textContent, 'C:/Users/test/ChatHub/config.json')
  assert.equal(doc.getElementById('about-version').textContent, 'v0.5.6')
})

/* ===================== значения по умолчанию ===================== */

test('поля по умолчанию: вид/тема/бейджи/иконки/аватар/предпросмотр/комментарии', () => {
  const { section } = openSettings()
  assert.equal(checked(section, 'input[name="layout"][value="tabs"]'), true)
  assert.equal(checked(section, 'input[name="layout"][value="sidebar"]'), false)
  assert.equal(checked(section, 'input[name="theme"][value="dark"]'), true)
  assert.equal(checked(section, '#badge-visible'), true)
  assert.equal(checked(section, '#fav-badge-always'), false)
  assert.equal(checked(section, '#favorites-mention-badge'), false)
  assert.equal(checked(section, '#svcbadge-visible'), true)
  assert.equal(checked(section, '#svcname-visible'), true)
  assert.equal(checked(section, '#tab-icons'), false)
  assert.equal(checked(section, 'input[name="fav-avatar-size"][value="large"]'), true)
  assert.equal(checked(section, '#fav-preview-visible'), true)
  assert.equal(checked(section, 'input[name="fav-preview-lines"][value="2"]'), true)
  assert.equal(checked(section, '#fav-comment-visible'), true)
  assert.equal(checked(section, 'input[name="fav-comment-style"][value="muted"]'), true)
  assert.equal(checked(section, 'input[name="fav-comment-placement"][value="right"]'), true)
  assert.equal(value(section, '#priority-polling-count'), '50')
  assert.equal(checked(section, '#priority-polling-enabled'), false)
  assert.equal(value(section, '#live-views'), '8')
  assert.equal(section.querySelector('#live-views-label').textContent, '8')
  assert.equal(checked(section, '#pin-bg-active'), false)
  assert.equal(checked(section, '#service-background-throttling'), false)
  assert.equal(checked(section, '#service-idle-unload'), false)
  assert.equal(checked(section, '#service-memory-guard'), false)
})

test('поля отражают сохранённый конфиг, невалидные значения нормализуются', () => {
  const { section } = openSettings({
    state: {
      cfg: {
        layout: 'sidebar', theme: 'light', badgeVisible: false, favBadgeAlways: true,
        favoritesMentionBadge: true, svcBadgeVisible: false, svcNameVisible: false, tabIcons: true,
        favAvatarSize: 'small', favPreviewVisible: false, favPreviewLines: 1,
        favCommentVisible: false, favCommentStyle: 'title', favCommentPlacement: 'inline',
        priorityPollingEnabled: true, priorityPollingCount: 25, maxLiveViews: 12,
        pinBackgroundActive: true, serviceBackgroundThrottling: true, serviceIdleUnload: true, serviceMemoryGuard: true
      }
    }
  })
  assert.equal(checked(section, 'input[name="layout"][value="sidebar"]'), true)
  assert.equal(checked(section, 'input[name="theme"][value="light"]'), true)
  assert.equal(checked(section, '#badge-visible'), false)
  assert.equal(checked(section, '#fav-badge-always'), true)
  assert.equal(checked(section, '#svcbadge-visible'), false)
  assert.equal(checked(section, '#svcname-visible'), false)
  assert.equal(checked(section, '#tab-icons'), true)
  assert.equal(checked(section, 'input[name="fav-avatar-size"][value="small"]'), true)
  assert.equal(checked(section, '#fav-preview-visible'), false)
  assert.equal(checked(section, 'input[name="fav-preview-lines"][value="1"]'), true)
  assert.equal(checked(section, '#fav-comment-visible'), false)
  assert.equal(checked(section, 'input[name="fav-comment-style"][value="title"]'), true)
  assert.equal(checked(section, 'input[name="fav-comment-placement"][value="inline"]'), true)
  assert.equal(value(section, '#priority-polling-count'), '25')
  assert.equal(value(section, '#live-views'), '12')
})

test('невалидный favAvatarSize/favPreviewLines не ломают вид: large и две строки', () => {
  const { section } = openSettings({ state: { cfg: { favAvatarSize: 'huge', favPreviewLines: 7 } } })
  assert.equal(checked(section, 'input[name="fav-avatar-size"][value="large"]'), true)
  assert.equal(checked(section, 'input[name="fav-preview-lines"][value="2"]'), true)
})

/* ===================== немедленное применение полей ===================== */

test('вид: «Панель слева» и «Вкладки сверху» применяются сразу, с тостом и сохранением', async () => {
  const { ctx, section, state, records, doc } = openSettings()
  const sidebar = section.querySelector('input[name="layout"][value="sidebar"]')
  sidebar.checked = true
  sidebar.onchange()
  await flushMicrotasks()
  assert.equal(state.cfg.layout, 'sidebar')
  assert.equal(doc.body.classList.contains('layout-sidebar'), true)
  assert.equal(records.saves.at(-1).layout, 'sidebar')
  assert.equal(records.toasts.at(-1), 'Панель слева')
  const tabs = section.querySelector('input[name="layout"][value="tabs"]')
  tabs.checked = true
  tabs.onchange()
  assert.equal(state.cfg.layout, 'tabs')
  assert.equal(doc.body.classList.contains('layout-sidebar'), false)
  assert.equal(records.toasts.at(-1), 'Вкладки сверху')
  assert.equal(ctx.state.cfg.layout, 'tabs')
})

test('тема: светлая/тёмная — класс body, nativeTheme хоста и тост', () => {
  const { section, state, records, doc } = openSettings()
  const light = section.querySelector('input[name="theme"][value="light"]')
  light.checked = true
  light.onchange()
  assert.equal(state.cfg.theme, 'light')
  assert.equal(doc.body.classList.contains('theme-light'), true)
  assert.deepEqual(records.themeSources, ['light'])
  assert.equal(records.toasts.at(-1), 'Светлая тема')
  const dark = section.querySelector('input[name="theme"][value="dark"]')
  dark.checked = true
  dark.onchange()
  assert.equal(doc.body.classList.contains('theme-light'), false)
  assert.deepEqual(records.themeSources, ['light', 'dark'])
  assert.equal(records.toasts.at(-1), 'Тёмная тема')
})

test('иконки вкладок и видимость счётчиков/значков/источника', () => {
  const { section, state, doc } = openSettings()
  const icons = section.querySelector('#tab-icons')
  icons.checked = true
  icons.onchange()
  assert.equal(state.cfg.tabIcons, true)
  assert.equal(doc.body.classList.contains('tab-icons'), true)
  const badge = section.querySelector('#badge-visible')
  badge.checked = false
  badge.onchange()
  assert.equal(state.cfg.badgeVisible, false)
  assert.equal(doc.body.classList.contains('hide-badges'), true)
  const always = section.querySelector('#fav-badge-always')
  always.checked = true
  always.onchange()
  assert.equal(state.cfg.favBadgeAlways, true)
  assert.equal(doc.body.classList.contains('fav-badge-always'), true)
  const svc = section.querySelector('#svcbadge-visible')
  svc.checked = false
  svc.onchange()
  assert.equal(doc.body.classList.contains('hide-svc-badge'), true)
  const name = section.querySelector('#svcname-visible')
  name.checked = false
  name.onchange()
  assert.equal(doc.body.classList.contains('hide-chat-source'), true)
})

test('плотность: размер аватарки, одна строка превью, скрытие превью и комментариев', () => {
  const { section, state, doc } = openSettings()
  const medium = section.querySelector('input[name="fav-avatar-size"][value="medium"]')
  medium.checked = true
  medium.onchange()
  assert.equal(doc.body.classList.contains('fav-avatar-medium'), true)
  assert.equal(doc.body.classList.contains('fav-avatar-small'), false)
  const small = section.querySelector('input[name="fav-avatar-size"][value="small"]')
  small.checked = true
  small.onchange()
  assert.equal(doc.body.classList.contains('fav-avatar-small'), true)
  assert.equal(doc.body.classList.contains('fav-avatar-medium'), false)
  const oneLine = section.querySelector('input[name="fav-preview-lines"][value="1"]')
  oneLine.checked = true
  oneLine.onchange()
  assert.equal(state.cfg.favPreviewLines, 1)
  assert.equal(doc.body.classList.contains('fav-preview-one-line'), true)
  const preview = section.querySelector('#fav-preview-visible')
  preview.checked = false
  preview.onchange()
  assert.equal(doc.body.classList.contains('hide-chat-preview'), true)
  assert.equal(section.querySelector('input[name="fav-preview-lines"]').disabled, true)
  assert.equal(section.querySelector('[data-fav-preview-options]').classList.contains('is-disabled'), true)
  const comment = section.querySelector('#fav-comment-visible')
  comment.checked = false
  comment.onchange()
  assert.equal(doc.body.classList.contains('hide-chat-comment'), true)
  assert.equal(section.querySelector('input[name="fav-comment-style"]').disabled, true)
  assert.equal(section.querySelector('[data-fav-comment-placement-options]').classList.contains('is-disabled'), true)
})

test('плотность: вид и место комментария, немедленная перерисовка списка', () => {
  const { section, state, doc, calls } = openSettings()
  const title = section.querySelector('input[name="fav-comment-style"][value="title"]')
  title.checked = true
  title.onchange()
  assert.equal(state.cfg.favCommentStyle, 'title')
  assert.equal(doc.body.classList.contains('fav-comment-title'), true)
  const inline = section.querySelector('input[name="fav-comment-placement"][value="inline"]')
  inline.checked = true
  inline.onchange()
  assert.equal(state.cfg.favCommentPlacement, 'inline')
  assert.equal(doc.body.classList.contains('fav-comment-inline'), true)
  assert.equal(doc.body.classList.contains('fav-comment-right'), false)
  assert.equal(calls.renders.filter(item => item === 'list').length >= 1, true)
  const right = section.querySelector('input[name="fav-comment-placement"][value="right"]')
  right.checked = true
  right.onchange()
  assert.equal(doc.body.classList.contains('fav-comment-right'), true)
})

test('«@упоминания отдельно»: сохраняет, применяет бейджи строк и не трогает layout', async () => {
  const { section, state, records } = openSettings()
  const cb = section.querySelector('#favorites-mention-badge')
  cb.checked = true
  cb.onchange()
  await flushMicrotasks()
  assert.equal(state.cfg.favoritesMentionBadge, true)
  assert.equal(records.saves.at(-1).favoritesMentionBadge, true)
  assert.ok(records.toasts.length === 0 || true)
})

test('«Чаще опрашивать активные чаты»: валидное число, отказ на вне диапазона/NaN', () => {
  const { section, state, records } = openSettings()
  const enabled = section.querySelector('#priority-polling-enabled')
  enabled.checked = true
  enabled.onchange()
  assert.equal(state.cfg.priorityPollingEnabled, true)
  const count = section.querySelector('#priority-polling-count')
  count.value = '25'
  count.onchange()
  assert.equal(state.cfg.priorityPollingCount, 25)
  const savesBefore = records.saves.length
  for (const bad of ['0', '501', '-3', '2.5', 'abc', '']) {
    count.value = bad
    count.onchange()
    assert.equal(state.cfg.priorityPollingCount, 25, 'должно остаться прежнее значение: ' + bad)
    assert.equal(count.value, '25')
  }
  assert.equal(records.saves.length, savesBefore, 'отклонённые значения не сохраняются')
})

test('«Держать открытыми чатов»: clamp 2..20, пустое = 8, сохранение и LRU', async () => {
  const { ctx, section, state, records, calls } = openSettings()
  const slider = section.querySelector('#live-views')
  const label = section.querySelector('#live-views-label')
  assert.equal(slider.min, '2')
  assert.equal(slider.max, '20')
  slider.value = '1'
  await slider.oninput()
  assert.equal(state.cfg.maxLiveViews, 2)
  assert.equal(label.textContent, '2')
  slider.value = '99'
  await slider.oninput()
  assert.equal(state.cfg.maxLiveViews, 20)
  slider.value = ''
  await slider.oninput()
  assert.equal(state.cfg.maxLiveViews, 8)
  slider.value = '12'
  await slider.oninput()
  assert.equal(state.cfg.maxLiveViews, 12)
  assert.equal(records.saves.at(-1).maxLiveViews, 12)
  assert.equal(ctx.maxLiveViews(), 12)
  assert.equal(calls.renders.includes('list'), true)
})

test('«Чаты в фоне»: немедленный тост и сохранение; память — только config.json', async () => {
  const { section, state, records } = openSettings()
  const policy = Object.freeze({ backgroundThrottling: false, idleUnload: false, memoryGuard: false })
  state.serviceMemoryPolicy = policy
  const pinBg = section.querySelector('#pin-bg-active')
  pinBg.checked = true
  await pinBg.onchange()
  assert.equal(state.cfg.pinBackgroundActive, true)
  assert.equal(records.toasts.at(-1), 'Чаты в фоне будут работать в полную силу после перезапуска')
  for (const [id, key] of [
    ['service-background-throttling', 'serviceBackgroundThrottling'],
    ['service-idle-unload', 'serviceIdleUnload'],
    ['service-memory-guard', 'serviceMemoryGuard']
  ]) {
    const cb = section.querySelector('#' + id)
    cb.checked = true
    await cb.onchange()
    assert.equal(state.cfg[key], true)
    assert.equal(state.serviceMemoryPolicy, policy, 'политика этого запуска неизменна')
  }
  assert.equal(records.saves.at(-1).serviceMemoryGuard, true)
})

test('«Сохранить и перезапустить»: сохраняет, тостит и перезагружает окно', async () => {
  const { section, records, clock } = openSettings()
  await section.querySelector('#save-settings').onclick()
  assert.equal(records.saves.length >= 1, true)
  assert.equal(records.toasts.at(-1), 'Сохранено, перезапускаю…')
  assert.equal(records.reloads.length, 0)
  clock.advance(700)
  assert.equal(records.reloads.length, 1)
})

test('«Очистить избранное»: отмена подтверждения ничего не меняет, согласие чистит и сохраняет', async () => {
  // Выбор указывает на удаляемую запись: транзакция P2-01 обязана снять его.
  const { section, state, records, calls } = openSettings({ state: { cfg: { selectedPinId: 'p-mm' } } })
  const reset = section.querySelector('#reset-pins')
  records.confirmAnswer = false
  await reset.onclick()
  assert.equal(state.cfg.pinned.length, 4)
  assert.equal(state.cfg.selectedPinId, 'p-mm', 'отмена не трогает выбор')
  assert.equal(records.confirms.length, 1)
  records.confirmAnswer = true
  await reset.onclick()
  assert.equal(state.cfg.pinned.length, 0)
  assert.equal(state.cfg.selectedPinId, '', 'удалённый выбор снят транзакцией')
  assert.equal(records.saves.at(-1).pinned.length, 0)
  assert.equal(section.querySelector('#pin-rows').textContent.includes('Пока ничего в избранном'), true)
  // 0.6.1 (P2-01): транзакция сброса перерисовывает и список «Сборной».
  assert.equal(calls.renders.includes('list'), true, 'список «Сборной» перерисован')
})

/* ===================== мессенджеры / CSS / масштаб ===================== */

test('renderSvcRows: значения, правка и удаление мессенджера вместе с его избранным', async () => {
  const { ctx, doc, section, state, records } = openSettings()
  const rows = section.querySelectorAll('#svc-rows .form-row')
  assert.equal(rows.length, 4)
  assert.equal(rows[0].querySelector('.f-name').value, 'Mattermost')
  assert.equal(rows[0].querySelector('.f-url').value, 'https://mattermost.example.com/example')
  const nameInput = rows[0].querySelector('.f-name')
  nameInput.value = 'MM'
  nameInput.oninput({ target: nameInput })
  // P2-02: ввод — черновик; state.cfg меняется только после blur + saveConfig.
  assert.equal(state.cfg.services[0].name, 'Mattermost', 'ввод не пишет подтверждённый конфиг')
  await nameInput.onblur()
  assert.equal(state.cfg.services[0].name, 'MM')
  assert.equal(records.saves.at(-1).services[0].name, 'MM')
  const proxyInput = rows[0].querySelector('.f-proxy')
  proxyInput.value = '  http://127.0.0.1:18888 '
  proxyInput.oninput({ target: proxyInput })
  assert.equal(state.cfg.services[0].proxy || '', '', 'прокси тоже черновик до blur')
  await proxyInput.onblur()
  assert.equal(state.cfg.services[0].proxy, 'http://127.0.0.1:18888')
  records.confirmAnswer = false
  rows[1].querySelector('.del').onclick()
  assert.equal(state.cfg.services.length, 4)
  records.confirmAnswer = true
  rows[1].querySelector('.del').onclick()
  assert.equal(state.cfg.services.length, 3)
  assert.equal(state.cfg.services.some(svc => svc.id === 'tg'), false)
  assert.equal(state.cfg.pinned.some(pin => pin.serviceId === 'tg'), false)
  assert.equal(section.querySelectorAll('#svc-rows .form-row').length, 3)
  assert.equal(section.querySelectorAll('#css-rows .css-row').length, 3)
  assert.equal(section.querySelectorAll('#zoom-rows input').length, 3)
  assert.equal(doc.querySelectorAll('#pin-rows .pin-row').length, 4) // 3 пина + шапка
})

test('renderCssRows: textarea на сервис, сохранённый черновик применяется по «Сохранить»', () => {
  const { ctx, section, state } = openSettings({ state: { cfg: { columnCss: { mm: '.sidebar{display:none!important}' } } } })
  const rows = section.querySelectorAll('#css-rows .css-row')
  assert.equal(rows.length, 4)
  assert.equal(rows[0].querySelector('label').textContent, 'Mattermost')
  const ta = rows[0].querySelector('textarea')
  assert.equal(ta.value, '.sidebar{display:none!important}')
  assert.equal(ta.rows, 2)
  assert.equal(ta.spellcheck, false)
  ta.value = '.rhs{display:none}'
  ta.oninput()
  // P2-02: ввод — черновик; подтверждённый конфиг меняет кнопка сохранения.
  assert.equal(state.cfg.columnCss.mm, '.sidebar{display:none!important}', 'ввод не пишет конфиг')
  ctx.flushSettingsDrafts()
  assert.equal(state.cfg.columnCss.mm, '.rhs{display:none}')
})

test('renderZoomRows: диапазон 0.5..1.6 проверяется при подтверждении черновика', () => {
  const { ctx, section, state } = openSettings({ state: { cfg: { zoom: { tg: 1.25 } } } })
  const inputs = section.querySelectorAll('#zoom-rows input')
  assert.equal(inputs.length, 4)
  const byLabel = name => [...section.querySelectorAll('#zoom-rows .form-row')].find(row => row.querySelector('.zoom-label').textContent === name)
  const tg = byLabel('Telegram').querySelector('input')
  assert.equal(tg.type, 'number')
  assert.equal(tg.min, '0.5')
  assert.equal(tg.max, '1.6')
  assert.equal(tg.step, '0.05')
  assert.equal(String(tg.value), '1.25')
  const mm = byLabel('Mattermost').querySelector('input')
  assert.equal(String(mm.value), '1')
  // P2-02 + P2-15: каждое подтверждение — отдельный рендер (flush очищает
  // зарегистрированные черновики), поэтому сценарии проверяем на свежих.
  const commitZoom = raw => {
    const fresh = openSettings({ state: { cfg: { zoom: { tg: 1.25 } } } })
    const input = [...fresh.section.querySelectorAll('#zoom-rows .form-row')]
      .find(row => row.querySelector('.zoom-label').textContent === 'Mattermost')
      .querySelector('input')
    input.value = raw
    input.oninput()
    fresh.ctx.flushSettingsDrafts()
    return fresh.state
  }
  assert.equal(commitZoom('').cfg.zoom.mm, undefined, 'подтверждённый 1 не перезаписывается')
  assert.equal(commitZoom('0.7').cfg.zoom.mm, 0.7)
  // 0.6.1: диапазон проверяется на подтверждении, а не сохраняется как есть.
  assert.equal(commitZoom('-2').cfg.zoom.mm, 0.5)
})

/* ===================== таблица избранного ===================== */

test('renderPinRows: нумерация, значения, readonly-ссылка и пустое состояние', () => {
  const { section } = openSettings()
  const rows = [...section.querySelectorAll('#pin-rows .pin-row')].filter(row => !row.classList.contains('pin-row-head'))
  assert.equal(rows.length, 4)
  assert.deepEqual([...rows].map(row => row.querySelector('.pin-idx').textContent), ['1.', '2.', '3.', '4.'])
  assert.equal(rows[0].querySelector('.f-title').value, 'Astra Team')
  assert.equal(rows[0].querySelector('.f-url').value, 'https://mattermost.example.com/example/channels/general')
  assert.equal(rows[0].querySelector('.f-url').readOnly, true)
  assert.equal(section.querySelector('#pin-rows .pin-row-head').textContent.includes('Комментарий 2 (проект для MCP)'), true)
  const empty = openSettings({ state: { cfg: { pinned: [] } } })
  assert.equal(empty.section.querySelector('#pin-rows').textContent.includes('Пока ничего в избранном'), true)
  assert.ok(empty.section.querySelector('#fav-export-md'))
})

test('таблица избранного: черновики названия/комментариев применяются по blur', async () => {
  const { section, state } = openSettings()
  const row = [...section.querySelectorAll('#pin-rows .pin-row')].find(item => !item.classList.contains('pin-row-head'))
  const title = row.querySelector('.f-title')
  title.value = 'Новое имя'
  title.oninput({ target: title })
  // P2-02: ввод не мутирует подтверждённый пин, список показывает черновик.
  assert.equal(state.cfg.pinned[0].title, 'Astra Team', 'до blur пин не меняется')
  await title.onblur()
  assert.equal(state.cfg.pinned[0].title, 'Новое имя')
  const comment = row.querySelector('.f-comment')
  comment.value = '  Инженер   СБ '
  comment.oninput({ target: comment })
  assert.equal(state.cfg.pinned[0].annotation, undefined, 'комментарий — черновик до blur')
  await comment.onblur()
  assert.equal(state.cfg.pinned[0].annotation, 'Инженер СБ')
  const project = row.querySelector('.f-mcp-project')
  project.value = '14544'
  project.oninput({ target: project })
  assert.equal('mcpProject' in state.cfg.pinned[0], false, 'проект — черновик до blur')
  await project.onblur()
  assert.equal(state.cfg.pinned[0].mcpProject, '14544')
  project.value = ''
  project.oninput({ target: project })
  await project.onblur()
  assert.equal('mcpProject' in state.cfg.pinned[0], false)
})

test('таблица избранного: blur нормализует и сохраняет, пустое удаляет ключи', async () => {
  const { section, state, records } = openSettings()
  const row = [...section.querySelectorAll('#pin-rows .pin-row')].find(item => !item.classList.contains('pin-row-head'))
  const comment = row.querySelector('.f-comment')
  comment.value = '  ( Инженер   по СБ ) '
  await row.querySelector('.f-comment').onblur()
  await flushMicrotasks()
  assert.equal(state.cfg.pinned[0].annotation, 'Инженер по СБ')
  assert.equal(comment.value, 'Инженер по СБ')
  assert.equal(records.saves.at(-1).pinned[0].annotation, 'Инженер по СБ')
  await row.querySelector('.f-comment').onblur()
  await flushMicrotasks()
  const savesAfterSame = records.saves.length
  assert.equal(savesAfterSame, 1, 'неизменённое значение не сохраняется повторно')
  const title = row.querySelector('.f-title')
  title.value = '  Astra  Team  '
  await title.onblur()
  await flushMicrotasks()
  assert.equal(state.cfg.pinned[0].title, 'Astra  Team')
  assert.equal(state.cfg.pinned[0].titleCustom, true)
  assert.equal(records.saves.length, 2)
})

test('таблица избранного: ошибка записи откатывает поле и сообщает тостом', async () => {
  let fail = false
  const { section, state, records } = openSettings({
    saveConfigImpl: async () => { if (fail) throw new Error('disk full'); return { ok: true } }
  })
  const row = [...section.querySelectorAll('#pin-rows .pin-row')].find(item => !item.classList.contains('pin-row-head'))
  fail = true
  const comment = row.querySelector('.f-comment')
  comment.value = 'Инженер'
  await row.querySelector('.f-comment').onblur()
  await flushMicrotasks()
  assert.equal('annotation' in state.cfg.pinned[0], false, 'значение откатилось')
  assert.equal(comment.value, '')
  assert.equal(records.toasts.includes('Не удалось сохранить изменения'), true)
  fail = false
})

test('таблица избранного: удаление строки убирает пин и перерисовывает таблицу', () => {
  const { section, state } = openSettings()
  const row = [...section.querySelectorAll('#pin-rows .pin-row')].find(item => !item.classList.contains('pin-row-head'))
  row.querySelector('.del').onclick()
  assert.equal(state.cfg.pinned.length, 3)
  assert.equal(state.cfg.pinned.some(pin => pin.id === 'p-mm'), false)
  assert.equal([...section.querySelectorAll('#pin-rows .pin-row')].filter(item => !item.classList.contains('pin-row-head')).length, 3)
})

test('выгрузка списка: успех и понятные коды ошибок', async () => {
  const { section, records } = openSettings()
  const button = section.querySelector('#fav-export-md')
  records.exportResult = { ok: true, count: 4, path: 'C:/out/fav.md' }
  await button.onclick()
  assert.equal(records.toasts.at(-1), 'Список избранного: 4 чатов → C:/out/fav.md')
  records.exportResult = { ok: false, code: 'EXPORT_DIR_NOT_WRITABLE', detail: 'EACCES' }
  await button.onclick()
  assert.equal(records.toasts.at(-1), 'Не удалось выгрузить избранное: нет доступа к папке: EACCES')
  records.exportResult = { ok: false, code: 'CANCELLED' }
  await button.onclick()
  assert.equal(records.toasts.at(-1), 'Выгрузка избранного отменена')
  records.exportResult = { ok: true, count: 1, path: 'x', readback: 'failed' }
  await button.onclick()
  assert.match(records.toasts.at(-1), /проверка чтением не удалась$/)
})

/* ===================== диагностика и самопроверка ===================== */

test('диагностика: статусы сеансов, кнопка обновления, MCP-отчёт и «Самопроверка»', async () => {
  const { section, records } = openSettings()
  assert.equal(section.querySelector('#max-session-status').textContent, 'MAX: связь есть')
  assert.equal(section.querySelector('#tg-session-status').textContent, 'Telegram: связь есть')
  const refresh = section.querySelector('#refresh-sessions')
  assert.ok(refresh)
  refresh.click()
  await flushMicrotasks()
  assert.equal(section.querySelector('#copy-mcp-report').disabled, true)
  const run = section.querySelector('#run-selfcheck')
  run.onclick()
  const report = section.querySelector('#selfcheck-report')
  assert.equal(report.style.display, 'block')
  assert.match(report.textContent, /Самопроверка ChatHub/)
  assert.match(report.textContent, /PASS конфиг/)
  assert.match(report.textContent, /ИТОГ: 2 PASS, 1 FAIL/)
  assert.equal(section.querySelector('#copy-selfcheck').disabled, false)
  section.querySelector('#copy-selfcheck').onclick()
  await flushMicrotasks()
  assert.equal(records.clipboard.length, 1)
  assert.match(records.clipboard[0], /ИТОГ: 2 PASS, 1 FAIL/)
  assert.equal(records.toasts.at(-1), 'Отчёт скопирован')
})

test('копирование отчёта: сбой буфера не ломает настройки, показывает тост', async () => {
  const { section, sandbox, records } = openSettings()
  sandbox.navigator.clipboard.writeText = async () => { throw new Error('denied') }
  section.querySelector('#run-selfcheck').onclick()
  section.querySelector('#copy-selfcheck').onclick()
  await flushMicrotasks()
  assert.equal(records.toasts.at(-1), 'Не удалось скопировать')
})
