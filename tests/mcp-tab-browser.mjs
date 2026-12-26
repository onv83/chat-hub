// Изолированный браузерный тест вкладки MCP. Без Electron, живого профиля,
// сети и мессенджеров. Запуск: node --test tests/mcp-tab-browser.mjs
// (CHATHUB_TEST_BROWSER может задать путь к Chromium).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import rendererCore from './renderer-core.cjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { coreSourceAll } = rendererCore
const source = readFileSync(path.join(root, 'renderer.js'), 'utf8')
const css = readFileSync(path.join(root, 'styles.css'), 'utf8')
const shell = readFileSync(path.join(root, 'index.html'), 'utf8')

function extract(name) {
  const match = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{').exec(source)
  assert.ok(match, name)
  let depth = 0
  for (let i = match.index + match[0].length - 1; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}' && --depth === 0) return source.slice(match.index, i + 1)
  }
  throw new Error('Unclosed function: ' + name)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let child = null
let ws = null
let call = null
let evaluate = null
let profile = ''

before(async () => {
  const browser = [process.env.CHATHUB_TEST_BROWSER,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(candidate => candidate && existsSync(candidate))
  assert.ok(browser, 'Set CHATHUB_TEST_BROWSER to a Chromium executable')
  const scratch = process.env.CHATHUB_TEST_SCRATCH || path.join(process.env.LOCALAPPDATA || root, 'hermes', 'cache', 'scratch')
  mkdirSync(scratch, { recursive: true })
  profile = mkdtempSync(path.join(scratch, 'chathub-mcp-tab-'))
  child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' })

  const portFile = path.join(profile, 'DevToolsActivePort')
  let port = ''
  for (let i = 0; i < 150 && !port; i++) {
    if (existsSync(portFile)) {
      try { port = readFileSync(portFile, 'utf8').split('\n')[0] } catch (error) {
        if (error?.code !== 'EBUSY') throw error
      }
    }
    if (!port) await sleep(100)
  }
  assert.ok(port, 'isolated Chromium started')
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find(target => target.type === 'page')
  assert.ok(page)
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let id = 0
  const pending = new Map()
  ws.onmessage = event => {
    const message = JSON.parse(event.data)
    if (!pending.has(message.id)) return
    const entry = pending.get(message.id)
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(JSON.stringify(message.error))); else entry.resolve(message.result)
  }
  call = (method, params = {}) => new Promise((resolve, reject) => {
    const number = ++id
    const timer = setTimeout(() => { pending.delete(number); reject(new Error('CDP timeout: ' + method)) }, 5000)
    pending.set(number, { resolve, reject, timer })
    ws.send(JSON.stringify({ id: number, method, params }))
  })
  evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails))
    return result.result.value
  }

  await call('Emulation.setDeviceMetricsOverride', { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false })
  await call('DOM.enable')
  await call('CSS.enable')
  await call('Accessibility.enable')
  await evaluate(`document.head.innerHTML = '<style>' + ${JSON.stringify(css)} + '</style>';
    document.body.innerHTML = '<div class="chat-list" id="chat-list" style="width:420px;height:180px !important;max-height:180px !important;overflow-y:scroll !important;display:block !important;scroll-behavior:auto !important;background:var(--panel)"></div>';
    document.body.style.display = 'block';
    document.body.style.overflow = 'visible';`)

  const functions = [
    'cloneConfigForSave', 'configValuesEqual', 'configPatchAgainst', 'queueConfigSave', 'saveConfig', 'showAnnotationDialog', 'closeAllRowMenus',
    'makeChatRow', 'setRowPreview', 'setRowAvatar', 'setRowBadge', 'applyFavFilter', 'syncChatSelection',
    'renderChatList', 'selectChat', 'sortFavoritesByActivity', 'removePinsTransaction', 'removePin', 'removeServiceTransaction', 'applyFavouriteDensity',
    'initSettingsTabs', 'buildSettings', 'renderSvcRows', 'renderCssRows', 'renderZoomRows', 'renderPinRows',
    'notificationDeliveryStatus', 'flushSettingsDrafts',
    'favFocusSnapshot', 'restoreFavFocus', 'configWriteErrorText', 'settingStatusNode', 'setStatusText',
    'showSettingStatus', 'clearSettingStatus', 'saveSettingFrom', 'setPinRowWriteStatus',
    'mcpEl', 'normalizeMcpDepth', 'mcpDepthText', 'mcpShortText', 'mcpConnectorStatusText', 'mcpErrorExplanation',
    'mcpExportBlockedReason', 'mcpRunHintText', 'mcpReportLines', 'mcpProgressLine', 'mcpBaseName', 'mcpServiceName',
    'mcpChatStatusText', 'mcpCoverageText', 'setMcpReport', 'renderMcpReport', 'refreshMcpConnectorStatuses',
    'mcpProblemSeverity', 'mcpReportProblemChats', 'mcpReportExtraErrors', 'mcpCodeTally',
    'mcpIsProofCode', 'mcpReportProofNote', 'mcpReportLimitValue', 'mcpReportMessages',
    'mcpChatReasonText', 'mcpFormatDuration', 'mcpReportFileCheck', 'mcpMergeFileOutcomes', 'mcpReportVerdict',
    'mcpReportSummaryLine', 'mcpReportLimitInfo', 'mcpRetryMergeNote', 'mcpAppendRetryErrors', 'mcpVerdictStyle', 'mcpChatIsOk',
    'mcpChatLimitControl',
    'mcpPanelNode', 'mcpProgressRemember', 'mcpProgressAppend', 'mcpProgressBlock', 'renderMcpRunning',
    'mcpRunningStatusLine', 'mcpRunTickerStart', 'mcpRunTickerStop',
    'mcpExportSubscribe', 'mcpExportUnsubscribe', 'mcpApplyRunControls', 'mcpSyncRunControls', 'mcpRenderRunResult',
    'mcpPlanBlockedReason', 'mcpPlanSummaryText', 'mcpPlanHintText',
    'mcpSettingsRefusalText', 'mcpSetFieldStatus', 'mcpAcceptConfirmedPlan', 'mcpApplyConfirmedPlan', 'mcpRefreshPlan',
    'mcpRefreshPlanAfterSettings',
    'mcpCommitExportSettings', 'mcpConfirmBeforeRun',
    'renderMcpSettings', 'initMcpSettings', 'pollUnread'
  ].map(extract).join('\n') + '\n' +
    coreSourceAll() + '\n' +
    source.slice(source.indexOf('const escapeHtml ='), source.indexOf('let toastTimer ='))

  await evaluate(`
    var mcpProgressOff = null;
    var mcpRunTicker = null;
    var mcpSettingsSaving = false;
    var mcpConfirmedPlan = null;
    var mcpPlanEpoch = 0;
    var mcpExportRun = { running: false, startedAt: 0, progress: [], report: null };
    var state = { activePinId: '', cfg: { selectedPinId: 'pin-mm',
      services: ['mm','tg','max','ydx'].map(id => ({ id, name: id.toUpperCase() })),
      pinned: ['mm','tg','max','ydx'].map(id => ({ id: 'pin-'+id, serviceId: id, title: 'Synthetic '+id.toUpperCase(), url: 'https://fixture.invalid/'+id })),
      columnCss: {}, zoom: {}, maxLiveViews: 5, mcpExportDir: '', mcpExportDepthDays: 7 },
      svcIcons: {}, lastMsgPreview: {}, lastMsgAt: {}, liveAct: {}, rankAct: {}, pinViews: {}, lastUsed: {} };
    window.hub = {
      saveConfig: async () => {},
      configPath: async () => '',
      getVersion: async () => '0.0.0',
      mcpChooseDir: async () => ({ canceled: true, path: '' }),
      mcpConnectorInstall: async service => ({ ok: true, entry: { tools: [] } }),
      mcpConnectorConnect: async service => ({ ok: false, code: 'CANCELLED' }),
      mcpProbe: async service => ({ ok: true, tools: [] }),
      mcpConnectorStatus: async service => ({ service, installed: false, path: null, mode: null, tools: [] }),
      mcpExport: async () => ({ ok: true, files: [], chats: [], truncated: false, errors: [] }),
      mcpCancel: async () => true,
      onMcpProgress: cb => { window.__mcpProgress = cb; return () => { window.__mcpProgress = null } }
    };
    function badgeColor() { return '#5865f2' }
    function trimPinViews() {}
    function enqueueLoad() {}
    function renderViewHead() {}
    async function queueSelectedUnread() { window.__readProbes = (window.__readProbes || 0) + 1 }
    function updateSvcBar() {}
    function toast() {}
    function applyLayout() {}
    function applyBadgeVisibility() {}
    function applyTabIcons() {}
    function applyTheme() {}
    function maxLiveViews() { return 5 }
    function localSelfcheck() { return [] }
    function fmtRowTime() { return '12:34' }
    function ensurePinView(p) { return state.pinViews[p.id] ||= Object.assign(document.createElement('div'), { executeJavaScript() {} }) }
    function pinFirstFrameGateNeeded() { return false }
    function pinFirstFrameConfirmed() { return true }
    function destroyPinView(id) { delete state.pinViews[id] }
    ${functions}
    var __schedulerCounts = { poll:0, job:0, service:0, export:0, probe:0 };
    var runUnreadJob = async (key, service, work) => { __schedulerCounts.job++; await work({}) };
    var pollUnreadService = async () => { __schedulerCounts.service++ };
    var refreshUnreadPresentation = () => {};
    var refreshSelectedUnread = async () => { __schedulerCounts.probe++ };
    var __actualPollUnread = pollUnread;
    pollUnread = async (...args) => { __schedulerCounts.poll++; return __actualPollUnread(...args) };
    window.__aboutSchedulerCheck = async () => {
      document.querySelectorAll('body > section').forEach(x => x.remove());
      const sec = document.createElement('section'); document.body.appendChild(sec);
      state.activePinId = ''; state.svcViews = {}; state.cfg.priorityPollingEnabled = false;
      state.settingsTab = ''; buildSettings(sec); await Promise.resolve();
      window.hub.mcpExport = async () => { __schedulerCounts.export++ };
      queueSelectedUnread = async () => { __schedulerCounts.probe++ };
      await pollUnread();
      const positiveControl = __schedulerCounts.poll === 1 && __schedulerCounts.job === state.cfg.services.length &&
        __schedulerCounts.service === state.cfg.services.length && state.cfg.services.length > 0;
      Object.keys(__schedulerCounts).forEach(key => { __schedulerCounts[key] = 0 });
      const switches = [];
      const originalInterval = window.setInterval;
      let intervals = 0;
      window.setInterval = (...args) => { intervals++; return originalInterval(...args) };
      for (const button of sec.querySelectorAll('.settings-tab')) {
        sec.querySelector('[data-settings-tab="about"]').click();
        button.click();
        const visible = [...sec.querySelectorAll('.settings-pane:not(.hidden)')];
        switches.push(visible.length === 1 && visible[0].dataset.settingsPane === button.dataset.settingsTab);
        await Promise.resolve();
      }
      window.setInterval = originalInterval;
      const sideEffects = { ...__schedulerCounts }; sec.remove();
      return { available:true, positiveControl, switches, sideEffects, intervals };
    };
    window.__aboutDocumentCheck = async () => {
      const parsed = new DOMParser().parseFromString(${JSON.stringify(shell)}, 'text/html');
      parsed.querySelectorAll('script').forEach(x => x.remove());
      document.body.replaceChildren(...parsed.body.childNodes);
      const sec = document.createElement('section'); sec.dataset.tab = 'settings';
      document.getElementById('content').appendChild(sec);
      state.settingsTab = ''; buildSettings(sec); await Promise.resolve();
      const nodes = [...document.querySelectorAll('[id]')], ids = nodes.map(x => x.id);
      const attrs = ['aria-labelledby','aria-describedby','aria-controls','aria-owns','aria-activedescendant'];
      const missing = [...document.querySelectorAll(attrs.map(x => '[' + x + ']').join(','))].flatMap(e =>
        attrs.flatMap(a => (e.getAttribute(a) || '').trim().split(/\\s+/).filter(Boolean).filter(id => !document.getElementById(id)).map(id => a + ':' + id)));
      const pane = sec.querySelector('[data-settings-pane="about"]'), summary = pane.querySelector('summary');
      const button = sec.querySelector('[data-settings-tab="about"]');
      const hiddenInitially = getComputedStyle(pane).display === 'none' && summary.getClientRects().length === 0;
      button.click(); const shown = getComputedStyle(pane).display !== 'none' && summary.getClientRects().length > 0 && button.textContent === 'О программе';
      sec.querySelector('[data-settings-tab="view"]').click();
      const hiddenAfter = getComputedStyle(pane).display === 'none' && summary.getClientRects().length === 0;
      return { available:true, hasMcp:!!sec.querySelector('[data-settings-pane="mcp"] [data-mcp-card]'),
        duplicate:ids.filter((id,i) => ids.indexOf(id)!==i), missing, hiddenInitially, shown, hiddenAfter };
    };
    renderChatList();
  `)
})

after(async () => {
  if (call) { try { await call('Browser.close') } catch {} }
  try { ws?.close() } catch {}
  await sleep(400)
  if (child && child.exitCode === null) child.kill()
  if (profile) { try { rmSync(profile, { recursive: true, force: true }) } catch {} }
})

test('MCP: вкладка открывается, видны четыре карточки, ползунок и кнопка выгрузки', async () => {
  const result = await evaluate(`(() => {
    const sec = document.createElement('section');
    document.body.appendChild(sec);
    window.__mcpSec = sec;
    state.cfg = {
      layout: 'tabs', theme: 'dark',
      services: [{ id: 'mm', name: 'Mattermost' }],
      pinned: [{ id: 'mcp-mm', serviceId: 'mm', title: 'Проект', url: 'https://fixture.invalid/team/channels/dev', mcpProject: '14544' }],
      columnCss: {}, zoom: {}, maxLiveViews: 5, badgeVisible: true, svcBadgeVisible: true,
      svcNameVisible: true, favBadgeAlways: false, tabIcons: false, pinBackgroundActive: false,
      favAvatarSize: 'large', favPreviewVisible: true, favPreviewLines: 2,
      mcpExportDir: 'C:/Экспорт', mcpExportDepthDays: 7
    };
    state.lastMsgPreview = {}; state.lastMsgAt = {}; state.unreadTotals = {}; state.unreadDots = {};
    state.pinAvatars = {}; state.favQuery = ''; state.activePinId = ''; state.pinViews = {}; state.settingsTab = '';
    window.__mcpStatusCalls = [];
    window.hub.mcpConnectorStatus = async service => {
      window.__mcpStatusCalls.push(service);
      return { service, installed: service === 'mm', tools: service === 'mm' ? ['mmchat_read_channel'] : [] };
    };
    buildSettings(sec);
    const tabs = [...sec.querySelectorAll('.settings-tab')].map(tab => tab.dataset.settingsTab);
    sec.querySelector('.settings-tab[data-settings-tab="mcp"]').click();
    const pane = sec.querySelector('[data-settings-pane="mcp"]');
    return {
      tabs,
      visible: [...sec.querySelectorAll('.settings-pane:not(.hidden)')].map(item => item.dataset.settingsPane),
      cards: [...pane.querySelectorAll('[data-mcp-card]')].map(card => card.dataset.mcpCard),
      headings: [...pane.querySelectorAll('[data-mcp-card] h4')].map(node => node.textContent),
      hasRange: !!pane.querySelector('#mcp-depth'),
      rangeMin: pane.querySelector('#mcp-depth').min,
      rangeMax: pane.querySelector('#mcp-depth').max,
      depthLabel: pane.querySelector('#mcp-depth-label').textContent,
      runSelector: !!document.querySelector('#mcp-export-run'),
      runDisabled: document.querySelector('#mcp-export-run').disabled,
      ydxButtonsDisabled: [...pane.querySelectorAll('[data-mcp-card="ydx"] button')].every(button => button.disabled),
      tgButtonsDisabled: [...pane.querySelectorAll('[data-mcp-card="tg"] button')].every(button => button.disabled),
      tgStatus: pane.querySelector('#mcp-status-tg').textContent,
      telegram: /Telegram|mcp-status-tg/.test(pane.textContent),
      activePinId: state.activePinId,
      pinViewCount: Object.keys(state.pinViews).length,
      readProbes: window.__readProbes || 0
    };
  })()`)
  assert.deepEqual(result.tabs, ['view', 'theme', 'services', 'chat-style', 'zoom', 'memory', 'favorites', 'mcp', 'diagnostics', 'about'])
  assert.deepEqual(result.visible, ['mcp'])
  assert.deepEqual(result.cards, ['mm', 'max', 'tg', 'ydx'])
  assert.deepEqual(result.headings, ['Mattermost', 'MAX', 'Telegram', 'Яндекс Телемост'])
  assert.equal(result.hasRange, true)
  assert.equal(result.rangeMin, '1')
  assert.equal(result.rangeMax, '30')
  assert.equal(result.depthLabel, '7 дн.')
  assert.equal(result.runSelector, true)
  assert.equal(result.runDisabled, false)
  assert.equal(result.ydxButtonsDisabled, false, 'кнопки Яндекса активны, как у mm/max')
  assert.equal(result.telegram, true)
  assert.equal(result.tgStatus, 'встроенное чтение')
  assert.equal(result.tgButtonsDisabled, true, 'у Telegram коннектора нет — кнопки выключены')

  await sleep(80)
  const statuses = await evaluate(`(() => ({
    mm: document.querySelector('#mcp-status-mm').textContent,
    max: document.querySelector('#mcp-status-max').textContent,
    tg: document.querySelector('#mcp-status-tg').textContent,
    ydx: document.querySelector('#mcp-status-ydx').textContent,
    calls: [...new Set(window.__mcpStatusCalls)].sort()
  }))()`)
  assert.equal(statuses.mm, 'готов')
  assert.equal(statuses.max, 'встроенное чтение')
  assert.equal(statuses.tg, 'встроенное чтение')
  assert.equal(statuses.ydx, 'не установлен')
  assert.deepEqual(statuses.calls, ['mm', 'ydx'])
})

test('About: отдельная вкладка содержит единственный исходный блок, не видимый в обзоре', async () => {
  const result = await evaluate(`(() => {
    const sec = document.createElement('section'); document.body.appendChild(sec);
    state.settingsTab = ''; buildSettings(sec);
    const box = sec.querySelector('.about-box');
    const pane = sec.querySelector('[data-settings-pane="about"]');
    return { tabs: [...sec.querySelectorAll('.settings-tab')].map(x => x.dataset.settingsTab),
      boxes: sec.querySelectorAll('.about-box').length, hasPane: !!pane,
      inside: !!pane && pane.contains(box), hiddenInitially: !!pane && pane.classList.contains('hidden'),
      summary: box?.querySelector('summary')?.textContent };
  })()`)
  assert.ok(result.tabs.includes('about'), 'about tab exists')
  assert.equal(result.boxes, 1)
  assert.equal(result.hasPane, true)
  assert.equal(result.inside, true)
  assert.equal(result.hiddenInitially, true)
  assert.equal(result.summary, 'Как пользоваться')
})

test('About: keyboard activation and dynamic version', async () => {
  const stateBefore = await evaluate(`(() => {
    const scroll = { x: scrollX, y: scrollY };
    const sec = document.createElement('section'); document.body.appendChild(sec); window.__aboutSec = sec;
    state.settingsTab = '';
    window.hub.getVersion = async () => '7.8.9';
    buildSettings(sec);
    const button = sec.querySelector('[data-settings-tab="about"]');
    button.focus();
    return { focused: document.activeElement === button, scroll, config: JSON.stringify(state.cfg), active: state.activePinId, views: Object.keys(state.pinViews), probes: window.__readProbes || 0 };
  })()`)
  assert.equal(stateBefore.focused, true)
  const key = async (name, code, windowsVirtualKeyCode) => {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode })
    if (name === 'Enter' || name === ' ') await call('Input.dispatchKeyEvent', { type: 'char', key: name, code, text: name === 'Enter' ? String.fromCharCode(13) : ' ', windowsVirtualKeyCode })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode })
  }
  await key('Enter', 'Enter', 13)
  const selected = await evaluate(`(() => {
    const sec = window.__aboutSec;
    const button = sec.querySelector('[data-settings-tab="about"]');
    const pane = sec.querySelector('[data-settings-pane="about"]');
    return { selected: button.getAttribute('aria-selected'), visible: !pane.classList.contains('hidden'), version: sec.querySelector('#about-version').textContent };
  })()`)
  assert.deepEqual(selected, { selected: 'true', visible: true, version: 'v7.8.9' })
  await evaluate(`window.__aboutSec.querySelector('[data-settings-pane="about"] summary').focus()`)
  await key(' ', 'Space', 32)
  assert.equal(await evaluate(`window.__aboutSec.querySelector('[data-settings-pane="about"] details').open`), true)
  await key('Enter', 'Enter', 13)
  assert.equal(await evaluate(`window.__aboutSec.querySelector('[data-settings-pane="about"] details').open`), false)
  const after = await evaluate(`({ config: JSON.stringify(state.cfg), active: state.activePinId, views: Object.keys(state.pinViews), probes: window.__readProbes || 0 })`)
  assert.deepEqual(after, { config: stateBefore.config, active: stateBefore.active, views: stateBefore.views, probes: stateBefore.probes })
  await evaluate(`window.__aboutSec.remove(); window.scrollTo(${stateBefore.scroll.x}, ${stateBefore.scroll.y})`)
})

test('MCP: переключение вкладки не смещает геометрию списка избранного', async () => {
  const result = await evaluate(`(() => {
    const sec = window.__mcpSec;
    const rect = node => { const box = node.getBoundingClientRect(); return { top: box.top, left: box.left, width: box.width, height: box.height } };
    const list = document.getElementById('chat-list');
    const row = document.querySelector('.chat-row');
    sec.querySelector('.settings-tab[data-settings-tab="view"]').click();
    const before = { list: rect(list), row: rect(row) };
    const activeBefore = state.activePinId;
    const probesBefore = window.__readProbes || 0;
    sec.querySelector('.settings-tab[data-settings-tab="mcp"]').click();
    const after = { list: rect(list), row: rect(row) };
    return { before, after, activeBefore, activeAfter: state.activePinId,
      pinViewCount: Object.keys(state.pinViews).length, probesBefore, probesAfter: window.__readProbes || 0 };
  })()`)
  assert.deepEqual(result.after, result.before, 'геометрия списка и строки не меняется')
  assert.equal(result.activeAfter, result.activeBefore)
  assert.equal(result.pinViewCount, 0)
  assert.equal(result.probesAfter, result.probesBefore)
})

test('MCP: у поля глубины и кнопки выбора папки есть доступные имена', async () => {
  const labels = await evaluate(`(() => {
    const pane = document.querySelector('[data-settings-pane="mcp"]');
    const choose = pane.querySelector('#mcp-choose-dir');
    const range = pane.querySelector('#mcp-depth');
    const rangeLabel = pane.querySelector('label[for="mcp-depth"]');
    const dirLabel = pane.querySelector('label[for="mcp-export-dir"]');
    range.focus();
    return {
      chooseAria: choose.getAttribute('aria-label'),
      chooseText: choose.textContent,
      rangeLabel: rangeLabel ? rangeLabel.textContent : '',
      rangeValueText: range.getAttribute('aria-valuetext'),
      dirLabel: dirLabel ? dirLabel.textContent : '',
      rangeFocused: document.activeElement === range
    };
  })()`)
  assert.ok(labels.chooseAria && labels.chooseAria.length > 0, 'у кнопки выбора папки есть aria-label')
  assert.match(labels.chooseText, /Выбрать папку/)
  assert.equal(labels.rangeLabel, 'Глубина выгрузки')
  assert.equal(labels.rangeValueText, '7 дн.')
  assert.equal(labels.dirLabel, 'Папка выгрузки')
  assert.equal(labels.rangeFocused, true)

  const tree = await call('Accessibility.getFullAXTree')
  const slider = tree.nodes.find(node => node.role?.value === 'slider')
  const button = tree.nodes.find(node => node.role?.value === 'button' && /Выбрать папку/.test(node.name?.value || ''))
  assert.ok(slider, 'в дереве доступности есть ползунок')
  assert.equal(slider.name?.value, 'Глубина выгрузки')
  assert.ok(button, 'в дереве доступности есть кнопка выбора папки')
})

async function aboutKey(key, code, windowsVirtualKeyCode) {
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode })
  if (key === 'Enter' || key === ' ') await call('Input.dispatchKeyEvent', { type: 'char', key, code, text: key === 'Enter' ? String.fromCharCode(13) : ' ', windowsVirtualKeyCode })
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode })
}

async function aboutSetup() {
  return evaluate(`(async () => {
    document.querySelectorAll('body > section').forEach(x => x.remove());
    const sec = document.createElement('section'); document.body.appendChild(sec); window.__hardAbout = sec;
    state.settingsTab = ''; window.hub.getVersion = async () => '91.2.3';
    buildSettings(sec); await Promise.resolve();
    return sec.querySelector('#about-version')?.textContent;
  })()`)
}

test('About hardening: target AX, IDs and hidden inactive content', async () => {
  assert.equal(await aboutSetup(), 'v91.2.3')
  const initial = await evaluate(`(() => {
    const s = window.__hardAbout, ids = [...s.querySelectorAll('[id]')].map(e => e.id);
    const refs = [...s.querySelectorAll('[aria-labelledby],[aria-describedby],[aria-controls]')].flatMap(e => ['aria-labelledby','aria-describedby','aria-controls'].flatMap(a => (e.getAttribute(a) || '').split(/\\s+/).filter(Boolean)));
    return { boxes:s.querySelectorAll('.about-box').length, versions:s.querySelectorAll('#about-version').length,
      duplicate: ids.filter((id,i) => ids.indexOf(id)!==i), missing: refs.filter(id => !document.getElementById(id)),
      hidden:getComputedStyle(s.querySelector('[data-settings-pane="about"]')).display };
  })()`)
  assert.deepEqual(initial, { boxes: 1, versions: 1, duplicate: [], missing: [], hidden: 'none' })
  const { root } = await call('DOM.getDocument', { depth: -1 })
  const query = async selector => (await call('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId
  const button = await query('[data-settings-tab="about"]')
  const summary = await query('[data-settings-pane="about"] summary')
  const btnAX = (await call('Accessibility.getPartialAXTree', { nodeId: button, fetchRelatives: false })).nodes[0]
  assert.equal(btnAX.role.value, 'tab')
  assert.equal(btnAX.name.value, 'О программе')
  const hiddenAX = (await call('Accessibility.getPartialAXTree', { nodeId: summary, fetchRelatives: false })).nodes[0]
  assert.equal(hiddenAX.ignored, true)
  await evaluate(`window.__hardAbout.querySelector('[data-settings-tab="about"]').click()`)
  const summaryAX = (await call('Accessibility.getPartialAXTree', { nodeId: summary, fetchRelatives: false })).nodes[0]
  assert.equal(summaryAX.ignored, false)
  assert.equal(summaryAX.name.value, 'Как пользоваться')
  await evaluate(`window.__hardAbout.remove()`)
})

test('About hardening: CDP traversal, keyboard and narrow themes', async () => {
  await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 760, deviceScaleFactor: 1, mobile: false })
  await aboutSetup()
  for (const theme of ['dark', 'light']) {
    await evaluate(`(() => { document.body.classList.toggle('theme-light', ${theme === 'light'}); const s=window.__hardAbout; s.querySelector('[data-settings-tab="view"]').click(); s.tabIndex=-1; s.focus(); })()`)
    let found = false
    for (let i=0; i<20; i++) {
      await aboutKey('Tab', 'Tab', 9)
      const focused = await evaluate(`(() => { const s=window.__hardAbout,e=document.activeElement; return { inside:s.contains(e), about:e===s.querySelector('[data-settings-tab="about"]') } })()`)
      assert.equal(focused.inside, true, 'Tab remains in target settings until About')
      if (focused.about) { found = true; break }
    }
    assert.equal(found, true, 'About is reached by Tab')
    const geometry = await evaluate(`(() => {
      const s=window.__hardAbout, b=s.querySelector('[data-settings-tab="about"]'), bar=b.parentElement, r=b.getBoundingClientRect(), br=bar.getBoundingClientRect(), st=getComputedStyle(b);
      return { overflow:bar.scrollWidth>bar.clientWidth, within:r.left>=br.left-1&&r.right<=br.right+1, inViewport:r.left>=0&&r.right<=innerWidth, focus:document.activeElement===b, outline:st.outlineStyle, outlineWidth:st.outlineWidth, shadow:st.boxShadow, color:st.color, background:st.backgroundColor };
    })()`)
    assert.equal(geometry.overflow, true)
    assert.equal(geometry.within && geometry.inViewport && geometry.focus, true)
    assert.ok((geometry.outline !== 'none' && geometry.outlineWidth !== '0px') || geometry.shadow !== 'none', 'focused button has visible CSS focus')
    assert.notEqual(geometry.color, geometry.background)
    await aboutKey(theme === 'dark' ? 'Enter' : ' ', theme === 'dark' ? 'Enter' : 'Space', theme === 'dark' ? 13 : 32)
    assert.equal(await evaluate(`window.__hardAbout.querySelector('[data-settings-tab="about"]').getAttribute('aria-selected')`), 'true')
    await aboutKey('Tab','Tab',9)
    const summary = await evaluate(`(() => { const s=window.__hardAbout,e=document.activeElement,r=e.getBoundingClientRect(),c=getComputedStyle(e); return { target:s.contains(e)&&e===s.querySelector('[data-settings-pane="about"] summary'), visible:r.width>0&&r.height>0&&r.left>=0&&r.right<=innerWidth, focus:e.matches(':focus-visible'), color:c.color, background:getComputedStyle(s.querySelector('.about-box')).backgroundColor }; })()`)
    assert.equal(summary.target && summary.visible && summary.focus, true)
    assert.notEqual(summary.color, summary.background)
    await aboutKey('Enter','Enter',13)
    assert.equal(await evaluate(`window.__hardAbout.querySelector('details').open`), true)
    await aboutKey(' ','Space',32)
    assert.equal(await evaluate(`window.__hardAbout.querySelector('details').open`), false)
  }
  await evaluate(`window.__hardAbout.remove(); document.body.classList.remove('theme-light')`)
  await call('Emulation.setDeviceMetricsOverride', { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false })
})

test('About hardening: versions rebuild fallback and switches do not trigger work', async () => {
  await aboutSetup()
  const result = await evaluate(`(async () => {
    const s=window.__hardAbout; await Promise.resolve();
    const v1=s.querySelector('#about-version').textContent;
    const counts={save:0,export:0,probe:0,view:0};
    window.hub.saveConfig=async()=>{counts.save++}; window.hub.mcpExport=async()=>{counts.export++};
    queueSelectedUnread=async()=>{counts.probe++}; ensurePinView=()=>{counts.view++};
    const before={cfg:JSON.stringify(state.cfg),active:state.activePinId,views:Object.keys(state.pinViews)};
    const control=s.querySelector('[data-settings-pane="view"] input[type="checkbox"]'); control.checked=!control.checked; const checked=control.checked;
    s.querySelector('[data-settings-tab="about"]').click(); const details=s.querySelector('[data-settings-pane="about"] details'); details.open=true;
    const switches=[...s.querySelectorAll('.settings-tab')].map(button=>{button.click(); const visible=[...s.querySelectorAll('.settings-pane:not(.hidden)')];return visible.length===1&&visible[0].dataset.settingsPane===button.dataset.settingsTab&&button.getAttribute('aria-selected')==='true'});
    s.querySelector('[data-settings-tab="view"]').click(); s.querySelector('[data-settings-tab="about"]').click();
    const preserved=details.open&&control.checked===checked;
    const after={cfg:JSON.stringify(state.cfg),active:state.activePinId,views:Object.keys(state.pinViews)};
    state.settingsTab='about'; window.hub.getVersion=async()=> '11.22.33'; buildSettings(s); await Promise.resolve();
    const v2=s.querySelector('#about-version').textContent, rebuilt=s.querySelector('.settings-tab.active').dataset.settingsTab;
    state.settingsTab='unknown'; window.hub.getVersion=async()=>{throw new Error('fixture')}; buildSettings(s); await Promise.resolve(); await Promise.resolve();
    const fallback=s.querySelector('.settings-tab.active').dataset.settingsTab, rejected=s.querySelector('#about-version').textContent;
    s.querySelector('[data-settings-tab="about"]').click(); const usable=s.querySelector('.settings-tab.active').dataset.settingsTab;
    return {v1,v2,rebuilt,fallback,rejected,usable,switches,preserved,before,after,counts};
  })()`)
  assert.equal(result.v1, 'v91.2.3'); assert.equal(result.v2, 'v11.22.33')
  assert.equal(result.rebuilt, 'about'); assert.equal(result.fallback, 'view'); assert.equal(result.rejected, ''); assert.equal(result.usable, 'about')
  assert.ok(result.switches.every(Boolean)); assert.equal(result.preserved, true); assert.deepEqual(result.after, result.before)
  assert.deepEqual(result.counts, { save:0, export:0, probe:0, view:0 })
  await evaluate(`window.__hardAbout.remove()`)
})

test('About follow-up: actual scheduler is instrumented and tab selection triggers no work', async () => {
  const result = await evaluate(`(async () => {
    if (typeof window.__aboutSchedulerCheck !== 'function') return { available: false };
    return await window.__aboutSchedulerCheck();
  })()`)
  assert.equal(result.available, true, 'production pollUnread scheduler instrumentation is installed')
  assert.equal(result.positiveControl, true, 'real scheduler reaches the service job')
  assert.deepEqual(result.sideEffects, { poll: 0, job: 0, service: 0, export: 0, probe: 0 })
  assert.equal(result.intervals, 0, 'tab selection schedules no intervals')
  assert.equal(result.switches.length, 10)
  assert.ok(result.switches.every(Boolean))
})

test('About follow-up: full settings document has unique IDs and resolved ARIA references', async () => {
  const result = await evaluate(`(async () => {
    if (typeof window.__aboutDocumentCheck !== 'function') return { available: false };
    return await window.__aboutDocumentCheck();
  })()`)
  assert.equal(result.available, true, 'full production shell document fixture is installed')
  assert.equal(result.hasMcp, true)
  assert.deepEqual(result.duplicate, [])
  assert.deepEqual(result.missing, [])
  assert.equal(result.hiddenInitially, true)
  assert.equal(result.shown, true)
  assert.equal(result.hiddenAfter, true)
  const { root: documentRoot } = await call('DOM.getDocument', { depth: -1 })
  const button = (await call('DOM.querySelector', { nodeId: documentRoot.nodeId, selector: '[data-settings-tab="about"]' })).nodeId
  const summary = (await call('DOM.querySelector', { nodeId: documentRoot.nodeId, selector: '[data-settings-pane="about"] summary' })).nodeId
  const buttonAX = (await call('Accessibility.getPartialAXTree', { nodeId: button, fetchRelatives: false })).nodes[0]
  assert.equal(buttonAX.role.value, 'tab')
  assert.equal(buttonAX.name.value, 'О программе')
  assert.equal((await call('Accessibility.getPartialAXTree', { nodeId: summary, fetchRelatives: false })).nodes[0].ignored, true)
  await evaluate(`document.querySelector('[data-settings-tab="about"]').click()`)
  const summaryAX = (await call('Accessibility.getPartialAXTree', { nodeId: summary, fetchRelatives: false })).nodes[0]
  assert.equal(summaryAX.ignored, false)
  assert.equal(summaryAX.name.value, 'Как пользоваться')
})
