/**
 * `ratchet-ui service print|install|uninstall` (ARCHITECTURE §16): a systemd user unit named
 * `ratchet-ui.service` that keeps the server running. It binds loopback unless told otherwise and never
 * contains the token (the server reads it from its data directory).
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { childEnvironment } from './child-environment.ts'

export const UNIT_NAME = 'ratchet-ui.service'
const MAIN = resolve(fileURLToPath(new URL('./main.ts', import.meta.url)))

export interface UnitOptions {
  host: string
  port: number
  dataDir: string
  requireLogin: boolean
  /** `--observe-only`: every project watched, none operated (a run someone else operates). */
  observeOnly: boolean
  /** `--read-token`: also accept the read-only token, for ratchet-view's bridge. The token stays in the data directory. */
  readToken: boolean
  /** The previews' port; null: any free port at each start (a firewall then cannot let it through). */
  previewPort: number | null
  node?: string
  main?: string
}

/** systemd's quoting for one word of `ExecStart` or `Environment`. */
function quoted(word: string): string {
  return `"${word.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`
}

export function unitText(options: UnitOptions): string {
  const exec = [
    options.node ?? process.execPath,
    options.main ?? MAIN,
    'serve',
    '--host',
    options.host,
    '--port',
    String(options.port),
    ...(options.requireLogin ? ['--require-login'] : []),
    ...(options.observeOnly ? ['--observe-only'] : []),
    ...(options.readToken ? ['--read-token'] : []),
    ...(options.previewPort === null ? [] : ['--preview-port', String(options.previewPort)]),
  ]
  return [
    '[Unit]',
    'Description=Ratchet UI: the live interface for Ratchet projects',
    'After=default.target',
    '',
    '[Service]',
    'Type=simple',
    `Environment=${quoted(`RATCHET_UI_DATA=${options.dataDir}`)}`,
    `ExecStart=${exec.map(quoted).join(' ')}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

export function userUnitDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? homedir(), '.config'), 'systemd', 'user')
}

export interface ServiceIo {
  unitDir: string
  /** Runs `systemctl --user <args>`; tests pass a fake. */
  systemctl(args: string[]): { status: number | null; output: string }
}

export const realServiceIo = (env: NodeJS.ProcessEnv = process.env): ServiceIo => ({
  unitDir: userUnitDir(env),
  systemctl(args) {
    const result = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', env: childEnvironment(env) })
    return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
  },
})

export function installService(options: UnitOptions, io: ServiceIo): string[] {
  mkdirSync(io.unitDir, { recursive: true })
  const path = join(io.unitDir, UNIT_NAME)
  writeFileSync(path, unitText(options))
  // `restart`, not `enable --now`: installing again (another address) must replace a server that runs.
  const steps = [['daemon-reload'], ['enable', UNIT_NAME], ['restart', UNIT_NAME]]
  const lines = [`wrote ${path}`]
  for (const step of steps) {
    const result = io.systemctl(step)
    lines.push(`systemctl --user ${step.join(' ')}: ${result.status === 0 ? 'ok' : `failed (${result.output.trim()})`}`)
    if (result.status !== 0) break
  }
  return lines
}

export function uninstallService(io: ServiceIo): string[] {
  const lines: string[] = []
  const stop = io.systemctl(['disable', '--now', UNIT_NAME])
  lines.push(`systemctl --user disable --now ${UNIT_NAME}: ${stop.status === 0 ? 'ok' : 'not running'}`)
  rmSync(join(io.unitDir, UNIT_NAME), { force: true })
  lines.push(`removed ${join(io.unitDir, UNIT_NAME)}`)
  io.systemctl(['daemon-reload'])
  return lines
}
