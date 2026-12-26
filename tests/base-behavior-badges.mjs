// Характеризационные тесты ChatHub 0.5.6: бейджи вкладок и «Сборной».
// Фиксируют: точные счётчики, нижнюю границу «N+» для виртуализированных
// списков, отдельный @-чип упоминаний, счёт «Сборной» только по избранному
// и badge на панели задач. Только синтетический DOM, без Electron.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { extract } from './base-behavior-harness.mjs'

function chip() {
  const classes = new Set()
  return {
    textContent: '',
    title: '',
    classList: {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name) },
      contains: name => classes.has(name)
    },
    classes
  }
}

function badgeHarness() {
  const tabs = new Map()
  const tab = key => {
    if (!tabs.has(key)) {
      const main = chip()
      const mention = chip()
      main.parentElement = { querySelector: selector => selector === '.badge.badge-m' ? mention : null }
      tabs.set(key, { main, mention })
    }
    return tabs.get(key)
  }
  const document = {
    querySelector: selector => {
      const match = selector.match(/^\.tab\[data-tab="([^"]+)"\] \.badge$/)
      return match ? tab(match[1]).main : null
    },
    querySelectorAll: () => []
  }
  return { tabs, document, tab }
}

function badgeContext(extra = {}) {
  const dom = badgeHarness()
  const state = { cfg: { pinned: [], services: [] }, ...extra.state }
  const notifications = []
  const ctx = vm.createContext({
    state,
    document: dom.document,
    navigator: {
      setAppBadge: value => { notifications.push(['set', value]); return Promise.resolve() },
      clearAppBadge: () => { notifications.push(['clear']); return Promise.resolve() }
    },
    sortFavoritesByActivity() {},
    scheduleActSave() {},
    ...extra.globals
  })
  for (const name of ['updateBadge', 'updateBadge2', 'tabBadgeTotal', 'refreshUnreadPresentation']) {
    vm.runInContext(extract(name), ctx)
  }
  return { ctx, state, dom, notifications }
}

test('0.5.6 badges: exact totals fill both chips without a plus', () => {
  const { ctx, dom } = badgeContext()
  ctx.updateBadge2('tg', 5, 2)
  const { main, mention } = dom.tab('svc:tg')
  assert.equal(main.textContent, '5')
  assert.equal(main.classList.contains('on'), true)
  assert.equal(main.title, '')
  assert.equal(mention.textContent, '@2')
  assert.equal(mention.classList.contains('mention'), true)
  assert.equal(mention.classList.contains('on'), true)
})

test('0.5.6 badges: partial (virtualized) totals are shown as lower bounds N+', () => {
  const { ctx, dom } = badgeContext()
  ctx.updateBadge2('max', 5, 2, true)
  const { main, mention } = dom.tab('svc:max')
  assert.equal(main.textContent, '5+')
  assert.equal(main.title, 'Не менее 5 непрочитанных')
  assert.equal(mention.textContent, '@2+')
  assert.equal(mention.title, 'Не менее 2 упоминаний')
  ctx.updateBadge2('max', 0, 0)
  assert.equal(main.textContent, '')
  assert.equal(main.classList.contains('on'), false)
  assert.equal(mention.textContent, '')
})

test('0.5.6 badges: legacy single chip shows @mention in the bright style', () => {
  const { ctx, dom } = badgeContext()
  ctx.updateBadge('mm', '@3', true)
  const { main } = dom.tab('svc:mm')
  assert.equal(main.textContent, '@3')
  assert.equal(main.classList.contains('mention'), true)
  assert.equal(main.classList.contains('on'), true)
  ctx.updateBadge('mm', '', false)
  assert.equal(main.classList.contains('on'), false)
})

test('0.5.6 badges: tabBadgeTotal prefers exact svcTotals, keeps observed totals as a lower bound', () => {
  const { ctx } = badgeContext()
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.tabBadgeTotal({ svcTotals: { total: 26, mentions: 3 } }))),
    { t: 26, m: 3, partial: false })
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.tabBadgeTotal({ observedTotals: { total: 5, mentions: 1 } }))),
    { t: 5, m: 1, partial: true })
  assert.equal(ctx.tabBadgeTotal({ observedTotals: { total: 0, mentions: 0 } }), null, 'нулевое наблюдение — не доказательство нуля')
  assert.equal(ctx.tabBadgeTotal({}), null)
  assert.equal(ctx.tabBadgeTotal(null), null)
})

test('0.5.6 badges: «Сборная» counts only favourites, never service totals', () => {
  const { ctx, state, dom, notifications } = badgeContext({
    state: {
      cfg: { pinned: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], services: [], priorityPollingEnabled: false },
      unreadTotals: { a: { c: 2, m: 1 }, b: { c: 0, m: 0 } },
      unreadDots: { c: true },
      svcTabTotals: { tg: { t: 99, m: 9 } }
    }
  })
  ctx.refreshUnreadPresentation()
  const { main, mention } = dom.tab('combined')
  assert.equal(main.textContent, '3', '2 непрочитанных + точка без числа = 3')
  assert.equal(mention.textContent, '@1')
  assert.deepEqual(notifications, [['set', 3]], 'badge панели задач повторяет число «Сборной»')

  state.unreadTotals = {}
  state.unreadDots = {}
  ctx.refreshUnreadPresentation()
  assert.equal(main.textContent, '')
  assert.deepEqual(notifications.at(-1), ['clear'], 'ноль снимает badge панели задач')
})

test('0.5.6 badges: an exact zero from a service clears its tab chips', () => {
  const { ctx, dom } = badgeContext({ state: { cfg: { pinned: [], services: [] }, unreadTotals: {}, unreadDots: {} } })
  ctx.updateBadge2('ydx', 7, 1)
  assert.equal(dom.tab('svc:ydx').main.textContent, '7')
  ctx.updateBadge2('ydx', 0, 0)
  assert.equal(dom.tab('svc:ydx').main.textContent, '')
  assert.equal(dom.tab('svc:ydx').main.classList.contains('on'), false)
  assert.equal(dom.tab('svc:ydx').mention.textContent, '')
})
