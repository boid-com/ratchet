/**
 * Runners (DESIGN.md sections 3, 12.1 and 13): how one role prompt is executed.
 *
 * A runner definition (`config.runners[name]`, already normalized by config validation) is resolved to
 * an argv, an environment and a stdin text for one of the three presets (`dsh`, `claude`, `command`).
 * Every invocation gets its own, new, empty I/O directory under the work root. The process's stdout is
 * parsed incrementally, in the runner's stream format, into normalized events:
 *
 *   { type: 'tool_call',   id, name, input, truncated }      a tool call started
 *   { type: 'tool_result', id, name, isError, errorText }    its result (`lost: true` when synthesized;
 *                                                             `outputTail`: the end of a shell command's output)
 *   { type: 'text',        text }
 *   { type: 'usage',       tokens?, usd? }
 *   { type: 'final',       text, completed, reason }
 *   { type: 'error',       message }                         a runner-level error line (dsh-json)
 *
 * and, when the process is gone, into the runner result of section 3.
 *
 * Rules:
 *
 * - A run the supervisor killed is never "normal", whatever its exit status (DSH exits 0 on SIGTERM).
 * - For `dsh-json`, exit 0 alone is not enough: the last `final` event must say `completed`.
 * - No path inside the state directory reaches a role's environment.
 * - Nothing here decides an outcome; a result only describes how the run ended.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { containedEnv } from './agent-commands.mjs'
import { dshHome, profileModelRows } from './dshsetup.mjs'
import { RatchetError } from './errors.mjs'
import { childEnv, spawnProcess } from './exec.mjs'
import { ensureDir, removeRecursive, writeAtomic } from './fsx.mjs'
import { MAX_ERROR_CHARS, createStreamParser } from './runner-events.mjs'
import { SCRATCH_PROCESS_ENV, captureScratchProcesses, stopScratchProcesses } from './scratch-processes.mjs'
import { trespassEnabled } from './trespass.mjs'

export { createStreamParser } from './runner-events.mjs'

/** The roles a runner can be started for. */
export const ROLES = Object.freeze(['worker', 'planner', 'verifier', 'auditor', 'coach', 'manager'])

/** DSH's own shutdown takes up to 5 seconds, so its kill grace is never shorter than this (section 12.1). */
export const DSH_MIN_KILL_GRACE_SECONDS = 8

/**
 * With `requireCleanStart`, a DSH stderr line containing one of these means an overlay plugin did not
 * load: the worker would run without its stop gate and write guard (section 12.1).
 */
export const CLEAN_START_PHRASES = Object.freeze(['did not activate', 'disabling profile plugin row', 'skipping profile bundle'])

/** A character that can continue a file name; what follows a state-directory path must not be one. */
const NAME_CHAR = /[A-Za-z0-9._~+@%=-]/

/**
 * The definition of a named runner.
 * @param {{ runners: Record<string, object> }} config `ctx.config`
 * @param {string} name a key of `config.runners`
 * @returns {object} the normalized runner definition (`preset`, `frontier`, `env`, `format`, ...)
 * @throws {RatchetError} `E_NOT_FOUND_RUNNER` when no runner has that name
 */
export function getRunner(config, name) {
  if (typeof name !== 'string' || !Object.hasOwn(config.runners, name)) {
    throw new RatchetError('E_NOT_FOUND_RUNNER', `no runner named ${JSON.stringify(name)} is defined in config.runners`, { runner: name })
  }
  return config.runners[name]
}

/**
 * Whether a stream format can report what a run cost. Only `claude-stream-json` carries a cost field
 * (`total_cost_usd`); a frontier runner in any other format is charged by run time (section 9.5).
 * @param {string} format `dsh-json`, `claude-stream-json` or `text`
 * @returns {boolean}
 */
export function formatReportsCost(format) {
  return format === 'claude-stream-json'
}

/**
 * Whether a shell command that exits non-zero reaches the stream as a tool error. `claude-stream-json`
 * marks such a result `is_error`; `dsh-json` reports it as a completed call, and `text` has no calls.
 * @param {string} format `dsh-json`, `claude-stream-json` or `text`
 * @returns {boolean}
 */
export function formatReportsExitStatus(format) {
  return format === 'claude-stream-json'
}

/**
 * The program a runner starts: `dshBin`, `claudeBin`, or the first token of a `command` runner's argv
 * (before token substitution). For `doctor`, which resolves every runner binary.
 * @param {object} runner a normalized runner definition
 * @returns {string}
 */
export function runnerProgram(runner) {
  if (runner.preset === 'dsh') return runner.dshBin
  if (runner.preset === 'claude') return runner.claudeBin
  return runner.argv[0]
}

/**
 * The kill grace of a runner: `monitor.killGraceSeconds`, and at least 8 seconds for the `dsh` preset.
 * @param {{ monitor: { killGraceSeconds: number } }} config
 * @param {object} runner a normalized runner definition
 * @returns {number} seconds between SIGTERM and SIGKILL
 */
export function runnerKillGraceSeconds(config, runner) {
  const grace = config.monitor.killGraceSeconds
  return runner.preset === 'dsh' ? Math.max(grace, DSH_MIN_KILL_GRACE_SECONDS) : grace
}

/**
 * The scratch directory of a worker run (QUALITY.md Q9): inside the I/O directory, so outside the
 * worker's checkout and removed with the run. The caller creates it.
 * @param {{ dir: string }} io from `createIo`
 * @returns {string}
 */
export function scratchDirOf(io) {
  return join(io.dir, 'scratch')
}

/**
 * Create the I/O directory of one invocation (section 3): a new directory under the work root that no
 * other role, attempt or invocation uses, holding only an empty `out/`.
 *
 * @param {{ paths: object }} ctx
 * @param {{ role: string, taskId?: string | null, attempt?: number | null, purpose?: string, guidanceCode?: string | null }} options
 *   `taskId` and `attempt` go together (worker and verifier; `CANARY` and 0 for a canary); `purpose`
 *   names the directory and defaults to the role; `guidanceCode`: the try's code, which its runner gives
 *   the agent with every message from the inbox (a worker's only, section 11.5)
 * @returns {Readonly<{ dir: string, outDir: string, taskFile: string, reportFile: string, promptFile: string, diffFile: string, inbox: string | null, guidanceCode: string | null }>}
 *   `outDir` is `RATCHET_OUT_DIR`, `taskFile` is `RATCHET_TASK_FILE`, `reportFile` is
 *   `RATCHET_REPORT_FILE`, `inbox` is `RATCHET_INBOX` (a worker's only, section 11.5); only `dir`, `outDir`
 *   and `inbox` exist afterwards
 * @throws {RatchetError} `E_USAGE_PATH` for a malformed task id, attempt or purpose
 */
export function createIo(ctx, { role, taskId = null, attempt = null, purpose = role, guidanceCode = null }) {
  if (!ROLES.includes(role)) throw new TypeError(`createIo: unknown role ${JSON.stringify(role)}`)
  const dir = ctx.paths.io({ taskId, attempt, purpose })
  ensureDir(ctx.paths.ioRoot())
  // Not recursive: a directory that already exists is an error, never a directory to share.
  mkdirSync(dir)
  const outDir = ctx.paths.ioOut(dir)
  mkdirSync(outDir)
  // Section 11.5: the operator's guidance reaches a running worker through this directory.
  const inbox = role === 'worker' ? join(dir, 'inbox') : null
  if (inbox !== null) mkdirSync(inbox)
  return Object.freeze({
    dir,
    outDir,
    inbox,
    guidanceCode: inbox === null ? null : guidanceCode,
    taskFile: ctx.paths.ioTaskFile(dir),
    reportFile: ctx.paths.ioReportFile(dir),
    promptFile: ctx.paths.ioPromptFile(dir),
    diffFile: ctx.paths.ioDiffFile(dir),
  })
}

/**
 * Remove an I/O directory and everything in it. A directory that is already gone is fine.
 * @param {{ dir: string }} io from `createIo`
 * @returns {void}
 */
export function removeIo(io) {
  removeRecursive(io.dir)
}

/**
 * The spellings of the state directory to look for in inherited environment values. On macOS the real
 * path of a temporary directory starts with `/private`, and the same directory is commonly named
 * without it.
 * @param {string} stateDir absolute path
 * @returns {string[]}
 */
function stateDirSpellings(stateDir) {
  const spellings = [stateDir]
  if (stateDir.startsWith('/private/')) spellings.push(stateDir.slice('/private'.length))
  return spellings
}

/**
 * Whether a text names the state directory or a path inside it.
 * @param {string} text
 * @param {string[]} spellings from `stateDirSpellings`
 * @returns {boolean}
 */
function mentionsStateDir(text, spellings) {
  for (const spelling of spellings) {
    let from = 0
    for (;;) {
      const at = text.indexOf(spelling, from)
      if (at === -1) break
      const next = text[at + spelling.length]
      if (next === undefined || !NAME_CHAR.test(next)) return true
      from = at + 1
    }
  }
  return false
}

/**
 * The supervisor's environment without anything that names the state directory: a variable whose value
 * mentions it is dropped, except `PATH`, from which only the entries that mention it are removed.
 * @param {Record<string, string | undefined>} base
 * @param {string} stateDir
 * @returns {{ env: Record<string, string>, dropped: string[] }}
 */
function withoutStatePaths(base, stateDir) {
  const spellings = stateDirSpellings(stateDir)
  const env = {}
  const dropped = []
  for (const [name, value] of Object.entries(base ?? {})) {
    if (value === undefined || value === null) continue
    const text = String(value)
    if (!mentionsStateDir(text, spellings)) {
      env[name] = text
      continue
    }
    dropped.push(name)
    if (name === 'PATH') env[name] = text.split(delimiter).filter((entry) => !mentionsStateDir(entry, spellings)).join(delimiter)
  }
  return { env, dropped }
}

/**
 * @param {string} role
 * @param {unknown} taskId
 * @param {unknown} attempt
 * @returns {Record<string, string>} `RATCHET_TASK_ID` and `RATCHET_ATTEMPT` for a worker or verifier
 */
function taskVariables(role, taskId, attempt) {
  if (role !== 'worker' && role !== 'verifier') return {}
  if (typeof taskId !== 'string' || taskId === '' || !Number.isInteger(attempt) || attempt < 0) {
    throw new TypeError(`a ${role} run needs a task id and an attempt number (CANARY and 0 for a canary)`)
  }
  return { RATCHET_TASK_ID: taskId, RATCHET_ATTEMPT: String(attempt) }
}

/**
 * The environment of a role process (section 3): the supervisor's environment scrubbed by
 * `exec.childEnv` and of every value naming the state directory, then `config.env`, then the runner's
 * `env`, then the role variables, which nothing overrides.
 *
 * | Variable | Value |
 * |---|---|
 * | `RATCHET_ROLE` | the role |
 * | `RATCHET_TASK_ID`, `RATCHET_ATTEMPT` | worker and verifier only |
 * | `RATCHET_OUT_DIR` | `<io>/out` |
 * | `RATCHET_TASK_FILE`, `RATCHET_REPORT_FILE` | worker only: `<io>/task.json`, `<io>/report.json` |
 * | `RATCHET_INBOX` | worker only: `<io>/inbox` (section 11.5) |
 *
 * A `dsh` run of any other role gets `RATCHET_TASK_FILE` set to the empty string. The DSH launcher
 * layers `<cwd>/.env` into the environment for every name that is not already set, and a planner,
 * verifier or auditor runs in a checkout of agent-written files, so an unset name could be supplied by
 * that checkout and switch ratchet-gate on; a name set to `''` is skipped by the launcher and leaves the
 * plugin inert (section 12.3). The plugin also stays inert unless `RATCHET_ROLE` is `worker`.
 *
 * `PWD` is set to the working directory and `OLDPWD` is removed. The `dsh` preset gets
 * `DSH_TELEMETRY_DISABLED=1` unless the runner's `env` sets that name.
 *
 * @param {{ config: object, env: Record<string, string | undefined>, stateDir: string, log?: Function }} ctx
 * @param {{ runner: object, role: string, cwd: string, io: { outDir: string, taskFile: string, reportFile: string }, taskId?: string | null, attempt?: number | null }} options
 * @returns {Record<string, string>} the complete environment
 */
export function roleEnvironment(ctx, { runner, role, cwd, io, taskId = null, attempt = null }) {
  const roleVars = { RATCHET_ROLE: role, ...taskVariables(role, taskId, attempt), RATCHET_OUT_DIR: io.outDir }
  if (role === 'worker') {
    roleVars.RATCHET_TASK_FILE = io.taskFile
    roleVars.RATCHET_REPORT_FILE = io.reportFile
    // QUALITY.md Q9: where a worker puts probe scripts and other files that are not its change.
    if (ctx.config.plugin?.scopeGuard === true) roleVars.RATCHET_SCRATCH = scratchDirOf(io)
    if (typeof io.inbox === 'string') roleVars.RATCHET_INBOX = io.inbox
  } else if (runner.preset === 'dsh') {
    // Set, not unset: DSH's launcher fills only unset names from the checkout's .env.
    roleVars.RATCHET_TASK_FILE = ''
  }
  const { env: inherited, dropped } = withoutStatePaths(ctx.env ?? process.env, ctx.stateDir)
  if (dropped.length > 0) ctx.log?.('debug', `not passed to the ${role} (the value names the state directory): ${dropped.join(', ')}`)
  const presetVars = runner.preset === 'dsh' && !Object.hasOwn(runner.env, 'DSH_TELEMETRY_DISABLED') ? { DSH_TELEMETRY_DISABLED: '1' } : {}
  // FLOW.md F13.2: below the project's and the runner's own env, which win.
  return childEnv(inherited, containedEnv(ctx.config, runner), ctx.config.env, presetVars, runner.env, { PWD: cwd, OLDPWD: null }, roleVars)
}

/**
 * Replace the `{cwd}`, `{promptFile}` and `{outDir}` tokens of one argv token. Anything else in braces
 * is left alone, and a replaced value is never scanned again.
 * @param {string} token
 * @param {{ cwd: string, promptFile: string, outDir: string }} values
 * @returns {string}
 */
function substitute(token, values) {
  return token.replace(/\{(cwd|promptFile|outDir)\}/g, (_, name) => values[name])
}

/**
 * @param {object} runner a `dsh` runner
 * @param {{ dir: string }} io
 * @returns {string[]} `<dshBin> --profile <profile> [--patch <file>]... --json --permission-mode <mode>
 *   --approval-policy <policy> [--add-dir <dir>]... -`; launcher flags come before app flags, and the
 *   I/O directory is the last `--add-dir`
 */
function dshArgv(runner, io, follow = []) {
  const addDirs = [...new Set([...runner.addDirs, io.dir])]
  return [
    runner.dshBin,
    '--profile', runner.profile,
    ...[...runner.patches, ...follow].flatMap((file) => ['--patch', file]),
    '--json',
    '--permission-mode', runner.permissionMode,
    '--approval-policy', runner.approvalPolicy,
    ...addDirs.flatMap((dir) => ['--add-dir', dir]),
    '-',
  ]
}

/** The patch a `followModel` runner gets for one run, in its I/O directory. */
export const FOLLOW_MODEL_PATCH = 'follow-model.patch.yml'

/**
 * For a `dsh` runner with `followModel` (section 12.2): copy the named DSH profile's
 * `agent-default-model` rows, as they are at this start, into a patch in the run's I/O directory, given
 * after the configured patches so it wins. On a single-model host, matching the active profile avoids
 * swapping models between the operator and worker on every request. When the
 * profile cannot be read or names no model, the run uses the configured patches alone, with a warning.
 * @param {object} ctx
 * @param {object} runner
 * @param {{ dir: string }} io
 * @returns {string[]} the extra patch files (zero or one)
 */
function followModelPatches(ctx, runner, io) {
  if (typeof runner.followModel !== 'string' || runner.followModel === '') return []
  let found
  try {
    found = profileModelRows(dshHome(ctx.env ?? process.env), runner.followModel)
  } catch (error) {
    ctx.log?.('warn', `followModel: the DSH profile ${JSON.stringify(runner.followModel)} could not be read (${error.message}); the run uses the model in its configured patches`)
    return []
  }
  if (found.rows.length === 0) {
    ctx.log?.('warn', `followModel: ${found.file} has no agent-default-model row; the run uses the model in its configured patches`)
    return []
  }
  const file = join(io.dir, FOLLOW_MODEL_PATCH)
  writeFileSync(file, `# Written by ratchet for this run: the model of the DSH profile "${runner.followModel}" (runner option followModel).\n${found.rows.join('\n')}\n`)
  return [file]
}

/** The Claude Code hook of a worker run: the operator's guidance (section 11.5) and the trespass refusal (FLOW.md F23). */
export const STEER_HOOK = fileURLToPath(new URL('../bin/steer-hook.mjs', import.meta.url))

/** One argument for `sh -c`, single-quoted. */
const shellQuote = (text) => `'${text.replaceAll("'", "'\\''")}'`

/**
 * The `--settings` value of a `claude` worker run: with a task file, a `PreToolUse` hook for every tool that
 * refuses a trespassing call (FLOW.md F23); with an inbox and a try code, a `PostToolUse` hook for every tool
 * and a `Stop` hook that give the operator's guidance (section 11.5). Each runs `bin/steer-hook.mjs`. The
 * refusal is given only the task file's path: the task file holds the worker's checkout and the digests.
 * @param {string | null} inbox
 * @param {string | null} code the try's code (`inbox.mjs` GUIDANCE_CODE)
 * @param {{ node?: string, hook?: string, taskFile?: string | null }} [options] the node binary and the hook
 *   (defaults: this process's node and the hook of this release), and the plugin task file of the run
 * @returns {string} JSON
 */
export function steerSettings(inbox, code, options = {}) {
  return JSON.stringify({ hooks: workerHooks(inbox, code, options) })
}

/** The hooks of `steerSettings`; empty when there is neither a task file nor an inbox with a code. */
function workerHooks(inbox, code, { node = process.execPath, hook = STEER_HOOK, taskFile = null } = {}) {
  const command = (...words) => [node, hook, ...words].map(shellQuote).join(' ')
  const hooks = {}
  if (typeof taskFile === 'string') hooks.PreToolUse = [{ matcher: '*', hooks: [{ type: 'command', command: command('pre-tool-use', taskFile) }] }]
  if (typeof inbox === 'string' && typeof code === 'string') {
    hooks.PostToolUse = [{ matcher: '*', hooks: [{ type: 'command', command: command('post-tool-use', inbox, code) }] }]
    hooks.Stop = [{ hooks: [{ type: 'command', command: command('stop', inbox, code) }] }]
  }
  return hooks
}

/**
 * @param {object} runner a `claude` runner
 * @param {{ dir: string, taskFile: string, inbox?: string | null, guidanceCode?: string | null }} io
 * @param {{ worker: boolean, refuse: boolean }} run a worker run; whether it refuses a trespass
 * @returns {string[]} `<claudeBin> -p --output-format stream-json --verbose --model <model>
 *   [--permission-mode <mode>] [--allowedTools <a,b>] --add-dir <io> [--settings <hooks>] [extraArgs...]`;
 *   `--settings` for every role: the trespass refusal while the trespass monitor is on (FLOW.md F23), and
 *   the guidance hooks when its try has a code, and so an inbox the operator can reach (section 11.5)
 */
function claudeArgv(runner, io, { worker, refuse }) {
  const hooks = workerHooks(worker ? io.inbox ?? null : null, worker ? io.guidanceCode ?? null : null, { taskFile: refuse ? io.taskFile : null })
  return [
    runner.claudeBin,
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', runner.model,
    ...(runner.permissionMode !== '' ? ['--permission-mode', runner.permissionMode] : []),
    ...(runner.allowedTools.length > 0 ? ['--allowedTools', runner.allowedTools.join(',')] : []),
    '--add-dir', io.dir,
    ...(Object.keys(hooks).length > 0 ? ['--settings', JSON.stringify({ hooks })] : []),
    ...runner.extraArgs,
  ]
}

/**
 * Resolve a runner definition to what `spawnProcess` needs for one invocation. Starts nothing and
 * writes nothing.
 *
 * - `dsh`: DSH headless with the brief on stdin (positional `-`), the I/O directory as an `--add-dir`,
 *   `DSH_TELEMETRY_DISABLED=1`, a kill grace of at least 8 seconds, format `dsh-json`.
 * - `claude`: Claude Code headless (`-p --output-format stream-json --verbose --model <model>` plus the
 *   optional flags), the prompt on stdin, the I/O directory as an `--add-dir`, format
 *   `claude-stream-json`.
 * - `command`: the configured argv with `{cwd}`, `{promptFile}` and `{outDir}` replaced; the prompt on
 *   stdin unless `stdin` is `"none"`.
 *
 * @param {{ config: object, env: Record<string, string | undefined>, stateDir: string }} ctx
 * @param {object} options
 * @param {string} options.runner name of the runner in `config.runners`
 * @param {string} options.role `worker`, `planner`, `verifier` or `auditor`
 * @param {string} options.cwd the role's working directory (a scratch repository)
 * @param {{ dir: string, outDir: string, taskFile: string, reportFile: string, promptFile: string }} options.io from `createIo`
 * @param {string} options.prompt the brief or role prompt
 * @param {string | null} [options.taskId] worker and verifier
 * @param {number | null} [options.attempt] worker and verifier
 * @returns {{ runner: string, preset: string, format: string, argv: string[], env: Record<string, string>,
 *   stdin: string | null, killGraceSeconds: number, requireCleanStart: boolean, promptFile: string | null }}
 *   `promptFile` is the file the prompt must be written to before the start (a `command` runner whose
 *   argv uses `{promptFile}`), or null
 * @throws {RatchetError} `E_NOT_FOUND_RUNNER`
 */
export function buildInvocation(ctx, { runner: name, role, cwd, io, prompt, taskId = null, attempt = null }) {
  if (!ROLES.includes(role)) throw new TypeError(`buildInvocation: unknown role ${JSON.stringify(role)}`)
  if (typeof cwd !== 'string' || cwd === '') throw new TypeError('buildInvocation: cwd is required')
  if (typeof prompt !== 'string') throw new TypeError('buildInvocation: prompt must be a string')
  const runner = getRunner(ctx.config, name)
  const env = roleEnvironment(ctx, { runner, role, cwd, io, taskId, attempt })
  const common = {
    runner: name,
    preset: runner.preset,
    format: runner.format,
    env,
    killGraceSeconds: runnerKillGraceSeconds(ctx.config, runner),
    requireCleanStart: runner.preset === 'dsh' && runner.requireCleanStart === true,
  }
  if (runner.preset === 'dsh') return { ...common, argv: dshArgv(runner, io, followModelPatches(ctx, runner, io)), stdin: prompt, promptFile: null }
  if (runner.preset === 'claude') return { ...common, argv: claudeArgv(runner, io, { worker: role === 'worker', refuse: trespassEnabled(ctx.config) }), stdin: prompt, promptFile: null }
  const values = { cwd, promptFile: io.promptFile, outDir: io.outDir }
  return {
    ...common,
    argv: runner.argv.map((token) => substitute(token, values)),
    stdin: runner.stdin === 'none' ? null : prompt,
    promptFile: runner.argv.some((token) => token.includes('{promptFile}')) ? io.promptFile : null,
  }
}

/**
 * How a run ended (section 3):
 *
 * - `killed`: the supervisor started a kill while the process ran (a monitor, the time limit, an abort).
 *   Never `normal`, whatever the exit status.
 * - `normal`: exit code 0 and the stream says the run completed (`summary.completed`).
 * - `abnormal`: everything else, including a process that could not start.
 *
 * @param {{ spawned: boolean, killed: boolean, aborted?: boolean, exitCode: number | null, signal: string | null }} outcome
 *   from `spawnProcess`
 * @param {{ completed: boolean }} summary from the stream parser
 * @returns {'normal' | 'abnormal' | 'killed'}
 */
export function classifyEnd(outcome, summary) {
  if (outcome.killed || outcome.aborted) return 'killed'
  if (!outcome.spawned) return 'abnormal'
  return outcome.exitCode === 0 && outcome.signal === null && summary.completed === true ? 'normal' : 'abnormal'
}

/**
 * Keeps the last characters of a line stream.
 * @param {number} maxChars
 * @returns {{ push(line: string): void, text(): string }}
 */
function createTail(maxChars) {
  let buffer = ''
  return {
    push(line) {
      if (maxChars <= 0) return
      buffer += `${line}\n`
      if (buffer.length > 2 * maxChars) buffer = buffer.slice(-maxChars)
    },
    text: () => (maxChars <= 0 ? '' : buffer.slice(-maxChars)),
  }
}

/** The kill reason of a run stopped after its last word (FLOW.md F13.3). */
export const AFTER_FINAL = 'after-final'

/**
 * Assemble the runner result from how the process ended and what its stream said.
 * @param {object} parts
 * @returns {object} the result described at `startRunner`
 */
function buildResult({ invocation, outcome, summary, cleanStartLine, stderrTail }) {
  const uncleanKill = outcome.killed && outcome.killReason === 'unclean-start'
  // FLOW.md F13.3: stopped after its stream said it completed; what it said stands.
  const afterFinal = outcome.killed && !outcome.aborted && outcome.killReason === AFTER_FINAL && summary.sawFinal === true && summary.completed === true
  const supervisorKill = (outcome.killed || outcome.aborted) && !uncleanKill && !afterFinal
  let ended = uncleanKill ? 'abnormal' : afterFinal ? 'normal' : classifyEnd(outcome, summary)
  // A run that started without its plugins is never a normal end, even if it finished before the kill.
  if (cleanStartLine !== null && ended === 'normal') ended = 'abnormal'
  let fault = null
  let faultDetail = null
  if (cleanStartLine !== null) {
    fault = 'unclean-start'
    faultDetail = cleanStartLine
  } else if (!outcome.spawned && !outcome.aborted) {
    fault = 'spawn'
    faultDetail = outcome.spawnError ?? 'the process could not be started'
  } else if (outcome.cleanup?.gone === false || outcome.scratchCleanup?.gone === false) {
    fault = 'cleanup'
    faultDetail = outcome.scratchCleanup?.gone === false ? 'commands left in the scratch checkout could not be confirmed stopped' : 'the owned resource group could not be confirmed stopped'
  }
  return {
    ended,
    killReason: supervisorKill ? (outcome.killReason ?? 'aborted') : null,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    finalText: summary.finalText,
    toolCalls: summary.toolCalls,
    toolErrors: summary.toolErrors,
    usage: summary.usage,
    ms: outcome.ms,
    runner: invocation.runner,
    preset: invocation.preset,
    format: invocation.format,
    started: outcome.spawned,
    pgid: outcome.pgid,
    fault,
    faultDetail,
    killDetail: null,
    sawFinal: summary.sawFinal,
    finalReason: summary.finalReason,
    errors: summary.errors,
    malformedLines: summary.malformedLines,
    stderrTail,
    outputError: outcome.outputError,
    stdoutBytes: outcome.stdoutBytes,
    stderrBytes: outcome.stderrBytes,
    stdoutTruncated: outcome.stdoutTruncated,
    stderrTruncated: outcome.stderrTruncated,
    leftover: outcome.leftover,
  }
}

/**
 * Start a runner for one role invocation and return a handle at once.
 *
 * The process runs in `cwd`, in its own process group, with the role environment of section 3; its
 * process group is recorded in the supervisor lock while it runs. stdout is parsed in the runner's
 * stream format and each normalized event is passed to `onEvent`; stdout and stderr are also written to
 * `stdoutFile` and `stderrFile` (each capped at `limits.maxOutputBytes`). With `requireCleanStart`, a
 * DSH stderr line that reports a plugin which did not load kills the run.
 *
 * `done` resolves to the runner result of section 3,
 * `{ ended, killReason, exitCode, signal, finalText, toolCalls, toolErrors, usage: { usd?, tokens? }, ms }`,
 * plus:
 *
 * - `runner`, `preset`, `format`, `started` (false when the process could not be started), `pgid`
 * - `fault`: `"spawn"` (could not start; `faultDetail` says why), `"unclean-start"` (`faultDetail` is the
 *   stderr line) or null. A fault is an `infra` outcome with cause `runner`, whatever else is true.
 * - `killDetail`: null here; `monitor.runMonitored` fills it in
 * - `sawFinal`, `finalReason` (the `final` event's `reason.kind`, or the `result` line's `subtype`),
 *   `errors` (runner-level `error` lines), `malformedLines`, `stderrTail`, `outputError`, `stdoutBytes`,
 *   `stderrBytes`, `stdoutTruncated`, `stderrTruncated`, `leftover`
 *
 * `ended` is `"killed"` exactly when a kill was started while the process ran, by `kill(reason)`, by
 * `timeoutSec` (`killReason: "timeout"`) or by the abort signal (`killReason: "aborted"`); such a run is
 * never `"normal"`. A run killed for an unclean start is `"abnormal"` with `fault: "unclean-start"`.
 *
 * @param {{ config: object, env: Record<string, string | undefined>, stateDir: string, paths: object, lock?: object | null, log?: Function }} ctx
 * @param {object} options
 * @param {string} options.runner name of the runner in `config.runners`
 * @param {string} options.role `worker`, `planner`, `verifier` or `auditor`
 * @param {string} options.cwd the role's working directory
 * @param {object} options.io from `createIo`
 * @param {string} options.prompt the brief or role prompt
 * @param {string | null} [options.taskId] worker and verifier (`CANARY` for a canary)
 * @param {number | null} [options.attempt] worker and verifier (0 for a canary)
 * @param {string | null} [options.stdoutFile] where stdout is stored (evidence)
 * @param {string | null} [options.stderrFile] where stderr is stored (evidence)
 * @param {number | null} [options.timeoutSec] kill after this many seconds (default: none; a monitored
 *   run leaves the time limit to the monitor)
 * @param {AbortSignal | null} [options.signal] aborting it kills the run (`killReason: "aborted"`)
 * @param {((event: object) => void) | null} [options.onEvent] every normalized event, in stream order
 * @param {((stream: 'stdout' | 'stderr', bytes: number) => void) | null} [options.onOutput] every chunk
 *   of output, before the events it contains
 * @returns {{ pid: number | null, pgid: number | null, kill(reason: string): boolean, done: Promise<object>, invocation: object }}
 *   `kill` starts the kill ladder and returns false when the process is not running or is already being
 *   killed. `done` rejects only for an internal error (a callback that threw, or a lost supervisor lock),
 *   after the process was killed.
 * @throws {RatchetError} `E_NOT_FOUND_RUNNER`; an `Error` when an output file cannot be opened
 */
export function startRunner(ctx, {
  runner,
  role,
  cwd,
  io,
  prompt,
  taskId = null,
  attempt = null,
  stdoutFile = null,
  stderrFile = null,
  timeoutSec = null,
  signal = null,
  onEvent = null,
  onOutput = null,
}) {
  const invocation = buildInvocation(ctx, { runner, role, cwd, io, prompt, taskId, attempt })
  if (invocation.promptFile !== null) writeAtomic(invocation.promptFile, prompt)
  const parser = createStreamParser(invocation.format)
  const stderrTail = createTail(ctx.config.limits.outputTailChars)
  let cleanStartLine = null
  let recorded = null
  let handle = null

  const emit = (events) => {
    if (onEvent === null) return
    for (const event of events) onEvent(event)
  }
  const onStderrLine = (line) => {
    stderrTail.push(line)
    if (!invocation.requireCleanStart || cleanStartLine !== null) return
    if (!CLEAN_START_PHRASES.some((phrase) => line.includes(phrase))) return
    cleanStartLine = line.trim().slice(0, MAX_ERROR_CHARS)
    handle?.kill('unclean-start')
  }

  const scratch = captureScratchProcesses(ctx, cwd)
  if (scratch !== null) invocation.env[SCRATCH_PROCESS_ENV] = scratch.marker
  handle = spawnProcess({
    argv: invocation.argv,
    resources: ctx.config.execution,
    cwd,
    env: invocation.env,
    stdin: invocation.stdin,
    stdoutFile,
    stderrFile,
    maxOutputBytes: ctx.config.limits.maxOutputBytes,
    onStdoutLine: (line, info) => emit(parser.line(line, info)),
    onStderrLine,
    onOutput,
    timeoutSec,
    killGraceSeconds: invocation.killGraceSeconds,
    signal,
    onSpawn: (pgid) => {
      ctx.lock?.addChild(pgid)
      recorded = pgid
    },
  })

  const tidyScratch = () => stopScratchProcesses(scratch, { graceSeconds: invocation.killGraceSeconds })
  const done = handle.done
    .then(async (outcome) => {
      const cleanup = await tidyScratch()
      if (cleanup !== null) {
        outcome.scratchCleanup = cleanup
        outcome.leftover ||= cleanup.stopped > 0
        if (!cleanup.gone) {
          outcome.killed = true
          outcome.killReason = 'cleanup-failed'
        }
      }
      emit(parser.end())
      return buildResult({ invocation, outcome, summary: parser.summary(), cleanStartLine, stderrTail: stderrTail.text() })
    }, async (error) => {
      await tidyScratch()
      throw error
    })
    .finally(() => {
      if (recorded !== null) ctx.lock?.removeChild(recorded)
    })

  return { pid: handle.pid, pgid: handle.pgid, kill: (reason) => handle.kill(reason), done, invocation }
}
