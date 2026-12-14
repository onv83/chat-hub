'use strict'

function classifyCoverage({ kind, limit, count, oldestTs, windowStartMs }) {
  if (kind === 'window') return 'window'
  if (count < limit) return 'full'
  // Без числовых границ окна полноту утверждать нельзя
  if (!Number.isFinite(oldestTs) || !Number.isFinite(windowStartMs)) return 'truncated'
  if (oldestTs > windowStartMs) return 'truncated'
  return 'full'
}

// The source must supply independent proof; age/count or a legacy `full`
// string alone cannot establish either EOF or a stable snapshot.
function classifyAcquisition(result, undated, identityValid = false) {
  const allowed = new Set(['complete', 'unknown', 'partial', 'error', 'cancelled'])
  let acquisition = result && allowed.has(result.acquisition) ? result.acquisition : 'unknown'
  const safeMethod = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : null
  const valid = item => !!(item && item.proven === true && safeMethod(item.method))
  const eofMethod = safeMethod(result && result.eof && result.eof.method)
  const contractVersion = safeMethod(result && result.eof && result.eof.contractVersion)
  const snapshotMethod = safeMethod(result && result.snapshot && result.snapshot.method)
  const eof = !!(result && result.eof && result.eof.proven === true && eofMethod && contractVersion)
  const snapshot = !!(result && result.snapshot && result.snapshot.proven === true && snapshotMethod)
  const dimensions = {}
  for (const key of ['messages', 'threads', 'attachments', 'unsupportedTypes']) {
    const value = result && result.dimensions && result.dimensions[key]
    dimensions[key] = ['complete', 'unknown', 'partial', 'error', 'cancelled'].includes(value) ? value : 'unknown'
  }
  const reasons = []
  const safeReasons = new Set(['RESOURCE_LIMIT', 'REQUEST_TIMEOUT', 'CURSOR_REPEAT', 'SOURCE_ERROR', 'SOURCE_PARTIAL', 'SOURCE_CANCELLED', 'IDENTITY_CHANGED', 'UNSUPPORTED_TYPE'])
  for (const reason of Array.isArray(result && result.reasons) ? result.reasons : []) {
    if (safeReasons.has(reason) && !reasons.includes(reason)) reasons.push(reason)
  }
  if (acquisition === 'partial' && !reasons.includes('SOURCE_PARTIAL')) reasons.push('SOURCE_PARTIAL')
  if (acquisition === 'error' && !reasons.includes('SOURCE_ERROR')) reasons.push('SOURCE_ERROR')
  if (acquisition === 'cancelled' && !reasons.includes('SOURCE_CANCELLED')) reasons.push('SOURCE_CANCELLED')
  if (!eof) reasons.push('EOF_UNCONFIRMED')
  if (!snapshot) reasons.push('SNAPSHOT_UNCONFIRMED')
  if (!valid(result && result.identity) || !identityValid) reasons.push('IDENTITY_UNCONFIRMED')
  if (!valid(result && result.timestamps) || undated) reasons.push('TIMESTAMPS_UNCONFIRMED')
  if (!valid(result && result.types)) reasons.push('TYPES_UNCONFIRMED')
  if (!valid(result && result.lossless)) reasons.push('LOSSLESS_UNCONFIRMED')
  if (Object.values(dimensions).some(value => value !== 'complete')) reasons.push('DIMENSIONS_UNCONFIRMED')
  if (acquisition === 'complete' && reasons.length) acquisition = 'unknown'
  if (acquisition === 'unknown' && !reasons.length) reasons.push('COMPLETENESS_UNCONFIRMED')
  const evidence = {}
  for (const key of ['identity', 'types', 'timestamps', 'lossless']) {
    const item = result && result[key]
    const proven = valid(item) && (key !== 'identity' || identityValid) && (key !== 'timestamps' || !undated)
    evidence[key] = { proven, method: proven ? safeMethod(item.method) : null }
  }
  return { acquisition, eof: { proven: eof, method: eof ? eofMethod : null, contractVersion: eof ? contractVersion : null }, snapshot: { proven: snapshot, method: snapshot ? snapshotMethod : null }, evidence, reasons, dimensions }
}

module.exports = { classifyCoverage, classifyAcquisition }
