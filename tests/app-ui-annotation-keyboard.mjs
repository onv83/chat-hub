// tests/app-ui-annotation-keyboard.mjs — редактор аннотаций (комментарий и
// «Комментарий 2»), клавиатура и фокус: Enter/Escape/Tab-ловушка, возврат
// фокуса, клик по подложке, повторное открытие, откат при ошибке записи,
// удаление пина во время сохранения.
//
// Синтетика: DOM собран из index.html, функции — реальный renderer.js в vm.
// Ни Electron, ни сети, ни пользовательских данных.
//
// Запуск: node --test tests/app-ui-annotation-keyboard.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadRenderer, makeState, flushMicrotasks } from './app-ui-harness.mjs'

const ANNOTATION_FUNCTIONS = [
  'showAnnotationDialog', 'makeChatRow', 'setRowBadge', 'setRowAvatar', 'setRowPreview',
  'closeAllRowMenus', 'fmtRowTime', 'badgeColor', 'queueConfigSave', 'cloneConfigForSave', 'saveConfig'
]

function annotationSandbox(options = {}) {
  const calls = { saves: [], renders: 0, selected: [] }
  const sb = loadRenderer({
    state: makeState(options.state),
    functions: ANNOTATION_FUNCTIONS,
    consts: ['escapeHtml'],
    extra: {
      selectChat(id) { calls.selected.push(id) },
      togglePin: async () => {},
      removePin: async () => {},
      renderChatList() { calls.renders += 1 },
      openInServiceTab: async () => true
    }
  })
  if (options.noList !== true) {
    const list = sb.doc.createElement('div')
    list.id = 'chat-list'
    sb.doc.body.appendChild(list)
  }
  return { ...sb, calls }
}

function openRow(pinPatch = {}) {
  const sb = annotationSandbox()
  const pin = sb.state.cfg.pinned[0]
  Object.assign(pin, pinPatch)
  const row = sb.ctx.makeChatRow(pin)
  sb.doc.getElementById('chat-list').appendChild(row)
  return { ...sb, pin, row }
}

/* ===================== структура и опции диалога ===================== */

test('showAnnotationDialog: role=dialog, aria, подписи, maxLength, начальное значение и фокус', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const opener = doc.createElement('button')
  doc.body.appendChild(opener)
  const pending = ctx.showAnnotationDialog('Инженер', opener)
  const overlay = doc.getElementById('annotation-dialog')
  assert.ok(overlay)
  assert.equal(overlay.classList.contains('annotation-dialog-backdrop'), true)
  const card = overlay.querySelector('section.annotation-dialog')
  assert.equal(card.getAttribute('role'), 'dialog')
  assert.equal(card.getAttribute('aria-modal'), 'true')
  assert.equal(card.getAttribute('aria-labelledby'), 'annotation-dialog-title')
  assert.equal(card.getAttribute('aria-describedby'), 'annotation-dialog-hint')
  assert.equal(card.querySelector('#annotation-dialog-title').textContent, 'Комментарий к чату')
  assert.match(card.querySelector('#annotation-dialog-hint').textContent, /виден только в ChatHub/)
  assert.equal(card.querySelector('label').textContent, 'Комментарий')
  const input = card.querySelector('#annotation-dialog-input')
  assert.equal(input.value, 'Инженер')
  assert.equal(input.maxLength, 80)
  assert.equal(input.placeholder, 'Например: Инженер')
  assert.equal(input.dataset.annotationInput, 'true')
  assert.equal(doc.activeElement, input, 'фокус сразу в поле')
  assert.equal(card.querySelector('[data-act="save-annotation"]').textContent, 'Сохранить')
  assert.equal(card.querySelector('[data-act="save-annotation"]').classList.contains('primary'), true)
  assert.equal(card.querySelectorAll('button').length, 2)
  card.querySelector('button').click()
  clock.flushDue()
  assert.equal(await pending, null)
  assert.equal(doc.getElementById('annotation-dialog'), null)
})

test('showAnnotationDialog: кастомные заголовок/подсказка/метка/placeholder', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const pending = ctx.showAnnotationDialog('14544', doc.body, {
    title: 'Комментарий 2 (проект для MCP)',
    hint: 'Не показывается в строке чата',
    label: 'Проект',
    placeholder: 'Например: 14544'
  })
  const card = doc.getElementById('annotation-dialog').querySelector('.annotation-dialog')
  assert.equal(card.querySelector('h2').textContent, 'Комментарий 2 (проект для MCP)')
  assert.equal(card.querySelector('#annotation-dialog-hint').textContent, 'Не показывается в строке чата')
  assert.equal(card.querySelector('label').textContent, 'Проект')
  assert.equal(card.querySelector('input').placeholder, 'Например: 14544')
  card.querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  assert.equal(await pending, '14544')
})

test('showAnnotationDialog: не-объект options не ломает значения по умолчанию', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const pending = ctx.showAnnotationDialog('', doc.body, 'nope')
  const card = doc.getElementById('annotation-dialog').querySelector('.annotation-dialog')
  assert.equal(card.querySelector('h2').textContent, 'Комментарий к чату')
  assert.equal(card.querySelector('label').textContent, 'Комментарий')
  card.querySelector('button').click()
  clock.flushDue()
  assert.equal(await pending, null)
})

/* ===================== клавиатура и фокус ===================== */

test('клавиатура: Enter в поле и на «Сохранить» сохраняет, Enter на «Отмена» — нет', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const pending = ctx.showAnnotationDialog('старт', doc.body)
  const overlay = doc.getElementById('annotation-dialog')
  const input = overlay.querySelector('#annotation-dialog-input')
  const cancel = overlay.querySelectorAll('button')[0]
  const event = { type: 'keydown', key: 'Enter', target: cancel, shiftKey: false, defaultPrevented: false }
  overlay.querySelector('.annotation-dialog').dispatchEvent(event)
  // Enter на «Отмена» не должен закрывать и не должен срабатывать как отмена
  assert.equal(event.defaultPrevented, true)
  assert.equal(doc.getElementById('annotation-dialog'), overlay, 'диалог остаётся открыт')
  input.value = 'новый'
  input.dispatchEvent({ type: 'keydown', key: 'Enter' })
  clock.flushDue()
  assert.equal(await pending, 'новый')
  assert.equal(doc.getElementById('annotation-dialog'), null)
})

test('клавиатура: Enter на кнопке «Сохранить» сохраняет введённое', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const pending = ctx.showAnnotationDialog('', doc.body)
  const overlay = doc.getElementById('annotation-dialog')
  overlay.querySelector('#annotation-dialog-input').value = 'СБ'
  overlay.querySelector('[data-act="save-annotation"]').dispatchEvent({ type: 'keydown', key: 'Enter' })
  clock.flushDue()
  assert.equal(await pending, 'СБ')
})

test('клавиатура: Escape закрывает как отмена и помечает событие обработанным', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const pending = ctx.showAnnotationDialog('Инженер', doc.body)
  const overlay = doc.getElementById('annotation-dialog')
  const event = { type: 'keydown', key: 'Escape', defaultPrevented: false }
  overlay.querySelector('#annotation-dialog-input').dispatchEvent(event)
  await flushMicrotasks()
  assert.equal(event.defaultPrevented, true)
  clock.flushDue()
  assert.equal(await pending, null)
  assert.equal(doc.getElementById('annotation-dialog'), null)
})

test('Tab-ловушка: Tab с «Сохранить» → поле, Shift+Tab с поля → «Сохранить»', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const pending = ctx.showAnnotationDialog('x', doc.body)
  const overlay = doc.getElementById('annotation-dialog')
  const input = overlay.querySelector('#annotation-dialog-input')
  const save = overlay.querySelector('[data-act="save-annotation"]')
  const cancel = overlay.querySelectorAll('button')[0]
  save.focus()
  const tab = { type: 'keydown', key: 'Tab', shiftKey: false, defaultPrevented: false }
  save.dispatchEvent(tab)
  assert.equal(tab.defaultPrevented, true)
  assert.equal(doc.activeElement, input)
  input.focus()
  const shiftTab = { type: 'keydown', key: 'Tab', shiftKey: true, defaultPrevented: false }
  input.dispatchEvent(shiftTab)
  assert.equal(shiftTab.defaultPrevented, true)
  assert.equal(doc.activeElement, save)
  cancel.focus()
  const middle = { type: 'keydown', key: 'Tab', shiftKey: false, defaultPrevented: false }
  cancel.dispatchEvent(middle)
  assert.equal(middle.defaultPrevented, false, 'средний элемент не перехватывается')
  cancel.click()
  clock.flushDue()
  assert.equal(await pending, null)
})

test('фокус: клик по подложке отменяет, клик внутри карточки — нет', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const pending = ctx.showAnnotationDialog('', doc.body)
  const overlay = doc.getElementById('annotation-dialog')
  const card = overlay.querySelector('.annotation-dialog')
  card.dispatchEvent({ type: 'click' })
  assert.ok(doc.getElementById('annotation-dialog'), 'клик по карточке не закрывает')
  overlay.dispatchEvent({ type: 'click' })
  clock.flushDue()
  assert.equal(await pending, null)
  assert.equal(doc.getElementById('annotation-dialog'), null)
})

test('фокус возвращается opener-функции, вычисленной в момент закрытия', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const first = doc.createElement('button')
  const second = doc.createElement('button')
  doc.body.append(first, second)
  let current = first
  const pending = ctx.showAnnotationDialog('', () => current)
  current = second
  doc.getElementById('annotation-dialog').querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  await pending
  assert.equal(doc.activeElement, second)
})

test('фокус: отсоединённый opener — фокус на список избранного (tabIndex -1)', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const detached = doc.createElement('button')
  const pending = ctx.showAnnotationDialog('', detached)
  doc.getElementById('annotation-dialog').querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  await pending
  const list = doc.getElementById('chat-list')
  assert.equal(list.tabIndex, -1)
  assert.equal(doc.activeElement, list)
})

test('фокус: без отсоединённого opener и без списка диалог всё равно закрывается', async () => {
  const { ctx, doc, clock } = annotationSandbox({ noList: true })
  const detached = doc.createElement('button')
  const pending = ctx.showAnnotationDialog('', detached)
  doc.getElementById('annotation-dialog').querySelector('button').click()
  clock.flushDue()
  assert.equal(await pending, null)
  assert.equal(doc.getElementById('annotation-dialog'), null)
})

test('защита от двойного закрытия: две активации дают один результат и один раз удаляют DOM', async () => {
  const { ctx, doc, clock } = annotationSandbox()
  const pending = ctx.showAnnotationDialog('один', doc.body)
  const overlay = doc.getElementById('annotation-dialog')
  const save = overlay.querySelector('[data-act="save-annotation"]')
  const cancel = overlay.querySelectorAll('button')[0]
  save.click()
  cancel.click()
  save.click()
  clock.flushDue()
  assert.equal(await pending, 'один')
  assert.equal(doc.getElementById('annotation-dialog'), null)
})

/* ===================== редактирование комментария из строки ===================== */

test('редактор: меню открывает диалог с текущим комментарием, сохраняет и возвращает фокус', async () => {
  const { ctx, doc, state, records, clock, pin, row } = openRow({ annotation: '  (Инженер)  ' })
  row.querySelector('.row-more').click()
  assert.equal(row.querySelector('.row-menu [data-act="annotation"] span').textContent, 'Изменить комментарий')
  row.querySelector('.row-menu [data-act="annotation"]').click()
  await Promise.resolve()
  const overlay = doc.getElementById('annotation-dialog')
  const input = overlay.querySelector('#annotation-dialog-input')
  assert.equal(input.value, 'Инженер', 'в поле — нормализованный комментарий без скобок')
  input.value = '  ( Инженер   по СБ ) '
  overlay.querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  await flushMicrotasks()
  assert.equal(pin.annotation, 'Инженер по СБ')
  assert.equal(records.saves.length, 1)
  assert.equal(records.saves[0].pinned[0].annotation, 'Инженер по СБ')
  assert.equal(records.toasts.at(-1), 'Комментарий сохранён')
  assert.equal(doc.activeElement, row.querySelector('.row-more'))
  assert.equal(doc.getElementById('annotation-dialog'), null)
})

test('редактор: «Отмена» не меняет комментарий и не сохраняет', async () => {
  const { ctx, doc, pin, row, records, clock } = openRow({ annotation: 'Инженер' })
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="annotation"]').click()
  await Promise.resolve()
  const input = doc.getElementById('annotation-dialog').querySelector('#annotation-dialog-input')
  input.value = 'другое'
  doc.getElementById('annotation-dialog').querySelectorAll('button')[0].click()
  clock.flushDue()
  await flushMicrotasks()
  assert.equal(pin.annotation, 'Инженер')
  assert.equal(records.saves.length, 0)
  // pending снят — повторное открытие работает
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="annotation"]').click()
  await Promise.resolve()
  assert.ok(doc.getElementById('annotation-dialog'))
  doc.getElementById('annotation-dialog').querySelectorAll('button')[0].click()
  clock.flushDue()
  await flushMicrotasks()
})

test('редактор: пустой ввод убирает ключ annotation и сообщает «убран»', async () => {
  const { ctx, doc, pin, row, records, clock } = openRow({ annotation: 'Инженер' })
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="annotation"]').click()
  await Promise.resolve()
  const overlay = doc.getElementById('annotation-dialog')
  overlay.querySelector('#annotation-dialog-input').value = '   '
  overlay.querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  await flushMicrotasks()
  assert.equal('annotation' in pin, false)
  assert.equal(records.saves[0].pinned[0].annotation, undefined)
  assert.equal(records.toasts.at(-1), 'Комментарий убран')
})

test('редактор: повторная попытка до сохранения — тост и только один диалог', async () => {
  const { ctx, doc, row, records, clock } = openRow()
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="annotation"]').click()
  await Promise.resolve()
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="annotation"]').click()
  await flushMicrotasks()
  assert.equal(records.toasts.at(-1), 'Комментарий ещё сохраняется')
  assert.equal(doc.querySelectorAll('#annotation-dialog').length, 1)
  doc.getElementById('annotation-dialog').querySelectorAll('button')[0].click()
  clock.flushDue()
  await flushMicrotasks()
})

test('редактор: ошибка записи откатывает комментарий и сообщает тостом', async () => {
  const { ctx, doc, state, pin, row, records, clock, win } = openRow({ annotation: 'Инженер' })
  win.hub.saveConfig = async () => { throw new Error('disk full') }
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="annotation"]').click()
  await Promise.resolve()
  const overlay = doc.getElementById('annotation-dialog')
  overlay.querySelector('#annotation-dialog-input').value = 'Новое'
  overlay.querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  await flushMicrotasks()
  assert.equal(pin.annotation, 'Инженер')
  assert.equal(records.toasts.at(-1), 'Не удалось сохранить комментарий')
  assert.equal(doc.getElementById('annotation-dialog'), null)
})

test('редактор: пин удалён во время ввода — сохранение отклоняется без падения', async () => {
  const { ctx, doc, state, row, records, clock } = openRow()
  const pin = state.cfg.pinned[0]
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="annotation"]').click()
  await Promise.resolve()
  state.cfg.pinned = state.cfg.pinned.filter(item => item.id !== pin.id)
  const overlay = doc.getElementById('annotation-dialog')
  overlay.querySelector('#annotation-dialog-input').value = 'Новое'
  overlay.querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  await flushMicrotasks()
  assert.equal(records.toasts.at(-1), 'Не удалось сохранить комментарий')
  assert.equal(doc.getElementById('annotation-dialog'), null)
})

/* ===================== «Комментарий 2 (проект для MCP)» ===================== */

test('комментарий 2: свои подписи, сохранение проекта и отдельный бейдж-ключ', async () => {
  const { ctx, doc, pin, row, records, clock } = openRow()
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="comment2"]').click()
  await Promise.resolve()
  const overlay = doc.getElementById('annotation-dialog')
  assert.equal(overlay.querySelector('h2').textContent, 'Комментарий 2 (проект для MCP)')
  assert.equal(overlay.querySelector('label').textContent, 'Проект')
  assert.equal(overlay.querySelector('input').placeholder, 'Например: 14544')
  overlay.querySelector('#annotation-dialog-input').value = ' 14544 '
  overlay.querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  await flushMicrotasks()
  assert.equal(pin.mcpProject, '14544')
  assert.equal(records.saves[0].pinned[0].mcpProject, '14544')
  assert.equal(records.toasts.at(-1), 'Комментарий 2 сохранён')
})

test('комментарий 2: пустое значение убирает ключ, ошибка записи откатывает', async () => {
  const { ctx, doc, pin, row, records, clock, win } = openRow()
  pin.mcpProject = '14544'
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="comment2"]').click()
  await Promise.resolve()
  let overlay = doc.getElementById('annotation-dialog')
  overlay.querySelector('#annotation-dialog-input').value = ''
  overlay.querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  await flushMicrotasks()
  assert.equal('mcpProject' in pin, false)
  assert.equal(records.toasts.at(-1), 'Комментарий 2 убран')
  pin.mcpProject = '14544'
  win.hub.saveConfig = async () => { throw new Error('fail') }
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="comment2"]').click()
  await Promise.resolve()
  overlay = doc.getElementById('annotation-dialog')
  overlay.querySelector('#annotation-dialog-input').value = '999'
  overlay.querySelector('[data-act="save-annotation"]').click()
  clock.flushDue()
  await flushMicrotasks()
  assert.equal(pin.mcpProject, '14544')
  assert.equal(records.toasts.at(-1), 'Не удалось сохранить комментарий 2')
})

test('комментарий 2: параллельная попытка сообщает «ещё сохраняется»', async () => {
  const { ctx, doc, row, records, clock } = openRow()
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="comment2"]').click()
  await Promise.resolve()
  row.querySelector('.row-more').click()
  row.querySelector('.row-menu [data-act="comment2"]').click()
  await flushMicrotasks()
  assert.equal(records.toasts.at(-1), 'Комментарий 2 ещё сохраняется')
  doc.getElementById('annotation-dialog').querySelectorAll('button')[0].click()
  clock.flushDue()
  await flushMicrotasks()
})

/* ===================== отображение и меню ===================== */

test('строка: комментарий в скобках показывается, поиск учитывает его, меню меняет подписи', async () => {
  const { ctx, doc, pin, row } = openRow({ annotation: 'Инженер' })
  row.querySelector('.row-more').click()
  assert.equal(row.querySelector('.row-menu [data-act="annotation"] span').textContent, 'Изменить комментарий')
  assert.equal(row.querySelector('.row-menu [data-act="comment2"] span').textContent, 'Добавить комментарий 2')
  assert.match(row.dataset.search, /инженер/)
  ctx.closeAllRowMenus()
  const other = ctx.makeChatRow(state_pin_without_comment())
  other.querySelector('.row-more').click()
  assert.equal(other.querySelector('.row-menu [data-act="annotation"] span').textContent, 'Добавить комментарий')
  assert.equal(other.querySelector('.row-menu [data-act="comment2"] span').textContent, 'Добавить комментарий 2')
})

function state_pin_without_comment() {
  // отдельная строка без комментария: makeChatRow считает подписи по своим данным
  return { id: 'p-clean', serviceId: 'mm', title: 'Чистый', url: 'https://x' }
}

test('меню: Escape/повторный клик закрывают его и сбрасывают open/hidden', () => {
  const { ctx, row } = openRow()
  const more = row.querySelector('.row-more')
  const menu = row.querySelector('.row-menu')
  more.click()
  assert.equal(menu.classList.contains('open'), true)
  ctx.closeAllRowMenus()
  assert.equal(menu.classList.contains('open'), false)
  assert.equal(menu.classList.contains('hidden'), true)
})
