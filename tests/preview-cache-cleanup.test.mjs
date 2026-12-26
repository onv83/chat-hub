// tests/preview-cache-cleanup.test.mjs
// P2-01: удалённая запись избранного не оставляет в памяти и конфиге ни
// строки, ни вьюхи, ни предпросмотра/авторства. Проверяются РЕАЛЬНЫЕ функции
// renderer.js в vm: общая транзакция удаления, удаление сервиса, гидратация
// активности из предыдущей версии конфига и политика текстового кэша.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../renderer.js', import.meta.url), 'utf8')
function fn(name) {
  const start = source.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'))
  assert.ok(start >= 0, 'renderer.js: функция не найдена — ' + name)
  const end = source.indexOf('\n}', start)
  assert.ok(end > start, 'renderer.js: не найден конец функции — ' + name)
  return source.slice(start, end + 2)
}
function sandbox(names, extra = {}) {
  const ctx = vm.createContext({
    console, Date, Math, JSON, String, Number, Boolean, Object, Array, Set, Map, Promise,
    ...extra
  })
  for (const name of names) vm.runInContext(fn(name), ctx)
  return ctx
}

const PIN_MAPS = ['liveAct', 'rankAct', 'prevUnread', 'lastUsed', 'lastMsgAt', 'lastMsgDayOnly',
  'lastMsgSource', 'lastMsgText', 'lastMsgPreview', 'msgAuth', 'tgPeerOf', 'tgIdentityKeys',
  'pinAvatars', 'unreadBaseC', 'unreadBaseM', 'unreadTotals', 'unreadTotalsAt', 'unreadDots',
  'mmPinCounts', '__prevLastMsgAt', 'maxRemoteTitle', 'maxRemoteTitlePath']

function fixture({ textCache = true } = {}) {
  const services = [{ id: 'mm', name: 'Mattermost', url: 'https://mm.test/' }, { id: 'tg', name: 'Telegram', url: 'https://tg.test/' }]
  const pinned = [
    { id: 'p1', serviceId: 'mm', title: 'A', url: 'https://mm.test/a' },
    { id: 'p2', serviceId: 'mm', title: 'B', url: 'https://mm.test/b' },
    { id: 'p3', serviceId: 'tg', title: 'C', url: 'https://tg.test/c' }
  ]
  const state = {
    cfg: {
      services, pinned: pinned.map(p => ({ ...p })), selectedPinId: 'p1',
      activityTextCache: textCache,
      activity: {
        lastMsgAt: { p1: 11, p2: 22, p3: 33 },
        lastMsgPreview: { p1: 'секрет p1', p2: 'живое p2', p3: 'живое p3' },
        msgAuth: { p1: { text: 'секрет p1', out: true }, p2: { text: 'живое p2', out: false, name: 'B' } },
        svcTabTotals: { mm: { t: 2, m: 0 } }
      }
    },
    confirmedCfg: null,
    pinViews: { p1: { removed: false, remove() { this.removed = true } } },
    pinDrafts: { p1: { title: 'черновик' } },
    pinEditSeq: { p1: { title: 2 } },
    pinCommitQueues: { p1: Promise.resolve() },
    pinEditBaseline: { p1: { title: 'A' } },
    activePinId: 'p1',
    svcViews: { mm: { removed: false, remove() { this.removed = true } } },
    svcTabTotals: { mm: { t: 2 }, tg: { t: 1 } },
    svcIdleAt: { mm: 1, tg: 2 },
    svcGuardCooldown: { mm: 3 },
    svcIcons: { mm: 'data:', tg: 'data:' },
    serviceSessionLog: { mm: [{ at: 1 }], tg: [{ at: 2 }] }
  }
  for (const key of PIN_MAPS) state[key] = { p1: 'секрет', p2: 'живое', p3: 'живое3' }
  const reports = { saves: [], chatRenders: 0, pinRenders: 0, destroyed: [], retired: [] }
  const ctx = sandbox(['removePinsTransaction', 'removeServiceTransaction', 'removePin', 'activitySnapshot'], {
    state,
    saveConfig: async cfg => { reports.saves.push(cfg); return true },
    renderChatList: () => { reports.chatRenders++ },
    renderPinRows: () => { reports.pinRenders++ },
    destroyPinView: (id, view) => { reports.destroyed.push(id); if (view) view.removed = true; delete state.pinViews[id] },
    retireServiceView: id => { reports.retired.push(id); delete state.svcViews[id] },
    document: {
      querySelector(selector) {
        const match = /svc:([a-z]+)/.exec(String(selector || ''))
        if (!match || match[1] === 'mm') return { removed: false, remove() { this.removed = true } }
        return null
      },
      getElementById: () => null
    },
    updateSvcBar() {},
    toast() {}
  })
  return { ctx, state, reports }
}

test('P2-01: транзакция удаляет запись, вьюху, предпросмотр/авторство и оба списка', async () => {
  const { ctx, state, reports } = fixture()
  const result = await ctx.removePinsTransaction(['p1', 'нет-такой'])

  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['p2', 'p3'], 'удалена ровно одна живая запись')
  assert.deepEqual([...result.removed].map(p => p.id), ['p1'])
  assert.equal(state.cfg.selectedPinId, '', 'выбор снят')
  assert.equal(state.activePinId, '', 'активный чат снят')
  assert.equal(state.pinViews.p1, undefined, 'webview удалён')
  assert.deepEqual(reports.destroyed, ['p1'], 'вьюха уничтожена транзакцией')
  assert.equal(reports.chatRenders, 1, 'основной список перерисован')
  assert.equal(reports.pinRenders, 1, 'таблица настроек перерисована')
  assert.equal(reports.saves.length, 1, 'конфиг сохранён ровно один раз')
  assert.equal(state.pinDrafts.p1, undefined, 'черновик удалён')
  assert.equal(state.pinCommitQueues.p1, undefined, 'очередь правок удалена')
  assert.equal(state.pinEditSeq.p1, undefined)
  assert.equal(state.pinEditBaseline.p1, undefined)
  for (const key of PIN_MAPS) {
    assert.equal(state[key].p1, undefined, 'карта состояния очищена: ' + key)
    assert.equal(state[key].p2, 'живое', 'живая запись сохранена: ' + key)
  }
  assert.equal(state.cfg.activity.lastMsgAt.p1, undefined, 'активность удалённой записи снята')
  assert.equal(state.cfg.activity.lastMsgAt.p2, 22, 'активность живой записи сохранена')
  assert.equal(state.cfg.activity.lastMsgPreview.p1, undefined)
  assert.equal(state.cfg.activity.lastMsgPreview.p2, 'живое p2')
  assert.equal(state.cfg.activity.msgAuth.p1, undefined)
  assert.deepEqual(state.cfg.activity.svcTabTotals.mm, { t: 2, m: 0 }, 'сервисные счётчики не тронуты')

  // Повторный снимок активности и перерисовка списка не воскрешают данные.
  const snapshot = ctx.activitySnapshot()
  assert.equal(snapshot.lastMsgPreview.p1, undefined)
  assert.equal(snapshot.msgAuth.p1, undefined)
  assert.equal(snapshot.lastMsgAt.p1, undefined)
  assert.equal(snapshot.lastMsgPreview.p2, 'живое')
  // Повторная отрисовка «Сборной» тоже не возвращает данные удалённой записи:
  // строки берутся из cfg.pinned, а карты предпросмотра уже очищены.
  ctx.renderChatList()
  ctx.renderChatList()
  assert.equal(state.lastMsgPreview.p1, undefined)
  assert.equal(state.cfg.activity.lastMsgPreview.p1, undefined)
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['p2', 'p3'])
})

test('P2-01: удаление несуществующей записи не трогает активность живых', async () => {
  const { ctx, state, reports } = fixture()
  const result = await ctx.removePinsTransaction(['ghost'])
  assert.deepEqual([...result.removed], [])
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['p1', 'p2', 'p3'])
  assert.equal(state.cfg.activity.lastMsgPreview.p1, 'секрет p1')
  assert.equal(state.lastMsgPreview.p1, 'секрет')
  assert.equal(state.cfg.selectedPinId, 'p1')
  assert.equal(reports.saves.length, 0)
  assert.equal(reports.chatRenders, 0)
})

test('P2-01: очистка учитывает предыдущую подтверждённую версию activity', async () => {
  const { ctx, state } = fixture()
  state.cfg.activity = undefined
  state.confirmedCfg = {
    activity: {
      lastMsgAt: { p1: 11, p2: 22 },
      lastMsgPreview: { p1: 'старое p1', p2: 'старое p2' },
      msgAuth: { p1: { text: 'старое p1' }, p2: { text: 'старое p2' } }
    }
  }
  await ctx.removePinsTransaction(['p1'])
  assert.ok(state.cfg.activity, 'activity создана из предыдущей версии')
  assert.equal(state.cfg.activity.lastMsgAt.p1, undefined)
  assert.equal(state.cfg.activity.lastMsgAt.p2, 22)
  assert.equal(state.cfg.activity.lastMsgPreview.p1, undefined)
  assert.equal(state.cfg.activity.lastMsgPreview.p2, 'старое p2')
  assert.equal(state.confirmedCfg.activity.lastMsgPreview.p1, 'старое p1',
    'подтверждённая версия не мутирована — diff отправит очистку в main')
})

test('P2-01: по умолчанию снимок хранит только время и счётчики', () => {
  const state = {
    cfg: { activityTextCache: false, pinned: [{ id: 'p1' }] },
    lastMsgAt: { p1: 100 }, lastMsgDayOnly: {}, lastMsgSource: {}, lastMsgText: {},
    lastMsgPreview: { p1: 'текст', dead: 'мёртвый текст' },
    msgAuth: { p1: { text: 'текст' }, dead: { text: 'мёртвый текст' } },
    liveAct: {}, tgPeerOf: {}, prevUnread: {}, unreadBaseC: {}, unreadBaseM: {},
    unreadTotals: {}, unreadTotalsAt: {}, unreadDots: {}, svcTabTotals: { mm: { t: 1 } }
  }
  const ctx = sandbox(['activitySnapshot'], { state })
  const snapshot = ctx.activitySnapshot()
  assert.equal('lastMsgPreview' in snapshot, false, 'текст превью по умолчанию не сохраняется')
  assert.equal('msgAuth' in snapshot, false, 'авторство по умолчанию не сохраняется')
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot.lastMsgAt)), { p1: 100 })
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot.svcTabTotals)), { mm: { t: 1 } })

  state.cfg.activityTextCache = true
  state.lastMsgAt.p1 = Date.now()
  state.lastMsgPreview.p1 = 'я'.repeat(400)
  const cached = ctx.activitySnapshot()
  assert.equal(cached.lastMsgPreview.p1.length, 300, 'текст обрезается при хранении')
  assert.equal(cached.lastMsgPreview.dead, undefined, 'удалённая запись не попадает в кэш')
  assert.equal(cached.msgAuth.dead, undefined)
})

test('P2-01: ensureKeys не восстанавливает активность удалённых записей', () => {
  const cfg = {
    pinned: [{ id: 'p1', serviceId: 'mm', url: 'https://mm.test/a' }],
    activityTextCache: false,
    actReset1: true, actReset2: true, actReset3: true, actReset4: true, actReset5: true, actReset6: true,
    activity: {
      lastMsgAt: { p1: 100, dead: 200 },
      lastMsgPreview: { p1: 'живое p1', dead: 'мёртвый текст' },
      msgAuth: { p1: { text: 'живое p1' }, dead: { text: 'мёртвый текст' } },
      svcTabTotals: { mm: { t: 1, partial: true } }
    }
  }
  const state = {
    cfg, activityRestored: false,
    lastMsgAt: {}, lastMsgDayOnly: {}, lastMsgSource: {}, lastMsgText: {}, lastMsgPreview: {}, msgAuth: {},
    liveAct: {}, tgPeerOf: {}, prevUnread: {}, unreadBaseC: {}, unreadBaseM: {},
    unreadTotals: {}, unreadTotalsAt: {}, unreadDots: {}, svcTabTotals: {}, rankAct: {},
    serviceSessionLog: {}, serviceTimeFallbackLog: []
  }
  let scheduled = 0
  const ctx = sandbox(['ensureKeys', 'restorePreviewAuthor', 'activitySnapshot'], {
    state,
    scheduleActSave: () => { scheduled++ }
  })
  ctx.ensureKeys(cfg)

  assert.equal(state.lastMsgAt.p1, 100, 'время живой записи восстановлено')
  assert.equal(state.lastMsgAt.dead, undefined, 'время удалённой записи не восстановлено')
  assert.equal(state.lastMsgPreview.p1, 'живое p1', 'legacy-превью живой записи остаётся в памяти')
  assert.equal(state.lastMsgPreview.dead, undefined, 'превью удалённой записи не восстановлено')
  assert.equal(cfg.activity.lastMsgAt.dead, undefined, 'предыдущая версия конфига очищена')
  assert.equal(cfg.activity.lastMsgPreview, undefined, 'текст убран из конфига при выключенной опции')
  assert.equal(cfg.activity.msgAuth, undefined)
  assert.ok(scheduled > 0, 'очистка предыдущей версии планирует запись')
  const snapshot = ctx.activitySnapshot()
  assert.equal(snapshot.lastMsgPreview, undefined, 'снимок не возвращает текст')
  assert.equal(snapshot.lastMsgAt.dead, undefined)
})

test('P2-01: удаление сервиса убирает его записи, вкладку, вьюхи и предпросмотр', async () => {
  const { ctx, state, reports } = fixture()
  state.cfg.activity.serviceSessionLog = { mm: [{ at: 1 }], tg: [{ at: 2 }] }
  state.pinViews.p2 = { removed: false, remove() { this.removed = true } }
  const result = await ctx.removeServiceTransaction('mm', { persist: false })

  assert.deepEqual(state.cfg.services.map(s => s.id), ['tg'], 'сервис удалён')
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['p3'], 'все записи сервиса удалены')
  assert.deepEqual([...result.removed].map(p => p.id).sort(), ['p1', 'p2'])
  assert.deepEqual(reports.destroyed.sort(), ['p1', 'p2'], 'обе вьюхи уничтожены')
  assert.deepEqual(reports.retired, ['mm'], 'сервисная вкладка закрыта')
  assert.equal(state.svcViews.mm, undefined)
  assert.equal(state.svcTabTotals.mm, undefined, 'счётчик сервиса удалён')
  assert.equal(state.svcIdleAt.mm, undefined)
  assert.equal(state.svcIcons.mm, undefined)
  assert.equal(state.serviceSessionLog.mm, undefined)
  assert.equal(state.cfg.activity.serviceSessionLog.mm, undefined)
  assert.equal(state.cfg.activity.lastMsgPreview.p1, undefined)
  assert.equal(state.cfg.activity.lastMsgPreview.p2, undefined)
  assert.equal(state.cfg.activity.lastMsgPreview.p3, 'живое p3', 'чужой сервис не тронут')
  assert.equal(state.cfg.selectedPinId, '', 'выбор удалённой записи снят')
  assert.equal(reports.chatRenders, 1)
  assert.equal(reports.pinRenders, 1)
})
