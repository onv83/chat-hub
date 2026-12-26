// Характеризационные тесты ChatHub 0.5.6: избранное.
// Фиксируют базовое поведение, которое 0.6.x обязано сохранить:
// сортировка по активности, закрепление priority, добавление/удаление,
// восстановление из config.json. Только реальный код в vm, без сети.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import vm from 'node:vm'
import { extract, hasFunction, loadCore, configContext, recorder } from './base-behavior-harness.mjs'

const NOW = 1766000000000

function sortContext(pins, options = {}) {
  const state = {
    cfg: { pinned: pins },
    lastMsgAt: options.lastMsgAt || {},
    rankAct: options.rankAct || {},
    lastMsgDayOnly: options.lastMsgDayOnly || {},
    unreadTotals: options.unreadTotals || {}
  }
  const renderChatList = recorder()
  const ctx = vm.createContext({ state, renderChatList, Date: class extends Date { static now() { return NOW } } })
  // 0.6.x: порядок считает renderer-core/favorites.js — грузим настоящий файл.
  loadCore(ctx)
  vm.runInContext(extract('sortFavoritesByActivity'), ctx)
  return { ctx, state, renderChatList }
}

test('0.5.6 favourites: priority pins stay above fresher unpinned chats', () => {
  const { ctx, state } = sortContext(
    [{ id: 'a', priority: true }, { id: 'b' }, { id: 'c' }, { id: 'd' }],
    { lastMsgAt: { a: 10, b: 20, c: 900, d: 0 } }
  )
  ctx.sortFavoritesByActivity()
  assert.deepEqual(Array.from(state.cfg.pinned, p => p.id), ['a', 'c', 'b', 'd'])
})

test('0.5.6 favourites: one sort call lifts an unpinned chat with new lastMsgAt to the top of its group', () => {
  const { ctx, state, renderChatList } = sortContext(
    [{ id: 'b' }, { id: 'c' }, { id: 'd' }],
    { lastMsgAt: { b: 10, c: 20, d: 30 } }
  )
  ctx.sortFavoritesByActivity()
  assert.deepEqual(Array.from(state.cfg.pinned, p => p.id), ['d', 'c', 'b'])
  assert.equal(renderChatList.calls.length, 1, 'перерисовка ровно один раз на изменение порядка')
  state.lastMsgAt.b = 100
  ctx.sortFavoritesByActivity()
  assert.deepEqual(Array.from(state.cfg.pinned, p => p.id), ['b', 'd', 'c'], 'один вызов поднимает чат наверх')
  assert.equal(renderChatList.calls.length, 2)
  ctx.sortFavoritesByActivity()
  assert.equal(renderChatList.calls.length, 2, 'повторный вызов без изменений не перерисовывает')
})

test('0.5.6 favourites: unread counters never influence the order, only message time does', () => {
  const { ctx, state } = sortContext(
    [{ id: 'x' }, { id: 'y' }],
    { lastMsgAt: { x: 10, y: 20 }, unreadTotals: { x: { c: 99, m: 9 }, y: { c: 0, m: 0 } } }
  )
  ctx.sortFavoritesByActivity()
  assert.deepEqual(Array.from(state.cfg.pinned, p => p.id), ['y', 'x'], 'старый чат с 99 непрочитанными не поднимается')
  // меняется ТОЛЬКО время сообщения, счётчики остаются нулевыми
  state.lastMsgAt.x = 30
  ctx.sortFavoritesByActivity()
  assert.deepEqual(Array.from(state.cfg.pinned, p => p.id), ['x', 'y'])
})

test('0.5.6 favourites: without time the messenger rank and the insertion order decide; future clocks are ignored', () => {
  const { ctx, state } = sortContext(
    [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
    { rankAct: { p3: 0, p1: 1 }, lastMsgAt: { p2: NOW + 120000 } }
  )
  ctx.sortFavoritesByActivity()
  assert.deepEqual(Array.from(state.cfg.pinned, p => p.id), ['p3', 'p1', 'p2'],
    'rank-позиция выше порядка добавления, будущее время (без dayOnly) не считается активностью')
  state.lastMsgDayOnly.p2 = true
  ctx.sortFavoritesByActivity()
  assert.equal(state.cfg.pinned[0].id, 'p2', 'dayOnly-время доверяем и при будущем часе')
})

function pinContext(href) {
  const state = {
    cfg: {
      services: [{ id: 'mm', name: 'Mattermost', url: 'https://im.example.test' }],
      pinned: [],
      selectedPinId: ''
    },
    svcViews: { mm: { getURL: () => href, executeJavaScript: async () => href } }
  }
  const saveConfig = recorder()
  const renderChatList = recorder()
  const refreshUnreadPresentation = recorder()
  const updateSvcBar = recorder()
  const toasts = []
  const ctx = vm.createContext({
    state,
    saveConfig,
    renderChatList,
    refreshUnreadPresentation,
    updateSvcBar,
    toast: text => toasts.push(text),
    getChatNameFor: async () => 'Общий',
    getChatName: async () => 'Общий',
    mmLastPosts: async () => {},
    setTimeout: fn => { fn(); return 0 }
  })
  loadCore(ctx)
  for (const name of ['sortFavoritesByActivity', 'pinKeyOf', 'pinCurrentChat']) {
    vm.runInContext(extract(name), ctx)
  }
  return { ctx, state, saveConfig, renderChatList, refreshUnreadPresentation, updateSvcBar, toasts }
}

test('0.5.6 favourites: pinCurrentChat adds one pin, selects it and rejects the messenger root', async () => {
  const chatUrl = 'https://im.example.test/team/channels/general'
  const chat = pinContext(chatUrl)
  await chat.ctx.pinCurrentChat(chat.state.cfg.services[0])
  assert.equal(chat.state.cfg.pinned.length, 1)
  const pin = chat.state.cfg.pinned[0]
  assert.match(pin.id, /^p\d+/)
  assert.equal(pin.serviceId, 'mm')
  assert.equal(pin.title, 'Общий')
  assert.equal(pin.url, chatUrl)
  assert.equal(pin.key, 'mm|' + chatUrl)
  assert.equal(chat.state.cfg.selectedPinId, pin.id)
  assert.equal(chat.saveConfig.calls.length, 1)
  assert.equal(chat.saveConfig.calls[0][0], chat.state.cfg)
  assert.deepEqual(chat.toasts, ['В избранном: Общий'])

  await chat.ctx.pinCurrentChat(chat.state.cfg.services[0])
  assert.equal(chat.state.cfg.pinned.length, 1, 'повторный пин того же чата не дублируется')
  assert.equal(chat.toasts.at(-1), 'Этот чат уже в избранном')

  const root = pinContext('https://im.example.test/')
  await root.ctx.pinCurrentChat(root.state.cfg.services[0])
  assert.equal(root.state.cfg.pinned.length, 0, 'корень мессенджера не закрепляется')
  assert.equal(root.toasts.at(-1), 'Сначала откройте конкретный чат, а не список')
})

test('0.5.6 favourites: removePin clears the pin, its selection and every per-pin cache, but keeps session logs', async () => {
  const state = {
    cfg: {
      pinned: [{ id: 'a', serviceId: 'mm' }, { id: 'b', serviceId: 'tg' }],
      selectedPinId: 'a',
      activity: { lastMsgAt: { a: 1 }, unreadBaseC: { a: 2 }, serviceSessionLog: { mm: [{ at: 1, state: 'ok' }] } }
    }
  }
  for (const key of ['liveAct', 'rankAct', 'prevUnread', 'lastUsed', 'lastMsgAt', 'lastMsgDayOnly', 'lastMsgSource', 'lastMsgText', 'tgPeerOf', 'tgIdentityKeys', 'pinAvatars', 'lastMsgPreview', 'msgAuth', 'unreadBaseC', 'unreadBaseM', 'unreadTotals', 'unreadTotalsAt', 'unreadDots', 'mmPinCounts', '__prevLastMsgAt', 'maxRemoteTitle', 'maxRemoteTitlePath']) state[key] = { a: 1 }
  const saveConfig = recorder()
  const renderChatList = recorder()
  const updateSvcBar = recorder()
  const toasts = []
  const ctx = vm.createContext({ state, saveConfig, renderChatList, updateSvcBar, toast: t => toasts.push(t) })
  loadCore(ctx)
  vm.runInContext(extract('removePin'), ctx)
  // 0.6.x: removePin — тонкая обёртка над общей транзакцией удаления (P2-01);
  // сам файл транзакции остаётся в renderer.js, поэтому берём его оттуда же.
  if (hasFunction('removePinsTransaction')) vm.runInContext(extract('removePinsTransaction'), ctx)
  await ctx.removePin('a')
  assert.deepEqual(state.cfg.pinned.map(p => p.id), ['b'])
  assert.equal(state.cfg.selectedPinId, '')
  assert.equal(state.lastMsgAt.a, undefined)
  assert.equal(state.unreadTotals.a, undefined)
  assert.equal(state.cfg.activity.lastMsgAt.a, undefined)
  assert.equal(state.cfg.activity.unreadBaseC.a, undefined)
  assert.deepEqual(state.cfg.activity.serviceSessionLog.mm, [{ at: 1, state: 'ok' }], 'журнал сеансов не чистится по pinId')
  assert.equal(saveConfig.calls.length, 1)
  assert.deepEqual(updateSvcBar.calls, [['mm']])
  assert.deepEqual(toasts, ['Убрано из избранного'])
})

test('0.5.6 favourites: togglePin flips priority and persists it', async () => {
  const state = { cfg: { pinned: [{ id: 'a', title: 'Общий', priority: false }] } }
  const saveConfig = recorder()
  const toasts = []
  const ctx = vm.createContext({ state, saveConfig, renderChatList: recorder(), toast: t => toasts.push(t) })
  vm.runInContext(extract('togglePin'), ctx)
  await ctx.togglePin('a')
  assert.equal(state.cfg.pinned[0].priority, true)
  await ctx.togglePin('a')
  assert.equal(state.cfg.pinned[0].priority, false)
  assert.equal(saveConfig.calls.length, 2)
  assert.deepEqual(toasts, ['«Общий» закреплён наверху', '«Общий» откреплён'])
})

test('0.5.6 favourites: priority restored from config.json keeps the chat on top after a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chathub-favorites-'))
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      services: [{ id: 'mm', name: 'Mattermost', url: 'https://im.example.test', partition: 'persist:mm' }],
      pinned: [
        { id: 'old', serviceId: 'mm', url: 'https://im.example.test/team/channels/old', title: 'Старый', priority: true, annotation: 'важное', mcpProject: '14544' },
        { id: 'fresh', serviceId: 'mm', url: 'https://im.example.test/team/channels/fresh', title: 'Свежий' }
      ]
    }))
    const config = configContext(dir)
    const loaded = config.load()
    assert.equal(loaded.pinned.length, 2)
    assert.equal(loaded.pinned[0].priority, true)
    assert.equal(loaded.pinned[0].annotation, 'важное')
    assert.equal(loaded.pinned[0].mcpProject, '14544')
    assert.equal(loaded.priorityPollingCount, 50)

    const { ctx, state } = sortContext(loaded.pinned, { lastMsgAt: { old: 10, fresh: 900 } })
    ctx.sortFavoritesByActivity()
    assert.deepEqual(Array.from(state.cfg.pinned, p => p.id), ['old', 'fresh'], 'priority из конфига остаётся выше свежего чата')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
