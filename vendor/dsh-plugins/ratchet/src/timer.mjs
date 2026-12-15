/**
 * `ratchet timer print|install|uninstall` (DESIGN.md section 11): run `ratchet tick` on a clock with a
 * launchd agent on macOS or a systemd user timer on Linux. `ratchet serve print|install|uninstall`
 * (section 10.2) keeps the progress page running the same way (`servePlan`).
 *
 * The unit runs the node binary that is running now (by absolute path) with this checkout's
 * `bin/ratchet.mjs tick --repo <repo> --state <state>`, and carries the caller's `PATH`, because a timer
 * starts with a bare environment and the project's commands and runners are found through `PATH`.
 *
 * `timerPlan` is pure: it returns the unit files and the commands that load and unload them, and touches
 * nothing. `timerText` prints a plan (`timer print`). `installTimer` and `uninstallTimer` carry a plan
 * out; they take the function that runs a command, so tests install into a temporary home without
 * calling `launchctl` or `systemctl`.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RatchetError } from './errors.mjs'
import { runArgv } from './exec.mjs'
import { exists, removeFile, sha256, writeAtomic } from './fsx.mjs'

/** Seconds between ticks when `--interval` is not given. */
export const DEFAULT_TIMER_INTERVAL_SEC = 60

/** How long `launchctl` or `systemctl` may take. */
const COMMAND_TIMEOUT_SEC = 60

const CONTROL_CHARS = /[\0-\x1f\x7f]/

/** Absolute path of the CLI entry point of this checkout. */
export function cliScript() {
  return fileURLToPath(new URL('../bin/ratchet.mjs', import.meta.url))
}

/**
 * @param {string} value
 * @returns {string} the value escaped for XML character data
 */
function xml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * One argument of a systemd `ExecStart=` line: double-quoted, with `\`, `"`, `%` (specifiers) and `$`
 * (variable expansion) escaped.
 * @param {string} value
 * @returns {string}
 */
function systemdArg(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`
}

/**
 * One `NAME=value` assignment of a systemd `Environment=` line: double-quoted, with `\`, `"` and `%`
 * escaped (`$` is not expanded there).
 * @param {string} name
 * @param {string} value
 * @returns {string}
 */
function systemdAssignment(name, value) {
  return `"${`${name}=${value}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`
}

/**
 * The name a project's timer goes by: the repository's directory name (reduced to letters, digits, `_`
 * and `-`) plus eight hex digits of the hash of the repository and state directory paths, so two
 * projects, or one repository with two state directories, never share a unit.
 * @param {string} repo
 * @param {string} stateDir
 * @returns {string}
 */
export function timerSlug(repo, stateDir) {
  const name = basename(repo).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project'
  return `${name}-${sha256(`${repo}\0${stateDir}`).slice(0, 8)}`
}

/**
 * @param {object} plan fields shared by both platforms
 * @returns {string} the launchd property list
 */
function launchdPlist({ label, command, repo, path, intervalSec, logFile, jobs = false }) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...command.map((arg) => `    <string>${xml(arg)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xml(repo)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${xml(path)}</string>`,
    '  </dict>',
    '  <key>StartInterval</key>',
    `  <integer>${Math.max(1, Math.round(intervalSec))}</integer>`,
    '  <key>RunAtLoad</key>',
    '  <false/>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${xml(logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(logFile)}</string>`,
    // FLOW.md F9: a cycle's standing jobs run on after it in their own sessions.
    ...(jobs ? ['  <key>AbandonProcessGroup</key>', '  <true/>'] : []),
    '</dict>',
    '</plist>',
  ]
  return `${lines.join('\n')}\n`
}

/**
 * @param {object} plan fields shared by both platforms
 * @returns {{ service: string, timer: string }} the two systemd unit files
 */
function systemdUnits({ name, command, repo, path, intervalSec, jobs = false }) {
  const seconds = `${Math.max(1, Math.round(intervalSec))}s`
  const service = [
    '[Unit]',
    `Description=ratchet tick for ${repo.replace(/%/g, '%%')}`,
    '',
    '[Service]',
    'Type=oneshot',
    `WorkingDirectory=${repo.replace(/%/g, '%%')}`,
    `Environment=${systemdAssignment('PATH', path)}`,
    `ExecStart=${command.map(systemdArg).join(' ')}`,
    // A tick that finds the supervisor halted or paused exits 2: that is an answer, not a failed unit.
    'SuccessExitStatus=2',
    'TimeoutStartSec=infinity',
    // FLOW.md F9: a cycle's standing jobs run on after it in their own sessions; only the tick itself is
    // stopped with the unit. Without jobs the unit keeps its whole-group kill.
    ...(jobs ? ['KillMode=process'] : []),
    '',
  ]
  const timer = [
    '[Unit]',
    `Description=ratchet tick timer for ${repo.replace(/%/g, '%%')}`,
    '',
    '[Timer]',
    `OnActiveSec=${seconds}`,
    // Counted from the end of the previous tick, so two ticks never overlap.
    `OnUnitInactiveSec=${seconds}`,
    'AccuracySec=1s',
    `Unit=${name}.service`,
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ]
  return { service: service.join('\n'), timer: timer.join('\n') }
}

/**
 * Plan the timer of one project: the unit files and the commands that load and unload them. Pure;
 * nothing is written and nothing is started.
 *
 * @param {object} options
 * @param {string} options.repo absolute path of the repository (`ctx.repo`)
 * @param {string} options.stateDir absolute path of the state directory (`ctx.stateDir`)
 * @param {number} [options.intervalSec] seconds between ticks (default `DEFAULT_TIMER_INTERVAL_SEC`)
 * @param {Record<string, string | undefined>} [options.env] the caller's environment: `PATH` goes into the
 *   unit; `HOME` and `XDG_CONFIG_HOME` say where the unit lives (default: this process's)
 * @param {string} [options.platform] `darwin` or `linux` (default: this machine's)
 * @param {string} [options.node] absolute path of the node binary (default: the running one)
 * @param {string} [options.script] absolute path of `bin/ratchet.mjs` (default: this checkout's)
 * @param {number} [options.uid] the user id, for the launchd domain (default: this process's)
 * @returns {{ kind: 'launchd' | 'systemd', name: string, intervalSec: number, command: string[],
 *   files: { path: string, content: string }[], install: { argv: string[], optional: boolean }[],
 *   uninstall: { argv: string[], optional: boolean }[], notes: string[] }} `optional` commands may fail
 *   (unloading a unit that was never loaded)
 * @throws {RatchetError} `E_USAGE_INTERVAL` for an interval that is not a number of at least 1 second,
 *   `E_USAGE_TIMER_PATH` for a path a unit file cannot hold, `E_PRECONDITION_PLATFORM` on a platform
 *   other than macOS and Linux (all exit 3)
 */
export function timerPlan({
  repo, stateDir, intervalSec = DEFAULT_TIMER_INTERVAL_SEC, env = process.env, platform = process.platform, node = process.execPath,
  script = cliScript(), uid = typeof process.getuid === 'function' ? process.getuid() : 0, jobs = false,
}) {
  if (typeof intervalSec !== 'number' || !Number.isFinite(intervalSec) || intervalSec < 1) {
    throw new RatchetError('E_USAGE_INTERVAL', `--interval must be a number of seconds, at least 1; got ${JSON.stringify(intervalSec)}`, { intervalSec })
  }
  const path = typeof env.PATH === 'string' ? env.PATH : ''
  for (const [what, value] of [['the repository path', repo], ['the state directory path', stateDir], ['the node binary path', node], ['the ratchet script path', script], ['PATH', path]]) {
    if (typeof value !== 'string' || CONTROL_CHARS.test(value)) {
      throw new RatchetError('E_USAGE_TIMER_PATH', `${what} contains a control character and cannot be written into a timer unit`, { what })
    }
  }
  const home = typeof env.HOME === 'string' && env.HOME !== '' ? env.HOME : homedir()
  const slug = timerSlug(repo, stateDir)
  const command = [node, script, 'tick', '--repo', repo, '--state', stateDir]
  const notes = [
    'Only PATH is carried into the timer. Variables your runners and commands need (API keys, for example) belong in config.json: "env" for every command and runner, or "runners.<name>.env".',
  ]

  if (platform === 'darwin') {
    const label = `local.ratchet.tick.${slug}`
    const file = join(home, 'Library', 'LaunchAgents', `${label}.plist`)
    const logFile = join(stateDir, 'timer.log')
    const domain = `gui/${uid}`
    return {
      kind: 'launchd',
      name: label,
      intervalSec,
      command,
      files: [{ path: file, content: launchdPlist({ label, command, repo, path, intervalSec, logFile, jobs }) }],
      install: [
        { argv: ['launchctl', 'bootout', `${domain}/${label}`], optional: true },
        { argv: ['launchctl', 'bootstrap', domain, file], optional: false },
      ],
      uninstall: [{ argv: ['launchctl', 'bootout', `${domain}/${label}`], optional: true }],
      notes: [...notes, `What the ticks print goes to ${logFile}.`],
    }
  }
  if (platform === 'linux') {
    const name = `ratchet-tick-${slug}`
    const configHome = typeof env.XDG_CONFIG_HOME === 'string' && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config')
    const dir = join(configHome, 'systemd', 'user')
    const units = systemdUnits({ name, command, repo, path, intervalSec, jobs })
    return {
      kind: 'systemd',
      name,
      intervalSec,
      command,
      files: [
        { path: join(dir, `${name}.service`), content: units.service },
        { path: join(dir, `${name}.timer`), content: units.timer },
      ],
      install: [
        { argv: ['systemctl', '--user', 'daemon-reload'], optional: false },
        { argv: ['systemctl', '--user', 'enable', '--now', `${name}.timer`], optional: false },
      ],
      uninstall: [
        { argv: ['systemctl', '--user', 'disable', '--now', `${name}.timer`], optional: true },
        { argv: ['systemctl', '--user', 'daemon-reload'], optional: true },
      ],
      notes: [...notes, `What the ticks print goes to the user journal (journalctl --user -u ${name}.service). For ticks while you are logged out, run "loginctl enable-linger".`],
    }
  }
  throw new RatchetError('E_PRECONDITION_PLATFORM', `ratchet timer supports macOS (launchd) and Linux (systemd); this platform is ${platform}`, { platform })
}

/**
 * @param {object} plan fields of the page service
 * @returns {string} the launchd property list of `ratchet serve`: started at load and kept alive
 */
function launchdServePlist({ label, command, repo, path, logFile }) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...command.map((arg) => `    <string>${xml(arg)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xml(repo)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${xml(path)}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    // A server that cannot start (its port is taken) is not restarted more often than this.
    '  <key>ThrottleInterval</key>',
    '  <integer>30</integer>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${xml(logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(logFile)}</string>`,
    '</dict>',
    '</plist>',
  ]
  return `${lines.join('\n')}\n`
}

/**
 * Plan the service that keeps `ratchet serve` running for one project (section 10.2): a launchd agent
 * with `KeepAlive` on macOS, a systemd user service with `Restart=always` on Linux. Pure; nothing is
 * written and nothing is started. The unit runs the running node binary with this checkout's
 * `bin/ratchet.mjs serve --repo <repo> --state <state> --port <port> --host <host>` and the caller's
 * `PATH`, like the tick timer. Its output goes to a log outside the state directory, which the page
 * never writes.
 *
 * @param {object} options as for `timerPlan`, with `port` and `host` instead of `intervalSec`
 * @param {string} options.repo
 * @param {string} options.stateDir
 * @param {number} options.port
 * @param {string} options.host
 * @returns {{ kind: 'launchd' | 'systemd', name: string, command: string[], files: { path: string, content: string }[],
 *   install: { argv: string[], optional: boolean }[], uninstall: { argv: string[], optional: boolean }[], notes: string[] }}
 * @throws {RatchetError} as `timerPlan`; `E_USAGE_PORT` for a port that is not 1 to 65535 and
 *   `E_USAGE_HOST` for a host that is not a plain address or name (exit 3)
 */
export function servePlan({
  repo, stateDir, port, host, env = process.env, platform = process.platform, node = process.execPath,
  script = cliScript(), uid = typeof process.getuid === 'function' ? process.getuid() : 0,
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RatchetError('E_USAGE_PORT', `--port must be a port number from 1 to 65535 for a service; got ${JSON.stringify(port)}`, { port })
  }
  if (typeof host !== 'string' || !/^[A-Za-z0-9.:[\]-]+$/.test(host)) {
    throw new RatchetError('E_USAGE_HOST', `--host must be an address or a host name; got ${JSON.stringify(host)}`, { host })
  }
  const path = typeof env.PATH === 'string' ? env.PATH : ''
  for (const [what, value] of [['the repository path', repo], ['the state directory path', stateDir], ['the node binary path', node], ['the ratchet script path', script], ['PATH', path]]) {
    if (typeof value !== 'string' || CONTROL_CHARS.test(value)) {
      throw new RatchetError('E_USAGE_TIMER_PATH', `${what} contains a control character and cannot be written into a service unit`, { what })
    }
  }
  const home = typeof env.HOME === 'string' && env.HOME !== '' ? env.HOME : homedir()
  const slug = timerSlug(repo, stateDir)
  const command = [node, script, 'serve', '--repo', repo, '--state', stateDir, '--port', String(port), '--host', host]
  const url = `http://${host === '0.0.0.0' || host === '::' ? 'localhost' : host}:${port}/`
  const notes = [`The page will be at ${url}.`]
  if (host === '0.0.0.0' || host === '::') notes.push('It listens on every network interface and has no login: anyone who can reach this machine can read it.')

  if (platform === 'darwin') {
    const label = `local.ratchet.serve.${slug}`
    const file = join(home, 'Library', 'LaunchAgents', `${label}.plist`)
    const logFile = join(home, 'Library', 'Logs', `ratchet-serve-${slug}.log`)
    const domain = `gui/${uid}`
    return {
      kind: 'launchd',
      name: label,
      command,
      files: [{ path: file, content: launchdServePlist({ label, command, repo, path, logFile }) }],
      install: [
        { argv: ['launchctl', 'bootout', `${domain}/${label}`], optional: true },
        { argv: ['launchctl', 'bootstrap', domain, file], optional: false },
      ],
      uninstall: [{ argv: ['launchctl', 'bootout', `${domain}/${label}`], optional: true }],
      notes: [...notes, `What the server prints goes to ${logFile}.`],
    }
  }
  if (platform === 'linux') {
    const name = `ratchet-serve-${slug}`
    const configHome = typeof env.XDG_CONFIG_HOME === 'string' && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config')
    const service = [
      '[Unit]',
      `Description=ratchet progress page for ${repo.replace(/%/g, '%%')}`,
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${repo.replace(/%/g, '%%')}`,
      `Environment=${systemdAssignment('PATH', path)}`,
      `ExecStart=${command.map(systemdArg).join(' ')}`,
      'Restart=always',
      'RestartSec=10',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n')
    return {
      kind: 'systemd',
      name,
      command,
      files: [{ path: join(configHome, 'systemd', 'user', `${name}.service`), content: service }],
      install: [
        { argv: ['systemctl', '--user', 'daemon-reload'], optional: false },
        { argv: ['systemctl', '--user', 'enable', '--now', `${name}.service`], optional: false },
      ],
      uninstall: [
        { argv: ['systemctl', '--user', 'disable', '--now', `${name}.service`], optional: true },
        { argv: ['systemctl', '--user', 'daemon-reload'], optional: true },
      ],
      notes: [...notes, `What the server prints goes to the user journal (journalctl --user -u ${name}.service). To keep it running while you are logged out, run "loginctl enable-linger".`],
    }
  }
  throw new RatchetError('E_PRECONDITION_PLATFORM', `ratchet serve install supports macOS (launchd) and Linux (systemd); this platform is ${platform}`, { platform })
}

/**
 * Whether the timer installed for this project lets a cycle's standing jobs outlive it (FLOW.md F9.1):
 * `KillMode=process` in its service (`AbandonProcessGroup` on macOS), which `timer install` writes only
 * when jobs are declared. False for a timer installed before the project's first job: each cycle's end
 * then stops the jobs it started. Null when no timer of this project is installed.
 * @param {ReturnType<typeof timerPlan>} plan a plan made with `jobs: true`
 * @returns {boolean | null}
 */
export function installedTimerKeepsJobs(plan) {
  const unit = plan.files.find((file) => file.path.endsWith('.service') || file.path.endsWith('.plist'))
  let text
  try {
    text = readFileSync(unit.path, 'utf8')
  } catch {
    return null
  }
  return plan.kind === 'launchd' ? text.includes('<key>AbandonProcessGroup</key>') : /^KillMode=process$/m.test(text)
}

/**
 * A plan as text, for `ratchet timer print`: every unit file with its path, then the commands `install`
 * would run. Nothing is installed.
 * @param {ReturnType<typeof timerPlan>} plan
 * @returns {string}
 */
export function timerText(plan) {
  const lines = []
  for (const file of plan.files) lines.push(`# ${file.path}`, file.content.trimEnd(), '')
  lines.push(`# "ratchet ${plan.command[2] === 'serve' ? 'serve' : 'timer'} install" writes the file${plan.files.length === 1 ? '' : 's'} above and runs:`)
  for (const step of plan.install) lines.push(`#   ${step.argv.join(' ')}`)
  for (const note of plan.notes) lines.push(`# ${note}`)
  return `${lines.join('\n')}\n`
}

/**
 * Run `launchctl` or `systemctl` with the caller's environment.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} env
 * @returns {Promise<{ state: string, detail: string, stderr: string }>}
 */
async function runTool(argv, env) {
  const result = await runArgv({ argv, env, timeoutSec: COMMAND_TIMEOUT_SEC })
  return { state: result.state, detail: result.detail, stderr: String(result.stderr ?? '').trim() }
}

/**
 * Run the commands of a plan in order.
 * @param {readonly { argv: string[], optional: boolean }[]} steps
 * @param {(argv: string[]) => Promise<{ state: string, detail?: string, stderr?: string }>} exec
 * @param {string} what `install` or `uninstall`, for the error message
 * @returns {Promise<{ argv: string[], state: string, optional: boolean }[]>}
 * @throws {RatchetError} `E_NO_TIMER` (exit 4) when a required command does not pass
 */
async function runSteps(steps, exec, what) {
  const done = []
  for (const step of steps) {
    const result = await exec(step.argv)
    done.push({ argv: step.argv, state: result.state, optional: step.optional })
    if (result.state !== 'pass' && !step.optional) {
      const said = [result.detail, result.stderr].filter((part) => typeof part === 'string' && part !== '').join(': ')
      throw new RatchetError('E_NO_TIMER', `timer ${what}: "${step.argv.join(' ')}" did not succeed${said === '' ? '' : ` (${said})`}`, { argv: step.argv, state: result.state })
    }
  }
  return done
}

/**
 * Install a planned timer: write its unit files (atomically), then load it.
 * @param {ReturnType<typeof timerPlan>} plan
 * @param {{ exec?: (argv: string[]) => Promise<{ state: string, detail?: string, stderr?: string }>, env?: Record<string, string | undefined> }} [options]
 *   `exec` runs one command and returns its tri-state result (default: the real `launchctl` / `systemctl`)
 * @returns {Promise<{ files: string[], commands: { argv: string[], state: string, optional: boolean }[] }>}
 * @throws {RatchetError} `E_NO_TIMER` (exit 4) when the unit could not be loaded; the files stay, so
 *   `ratchet timer uninstall` removes them
 */
export async function installTimer(plan, { exec = null, env = process.env } = {}) {
  const run = exec ?? ((argv) => runTool(argv, env))
  for (const file of plan.files) writeAtomic(file.path, file.content)
  const commands = await runSteps(plan.install, run, 'install')
  return { files: plan.files.map((file) => file.path), commands }
}

/**
 * Uninstall a planned timer: unload it, then remove its unit files. Uninstalling a timer that was never
 * installed is not an error.
 * @param {ReturnType<typeof timerPlan>} plan
 * @param {{ exec?: (argv: string[]) => Promise<{ state: string, detail?: string, stderr?: string }>, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<{ removed: string[], commands: { argv: string[], state: string, optional: boolean }[] }>}
 *   `removed`: the unit files that existed
 */
export async function uninstallTimer(plan, { exec = null, env = process.env } = {}) {
  const run = exec ?? ((argv) => runTool(argv, env))
  const present = plan.files.filter((file) => exists(file.path))
  // systemd must stop the timer before its files go; launchd unloads by label either way.
  const unload = plan.uninstall.filter((step) => !step.argv.includes('daemon-reload'))
  const reload = plan.uninstall.filter((step) => step.argv.includes('daemon-reload'))
  const commands = await runSteps(unload, run, 'uninstall')
  for (const file of present) removeFile(file.path)
  commands.push(...await runSteps(reload, run, 'uninstall'))
  return { removed: present.map((file) => file.path), commands }
}
