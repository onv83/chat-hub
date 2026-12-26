import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { ensureBrandedLauncher } from './ensure-branded-launcher.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const launchArguments = args => ['.', ...args]

// DEV-запуск (CHATHUB_DEV_DATA) обязан использовать свой профиль, но не имеет
// права переименовывать/брендировать общий node_modules: в клоне node_modules
// может быть junction на прод, и брендирование ломало установленный ChatHub.exe.
export function resolveElectronBinary() {
  const launcher = require('electron')
  if (typeof launcher !== 'string' || !launcher) {
    throw new Error('Electron executable is unavailable for DEV launch')
  }
  return launcher
}

export async function startBranded({
  args = process.argv.slice(2),
  resolveLauncher = ensureBrandedLauncher,
  spawnImpl = spawn,
  env = process.env,
  resolveDevLauncher = resolveElectronBinary
} = {}) {
  const devData = env && typeof env.CHATHUB_DEV_DATA === 'string' ? env.CHATHUB_DEV_DATA : ''
  const launcher = devData ? await resolveDevLauncher() : await resolveLauncher()
  return spawnImpl(launcher, launchArguments(args), { cwd: root, stdio: 'inherit', windowsHide: false })
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  const child = await startBranded()
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => { try { child.kill(signal) } catch {} })
  }
  child.on('error', error => { console.error(error); process.exitCode = 1 })
  child.on('exit', (code, signal) => process.exitCode = signal ? 1 : (code ?? 1))
}
