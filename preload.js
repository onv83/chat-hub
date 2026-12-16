const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('hub', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (cfg) => ipcRenderer.invoke('config:save', cfg),
  configPath: () => ipcRenderer.invoke('config:path'),
  reportTelemostConnection: (payload) => ipcRenderer.invoke('diagnostics:telemost-connection', payload),
  getVersion: () => ipcRenderer.invoke('app:version'),
  // P3-04: локальная проверка поставки (версия, загрузка модулей, синтетическая
  // выгрузка). Аргументов не принимает; канал включается только при сборке.
  deliveryCheck: () => ipcRenderer.invoke('app:delivery-check'),
  setThemeSource: (src) => ipcRenderer.invoke('theme:set-source', src),
  isWinFocused: () => ipcRenderer.invoke('win:focused'),
  // санированный снимок памяти сервисов; аргументы не принимаются
  getServiceMemoryMetrics: () => ipcRenderer.invoke('service-memory:metrics'),
  // роль и экземпляр уже привязанного гостя (service/pin/export) — только
  // подсказка для выбора жертвы; main сам проверяет принадлежность и сессию
  registerWebviewInstance: (payload) => ipcRenderer.invoke('webview:register', payload),
  // MCP-экспорт: пути и список чатов не передаются — main собирает manifest сам
  mcpChooseDir: () => ipcRenderer.invoke('mcp:choose-dir'),
  mcpOpenDir: () => ipcRenderer.invoke('mcp:open-dir'),
  mcpConnectorStatus: (service) => ipcRenderer.invoke('mcp:connector-status', service),
  mcpConnectorInstall: (service) => ipcRenderer.invoke('mcp:connector-install', service),
  mcpConnectorConnect: (service) => ipcRenderer.invoke('mcp:connector-connect', service),
  mcpProbe: (service) => ipcRenderer.invoke('mcp:probe', service),
  mcpExport: (scope) => scope === undefined ? ipcRenderer.invoke('mcp:export') : ipcRenderer.invoke('mcp:export', scope),
  // P1-02: краткий план и подтверждение пути/охвата живут в main; renderer
  // получает готовые значения и возвращает только ревизию.
  mcpExportPlan: (scope) => scope === undefined ? ipcRenderer.invoke('mcp:export-plan') : ipcRenderer.invoke('mcp:export-plan', scope),
  mcpSaveExportSettings: (patch) => ipcRenderer.invoke('mcp:export-settings', patch),
  mcpQaTgPlan: (scope) => ipcRenderer.invoke('mcp:qa-tg-plan', scope),
  mcpCancel: (runId) => runId === undefined ? ipcRenderer.invoke('mcp:cancel') : ipcRenderer.invoke('mcp:cancel', runId),
  // P2-04: статус активного запуска принадлежит окну-владельцу. Нужен после
  // перезагрузки оболочки, чтобы восстановить «Выгрузка идёт…» и не запустить
  // второй экспорт поверх работающего.
  mcpExportStatus: () => ipcRenderer.invoke('mcp:export-status'),
  // Встроенный TG/MAX-префетч сообщает только служебные счётчики; main
  // дополнительно проверяет shell sender и активный экспорт.
  mcpPrefetchProgress: (payload) => ipcRenderer.invoke('mcp:prefetch-progress', payload),
  // «Избранное» → Markdown: только локальный список, аргументы не принимаются
  favoritesExport: () => ipcRenderer.invoke('favorites:export'),
  // Ссылка на другой настроенный сервис из гостя: main уже проверил origin,
  // renderer открывает её в собственной вкладке сервиса.
  onOpenService: (cb) => {
    const handler = (_event, payload) => cb(payload)
    ipcRenderer.on('service:open', handler)
    return () => ipcRenderer.removeListener('service:open', handler)
  },
  onMcpProgress: (cb) => {
    const handler = (_event, payload) => cb(payload)
    ipcRenderer.on('mcp:progress', handler)
    return () => ipcRenderer.removeListener('mcp:progress', handler)
  }
})
