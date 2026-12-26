'use strict'

// Общий владелец CDP-отладчика на webContents.
//
// Раньше каждый вызов (вставка файла, trusted click, тема) сам делал
// attach/detach. Параллельный вызов мог отсоединить чужую сессию, а уже
// подключённый внешний отладчик отсоединялся безусловно. Здесь:
//   - один webContents — одна attach-сессия, захваты считаются refcount;
//   - если отладчик уже подключён кем-то другим, мы его не захватываем и
//     никогда не отсоединяем;
//   - detach выполняется только когда ушли все владельцы и attach делали мы.
function createCdpSessionRegistry() {
  const sessions = new WeakMap()

  function releaseEntry(wc, entry) {
    const current = sessions.get(wc)
    if (current !== entry) return
    entry.refs -= 1
    if (entry.refs > 0) return
    sessions.delete(wc)
    if (!entry.owned || entry.detached) return
    entry.detached = true
    try {
      const dbg = wc && wc.debugger
      if (dbg && typeof dbg.detach === 'function') dbg.detach()
    } catch {}
  }

  function acquire(wc) {
    const dbg = wc && wc.debugger
    if (!dbg || typeof dbg.sendCommand !== 'function') throw new Error('CDP_DEBUGGER_UNAVAILABLE')
    const existing = sessions.get(wc)
    if (existing) {
      existing.refs += 1
      let released = false
      return () => {
        if (released) return
        released = true
        releaseEntry(wc, existing)
      }
    }
    // isAttached может отсутствовать в старом стенде: тогда считаем, что
    // сессии нет, и attach делаем сами.
    const alreadyAttached = typeof dbg.isAttached === 'function' && dbg.isAttached() === true
    if (!alreadyAttached) {
      if (typeof dbg.attach !== 'function') throw new Error('CDP_DEBUGGER_UNAVAILABLE')
      dbg.attach('1.3')
    }
    const entry = { refs: 1, owned: !alreadyAttached, detached: false }
    sessions.set(wc, entry)
    let released = false
    return () => {
      if (released) return
      released = true
      releaseEntry(wc, entry)
    }
  }

  return { acquire }
}

module.exports = { createCdpSessionRegistry }