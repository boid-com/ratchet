/**
 * Running the vendored Ratchet CLI for a sandbox, with the isolation of RULINGS 1:
 * an environment without `GIT_*` and `RATCHET_*` variables, git pinned to no user configuration, and
 * `XDG_CACHE_HOME` inside the sandbox so nothing can land in a running project's `~/.cache/ratchet/`.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENT_MARKERS } from '../../packages/shared/src/agent-markers.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

/** The repository this tool lives in. */
export const REPO_ROOT = resolve(HERE, '../..')

/** The vendored Ratchet CLI entry point. Never a release under ~/apps. */
export const RATCHET_BIN = join(REPO_ROOT, 'vendor/dsh-plugins/ratchet/bin/ratchet.mjs')

/** The identity of every git commit a sandbox makes as "the human". */
export const HUMAN_GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_AUTHOR_NAME: 'Sandbox Human',
  GIT_AUTHOR_EMAIL: 'human@sandbox.invalid',
  GIT_COMMITTER_NAME: 'Sandbox Human',
  GIT_COMMITTER_EMAIL: 'human@sandbox.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
})

/**
 * The environment of every process a sandbox starts: this process's environment without git and ratchet
 * variables and without the markers of an agent's shell (a sandbox stands for its owner, NX-21), plus the pinned
 * git identity, `XDG_CACHE_HOME` inside the sandbox and `extra` on top.
 */
export function sandboxEnv(cacheHome: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || name.startsWith('GIT_') || name.startsWith('RATCHET_')) continue
    if (AGENT_MARKERS.includes(name)) continue
    env[name] = value
  }
  return { ...env, ...HUMAN_GIT_ENV, XDG_CACHE_HOME: cacheHome, ...extra }
}

export interface CliResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

export interface CliOptions {
  env: Record<string, string>
  input?: string
  timeoutMs?: number
  /** Start Ratchet (and so its agents) with `nice -n 10` (CLAUDE.md rule 8; used for real agents). */
  nice?: boolean
}

/** The program and arguments that run the CLI. */
function command(repo: string, args: readonly string[], nice = false): [string, string[]] {
  const argv = [RATCHET_BIN, ...args, '--repo', repo]
  return nice ? ['nice', ['-n', '10', process.execPath, ...argv]] : [process.execPath, argv]
}

/** Run `ratchet <args> --repo <repo>` to completion. */
export function runCli(repo: string, args: readonly string[], options: CliOptions): CliResult {
  const [program, argv] = command(repo, args, options.nice)
  const r = spawnSync(program, argv, {
    encoding: 'utf8',
    env: options.env,
    timeout: options.timeoutMs ?? 180_000,
    ...(options.input === undefined ? {} : { input: options.input }),
  })
  return { code: r.status, signal: r.signal, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

export interface RunningCli {
  child: ChildProcess
  /** Settles when the process has exited and its output is complete. */
  done: Promise<CliResult>
}

/** Start `ratchet <args> --repo <repo>` without waiting for it. */
export function startCli(repo: string, args: readonly string[], options: CliOptions): RunningCli {
  const [program, argv] = command(repo, args, options.nice)
  const child = spawn(program, argv, {
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8').on('data', (d: string) => {
    stdout += d
  })
  child.stderr?.setEncoding('utf8').on('data', (d: string) => {
    stderr += d
  })
  const done = new Promise<CliResult>((settle) => {
    child.on('close', (code, signal) => settle({ code, signal, stdout, stderr }))
  })
  return { child, done }
}

/** Run git in `cwd` as the sandbox's human. Throws with git's stderr on failure. */
export function git(cwd: string, args: readonly string[], env: Record<string, string>, input?: string): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env, ...(input === undefined ? {} : { input }) })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status}) in ${cwd}\n${r.stderr}`)
  return r.stdout.trim()
}
