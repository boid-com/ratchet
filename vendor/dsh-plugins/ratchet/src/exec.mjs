/**
 * Processes: the tri-state command executor of DESIGN.md section 4.1, the lower-level spawn used for
 * runner processes, and process-group kill.
 *
 * Rules every function here follows:
 *
 * - A child runs in its own process group (its own session), so the whole tree can be signalled at once.
 * - The result is decided by the child's exit status, never by its stdio closing: a background process
 *   that keeps the pipe open cannot delay or change the result.
 * - A kill is a ladder: SIGCONT and SIGTERM to the group, then SIGKILL after the grace period.
 * - When the child ends for any reason, whatever remains of its process group is terminated before the
 *   function returns.
 * - A command that fails, cannot start, times out or is killed is a result (`undetermined` or `fail`),
 *   not an exception. Exceptions are reserved for caller bugs (bad arguments) and for callbacks that throw.
 * - `undetermined` is never `pass`.
 *
 * The only place a shell is used is `runCommand`: the configured `shell` argv plus one configured
 * command string. Everything else takes an argv array.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { monoNow, sleep } from './clock.mjs'
import { RatchetError } from './errors.mjs'
import { createOutputSink, createTap } from './process-output.mjs'
import { acquireResourceLease, prepareResourceJob } from './resources.mjs'

export { createOutputSink } from './process-output.mjs'

/** Exit codes that mean "the command could not run" (`exit.undeterminedCodes` default). */
export const DEFAULT_UNDETERMINED_CODES = Object.freeze([124, 126, 127])

/** Default `shell`: how a configured command string is run. */
export const DEFAULT_SHELL = Object.freeze(['/bin/sh', '-c'])

/** Default bytes of stdout or stderr that `runArgv` and `spawnProcess` capture in memory. */
export const DEFAULT_CAPTURE_BYTES = 64 * 1024 * 1024

const DEFAULT_KILL_GRACE_SECONDS = 10

const DEFAULT_MAX_OUTPUT_BYTES = 20_000_000

const DEFAULT_TAIL_CHARS = 4000

/** setTimeout cannot wait longer than this; longer waits are re-armed. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** How long to wait for stdio to close once the process and its group are gone. */
const DRAIN_MS = 1000

/** The wait for stdio is taken in turns of the event loop this long, so pending reads get to run. */
const DRAIN_TURN_MS = 50

/** How long to wait for a group to disappear after SIGKILL. */
const REAP_MS = 3000

/**
 * Variables never inherited by a child from the supervisor's own environment: the supervisor's inputs
 * and test hooks, the per-role variables of an enclosing run, and the git variables that would point a
 * `git` command inside a scratch repository at some other repository.
 */
const SCRUBBED_ENV = new Set([
  'RATCHET_STATE', 'RATCHET_FAKE_NOW', 'RATCHET_TEST', 'RATCHET_FAULT',
  'RATCHET_ROLE', 'RATCHET_TASK_ID', 'RATCHET_ATTEMPT', 'RATCHET_OUT_DIR', 'RATCHET_TASK_FILE', 'RATCHET_REPORT_FILE',
  'RATCHET_EVENT', 'RATCHET_MESSAGE', 'RATCHET_PROCESS_SCOPE',
  // FLOW.md F11.7: only the supervisor names a run's targets; a stray one would narrow every whole-suite run.
  'RATCHET_TEST_TARGETS', 'RATCHET_ARTIFACTS',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX',
])

/**
 * Build the environment of a child process: `base` without the variables a child must not inherit (the
 * supervisor's `RATCHET_*` inputs and test hooks, per-role variables of an enclosing run, and git's
 * repository-location variables), then each layer applied in order. In a layer, `undefined` or `null`
 * removes a variable. Layers are not scrubbed, so a role's `RATCHET_ROLE` goes in a layer.
 *
 * @param {Record<string, string | undefined>} [base] usually `ctx.env`
 * @param {...(Record<string, string | null | undefined> | null | undefined)} layers for example
 *   `config.env`, a runner's `env`, the role variables
 * @returns {Record<string, string>}
 */
export function childEnv(base = process.env, ...layers) {
  const env = {}
  for (const [name, value] of Object.entries(base ?? {})) {
    if (value !== undefined && value !== null && !SCRUBBED_ENV.has(name)) env[name] = String(value)
  }
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer ?? {})) {
      if (value === undefined || value === null) delete env[name]
      else env[name] = String(value)
    }
  }
  return env
}

/**
 * @param {unknown} pgid
 * @returns {void}
 * @throws {RatchetError} `E_BAD_PGID` unless `pgid` is an integer above 1 that is not this process
 */
function assertPgid(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) {
    throw new RatchetError('E_BAD_PGID', `refusing to signal process group ${JSON.stringify(pgid)}: not a child process-group id`, { pgid })
  }
}

/**
 * Send a signal to every process of a group.
 * @param {number} pgid
 * @param {string | number} signal a signal name, or 0 to only test for existence
 * @returns {boolean} false when the group has no process that can be signalled (it is gone, or, on
 *   macOS, only zombies remain, which is reported as EPERM)
 */
function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal)
    return true
  } catch (error) {
    if (error.code === 'ESRCH' || error.code === 'EPERM') return false
    throw error
  }
}

/**
 * Whether any process listed under a Linux `/proc` belongs to a process group and is not a zombie.
 *
 * On Linux a signal "reaches" a group that consists only of zombies, so `kill(-pgid, 0)` keeps
 * succeeding for as long as their parent does not reap them (a container whose PID 1 never reaps, for
 * example). Such a group has nothing left to kill and must count as gone.
 *
 * @param {number} pgid process-group id
 * @param {string} [procRoot] the proc filesystem (default `/proc`)
 * @returns {boolean} true when a live member exists, and also when `procRoot` cannot be listed (unknown
 *   is treated as alive)
 */
export function procGroupHasLiveMember(pgid, procRoot = '/proc') {
  let names
  try {
    names = readdirSync(procRoot)
  } catch {
    return true
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    let stat
    try {
      stat = readFileSync(`${procRoot}/${name}/stat`, 'latin1')
    } catch {
      continue
    }
    // "pid (comm) state ppid pgrp ..."; comm may itself contain spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (Number(fields[2]) === pgid && fields[0] !== 'Z' && fields[0] !== 'X') return true
  }
  return false
}

/**
 * Whether a process group still has something to kill: a member that can be signalled and is not a
 * zombie.
 * @param {number} pgid
 * @returns {boolean}
 */
function groupHasLiveMember(pgid) {
  if (!signalGroup(pgid, 0)) return false
  return process.platform === 'linux' ? procGroupHasLiveMember(pgid) : true
}

/**
 * Whether a process group still has a live process (zombies do not count).
 * @param {number} pgid process-group id (as given to `onSpawn`)
 * @returns {boolean}
 * @throws {RatchetError} `E_BAD_PGID` for an id that cannot be a child process group
 */
export function groupAlive(pgid) {
  assertPgid(pgid)
  return groupHasLiveMember(pgid)
}

/**
 * Poll until a process group is gone or a deadline on the monotonic clock passes.
 * @param {number} pgid
 * @param {number} deadline monotonic milliseconds
 * @returns {Promise<boolean>} true when the group is gone
 */
async function waitGroupGone(pgid, deadline) {
  let pause = 2
  for (;;) {
    if (!groupHasLiveMember(pgid)) return true
    const left = deadline - monoNow()
    if (left <= 0) return false
    await sleep(Math.min(pause, left))
    pause = Math.min(pause * 2, 50)
  }
}

/**
 * SIGKILL a process group until it is gone or a deadline passes. The signal is repeated because a group
 * kill is not atomic: a member that forks while the signal is being delivered leaves a child that never
 * saw it.
 * @param {number} pgid
 * @param {number} deadline monotonic milliseconds
 * @returns {Promise<boolean>} true when the group is gone
 */
async function killUntilGone(pgid, deadline) {
  let pause = 2
  for (;;) {
    if (!groupHasLiveMember(pgid)) return true
    signalGroup(pgid, 'SIGKILL')
    const left = deadline - monoNow()
    if (left <= 0) return !groupHasLiveMember(pgid)
    await sleep(Math.min(pause, left))
    pause = Math.min(pause * 2, 50)
  }
}

/**
 * @param {unknown} seconds
 * @param {string} name
 * @returns {number} milliseconds
 */
function graceToMs(seconds, name) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    throw new TypeError(`${name} must be a non-negative number of seconds`)
  }
  return seconds * 1000
}

/**
 * Kill a process group: SIGCONT (so stopped processes can react) and SIGTERM, then SIGKILL to whatever is
 * left after the grace period, repeated until nothing is left. Returns once the group is gone, or a few
 * seconds after the first SIGKILL if it is somehow still listed. A group that does not exist is not an
 * error.
 *
 * @param {number} pgid process-group id
 * @param {number} [graceSeconds] seconds between SIGTERM and SIGKILL (default 10; 0 kills at once)
 * @returns {Promise<{ existed: boolean, forced: boolean, gone: boolean }>} `existed`: the group had
 *   processes; `forced`: SIGKILL was needed; `gone`: nothing is left
 * @throws {RatchetError} `E_BAD_PGID` for an id that cannot be a child process group (0, 1, negative,
 *   fractional, or this process itself)
 */
export async function killGroup(pgid, graceSeconds = DEFAULT_KILL_GRACE_SECONDS) {
  assertPgid(pgid)
  const graceMs = graceToMs(graceSeconds, 'graceSeconds')
  if (!groupHasLiveMember(pgid)) return { existed: false, forced: false, gone: true }
  signalGroup(pgid, 'SIGCONT')
  signalGroup(pgid, 'SIGTERM')
  if (await waitGroupGone(pgid, monoNow() + graceMs)) return { existed: true, forced: false, gone: true }
  const gone = await killUntilGone(pgid, monoNow() + REAP_MS)
  return { existed: true, forced: true, gone }
}

/**
 * Call `fn` once, `ms` milliseconds from now on the monotonic clock, however large `ms` is.
 * @param {number} ms
 * @param {() => void} fn
 * @returns {() => void} cancel
 */
function armTimer(ms, fn) {
  const deadline = monoNow() + ms
  let handle = null
  let cancelled = false
  const arm = () => {
    const left = Math.max(0, deadline - monoNow())
    handle = setTimeout(() => {
      if (cancelled) return
      if (deadline - monoNow() > 0.5) arm()
      else fn()
    }, Math.min(left, MAX_TIMER_MS))
  }
  arm()
  return () => {
    cancelled = true
    clearTimeout(handle)
  }
}

/**
 * Start a process in its own process group and supervise it to the end.
 *
 * @param {object} spec
 * @param {string[]} spec.argv program and arguments
 * @param {string} [spec.cwd]
 * @param {Record<string, string>} [spec.env]
 * @param {string | Uint8Array | null} [spec.stdin] written to stdin, which is then closed; null: /dev/null
 * @param {(chunk: Buffer) => void} spec.onStdout
 * @param {(chunk: Buffer) => void} spec.onStderr
 * @param {number | null} [spec.timeoutMs]
 * @param {number} spec.graceMs
 * @param {AbortSignal | null} [spec.signal]
 * @param {((pgid: number) => void) | null} [spec.onSpawn]
 * @returns {{ pid: number | null, pgid: number | null, kill(reason?: string): boolean, done: Promise<object> }}
 *   `done` resolves with the outcome once the process has exited, its group is gone and its output is
 *   drained; it rejects only when a callback threw (after the process was killed and cleaned up)
 */
function launch({ argv, cwd, env, stdin = null, onStdout, onStderr, timeoutMs = null, graceMs, signal = null, onSpawn = null, resources = null }) {
  const started = monoNow()
  const outcome = {
    spawned: false,
    spawnError: null,
    pid: null,
    pgid: null,
    exitCode: null,
    signal: null,
    killed: false,
    killReason: null,
    timedOut: false,
    aborted: false,
    leftover: false,
    drained: true,
    ms: 0,
  }
  let resolveDone
  let rejectDone
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  const inert = { pid: null, pgid: null, kill: () => false, done }

  if (signal?.aborted) {
    outcome.aborted = true
    resolveDone(outcome)
    return inert
  }

  /** Node reports a missing working directory as ENOENT of the program; say what is actually missing. */
  const spawnFailure = (error) =>
    error.code === 'ENOENT' && typeof cwd === 'string' && !existsSync(cwd) ? `working directory not found: ${cwd}` : error.message

  let child
  let resourceJob = null
  try {
    resourceJob = prepareResourceJob({ argv, cwd, env, timeoutMs, limits: resources })
    const actual = resourceJob?.argv ?? argv
    child = spawn(actual[0], actual.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: [stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    outcome.spawnError = spawnFailure(error)
    outcome.ms = Math.round(monoNow() - started)
    if (resourceJob) resourceJob.cleanup().then((cleanup) => { outcome.cleanup = cleanup; resolveDone(outcome) }, rejectDone)
    else resolveDone(outcome)
    return inert
  }

  let failure = null
  let exited = false
  let closed = false
  let finished = false
  let ladder = null
  let cancelTimeout = () => {}
  let cancelForce = () => {}
  let pgid = null

  const finish = async () => {
    if (finished) return
    finished = true
    cancelTimeout()
    cancelForce()
    signal?.removeEventListener('abort', onAbort)
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy()
    if (resourceJob !== null) {
      try { outcome.cleanup = await resourceJob.cleanup() }
      catch (error) { outcome.cleanup = { id: resourceJob.id, gone: false }; failure ??= error }
      if (!outcome.cleanup.gone) { outcome.killed = true; outcome.killReason = 'cleanup-failed' }
    }
    if (failure !== null) rejectDone(failure)
    else resolveDone(outcome)
  }

  const forceKill = () => {
    if (ladder === null || ladder.forced || finished) return
    ladder.forced = true
    try {
      signalGroup(pgid, 'SIGKILL')
    } catch (error) {
      failure ??= error
    }
  }

  /** SIGCONT and SIGTERM now, SIGKILL after the grace period. */
  const beginLadder = () => {
    ladder = { killAt: monoNow() + graceMs, forced: false }
    signalGroup(pgid, 'SIGCONT')
    signalGroup(pgid, 'SIGTERM')
    cancelForce = armTimer(graceMs, forceKill)
  }

  /** Kill the running process. Returns false when it is not running or a kill is already under way. */
  const startKill = (reason) => {
    if (pgid === null || exited || ladder !== null) return false
    outcome.killed = true
    outcome.killReason = reason
    cancelTimeout()
    try {
      beginLadder()
    } catch (error) {
      failure ??= error
    }
    return true
  }

  const guard = (fn) => {
    if (failure !== null) return
    try {
      fn()
    } catch (error) {
      failure = error
      startKill('callback-error')
    }
  }

  function onAbort() {
    if (startKill('aborted')) outcome.aborted = true
  }

  /**
   * Wait for stdio to close, but only so long: a process that left the group may hold the pipe open. The
   * wait is counted in turns of the event loop, not in one long timer, so that a supervisor whose loop
   * was busy still reads what is already in the pipe before it gives up.
   */
  const drain = () =>
    new Promise((resolve) => {
      if (closed) return resolve()
      let waited = 0
      let timer = null
      const onClose = () => {
        clearTimeout(timer)
        resolve()
      }
      const turn = () => {
        waited += DRAIN_TURN_MS
        if (waited < DRAIN_MS) {
          timer = setTimeout(turn, DRAIN_TURN_MS)
          return
        }
        child.off('close', onClose)
        outcome.drained = false
        resolve()
      }
      child.once('close', onClose)
      timer = setTimeout(turn, DRAIN_TURN_MS)
    })

  /**
   * After the leader exits: terminate what remains of the group, then collect the remaining output. The
   * remainder gets SIGTERM now (again, if a kill was already under way: a member that was forking when
   * the first one was sent never saw it) and SIGKILL when the grace period that began with the first
   * SIGTERM is over.
   */
  const afterExit = async () => {
    if (groupHasLiveMember(pgid)) {
      outcome.leftover = true
      if (ladder === null) {
        beginLadder()
      } else {
        signalGroup(pgid, 'SIGCONT')
        signalGroup(pgid, 'SIGTERM')
      }
      if (!(await waitGroupGone(pgid, ladder.killAt))) {
        ladder.forced = true
        await killUntilGone(pgid, monoNow() + REAP_MS)
      }
    }
    cancelForce()
    await drain()
  }

  child.on('error', (error) => {
    if (pgid !== null) return
    outcome.spawnError = spawnFailure(error)
    outcome.ms = Math.round(monoNow() - started)
    finish()
  })
  child.on('close', () => {
    closed = true
  })

  if (child.pid === undefined) return inert

  pgid = child.pid
  outcome.spawned = true
  outcome.pid = child.pid
  outcome.pgid = pgid

  child.on('exit', (code, exitSignal) => {
    if (exited) return
    exited = true
    outcome.exitCode = code
    outcome.signal = exitSignal
    outcome.ms = Math.round(monoNow() - started)
    cancelTimeout()
    afterExit().catch((error) => {
      failure ??= error
    }).finally(finish)
  })
  child.stdout.on('data', (chunk) => guard(() => onStdout(chunk)))
  child.stderr.on('data', (chunk) => guard(() => onStderr(chunk)))
  child.stdout.on('error', () => {})
  child.stderr.on('error', () => {})
  if (child.stdin) {
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
  }

  if (timeoutMs !== null) {
    // When the event loop was busy, an expired timer runs before a pending exit is delivered. Deciding
    // one turn later lets that exit arrive first, so a command that finished in time is not "timed out".
    cancelTimeout = armTimer(timeoutMs, () => {
      setImmediate(() => {
        if (startKill('timeout')) outcome.timedOut = true
      })
    })
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  if (onSpawn) guard(() => onSpawn(pgid))

  return { pid: child.pid, pgid, kill: (reason = 'killed') => startKill(String(reason)), done }
}

/**
 * Map how a process ended to the tri-state of section 4.1.
 *
 * | Outcome | State |
 * |---|---|
 * | exit code 0 | `pass` |
 * | could not spawn; killed (timeout, abort or any kill we started); terminated by a signal; exit code in `undeterminedCodes`; exit code >= 128 | `undetermined` |
 * | any other exit code | `fail` |
 *
 * A kill takes precedence over the exit status: a process that exits 0 after being told to stop did not
 * pass.
 *
 * @param {{ spawned?: boolean, timedOut?: boolean, aborted?: boolean, killed?: boolean, signal?: string | null, exitCode?: number | null }} outcome
 * @param {readonly number[]} [undeterminedCodes] `exit.undeterminedCodes`
 * @returns {{ state: 'pass' | 'fail' | 'undetermined', reason: 'exit' | 'exit-code' | 'signal' | 'timeout' | 'aborted' | 'killed' | 'spawn' }}
 *   `reason` is `exit` for a state decided by the exit code (`pass` or `fail`)
 */
export function classifyExit(
  { spawned = true, timedOut = false, aborted = false, killed = false, signal = null, exitCode = null },
  undeterminedCodes = DEFAULT_UNDETERMINED_CODES,
) {
  if (aborted) return { state: 'undetermined', reason: 'aborted' }
  if (!spawned) return { state: 'undetermined', reason: 'spawn' }
  if (timedOut) return { state: 'undetermined', reason: 'timeout' }
  if (killed) return { state: 'undetermined', reason: 'killed' }
  if (signal !== null || !Number.isInteger(exitCode)) return { state: 'undetermined', reason: 'signal' }
  if (exitCode === 0) return { state: 'pass', reason: 'exit' }
  if (exitCode >= 128 || exitCode < 0 || undeterminedCodes.includes(exitCode)) return { state: 'undetermined', reason: 'exit-code' }
  return { state: 'fail', reason: 'exit' }
}

/**
 * One sentence saying how a process ended, for feedback and escalations.
 * @param {string} reason from `classifyExit`, or `output`
 * @param {object} outcome
 * @param {number | null} timeoutSec
 * @returns {string}
 */
function describeEnd(reason, outcome, timeoutSec) {
  switch (reason) {
    case 'spawn': return `could not start: ${outcome.spawnError ?? 'unknown error'}`
    case 'aborted': return 'aborted before it finished'
    case 'timeout': return `timed out after ${timeoutSec} s`
    case 'killed': return `killed (${outcome.killReason ?? 'unknown reason'})`
    case 'signal': return `terminated by ${outcome.signal ?? 'a signal'}`
    case 'exit-code': return `exit code ${outcome.exitCode} (treated as undetermined)`
    case 'output': return `its output could not be recorded: ${outcome.outputError ?? 'unknown error'}`
    default: return `exit code ${outcome.exitCode}`
  }
}

/**
 * @param {unknown} argv
 * @param {string} name
 * @returns {void}
 */
function assertArgv(argv, name) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((token) => typeof token !== 'string') || argv[0] === '') {
    throw new TypeError(`${name} must be a non-empty array of strings whose first item is the program`)
  }
}

/**
 * @param {unknown} seconds
 * @param {string} name
 * @param {boolean} required
 * @returns {number | null} milliseconds, or null for no timeout
 */
function timeoutToMs(seconds, name, required) {
  if (seconds === null || seconds === undefined) {
    if (required) throw new TypeError(`${name} is required: every command runs with a timeout`)
    return null
  }
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    throw new TypeError(`${name} must be a positive number of seconds`)
  }
  return seconds * 1000
}

/**
 * Run one configured command string through the configured shell and return its tri-state result
 * (section 4.1). Never throws for a command that fails, cannot start, times out or is killed.
 *
 * The command runs as `[...shell, cmd]` in its own process group with stdin at /dev/null. stdout and
 * stderr go, in arrival order, to one file capped at `maxOutputBytes` (head and tail kept) and a bounded
 * tail is kept in memory. On timeout or abort the group gets SIGTERM, then SIGKILL after
 * `killGraceSeconds`. When the shell exits, whatever remains of its group is terminated before this
 * returns.
 *
 * @param {object} options
 * @param {string} options.cmd the command string; must not be blank (an unconfigured command is skipped
 *   by the caller, never run: an empty shell command would exit 0)
 * @param {string} options.cwd working directory
 * @param {number} options.timeoutSec seconds, greater than 0
 * @param {readonly string[]} [options.shell] default `["/bin/sh", "-c"]`
 * @param {Record<string, string>} [options.env] complete environment (default: this process's)
 * @param {number} [options.killGraceSeconds] default 10
 * @param {readonly number[]} [options.undeterminedCodes] default `[124, 126, 127]`
 * @param {string | null} [options.outputFile] where the output is written (not written when null)
 * @param {number} [options.maxOutputBytes] cap of the output file (default 20000000; `Infinity` for none)
 * @param {number} [options.tailChars] characters of output kept in `tail` (default 4000)
 * @param {AbortSignal | null} [options.signal] aborting it kills the command; the result is `undetermined`
 * @param {((pgid: number) => void) | null} [options.onSpawn] called synchronously with the process-group
 *   id right after a successful spawn; if it throws, the command is killed and the error rethrown
 * @returns {Promise<{
 *   cmd: string, state: 'pass' | 'fail' | 'undetermined',
 *   reason: 'exit' | 'exit-code' | 'signal' | 'timeout' | 'aborted' | 'spawn' | 'output',
 *   detail: string, exitCode: number | null, signal: string | null, timedOut: boolean, aborted: boolean,
 *   spawnError: string | null, outputError: string | null, ms: number, pgid: number | null,
 *   outputFile: string | null, outputBytes: number, truncated: boolean, outputSha256: string, tail: string,
 *   leftover: boolean
 * }>} `detail` is a sentence such as "timed out after 300 s"; `outputSha256` is the SHA-256 of the output
 *   as stored (equal to the hash of `outputFile`); `outputBytes` counts everything the command wrote;
 *   `leftover` says processes outlived the shell and were terminated; `ms` is the shell's run time
 */
export async function runCommand({
  cmd,
  cwd,
  timeoutSec,
  shell = DEFAULT_SHELL,
  env,
  killGraceSeconds = DEFAULT_KILL_GRACE_SECONDS,
  undeterminedCodes = DEFAULT_UNDETERMINED_CODES,
  outputFile = null,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  tailChars = DEFAULT_TAIL_CHARS,
  signal = null,
  onSpawn = null,
  argv = null,
  onData = null,
  resources = null,
}) {
  if (typeof cmd !== 'string' || cmd.trim() === '') throw new TypeError('runCommand: cmd must be a non-blank string')
  if (typeof cwd !== 'string' || cwd === '') throw new TypeError('runCommand: cwd is required')
  assertArgv(shell, 'runCommand: shell')
  if (argv !== null) assertArgv(argv, 'runCommand: argv')
  const timeoutMs = timeoutToMs(timeoutSec, 'runCommand: timeoutSec', true)
  const graceMs = graceToMs(killGraceSeconds, 'runCommand: killGraceSeconds')

  const sink = createOutputSink({ file: outputFile, maxBytes: maxOutputBytes, tailChars })
  let outcome = { spawned: false, spawnError: null, pgid: null, exitCode: null, signal: null, killed: false, killReason: null, timedOut: false, aborted: false, leftover: false, ms: 0 }
  if (sink.error === null) {
    let handle = null
    const consume = (chunk) => {
      onData?.(chunk)
      sink.write(chunk)
      if (sink.error !== null) handle?.kill('output-error')
    }
    handle = launch({ argv: argv ?? [...shell, cmd], cwd, env, onStdout: consume, onStderr: consume, timeoutMs, graceMs, signal, onSpawn, resources })
    try {
      outcome = await handle.done
    } catch (error) {
      sink.finish()
      throw error
    }
  }
  const output = sink.finish()
  const outputError = output.error ? output.error.message : null
  const decided = outputError !== null && !outcome.aborted
    ? { state: 'undetermined', reason: 'output' }
    : classifyExit(outcome, undeterminedCodes)
  return {
    cmd,
    state: decided.state,
    reason: decided.reason,
    detail: describeEnd(decided.reason, { ...outcome, outputError }, timeoutSec),
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    aborted: outcome.aborted,
    spawnError: outcome.spawnError,
    outputError,
    ms: outcome.ms,
    pgid: outcome.pgid,
    outputFile,
    outputBytes: output.bytes,
    truncated: output.truncated,
    outputSha256: output.sha256,
    tail: output.tail,
    leftover: outcome.leftover,
    ...(outcome.cleanup ? { cleanup: outcome.cleanup } : {}),
  }
}

/**
 * Run a configured command for a project: `runCommand` with the shell, environment, exit-code rule,
 * output cap, tail size and kill grace taken from `ctx.config`, and the process group recorded in the
 * supervisor lock while it runs (when a lock is held).
 *
 * The environment is `ctx.env` scrubbed by `childEnv`, then `config.env`, then `env`.
 *
 * @param {{ config: object, env?: Record<string, string | undefined>, lock?: { addChild(pgid: number): void, removeChild(pgid: number): void } | null }} ctx
 * @param {{ cmd: string, cwd: string, timeoutSec: number, outputFile?: string | null, env?: Record<string, string | null | undefined>, signal?: AbortSignal | null }} options
 * @returns {ReturnType<typeof runCommand>} the tri-state result of `runCommand`
 */
export async function runProjectCommand(ctx, { cmd, cwd, timeoutSec, outputFile = null, env = {}, signal = null, argv = null, onData = null }) {
  const { config } = ctx
  let release
  try { release = await acquireResourceLease(config.execution, { signal, timeoutSec }) }
  catch (error) {
    return { cmd, state: 'undetermined', reason: 'resource', detail: error.message, exitCode: null, signal: null, timedOut: false, aborted: signal?.aborted === true, ms: 0, pgid: null, outputFile: null, outputBytes: 0, truncated: false, outputSha256: null, tail: error.message, leftover: false }
  }
  let recorded = null
  try {
    return await runCommand({
      cmd,
      argv,
      onData,
      cwd,
      timeoutSec,
      shell: config.shell,
      resources: config.execution,
      env: childEnv(ctx.env ?? process.env, config.env, env),
      killGraceSeconds: config.monitor.killGraceSeconds,
      undeterminedCodes: config.exit.undeterminedCodes,
      outputFile,
      maxOutputBytes: config.limits.maxOutputBytes,
      tailChars: config.limits.outputTailChars,
      signal,
      onSpawn: (pgid) => {
        ctx.lock?.addChild(pgid)
        recorded = pgid
      },
    })
  } finally {
    release()
    if (recorded !== null) ctx.lock?.removeChild(recorded)
  }
}

/**
 * @param {unknown} capture `false`, `true` or a byte count
 * @param {string} name
 * @returns {number | null}
 */
function captureLimit(capture, name) {
  if (capture === false || capture === null || capture === undefined) return null
  if (capture === true) return DEFAULT_CAPTURE_BYTES
  if (!Number.isInteger(capture) || capture < 0) throw new TypeError(`${name} must be a boolean or a non-negative integer`)
  return capture
}

/**
 * Start a process from an argv array in its own process group: the lower-level spawn used for runner
 * processes and for anything that is not a configured shell command. Returns at once with a handle.
 *
 * stdout and stderr each go to an optional file (capped at `maxOutputBytes` with head and tail kept),
 * an optional line callback, an optional in-memory capture, and `onOutput` (called for every chunk, for
 * silence monitoring). The kill ladder is the executor's: SIGCONT and SIGTERM to the group, SIGKILL after
 * `killGraceSeconds`; and when the process ends, whatever remains of its group is terminated before
 * `done` resolves.
 *
 * @param {object} options
 * @param {string[]} options.argv program and arguments (the program is looked up on `env.PATH`)
 * @param {string} [options.cwd]
 * @param {Record<string, string>} [options.env] complete environment (default: this process's)
 * @param {string | Uint8Array | null} [options.stdin] text written to stdin, which is then closed; when
 *   null, stdin is /dev/null
 * @param {string | null} [options.stdoutFile]
 * @param {string | null} [options.stderrFile]
 * @param {number} [options.maxOutputBytes] cap for each file (default: no cap)
 * @param {((line: string, info: { truncated: boolean }) => void) | null} [options.onStdoutLine] each
 *   stdout line without its newline, including a final line that has none
 * @param {((line: string, info: { truncated: boolean }) => void) | null} [options.onStderrLine]
 * @param {((stream: 'stdout' | 'stderr', bytes: number) => void) | null} [options.onOutput]
 * @param {boolean | number} [options.captureStdout] keep stdout in memory (`true`: up to 64 MiB)
 * @param {boolean | number} [options.captureStderr]
 * @param {number | null} [options.timeoutSec] kill after this many seconds (default: no timeout)
 * @param {number} [options.killGraceSeconds] default 10
 * @param {AbortSignal | null} [options.signal] aborting it kills the process (`killReason: "aborted"`)
 * @param {((pgid: number) => void) | null} [options.onSpawn] called synchronously with the process-group
 *   id right after a successful spawn
 * @returns {{
 *   pid: number | null, pgid: number | null, kill(reason?: string): boolean,
 *   done: Promise<{
 *     spawned: boolean, spawnError: string | null, pid: number | null, pgid: number | null,
 *     exitCode: number | null, signal: string | null, killed: boolean, killReason: string | null,
 *     timedOut: boolean, aborted: boolean, leftover: boolean, drained: boolean, ms: number,
 *     stdoutBytes: number, stderrBytes: number, stdoutTruncated: boolean, stderrTruncated: boolean,
 *     outputError: string | null, stdout: Buffer | null, stderr: Buffer | null, captureTruncated: boolean
 *   }>
 * }} `pid` and `pgid` are null when the process could not start. `kill(reason)` starts the kill ladder
 *   and returns false if the process is not running or is already being killed; the first reason wins.
 *   In the result: `killed` means a kill was started while the process was running (by the timeout, the
 *   abort signal or `kill`), with `killReason` `"timeout"`, `"aborted"` or the reason given; `drained`
 *   is false when a descendant outside the group kept the pipes open; `outputError` reports a file that
 *   could not be written. `done` rejects only when a callback threw: the process is killed and cleaned
 *   up first, then the callback's error is rethrown.
 * @throws {Error} synchronously for bad arguments or an output file that cannot be opened
 */
export function spawnProcess({
  argv,
  cwd,
  env,
  stdin = null,
  stdoutFile = null,
  stderrFile = null,
  maxOutputBytes = Infinity,
  onStdoutLine = null,
  onStderrLine = null,
  onOutput = null,
  captureStdout = false,
  captureStderr = false,
  timeoutSec = null,
  resources = null,
  killGraceSeconds = DEFAULT_KILL_GRACE_SECONDS,
  signal = null,
  onSpawn = null,
}) {
  assertArgv(argv, 'spawnProcess: argv')
  if (stdin !== null && typeof stdin !== 'string' && !(stdin instanceof Uint8Array)) {
    throw new TypeError('spawnProcess: stdin must be a string, bytes or null')
  }
  const timeoutMs = timeoutToMs(timeoutSec, 'spawnProcess: timeoutSec', false)
  const graceMs = graceToMs(killGraceSeconds, 'spawnProcess: killGraceSeconds')
  const out = createTap({ name: 'stdout', file: stdoutFile, maxBytes: maxOutputBytes, onLine: onStdoutLine, captureBytes: captureLimit(captureStdout, 'spawnProcess: captureStdout'), onOutput })
  const err = createTap({ name: 'stderr', file: stderrFile, maxBytes: maxOutputBytes, onLine: onStderrLine, captureBytes: captureLimit(captureStderr, 'spawnProcess: captureStderr'), onOutput })
  const openError = out.sink?.error ?? err.sink?.error ?? null
  if (openError !== null) {
    out.finish({ flushLines: false })
    err.finish({ flushLines: false })
    throw openError
  }

  const handle = launch({ argv, cwd, env, stdin, onStdout: out.push, onStderr: err.push, timeoutMs, graceMs, signal, onSpawn, resources })
  const done = handle.done.then(
    (outcome) => {
      let stdout
      let stderr
      try {
        stdout = out.finish()
        stderr = err.finish()
      } catch (error) {
        out.finish({ flushLines: false })
        err.finish({ flushLines: false })
        throw error
      }
      const fileError = stdout.error ?? stderr.error
      return {
        ...outcome,
        stdoutBytes: stdout.bytes,
        stderrBytes: stderr.bytes,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        outputError: fileError ? fileError.message : null,
        stdout: stdout.data,
        stderr: stderr.data,
        captureTruncated: stdout.captureTruncated || stderr.captureTruncated,
      }
    },
    (error) => {
      out.finish({ flushLines: false })
      err.finish({ flushLines: false })
      throw error
    },
  )
  return { pid: handle.pid, pgid: handle.pgid, kill: handle.kill, done }
}

/**
 * Run a program from an argv array to the end and return a tri-state result with its output captured in
 * memory: the section 4.1 executor for commands that are not shell strings (the git wrapper, `ps`, ...).
 * Never throws for a program that fails, cannot start, times out or is killed.
 *
 * The exit-status rule is the executor's (`classifyExit`); in addition, output that does not fit in
 * `maxCaptureBytes` makes the result `undetermined` (`reason: "output"`), because a truncated answer must
 * not be acted on.
 *
 * @param {object} options
 * @param {string[]} options.argv program and arguments
 * @param {number} options.timeoutSec seconds, greater than 0
 * @param {string} [options.cwd]
 * @param {Record<string, string>} [options.env] complete environment (default: this process's)
 * @param {string | Uint8Array | null} [options.stdin] written to stdin, then closed (default: /dev/null)
 * @param {number} [options.killGraceSeconds] default 10
 * @param {readonly number[]} [options.undeterminedCodes] default `[124, 126, 127]`
 * @param {number} [options.maxCaptureBytes] per stream (default 64 MiB)
 * @param {'utf8' | 'buffer'} [options.encoding] type of `stdout` and `stderr` in the result (default
 *   `utf8` strings)
 * @param {AbortSignal | null} [options.signal]
 * @param {((pgid: number) => void) | null} [options.onSpawn]
 * @returns {Promise<{
 *   argv: string[], state: 'pass' | 'fail' | 'undetermined',
 *   reason: 'exit' | 'exit-code' | 'signal' | 'timeout' | 'aborted' | 'spawn' | 'output',
 *   detail: string, exitCode: number | null, signal: string | null, timedOut: boolean, aborted: boolean,
 *   spawnError: string | null, ms: number, pgid: number | null,
 *   stdout: string | Buffer, stderr: string | Buffer, captureTruncated: boolean
 * }>}
 */
export async function runArgv({
  argv,
  timeoutSec,
  cwd,
  env,
  stdin = null,
  killGraceSeconds = DEFAULT_KILL_GRACE_SECONDS,
  undeterminedCodes = DEFAULT_UNDETERMINED_CODES,
  maxCaptureBytes = DEFAULT_CAPTURE_BYTES,
  encoding = 'utf8',
  signal = null,
  onSpawn = null,
}) {
  if (encoding !== 'utf8' && encoding !== 'buffer') throw new TypeError('runArgv: encoding must be "utf8" or "buffer"')
  timeoutToMs(timeoutSec, 'runArgv: timeoutSec', true)
  const outcome = await spawnProcess({
    argv, cwd, env, stdin, timeoutSec, killGraceSeconds, signal, onSpawn,
    captureStdout: maxCaptureBytes,
    captureStderr: maxCaptureBytes,
  }).done
  const decided = outcome.captureTruncated && !outcome.aborted
    ? { state: 'undetermined', reason: 'output' }
    : classifyExit(outcome, undeterminedCodes)
  const outputError = outcome.captureTruncated ? `more than ${maxCaptureBytes} bytes of output` : null
  const text = (bytes) => (encoding === 'buffer' ? bytes : bytes.toString('utf8'))
  return {
    argv: [...argv],
    state: decided.state,
    reason: decided.reason,
    detail: describeEnd(decided.reason, { ...outcome, outputError }, timeoutSec),
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    aborted: outcome.aborted,
    spawnError: outcome.spawnError,
    ms: outcome.ms,
    pgid: outcome.pgid,
    stdout: text(outcome.stdout),
    stderr: text(outcome.stderr),
    captureTruncated: outcome.captureTruncated,
  }
}
