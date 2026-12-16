'use strict'

// P3-04: локальная проверка поставки. Три факта без внешних сервисов и без сети:
//   1) версия приходит из main (app.getVersion()), а не из renderer-а;
//   2) модули экспорта действительно загружаются из каталога приложения;
//   3) синтетическая выгрузка проходит полный путь рендера, записи и проверки
//      целостности на фикстуре — коннекторы и мессенджеры не вызываются.
//
// Модуль намеренно не требует electron: его можно запустить и в упакованном
// приложении, и в обычном node-тесте. Наружу отдаются только счётчики, коды и
// хеш синтетического файла — без текста сообщений и без путей пользователя.

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// Ровно тот набор модулей, который участвует в выгрузке в Markdown. Список
// фиксирован: проверка не должна «находить» модуль, которого нет в поставке.
const MODULE_IDS = Object.freeze([
  'core/plan',
  'core/markdown',
  'core/write',
  'core/export-integrity',
  'core/coverage',
  'core/dedupe',
  'core/message-order',
  'core/chat-limit',
  'bridge/report',
  'adapters/index'
])

const EXPECTED_FUNCTIONS = Object.freeze({
  'core/plan': ['buildManifest', 'singleChatManifest', 'selectedChatRefs'],
  'core/markdown': ['renderProjectFile', 'fileName'],
  'core/write': ['writeFileAtomic'],
  'core/export-integrity': ['verifyFileIntegrity', 'parseMarkdownSections'],
  'core/coverage': ['classifyCoverage'],
  'core/dedupe': ['dedupeMessages'],
  'core/message-order': ['orderChatMessages'],
  'core/chat-limit': ['applyChatMessageLimit'],
  'bridge/report': ['buildReport'],
  'adapters/index': ['mm', 'max', 'ydx']
})

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function loadModules(appRoot) {
  const loaded = []
  for (const id of MODULE_IDS) {
    const file = path.join(appRoot, 'mcp-export', ...id.split('/')) + '.js'
    const moduleExports = require(file)
    if (!moduleExports || typeof moduleExports !== 'object') throw new Error(`MODULE_EMPTY: ${id}`)
    for (const name of EXPECTED_FUNCTIONS[id] || []) {
      if (moduleExports[name] === undefined) throw new Error(`MODULE_EXPORT_MISSING: ${id}#${name}`)
    }
    loaded.push(id)
  }
  return loaded
}

// Синтетический чат: только локальные данные, фиксированные даты и ID.
// сервис mm указан как метка источника; адаптер и сеть не вызываются.
function syntheticSection() {
  const messages = [
    { messageId: 'qa-0001', timestamp: '2026-12-16T09:00:00.000Z', author: 'QA', text: 'Проверка поставки: первое сообщение' },
    { messageId: 'qa-0002', timestamp: '2026-12-16T09:01:00.000Z', author: 'QA', text: 'Проверка поставки: второе сообщение' },
    { messageId: 'qa-0003', timestamp: '2026-12-16T09:02:00.000Z', author: 'QA', text: 'Проверка поставки: третье сообщение' }
  ]
  return {
    pinId: 'release-check',
    service: 'mm',
    title: 'Проверка поставки',
    url: 'https://example.invalid/release-check',
    timezone: 'UTC',
    coverage: 'full',
    from: messages[0].timestamp,
    to: messages[messages.length - 1].timestamp,
    messages
  }
}

function syntheticExport(appRoot, tempParent) {
  const modules = {
    markdown: require(path.join(appRoot, 'mcp-export', 'core', 'markdown.js')),
    write: require(path.join(appRoot, 'mcp-export', 'core', 'write.js')),
    integrity: require(path.join(appRoot, 'mcp-export', 'core', 'export-integrity.js')),
    report: require(path.join(appRoot, 'mcp-export', 'bridge', 'report.js'))
  }
  const parent = tempParent || os.tmpdir()
  fs.mkdirSync(parent, { recursive: true })
  const dir = fs.mkdtempSync(path.join(parent, 'chathub-delivery-check-'))
  try {
    const section = syntheticSection()
    const exportedAt = new Date().toISOString()
    const text = modules.markdown.renderProjectFile({
      project: 'release-check',
      exportedAt,
      depthDays: 1,
      chatSections: [section],
      chatResults: [],
      sourceKind: 'project',
      scope: 'recent',
      pinProject: '',
      pinAnnotation: ''
    })
    const target = modules.write.writeFileAtomic(dir, 'release-check.md', text)
    const written = fs.readFileSync(target)
    const readBack = written.toString('utf8')
    const integrity = modules.integrity.verifyFileIntegrity({ text: readBack, sections: [section] })
    const parsed = modules.integrity.parseMarkdownSections(readBack)
    const rows = parsed.length === 1 ? parsed[0].rows : -1
    const fileSha256 = sha256(written)
    const report = modules.report.buildReport({
      exportedAt,
      files: [{ project: 'release-check', path: 'release-check.md', count: section.messages.length, sha256: fileSha256 }],
      chats: [{ pinId: section.pinId, service: section.service, status: 'ok', coverage: 'full', count: section.messages.length, undated: 0 }],
      errors: [],
      notes: []
    })
    return {
      messages: section.messages.length,
      rows,
      fileSha256,
      integrityOk: integrity.ok === true && integrity.codes.length === 0,
      integrityCodes: integrity.codes.slice(),
      reportOk: report.ok === true,
      reportFiles: report.files.length
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function runDeliveryCheck({ appRoot = __dirname, version = '', tempRoot = '' } = {}) {
  if (typeof appRoot !== 'string' || !appRoot) return { ok: false, code: 'APP_ROOT_INVALID' }
  if (typeof version !== 'string' || !version) return { ok: false, code: 'VERSION_MISSING' }
  let modules
  try {
    modules = loadModules(appRoot)
  } catch (error) {
    return { ok: false, code: 'MODULE_LOAD_FAILED', detail: String(error && error.message || '').slice(0, 200) }
  }
  let exported
  try {
    exported = syntheticExport(appRoot, tempRoot)
  } catch (error) {
    return { ok: false, code: 'SYNTHETIC_EXPORT_FAILED', detail: String(error && error.message || '').slice(0, 200) }
  }
  const ok = exported.integrityOk === true && exported.reportOk === true && exported.rows === exported.messages
  return {
    ok,
    code: ok ? 'DELIVERY_CHECK_OK' : 'SYNTHETIC_EXPORT_MISMATCH',
    version,
    scope: 'synthetic-local',
    externalServices: false,
    modules: { count: modules.length, ids: modules },
    export: exported
  }
}

module.exports = { runDeliveryCheck, MODULE_IDS, EXPECTED_FUNCTIONS }
