/**
 * The only way server code runs git in a project's repository (RULINGS 4, ARCHITECTURE §15).
 *
 * Git is reached through an allow-list of subcommands that cannot write to the repository. Every call
 * passes `--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0` (so reading never refreshes the index), disables
 * automatic garbage collection and the file-system monitor, strips inherited `GIT_*` and `RATCHET_*`
 * variables, and refuses options that write files, run external programs, read outside the repository or
 * reach the network. `exportTree` is the single way to put a commit's files on disk, and only under a
 * directory this server owns.
 */

import { spawn } from 'node:child_process'
import { isAbsolute, relative, resolve } from 'node:path'
import { childEnvironment } from '../child-environment.ts'

export const ALLOWED_GIT_SUBCOMMANDS = [
  'rev-parse',
  'for-each-ref',
  'log',
  'show',
  'cat-file',
  'ls-tree',
  'diff',
  'merge-base',
  'archive',
] as const
export type GitSubcommand = (typeof ALLOWED_GIT_SUBCOMMANDS)[number]

/**
 * Options refused anywhere in the arguments: writing a file (`--output`, archive's `-o`), external diff
 * and conversion programs, comparing paths outside the repository (`--no-index`), remote archives,
 * redirecting git to another repository.
 */
const FORBIDDEN_OPTIONS: readonly RegExp[] = [
  /^--output(?:=|$)/,
  /^-o/,
  /^--ext-diff$/,
  /^--textconv$/,
  /^--filters$/,
  /^--no-index$/,
  /^--remote(?:=|$)/,
  /^--exec(?:=|$)/,
  /^--upload-archive/,
  /^--git-dir(?:=|$)/,
  /^--work-tree(?:=|$)/,
  /^--namespace(?:=|$)/,
]

/** Subcommands that compare content get the external-program switches turned off explicitly. */
const NO_EXTERNAL_PROGRAMS: Partial<Record<GitSubcommand, readonly string[]>> = {
  log: ['--no-ext-diff', '--no-textconv'],
  show: ['--no-ext-diff', '--no-textconv'],
  diff: ['--no-ext-diff', '--no-textconv'],
}

const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

export class GitRefusedError extends Error {
  readonly code = 'E_GIT_REFUSED'
}

export class GitFailedError extends Error {
  readonly code = 'E_GIT_FAILED'
  readonly exitCode: number | null
  readonly stderr: string
  constructor(message: string, exitCode: number | null, stderr: string) {
    super(message)
    this.exitCode = exitCode
    this.stderr = stderr
  }
}

/** Throws unless `value` is a full commit id (callers validate revisions that come from a request). */
export function assertCommitId(value: string): string {
  if (!COMMIT_ID.test(value)) throw new GitRefusedError(`not a full commit id: ${JSON.stringify(value)}`)
  return value
}

/** The full argument vector for one call. Pure, so the safety rules are testable without running git. */
export function gitArgv(repo: string, subcommand: string, args: readonly string[]): string[] {
  if (!(ALLOWED_GIT_SUBCOMMANDS as readonly string[]).includes(subcommand)) {
    throw new GitRefusedError(`git ${subcommand} is not allowed: the server only reads repositories`)
  }
  for (const arg of args) {
    if (arg.includes('\0')) throw new GitRefusedError('git arguments cannot contain NUL')
    if (FORBIDDEN_OPTIONS.some((pattern) => pattern.test(arg))) {
      throw new GitRefusedError(`git option ${JSON.stringify(arg)} is not allowed`)
    }
  }
  const sub = subcommand as GitSubcommand
  return [
    '--no-optional-locks',
    '-c',
    'gc.auto=0',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-C',
    repo,
    sub,
    ...(NO_EXTERNAL_PROGRAMS[sub] ?? []),
    ...args,
  ]
}

/** The child environment: the allowed process variables minus every `GIT_*` and `RATCHET_*` variable, plus read-only settings. */
export function gitEnv(base: NodeJS.ProcessEnv = childEnvironment()): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || key.startsWith('GIT_') || key.startsWith('RATCHET_')) continue
    env[key] = value
  }
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.LC_ALL = 'C'
  return env
}

export interface ReadonlyGitOptions {
  /** Directories `exportTree` may write into. Nothing else is ever written. */
  exportRoots?: readonly string[]
  gitBinary?: string
  /** Per-call limits. */
  timeoutMs?: number
  maxBytes?: number
}

export interface RunOptions {
  timeoutMs?: number
  maxBytes?: number
  /** Written to git's stdin (for `cat-file --batch`). */
  input?: string
}

export interface ReadonlyGit {
  readonly repo: string
  /** Run an allowed subcommand and return its stdout. Non-zero exit throws `GitFailedError`. */
  run(subcommand: GitSubcommand, args: readonly string[], options?: RunOptions): Promise<Buffer>
  /** `run` decoded as UTF-8. */
  text(subcommand: GitSubcommand, args: readonly string[], options?: RunOptions): Promise<string>
  /**
   * Put the files of `commit` (optionally only `paths`) into `dest`, a directory under one of the export
   * roots: `git archive` piped into `tar`. The repository is only read.
   */
  exportTree(commit: string, dest: string, paths?: readonly string[]): Promise<void>
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024

function within(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export function createReadonlyGit(repo: string, options: ReadonlyGitOptions = {}): ReadonlyGit {
  const repoPath = resolve(repo)
  const gitBinary = options.gitBinary ?? 'git'
  const exportRoots = (options.exportRoots ?? []).map((root) => resolve(root))

  function run(subcommand: GitSubcommand, args: readonly string[], runOptions: RunOptions = {}): Promise<Buffer> {
    const argv = gitArgv(repoPath, subcommand, args)
    const timeoutMs = runOptions.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxBytes = runOptions.maxBytes ?? options.maxBytes ?? DEFAULT_MAX_BYTES
    return new Promise((resolvePromise, reject) => {
      const child = spawn(gitBinary, argv, {
        cwd: repoPath,
        env: gitEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: timeoutMs,
      })
      const chunks: Buffer[] = []
      let size = 0
      let stderr = ''
      let overflow = false
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          overflow = true
          child.kill('SIGKILL')
          return
        }
        chunks.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code, signal) => {
        if (overflow)
          return reject(new GitFailedError(`git ${subcommand} produced more than ${maxBytes} bytes`, code, stderr))
        if (code !== 0) {
          const why = signal ? `was stopped (${signal})` : `exited with ${code}`
          return reject(new GitFailedError(`git ${subcommand} ${why}: ${stderr.trim().slice(0, 500)}`, code, stderr))
        }
        resolvePromise(Buffer.concat(chunks))
      })
      // Git may exit without reading its input (a bad revision); its exit code reports that, not EPIPE.
      child.stdin.on('error', () => {})
      child.stdin.end(runOptions.input ?? '')
    })
  }

  async function exportTree(commit: string, dest: string, paths: readonly string[] = []): Promise<void> {
    assertCommitId(commit)
    const target = resolve(dest)
    if (!exportRoots.some((root) => within(root, target))) {
      throw new GitRefusedError(`refusing to export outside this server's export directories: ${target}`)
    }
    if (target === repoPath || within(repoPath, target))
      throw new GitRefusedError('refusing to export into the repository')
    for (const path of paths) {
      if (path.startsWith('-') || isAbsolute(path) || path.split('/').includes('..')) {
        throw new GitRefusedError(`not a repository path: ${JSON.stringify(path)}`)
      }
    }
    const argv = gitArgv(repoPath, 'archive', ['--format=tar', commit, ...(paths.length ? ['--', ...paths] : [])])
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS * 4
    await new Promise<void>((resolvePromise, reject) => {
      const git = spawn(gitBinary, argv, {
        cwd: repoPath,
        env: gitEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
      })
      const tar = spawn('tar', ['-x', '-f', '-', '-C', target, '--no-same-owner'], {
        env: gitEnv(),
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: timeoutMs,
      })
      git.stdout.pipe(tar.stdin)
      let stderr = ''
      const collect = (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8')
      }
      git.stderr.on('data', collect)
      tar.stderr.on('data', collect)
      // Both processes must end with 0; the promise settles once, after both have closed or one failed.
      let open = 2
      let settled = false
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        git.kill('SIGKILL')
        tar.kill('SIGKILL')
        reject(error)
      }
      const closed = (name: string) => (code: number | null) => {
        if (code !== 0)
          return fail(new GitFailedError(`${name} exited with ${code}: ${stderr.trim().slice(0, 500)}`, code, stderr))
        open -= 1
        if (open === 0 && !settled) {
          settled = true
          resolvePromise()
        }
      }
      git.on('error', fail)
      tar.on('error', fail)
      git.on('close', closed('git archive'))
      tar.on('close', closed('tar'))
    })
  }

  return {
    repo: repoPath,
    run,
    text: async (subcommand, args, runOptions) => (await run(subcommand, args, runOptions)).toString('utf8'),
    exportTree,
  }
}
