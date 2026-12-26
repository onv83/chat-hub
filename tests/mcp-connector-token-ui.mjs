// tests/mcp-connector-token-ui.mjs — панель «Выгрузка чатов»: кнопка «Ввести
// токен», чипы состояния и диалог проверки токена.
//
// Синтетика: DOM из index.html, функции — реальный renderer.js в vm, window.hub
// подменён. Ни Electron, ни сети, ни реальных токенов: значения в тестах
// синтетические.
//
// Запуск: node --test tests/mcp-connector-token-ui.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadRenderer, makeState } from './app-ui-harness.mjs'

const PANEL_FUNCTIONS = [
  'renderMcpSettings', 'initMcpSettings', 'refreshMcpConnectorStatuses',
  'showConnectorTokenDialog', 'applyMcpConnectorChip'
]

// Панель собирается теми же функциями, что и в приложении. Константы верхнего
// уровня (состояние прогона) задаются явно: в renderer.js это module-level.
function panel(hubOverrides = {}) {
  const sb = loadRenderer({
    state: makeState({ cfg: { mcpExportDir: 'C:/out', mcpExportDepthDays: 30, mcpExportAll: false, mcpExportChatMessageLimit: 200 } }),
    functions: PANEL_FUNCTIONS,
    consts: ['MCP_CHAT_MESSAGE_LIMIT_SAVED', 'MCP_CHAT_MESSAGE_LIMIT_UNSAVED']
  })
  const ctx = sb.ctx
  ctx.mcpExportRun = { running: false, startedAt: 0, progress: [], progressRepeat: null, report: null, runId: null, reattached: false, busyElsewhere: false }
  ctx.mcpSettingsSaving = false
  ctx.mcpConfirmedPlan = null
  ctx.mcpPlanEpoch = 0
  ctx.mcpProgressOff = null
  ctx.mcpRunTicker = null
  Object.assign(sb.win.hub, {
    mcpChooseDir: async () => ({ canceled: true, path: '' }),
    mcpConnectorStatus: async service => ({ service, installed: true, path: 'C:/mcp/run', mode: 'existing', tools: ['mmchat_whoami'] }),
    mcpConnectorTokenStatus: async service => ({ ok: true, service, present: false, protection: 'dpapi', warning: '', user: '' })
  }, hubOverrides)
  const sec = sb.doc.createElement('section')
  const host = sb.doc.createElement('div')
  host.id = 'mcp-rows'
  sec.appendChild(host)
  sb.doc.getElementById('content').appendChild(sec)
  ctx.renderMcpSettings(host)
  ctx.initMcpSettings(sec)
  return { sb, ctx, host, sec, doc: sb.doc }
}

const settle = async (times = 24) => {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => setImmediate(resolve))
}

test('панель: одна кнопка «Подключить» у Mattermost и Яндекса, редкие действия под «Дополнительно»', async () => {
  const { host } = panel()
  // Редкие действия не исчезли, но спрятаны под «Дополнительно…».
  for (const service of ['mm', 'ydx']) {
    assert.equal(host.querySelector('.mcp-advanced') !== null, true, service + ': блок «Дополнительно»')
    assert.equal(host.querySelector('#mcp-install-' + service) !== null, true, service + ': установка')
    assert.equal(host.querySelector('#mcp-connect-' + service) !== null, true, service + ': подключение')
    assert.equal(host.querySelector('#mcp-probe-' + service) !== null, true, service + ': проверка')
    const token = host.querySelector('#mcp-token-' + service)
    assert.equal(token !== null, true, service + ': кнопка подключения')
    assert.equal(token.textContent, 'Подключить')
    assert.match(token.className, /primary/)
    const hint = host.querySelector('#mcp-token-hint-' + service)
    assert.equal(hint !== null, true, service + ': подсказка под карточкой')
    assert.match(hint.textContent, /не попадает|отдельно от настроек/i)
  }
  // Встроенные источники токена не требуют — кнопки нет.
  assert.equal(host.querySelector('#mcp-token-tg'), null)
  assert.equal(host.querySelector('#mcp-token-max'), null)
})

test('чипы: «Не установлен», «Нужен токен», «Подключён: <user>», «Ошибка: <code>», «Встроенное чтение»', async () => {
  const statuses = {
    mm: { service: 'mm', installed: true, path: 'C:/mcp/mm', mode: 'existing', tools: ['mmchat_whoami'] },
    ydx: { service: 'ydx', installed: true, path: 'C:/mcp/ydx', mode: 'existing', tools: ['favorite_chats_list'] }
  }
  const tokens = {
    mm: { ok: true, present: false, protection: 'dpapi', warning: '', user: '' },
    ydx: { ok: true, present: true, protection: 'file', warning: 'SECRETS_PLAINTEXT', user: 'demo-user' }
  }
  const { host, ctx } = panel({
    mcpConnectorStatus: async service => statuses[service],
    mcpConnectorTokenStatus: async service => tokens[service]
  })
  await settle()
  assert.equal(host.querySelector('#mcp-status-mm').textContent, 'Нужен токен')
  assert.match(host.querySelector('#mcp-status-mm').className, /mcp-status-warn/)
  assert.equal(host.querySelector('#mcp-status-ydx').textContent, 'Подключён: demo-user')
  assert.match(host.querySelector('#mcp-status-ydx').className, /mcp-status-ok/)
  assert.equal(host.querySelector('#mcp-status-tg').textContent, 'Встроенное чтение')
  assert.equal(host.querySelector('#mcp-status-max').textContent, 'Встроенное чтение')

  // Не установлен и ошибка реестра — разные состояния.
  statuses.mm = { service: 'mm', installed: false, path: null, mode: null, tools: [] }
  ctx.refreshMcpConnectorStatuses(host)
  await settle()
  assert.equal(host.querySelector('#mcp-status-mm').textContent, 'Не установлен')
  statuses.mm = { service: 'mm', installed: false, path: null, mode: null, tools: [], code: 'REGISTRY_INVALID' }
  ctx.refreshMcpConnectorStatuses(host)
  await settle()
  assert.equal(host.querySelector('#mcp-status-mm').textContent, 'Ошибка: REGISTRY_INVALID')
  assert.match(host.querySelector('#mcp-status-mm').className, /mcp-status-err/)
})

test('диалог: три шага, скрытое поле с «Показать», кнопка проверки и заметка о хранении', async () => {
  const { host, doc } = panel()
  host.querySelector('#mcp-token-mm').click()
  await settle()
  const dialog = doc.getElementById('connector-token-dialog')
  assert.equal(dialog !== null, true, 'диалог открыт')
  assert.equal(dialog.getAttribute('role'), 'dialog')
  assert.match(dialog.querySelector('h2').textContent, /Mattermost/)
  const steps = dialog.querySelectorAll('.connector-token-steps li')
  assert.equal(steps.length, 3, 'три шага, где взять токен')
  assert.match(steps.map(item => item.textContent).join(' '), /MMAUTHTOKEN/)
  assert.match(steps.map(item => item.textContent).join(' '), /Cookies/)
  const input = dialog.querySelector('#connector-token-input')
  assert.equal(input.type, 'password', 'поле скрыто по умолчанию')
  assert.match(input.placeholder, /MMAUTHTOKEN/)
  const reveal = dialog.querySelectorAll('.connector-token-field button')[0]
  assert.equal(reveal.textContent, 'Показать')
  reveal.click()
  assert.equal(input.type, 'text', '«Показать» раскрывает значение')
  assert.equal(reveal.textContent, 'Скрыть')
  const buttons = dialog.querySelectorAll('.annotation-dialog-actions button')
  assert.deepEqual(buttons.map(item => item.textContent), ['Отмена', 'Проверить и сохранить'])
  assert.match(dialog.querySelector('.connector-token-note').textContent, /DPAPI|0600/)
})

test('диалог: успешная проверка показывает пользователя, очищает поле и переключает кнопку на «Готово»', async () => {
  const calls = []
  const { host, doc } = panel({
    mcpConnectorTokenSet: async (service, token) => {
      calls.push([service, token])
      return { ok: true, protection: 'dpapi', warning: '', user: 'demo-user' }
    }
  })
  host.querySelector('#mcp-token-ydx').click()
  await settle()
  const dialog = doc.getElementById('connector-token-dialog')
  const input = dialog.querySelector('#connector-token-input')
  input.value = 'synthetic-yandex-token'
  dialog.querySelectorAll('.annotation-dialog-actions button')[1].click()
  await settle()
  assert.deepEqual(calls, [['ydx', 'synthetic-yandex-token']], 'значение уходит одним вызовом в main')
  const statusLine = dialog.querySelector('.connector-token-status')
  assert.match(statusLine.textContent, /Проверка пройдена/)
  assert.match(statusLine.textContent, /demo-user/)
  assert.match(statusLine.className, /connector-token-status-ok/)
  assert.equal(input.value, '', 'поле очищено после сохранения')
  assert.equal(dialog.querySelectorAll('.annotation-dialog-actions button')[1].textContent, 'Готово')
})

test('диалог: отказ 401 и отсутствие коннектора объясняются понятными словами', async () => {
  const { host, doc } = panel({
    mcpConnectorTokenSet: async () => ({ ok: false, code: 'TOKEN_REJECTED', message: 'HTTP 401: unauthorized' })
  })
  host.querySelector('#mcp-token-mm').click()
  await settle()
  let dialog = doc.getElementById('connector-token-dialog')
  dialog.querySelector('#connector-token-input').value = 'expired-token'
  dialog.querySelectorAll('.annotation-dialog-actions button')[1].click()
  await settle()
  let statusLine = dialog.querySelector('.connector-token-status')
  assert.match(statusLine.textContent, /401/)
  assert.match(statusLine.textContent, /Токен не принят/)
  assert.match(statusLine.className, /connector-token-status-err/)
  // Отмена закрывает диалог; следующий открывается с чистым статусом.
  dialog.querySelectorAll('.annotation-dialog-actions button')[0].click()
  await settle()
  assert.equal(doc.getElementById('connector-token-dialog'), null, 'диалог закрыт')

  const missing = panel({
    mcpConnectorTokenSet: async () => ({ ok: false, code: 'CONNECTOR_MISSING' })
  })
  missing.host.querySelector('#mcp-token-mm').click()
  await settle()
  dialog = missing.doc.getElementById('connector-token-dialog')
  dialog.querySelector('#connector-token-input').value = 'any-token'
  dialog.querySelectorAll('.annotation-dialog-actions button')[1].click()
  await settle()
  assert.match(dialog.querySelector('.connector-token-status').textContent, /Установить\/Обновить/)
})

test('диалог: пустое поле не отправляется в main', async () => {
  const calls = []
  const { host, doc } = panel({
    mcpConnectorTokenSet: async (service, token) => { calls.push([service, token]); return { ok: true } }
  })
  host.querySelector('#mcp-token-mm').click()
  await settle()
  const dialog = doc.getElementById('connector-token-dialog')
  dialog.querySelectorAll('.annotation-dialog-actions button')[1].click()
  await settle()
  assert.deepEqual(calls, [], 'пустой токен не уходит в main')
  assert.match(dialog.querySelector('.connector-token-status').textContent, /пустое/i)
})
