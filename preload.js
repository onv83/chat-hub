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
  // Локальный send API: main присылает запрос, renderer выполняет отправку во
  // вьюхе и возвращает результат. Наружу не уходит ни текст, ни произвольный
  // объект результата: только разрешённые поля.
  onSendApiRequest: (cb) => {
      if (typeof cb !== 'function') return () => {}
      const handler = (_event, request) => {
        if (!request || typeof request.requestId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(request.requestId)) return
        const payload = request.payload
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
        if (payload.action === 'read') {
          if (!Number.isSafeInteger(payload.limit) || payload.limit < 1 || payload.limit > 200) return
          const cleanRead = { action: 'read', limit: payload.limit }
          if (typeof payload.service === 'string' && payload.service.length <= 16) cleanRead.service = payload.service
          if (typeof payload.pinId === 'string' && payload.pinId.length <= 200) cleanRead.pinId = payload.pinId
          if (typeof payload.chatId === 'string' && payload.chatId.length <= 512) cleanRead.chatId = payload.chatId
          try { cb({ requestId: request.requestId, payload: cleanRead }) } catch (e) {}
          return
        }
        const files = []
        if (payload.files !== undefined) {
          if (!Array.isArray(payload.files) || payload.files.length > 5) return
          for (const file of payload.files) {
            if (!file || typeof file !== 'object') return
            if (typeof file.name !== 'string' || !file.name || file.name.length > 255) return
            if (typeof file.mime !== 'string' || file.mime.length > 120) return
            if (typeof file.base64 !== 'string' || file.base64.length > 36000000) return
            files.push({ name: file.name, mime: file.mime, base64: file.base64 })
          }
        }
        const text = typeof payload.text === 'string' ? payload.text : ''
        if (text.length > 4000) return
        if (!text && files.length === 0) return
        const clean = { text }
        if (files.length) clean.files = files
        if (typeof payload.service === 'string' && payload.service.length <= 16) clean.service = payload.service
        if (typeof payload.pinId === 'string' && payload.pinId.length <= 200) clean.pinId = payload.pinId
        if (typeof payload.chatId === 'string' && payload.chatId.length <= 512) clean.chatId = payload.chatId
        if (payload.dryRun === true) clean.dryRun = true
        try { cb({ requestId: request.requestId, payload: clean }) } catch (e) {}
      }
      ipcRenderer.on('send-api:request', handler)
      return () => ipcRenderer.removeListener('send-api:request', handler)
    },
    sendApiResult: (requestId, result) => {
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(requestId)) return Promise.resolve(false)
      if (!result || typeof result !== 'object' || Array.isArray(result)) return Promise.resolve(false)
      let clean
      if (result.ok === true && Array.isArray(result.messages)) {
        const messages = []
        for (const item of result.messages.slice(0, 200)) {
          if (!item || typeof item !== 'object') continue
          messages.push({
            id: typeof item.id === 'string' ? item.id.slice(0, 200) : '',
            ts: typeof item.ts === 'string' ? item.ts.slice(0, 64) : '',
            author: typeof item.author === 'string' ? item.author.slice(0, 200) : '',
            out: item.out === true,
            text: typeof item.text === 'string' ? item.text.slice(0, 100000) : ''
          })
        }
        clean = { ok: true, messages }
        if (result.sideEffect === 'may-mark-read') clean.sideEffect = 'may-mark-read'
      } else if (result.ok === true) {
        clean = { ok: true }
        if (typeof result.messageId === 'string' && result.messageId.length > 0 && result.messageId.length <= 200) clean.messageId = result.messageId
      } else {
        clean = { ok: false, error: typeof result.error === 'string' ? result.error.slice(0, 40) : 'SEND_FAILED' }
        if (typeof result.detail === 'string' && /^[A-Z0-9_:-]{1,80}$/.test(result.detail)) clean.detail = result.detail
      }
      return ipcRenderer.invoke('send-api:result', requestId, clean)
    },
    // Fallback вставки вложений: пути main берёт из pending-запроса, renderer
    // передаёт только requestId и id своего webview.
    sendApiSetFileInput: (payload) => {
      if (!payload || typeof payload !== 'object') return Promise.resolve({ ok: false })
      if (typeof payload.requestId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(payload.requestId)) return Promise.resolve({ ok: false })
      if (!Number.isSafeInteger(payload.webContentsId) || payload.webContentsId <= 0) return Promise.resolve({ ok: false })
      return ipcRenderer.invoke('send-api:set-file-input', {
        requestId: payload.requestId,
        webContentsId: payload.webContentsId
      })
    },
    // Заполнение нативного диалога выбора файла (MAX): диалог уже открыт
    // trusted-кликом renderer'а; пути main берёт из pending-запроса.
    sendApiFillDialog: (payload) => {
      if (!payload || typeof payload !== 'object') return Promise.resolve({ ok: false })
      if (typeof payload.requestId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(payload.requestId)) return Promise.resolve({ ok: false })
      if (!Number.isSafeInteger(payload.webContentsId) || payload.webContentsId <= 0) return Promise.resolve({ ok: false })
      return ipcRenderer.invoke('send-api:fill-dialog', {
        requestId: payload.requestId,
        webContentsId: payload.webContentsId
      })
    },
    sendApiCdpClick: (payload) => {
      if (!payload || typeof payload !== 'object') return Promise.resolve({ ok: false })
      if (typeof payload.requestId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(payload.requestId)) return Promise.resolve({ ok: false })
      if (!Number.isSafeInteger(payload.webContentsId) || payload.webContentsId <= 0) return Promise.resolve({ ok: false })
      const x = Number(payload.x)
      const y = Number(payload.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) return Promise.resolve({ ok: false })
      return ipcRenderer.invoke('send-api:cdp-click', {
        requestId: payload.requestId,
        webContentsId: payload.webContentsId,
        x, y
      })
    },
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
  // Токены коннекторов: значение уходит в main и обратно не возвращается —
  // renderer получает только «есть ли токен», способ защиты и пользователя.
  mcpConnectorTokenStatus: (service) => ipcRenderer.invoke('mcp:connector-token-status', service),
  mcpConnectorTokenSet: (service, token) => ipcRenderer.invoke('mcp:connector-token-set', service, token),
  mcpConnectorTokenClear: (service) => ipcRenderer.invoke('mcp:connector-token-clear', service),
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
  // Сбой загрузки гостевого сервиса и fallback прокси: main присылает
  // событие, renderer показывает постоянный баннер с «Повторить».
  onServiceNotice: (cb) => {
    const handler = (_event, payload) => cb(payload)
    ipcRenderer.on('service:notice', handler)
    return () => ipcRenderer.removeListener('service:notice', handler)
  },
  getServiceNotices: () => ipcRenderer.invoke('service:notices'),
  retryServiceLoad: (payload) => ipcRenderer.invoke('service:retry-load', payload),
  // Main просит пересоздать конкретную упавшую гостевую вьюху. Renderer
  // проверяет экземпляр и не трогает остальные сервисы/пины.
  onServiceRecover: (cb) => {
    const handler = (_event, payload) => cb(payload)
    ipcRenderer.on('service:recover-view', handler)
    return () => ipcRenderer.removeListener('service:recover-view', handler)
  },
  onMcpProgress: (cb) => {
    const handler = (_event, payload) => cb(payload)
    ipcRenderer.on('mcp:progress', handler)
    return () => ipcRenderer.removeListener('mcp:progress', handler)
  }
})
