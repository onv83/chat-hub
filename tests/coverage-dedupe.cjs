'use strict'

// Дедупликация vm/source-map функций для coverage-раннера.
// Подключается через --require в главный процесс node --test: --import туда
// не попадает, а отчёт строится именно в главном процессе.

function mergeFunctionRanges(target, source) {
  const byRange = new Map()
  for (const range of [...target.ranges, ...source.ranges]) {
    const key = range.startOffset + ':' + range.endOffset
    if (byRange.has(key)) byRange.get(key).count += range.count
    else byRange.set(key, { ...range })
  }
  const positive = []
  const zero = []
  for (const range of byRange.values()) {
    if (range.count > 0) positive.push(range)
    else zero.push(range)
  }
  for (const range of zero) {
    const containsOther = zero.some(other => other !== range &&
      other.startOffset >= range.startOffset && other.endOffset <= range.endOffset &&
      (other.startOffset > range.startOffset || other.endOffset < range.endOffset))
    if (!containsOther) positive.push(range)
  }
  target.ranges = positive
  target.isBlockCoverage = target.isBlockCoverage || source.isBlockCoverage
}

function dedupeCoverageScripts(scripts) {
  for (const script of scripts) {
    if (!Array.isArray(script.functions)) continue
    const unique = new Map()
    for (const fn of script.functions) {
      const first = fn.ranges && fn.ranges[0]
      const key = fn.functionName + '|' + (first ? first.startOffset : '-') + '|' + (first ? first.endOffset : '-')
      if (!unique.has(key)) {
        unique.set(key, { ...fn, ranges: (fn.ranges || []).map(range => ({ ...range })) })
        continue
      }
      mergeFunctionRanges(unique.get(key), fn)
    }
    script.functions = [...unique.values()]
  }
  return scripts
}

try {
  const { TestCoverage } = require('internal/test_runner/coverage')
  if (TestCoverage && !TestCoverage.prototype.__chatHubCoverageDedupe) {
    const originalGetCoverage = TestCoverage.prototype.getCoverageFromDirectory
    TestCoverage.prototype.getCoverageFromDirectory = function () {
      return dedupeCoverageScripts(originalGetCoverage.call(this))
    }
    TestCoverage.prototype.__chatHubCoverageDedupe = true
  }
} catch {
  // Без --expose-internals дедупликация недоступна; coverage всё равно
  // собирается, но повторяющиеся vm-функции могут занижать проценты.
}
