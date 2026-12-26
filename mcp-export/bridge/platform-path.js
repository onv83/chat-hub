'use strict'

// Единая точка выбора семантики путей для MCP-коннекторов.
//
// Реестр, отпечатки и seed исторически были написаны на path.win32: приложение
// собиралось под Windows, и жёсткая семантика не мешала. На Linux (Astra)
// path.win32.resolve('/home/astra/pkg') даёт 'C:\\home\\astra\\pkg', поэтому
// allowlist отвергал любой путь коннектора. Здесь выбирается одна семантика на
// процесс: Windows — path.win32 (поведение не меняется), остальные — path.posix.

const path = require('node:path')

const isWindows = process.platform === 'win32'
const p = isWindows ? path.win32 : path.posix

// Каталог с исходниками коннекторов внутри репозитория ChatHub.
// <repo>/mcp-connectors/<service>: на Linux там же оказывается venv, поэтому
// установка не зависит от Windows-путей ~/mcp.
function repositoryRoot() {
  return path.resolve(__dirname, '..', '..')
}

function bundledConnectorsDir() {
  return p.join(repositoryRoot(), 'mcp-connectors')
}

module.exports = { isWindows, p, repositoryRoot, bundledConnectorsDir }
