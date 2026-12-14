'use strict'

const MAX_PROJECT_LENGTH = 80
// Project labels become Markdown metadata and a filename component. Keep the
// contract deliberately small: Unicode letters/numbers plus filename-safe
// separators, never markup, shell syntax, URLs, or path syntax.
const SAFE_PROJECT_CHARS = /^[\p{L}\p{N}\p{M} ._()+\-–—]+$/u
const CONTROL_CHARS = /\p{Cc}/u
const WINDOWS_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu

function normalizedValue(raw) {
  return String(raw).trim().replace(/\s+/gu, ' ')
}

function isSafeProjectLabel(value, raw) {
  if (!value || value.length > MAX_PROJECT_LENGTH) return false
  if (CONTROL_CHARS.test(String(raw))) return false
  if (!SAFE_PROJECT_CHARS.test(value) || !/[\p{L}\p{N}]/u.test(value)) return false
  // Numeric Jira-style identifiers keep the historical 1..10 digit bound;
  // textual labels may use the wider config limit above.
  if (/^\d+$/.test(value) && value.length > 10) return false
  // A leading/trailing dot, a dot run, or a Windows device name can produce
  // an unsafe or surprising filename even though it has no path separator.
  if (value.startsWith('.') || value.endsWith('.') || value.includes('..')) return false
  if (WINDOWS_DEVICE_NAME.test(value)) return false
  return true
}

function parseProjects(raw) {
  const projects = []
  const rejected = []
  const seenProjects = new Set()
  const seenRejected = new Set()
  if (raw === null || raw === undefined) return { projects, rejected }

  for (const item of String(raw).split(',')) {
    const value = normalizedValue(item)
    if (!value) continue
    const valid = isSafeProjectLabel(value, item)
    const target = valid ? projects : rejected
    const seen = valid ? seenProjects : seenRejected
    if (seen.has(value)) continue
    seen.add(value)
    target.push(value)
  }
  return { projects, rejected }
}

module.exports = { parseProjects, isSafeProjectLabel }
