/**
 * The only code that starts a Ratchet process (ARCHITECTURE §1, §7).
 *
 * - argv arrays only, never a shell string; every call names `--repo`, `--state` and `--json`, and a
 *   lock-taking call names `--wait`;
 * - options are written `--name=value`, so a value that starts with `-` stays a value; free text goes
 *   after `--`, so it is never parsed as an option;
 * - the environment is the server's minus every `GIT_*` and `RATCHET_*` variable, plus `XDG_CACHE_HOME`
 *   when the project has one (ruling 1: a sandbox keeps Ratchet's cache inside itself);
 * - stdout (the one `--json` document) and stderr (diagnostics) are read separately; the exit code is
 *   mapped to a typed outcome (research 02 §1.1) and Ratchet's message is kept;
 * - an observe-only project is refused before anything is spawned (SEC-2).
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  AGENT_MARKERS,
  BASELINE_CAPABILITIES,
  type CommandOutcome,
  type CommandResult,
  type RatchetVersion,
} from '@ratchet-ui/shared'
import { childEnvironment } from '../child-environment.ts'

/** A project as the launcher needs it. The registry (lane A) adapts its records to this. */
export interface RatchetProject {
  readonly id: string
  readonly repo: string
  readonly stateDir: string
  readonly mode: 'observe' | 'operate'
  /** `XDG_CACHE_HOME` for every Ratchet process of this project (sandboxes, ruling 1); null: inherit. */
  readonly cacheHome?: string | null
  /** Extra environment for those processes (the registry's project record). */
  readonly env?: Readonly<Record<string, string>>
}

/** One Ratchet invocation. */
export interface RatchetCall {
  /** The command words, for example `['task', 'retry']`. */
  readonly command: readonly string[]
  /** Options after the command: a flag (`true`), a value, or a list (repeated). `false`/`undefined` are left out. */
  readonly options?: Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>
  /** Positional arguments, passed after `--` so none of them is read as an option. */
  readonly positionals?: readonly string[]
  /** `--wait` seconds for a lock-taking command; null for one that takes no lock. */
  readonly wait?: number | null
}

export interface RunOptions {
  /** Aborting sends SIGTERM: a command waiting for the lock exits 5 and changes nothing. */
  readonly signal?: AbortSignal
  /** Called with the child's pid once it is spawned. */
  readonly onSpawn?: (pid: number) => void
  /** Called with each complete stderr line as it arrives (Ratchet says at once when it waits for the lock). */
  readonly onStderrLine?: (line: string) => void
  /** Set as `RATCHET_UI_COMMAND` in the child's environment, so a restarted server can recognise its orphan. */
  readonly tag?: string
}

/** A finished invocation: the typed result plus the argv it ran with (after `ratchet`). */
export interface RatchetRun extends CommandResult {
  readonly argv: readonly string[]
}

export class ObserveOnlyError extends Error {
  readonly code = 'observe-only'
  constructor(projectId: string) {
    super(`project ${projectId} is observe-only: this server runs no Ratchet command for it`)
  }
}

/** The environment variable that names the queued command a Ratchet child runs for. */
export const COMMAND_TAG = 'RATCHET_UI_COMMAND'

/** Ratchet's stderr line when a command finds the lock busy (`cli.mjs`, `locked`). */
const WAITING_LINE = /waiting for the supervisor lock held by (?:process (\d+)|another ratchet process)/

/** The holder's pid from Ratchet's "waiting for the supervisor lock" line; undefined when it is not that line. */
export function waitingHolder(line: string): number | null | undefined {
  const match = WAITING_LINE.exec(line)
  if (match === null) return undefined
  return match[1] === undefined ? null : Number(match[1])
}

/** Ratchet's stderr line when a command is queued in its inbox (FL-1, FLOW.md F1.2), with the request id. */
const QUEUED_LINE = /^ratchet: queued as request ([A-Za-z0-9_][A-Za-z0-9_.-]{0,63}): /

/**
 * The request id from Ratchet's "queued as request <id>" line; null when it is not that line. From that line
 * on the command is in Ratchet's hands: the running cycle applies it, and the command's exit is its outcome.
 */
export function queuedRequest(line: string): string | null {
  return QUEUED_LINE.exec(line.trim())?.[1] ?? null
}

/**
 * A request still in Ratchet's inbox when a command's `--wait` ran out (exit 6, FLOW.md F1.2: the receipt
 * `{ request, state, queuedAt }`): its id and whether the cycle deferred it until its task's try ends; null for
 * any other document.
 */
export function waitingRequest(document: unknown): { request: string; deferred: boolean } | null {
  const receipt = document as { request?: unknown; state?: unknown } | null
  if (typeof receipt?.request !== 'string') return null
  return { request: receipt.request, deferred: receipt.state === 'deferred' }
}

/** The option that makes a lock-taking command say when it has taken the lock (CORE-8, capability `lock.calloff`). */
export const ANNOUNCE_LOCK = 'announce-lock'

/** Whether a stderr line is Ratchet's "took the supervisor lock" (written with `--announce-lock`). */
export function tookLock(line: string): boolean {
  return line.trim() === 'ratchet: took the supervisor lock'
}

/**
 * Call off the wait of a Ratchet child started with `--announce-lock` (SIGUSR2, CORE-8): before it has said
 * it took the lock it exits 5 having changed nothing; after, it ignores the signal. False when it is gone.
 */
export function callOffWait(pid: number): boolean {
  try {
    process.kill(pid, 'SIGUSR2')
    return true
  } catch {
    return false
  }
}

const OPTION_NAME = /^[a-z][a-z0-9-]*$/
const COMMAND_WORD = /^[a-z][a-z-]*$/
const STDOUT_LIMIT = 8 * 1024 * 1024
const STDERR_TAIL = 8 * 1024

/**
 * The environment a Ratchet process gets: `base` without `GIT_*`, `RATCHET_*` and the markers of an agent's shell
 * (`AGENT_MARKERS`: every command the server runs is a person's), then the project's own extra variables as its
 * record gives them, and `XDG_CACHE_HOME` set when the project keeps its cache elsewhere (ruling 1).
 */
export function ratchetEnv(
  base: NodeJS.ProcessEnv,
  cacheHome: string | null | undefined,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || name.startsWith('GIT_') || name.startsWith('RATCHET_')) continue
    if (AGENT_MARKERS.includes(name)) continue
    env[name] = value
  }
  Object.assign(env, extra)
  if (cacheHome) env.XDG_CACHE_HOME = cacheHome
  return env
}

/** The arguments after `ratchet` for one call against one project. */
export function buildArgv(project: Pick<RatchetProject, 'repo' | 'stateDir'>, call: RatchetCall): string[] {
  if (call.command.length === 0) throw new TypeError('ratchet call without a command')
  for (const word of call.command) {
    if (!COMMAND_WORD.test(word)) throw new TypeError(`not a Ratchet command word: ${JSON.stringify(word)}`)
  }
  const argv = [...call.command]
  for (const [name, value] of Object.entries(call.options ?? {})) {
    if (!OPTION_NAME.test(name) || ['repo', 'state', 'json', 'wait'].includes(name)) {
      throw new TypeError(`not an option this launcher passes: ${JSON.stringify(name)}`)
    }
    if (value === undefined || value === false) continue
    if (value === true) argv.push(`--${name}`)
    else if (typeof value === 'string' || typeof value === 'number') argv.push(`--${name}=${value}`)
    else for (const item of value) argv.push(`--${name}=${item}`)
  }
  argv.push(`--repo=${project.repo}`, `--state=${project.stateDir}`, '--json')
  if (call.wait !== undefined && call.wait !== null) {
    if (!Number.isFinite(call.wait) || call.wait < 0) throw new TypeError(`--wait must be a non-negative number`)
    argv.push(`--wait=${Math.floor(call.wait)}`)
  }
  if (call.positionals && call.positionals.length > 0) argv.push('--', ...call.positionals)
  return argv
}

/** Ratchet's error document `{ error: { code, message, details? } }`, or null. */
function errorDocument(document: unknown): { code: string; message: string } | null {
  if (document === null || typeof document !== 'object' || !('error' in document)) return null
  const error = (document as { error: unknown }).error
  if (error === null || typeof error !== 'object') return null
  const { code, message } = error as { code?: unknown; message?: unknown }
  return typeof code === 'string' ? { code, message: typeof message === 'string' ? message : '' } : null
}

/** The last `ratchet: …` line on stderr: Ratchet's own explanation when no document came. */
function stderrMessage(stderr: string): string | null {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) => line.startsWith('ratchet: ') && !line.includes('waiting for the supervisor lock') && !tookLock(line),
    )
  const last = lines.at(-1)
  return last === undefined ? null : last.slice('ratchet: '.length)
}

/**
 * Map an exit code and output to a typed result (research 02 §1.1). Exit 3 with `E_LOCK_BUSY` is its own
 * outcome because the queue retries it; exit 4 keeps the document, since the command did run.
 */
export function classifyExit(exitCode: number | null, stdout: string, stderr: string): CommandResult {
  let document: unknown = null
  const trimmed = stdout.trim()
  if (trimmed !== '') {
    try {
      document = JSON.parse(trimmed)
    } catch {
      document = null
    }
  }
  const failure = errorDocument(document)
  const message = failure?.message || stderrMessage(stderr)
  const code = failure?.code ?? null
  let outcome: CommandOutcome
  switch (exitCode) {
    case 0:
      outcome = 'ok'
      break
    case 2:
      outcome = 'stopped'
      break
    case 3:
      outcome = code === 'E_LOCK_BUSY' ? 'lock-busy' : 'refused'
      break
    case 4:
      outcome = 'no'
      break
    case 5:
      outcome = 'interrupted'
      break
    case 6:
      // FL-1: still in Ratchet's inbox when the wait ran out; the request stays there and is waited for again.
      outcome = 'lock-busy'
      break
    default:
      outcome = 'internal'
  }
  return {
    outcome,
    exitCode,
    code: outcome === 'ok' ? null : (code ?? (outcome === 'internal' ? 'E_INTERNAL' : null)),
    message: outcome === 'ok' ? null : (message ?? null),
    document,
    stderrTail: stderr.length > STDERR_TAIL ? stderr.slice(-STDERR_TAIL) : stderr,
    ms: null,
  }
}

export interface RatchetCliConfig {
  /** Absolute path of `bin/ratchet.mjs` (default: the vendored copy, ARCHITECTURE §7.4). */
  readonly entry: string
  /** The node binary (default: this process's). */
  readonly node?: string
  /** The environment Ratchet processes start from (default: this process's). */
  readonly env?: NodeJS.ProcessEnv
}

export interface RatchetCli {
  readonly entry: string
  /** Run one command for an operate-mode project. Never rejects for a Ratchet failure: see `outcome`. */
  run(project: RatchetProject, call: RatchetCall, options?: RunOptions): Promise<RatchetRun>
  /** `version --json` of this entry point (CORE-0), with the baseline set when it reports none. */
  version(): Promise<RatchetVersion>
}

/** The vendored Ratchet's entry point in this repository. */
export function vendoredEntry(): string {
  return fileURLToPath(new URL('../../../../vendor/dsh-plugins/ratchet/bin/ratchet.mjs', import.meta.url))
}

export function createRatchetCli(config: RatchetCliConfig): RatchetCli {
  const node = config.node ?? process.execPath
  const baseEnv = config.env ?? childEnvironment()

  function spawnRatchet(argv: readonly string[], env: NodeJS.ProcessEnv, options: RunOptions): Promise<RatchetRun> {
    const started = performance.now()
    return new Promise((resolve) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (result: CommandResult) => {
        if (settled) return
        settled = true
        options.signal?.removeEventListener('abort', onAbort)
        resolve({ ...result, ms: Math.round(performance.now() - started), argv })
      }
      const child = spawn(node, [config.entry, ...argv], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      const onAbort = () => child.kill('SIGTERM')
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        if (stdout.length < STDOUT_LIMIT) stdout += chunk
      })
      let partial = ''
      child.stderr.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-STDERR_TAIL * 4)
        if (!options.onStderrLine) return
        const lines = (partial + chunk).split('\n')
        partial = lines.pop() ?? ''
        for (const line of lines) options.onStderrLine(line)
      })
      child.on('error', (error) => {
        finish({
          outcome: 'internal',
          exitCode: null,
          code: 'E_SPAWN',
          message: `could not start Ratchet: ${error.message}`,
          document: null,
          stderrTail: stderr,
          ms: null,
        })
      })
      child.on('close', (code, signal) => {
        // A process killed by a signal before Ratchet could handle it reports no code: it was interrupted.
        finish(classifyExit(code ?? (signal ? 5 : null), stdout, stderr))
      })
      if (child.pid !== undefined) options.onSpawn?.(child.pid)
      if (options.signal?.aborted) onAbort()
      else options.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  let versionPromise: Promise<RatchetVersion> | null = null

  return {
    entry: config.entry,
    run(project, call, options = {}) {
      if (project.mode !== 'operate') return Promise.reject(new ObserveOnlyError(project.id))
      const env = ratchetEnv(baseEnv, project.cacheHome, project.env)
      if (options.tag) env[COMMAND_TAG] = options.tag
      return spawnRatchet(buildArgv(project, call), env, options)
    },
    version() {
      versionPromise ??= spawnRatchet(['version', '--json'], ratchetEnv(baseEnv, null), {}).then(readVersion)
      return versionPromise
    },
  }
}

/**
 * `version --json`: CORE-0 answers `{ version, commit, capabilities }`; release `da327fb` answers
 * `{ version }` only, and an older or broken one may not answer at all. Either way the baseline set.
 */
export function readVersion(run: Pick<CommandResult, 'outcome' | 'document'>): RatchetVersion {
  const doc = run.outcome === 'ok' && run.document !== null && typeof run.document === 'object' ? run.document : {}
  const { version, commit, capabilities } = doc as { version?: unknown; commit?: unknown; capabilities?: unknown }
  const listed = Array.isArray(capabilities) && capabilities.every((name) => typeof name === 'string')
  return {
    version: typeof version === 'string' ? version : null,
    commit: typeof commit === 'string' ? commit : null,
    capabilities: listed ? [...(capabilities as string[])] : [...BASELINE_CAPABILITIES],
    baseline: !listed,
  }
}
