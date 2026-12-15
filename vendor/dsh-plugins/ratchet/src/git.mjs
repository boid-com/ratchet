/**
 * Git: the one wrapper every git command goes through (DESIGN.md section 2, "Git wrapper"), and the
 * plumbing the supervisor needs.
 *
 * Rules every helper here follows:
 *
 * - The project repository is only ever touched with plumbing. Nothing is checked out in it, and neither
 *   the user's index nor the user's working tree is read or written: every command that needs an index
 *   gets a temporary one, and every command that needs a working tree is pointed at a directory outside
 *   the project (a scratch repository directory, a worker's directory).
 * - Only refs under `refs/heads/ratchet/` are ever written or deleted.
 * - Every command runs through the section 4.1 executor (`exec.runArgv`) with a timeout, in its own
 *   process group, with the fixed harness identity, without hooks, signing, prompts, editor, pager, and
 *   without the system and global git configuration.
 * - `run` returns the tri-state result and never throws for a git failure. The helpers built on it throw
 *   a RatchetError (`E_GIT` unless noted) when git fails in a way the helper does not model, so a caller
 *   records an `infra` outcome with cause `git`. Outcomes a helper does model come back as values: a ref
 *   that moved (`updateRef`), a content conflict (`mergeTree`), a revision that does not exist (`null`).
 *
 * Paths handed to git are always separate argv items and are matched literally (no pathspec magic).
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { RatchetError } from './errors.mjs'
import { childEnv, runArgv } from './exec.mjs'
import { appendFile, emptyDir, ensureDir, fileType, isDirectory, listDir, makeTempDir, removeRecursive, walkFiles } from './fsx.mjs'

/** The oldest git that has everything used here (`merge-tree --write-tree --merge-base`). */
export const MIN_GIT_VERSION = Object.freeze([2, 40, 0])

/** The fixed author and committer of every commit ratchet creates. */
export const HARNESS_IDENTITY = Object.freeze({ name: 'ratchet', email: 'ratchet@localhost' })

/** The `-c` settings section 2 requires on every git command, in the order given there. */
export const REQUIRED_CONFIG = Object.freeze([
  'core.hooksPath=/dev/null',
  'commit.gpgSign=false',
  'tag.gpgSign=false',
  'core.fsmonitor=false',
  'core.excludesFile=',
])

/**
 * Further `-c` settings that keep a repository's local configuration from changing what plumbing does:
 * no user-level attributes file, no index extensions that write beside the index, no sparse checkout,
 * no refusal of line-ending conversions, no automatic maintenance, no recursion into submodules.
 */
const DEFENSIVE_CONFIG = Object.freeze([
  'core.attributesFile=',
  'core.untrackedCache=false',
  'core.splitIndex=false',
  'core.sparseCheckout=false',
  'core.sparseCheckoutCone=false',
  'index.sparse=false',
  'core.safecrlf=false',
  'core.quotePath=false',
  'gc.auto=0',
  'maintenance.auto=false',
  'submodule.recurse=false',
  'advice.addEmbeddedRepo=false',
])

/** Arguments placed before the git subcommand on every invocation. */
export const GIT_GLOBAL_ARGS = Object.freeze([
  '--no-pager',
  '--literal-pathspecs',
  '--no-optional-locks',
  '--no-replace-objects',
  ...[...REQUIRED_CONFIG, ...DEFENSIVE_CONFIG].flatMap((setting) => ['-c', setting]),
])

const DEFAULT_TIMEOUT_SEC = 120
const DEFAULT_HEAVY_TIMEOUT_SEC = 900
const DEFAULT_READ_BYTES = 16 * 1024 * 1024
const DEFAULT_PATCH_BYTES = 5_000_000
const STDERR_TAIL_CHARS = 2000
/** Path arguments are passed to one git command in batches of at most this many bytes. */
const ARG_CHUNK_BYTES = 60_000
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const OWNED_REF_PREFIX = 'refs/heads/ratchet/'
const MODE_SYMLINK = '120000'
const MODE_GITLINK = '160000'
const SCRATCH_BRANCH = 'main'

/**
 * The arguments of one git invocation: the global options and `-c` settings of the wrapper, then the
 * subcommand and its arguments.
 * @param {readonly string[]} args subcommand and its arguments
 * @returns {string[]}
 */
export function gitArgs(args) {
  return [...GIT_GLOBAL_ARGS, ...args]
}

/**
 * The environment of one git invocation.
 *
 * From `base` it keeps everything except the supervisor's own variables and every `GIT_*` variable (other
 * than `GIT_EXEC_PATH`), so nothing inherited can redirect git to another repository, index, identity or
 * configuration. It then sets: the harness identity as author and committer, the commit dates (when
 * `date` is given), `GIT_TERMINAL_PROMPT=0`, no editor, no pager, no askpass, and the variables that make
 * git ignore the system and global configuration and attributes.
 *
 * @param {Record<string, string | undefined>} [base] usually `ctx.env`
 * @param {{ date?: Date | null, extra?: Record<string, string | null | undefined> }} [options] `date`
 *   becomes the author and committer date; `extra` is applied last (null or undefined removes a variable)
 * @returns {Record<string, string>}
 */
export function gitEnv(base = process.env, { date = null, extra = {} } = {}) {
  const env = childEnv(base)
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_') && name !== 'GIT_EXEC_PATH') delete env[name]
  }
  Object.assign(env, {
    GIT_AUTHOR_NAME: HARNESS_IDENTITY.name,
    GIT_AUTHOR_EMAIL: HARNESS_IDENTITY.email,
    GIT_COMMITTER_NAME: HARNESS_IDENTITY.name,
    GIT_COMMITTER_EMAIL: HARNESS_IDENTITY.email,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'true',
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ADVICE: '0',
    LC_ALL: 'C',
  })
  if (date !== null) {
    const stamp = `@${Math.floor(date.getTime() / 1000)} +0000`
    env.GIT_AUTHOR_DATE = stamp
    env.GIT_COMMITTER_DATE = stamp
  }
  for (const [name, value] of Object.entries(extra ?? {})) {
    if (value === undefined || value === null) delete env[name]
    else env[name] = String(value)
  }
  return env
}

/**
 * Run one git command through the wrapper and return its tri-state result. Never throws for a git
 * failure: exit 0 is `pass`, exit 1 (git's "no", a conflict, a failed check) is `fail`, and a fatal error
 * (exit 128 and above), a timeout, a signal or a git that cannot start is `undetermined`.
 *
 * @param {object} options
 * @param {readonly string[]} options.args subcommand and its arguments
 * @param {string} [options.cwd] working directory
 * @param {Record<string, string | undefined>} [options.env] base environment (default: this process's)
 * @param {Record<string, string | null | undefined>} [options.extraEnv] variables set after the wrapper's
 *   own, for example `GIT_DIR` and `GIT_INDEX_FILE`
 * @param {{ now(): Date } | null} [options.clock] when given, its time is the author and committer date
 * @param {string | Uint8Array | null} [options.stdin]
 * @param {number} [options.timeoutSec] default 120
 * @param {'utf8' | 'buffer'} [options.encoding] type of `stdout` and `stderr` (default `utf8`)
 * @param {number} [options.maxCaptureBytes] output larger than this makes the result `undetermined`
 * @param {AbortSignal | null} [options.signal]
 * @param {string} [options.gitBin] the git program (default `git`, looked up on `PATH`)
 * @returns {Promise<object>} the result of `exec.runArgv` plus `args` (the subcommand and its arguments)
 */
export async function runGit({
  args,
  cwd,
  env = process.env,
  extraEnv = {},
  clock = null,
  stdin = null,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  encoding = 'utf8',
  maxCaptureBytes,
  signal = null,
  gitBin = 'git',
}) {
  if (!Array.isArray(args) || args.length === 0 || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('runGit: args must be a non-empty array of strings')
  }
  const result = await runArgv({
    argv: [gitBin, ...gitArgs(args)],
    cwd,
    env: gitEnv(env, { date: clock ? clock.now() : null, extra: extraEnv }),
    stdin,
    timeoutSec,
    encoding,
    signal,
    ...(maxCaptureBytes === undefined ? {} : { maxCaptureBytes }),
  })
  return { ...result, args: [...args] }
}

/**
 * The RatchetError for a git command that failed in a way its caller does not model.
 * @param {object} result from `runGit`
 * @param {string} [code] error code (default `E_GIT`)
 * @returns {RatchetError} `details` carries `args`, `state`, `reason`, `exitCode`, `signal`, `timedOut`,
 *   `aborted` and the end of `stderr`
 */
export function gitFailure(result, code = 'E_GIT') {
  const raw = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : String(result.stderr ?? '')
  const text = raw.trim()
  const stderr = text.length > STDERR_TAIL_CHARS ? text.slice(-STDERR_TAIL_CHARS) : text
  return new RatchetError(code, `git ${result.args?.[0] ?? ''} failed (${result.detail})${stderr === '' ? '' : `: ${stderr}`}`, {
    args: result.args,
    state: result.state,
    reason: result.reason,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    stderr,
  })
}

/**
 * Parse the output of `git --version`.
 * @param {string} text for example `git version 2.54.0 (Apple Git-157)`
 * @returns {[number, number, number] | null} major, minor, patch; `null` when the text is not a version
 */
export function parseGitVersion(text) {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text ?? ''))
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null
}

/**
 * Whether a parsed git version is at least a minimum.
 * @param {readonly number[]} version major, minor, patch
 * @param {readonly number[]} minimum major, minor, patch
 * @returns {boolean}
 */
function versionAtLeast(version, minimum) {
  for (let i = 0; i < 3; i++) {
    if (version[i] !== minimum[i]) return version[i] > minimum[i]
  }
  return true
}

/**
 * Check that git can run and is at least 2.40.
 * @param {{ env?: Record<string, string | undefined>, gitBin?: string, timeoutSec?: number }} [options]
 * @returns {Promise<{ ok: boolean, version: string | null, required: string, detail: string }>} `version`
 *   is `major.minor.patch`, or `null` when git could not be run or its answer was not understood;
 *   `detail` is a sentence for `doctor`
 */
export async function checkGitVersion({ env = process.env, gitBin = 'git', timeoutSec = 30 } = {}) {
  const required = `${MIN_GIT_VERSION[0]}.${MIN_GIT_VERSION[1]}`
  const result = await runGit({ args: ['--version'], env, gitBin, timeoutSec })
  if (result.state !== 'pass') {
    return { ok: false, version: null, required, detail: `git could not be run (${result.detail}); ratchet needs git ${required} or newer` }
  }
  const parsed = parseGitVersion(result.stdout)
  if (parsed === null) {
    return { ok: false, version: null, required, detail: `could not read a version from ${JSON.stringify(result.stdout.trim())}; ratchet needs git ${required} or newer` }
  }
  const version = parsed.join('.')
  return versionAtLeast(parsed, MIN_GIT_VERSION)
    ? { ok: true, version, required, detail: `git ${version}` }
    : { ok: false, version, required, detail: `git ${version} is too old; ratchet needs git ${required} or newer` }
}

/**
 * Throw unless git can run and is at least 2.40.
 * @param {{ env?: Record<string, string | undefined>, gitBin?: string }} [options]
 * @returns {Promise<string>} the version, as `major.minor.patch`
 * @throws {RatchetError} `E_PRECONDITION_GIT_VERSION`
 */
export async function assertGitVersion(options) {
  const check = await checkGitVersion(options)
  if (!check.ok) throw new RatchetError('E_PRECONDITION_GIT_VERSION', check.detail, { version: check.version, required: check.required })
  return check.version
}

/**
 * Find the git repository a directory belongs to.
 * @param {string} dir a directory inside a working tree, or a bare repository
 * @param {{ env?: Record<string, string | undefined>, gitBin?: string, timeoutSec?: number }} [options]
 * @returns {Promise<{ topLevel: string, gitDir: string, bare: boolean } | null>} `topLevel` is the root of
 *   the working tree (the repository directory itself when bare); `null` when `dir` does not exist or is
 *   not inside a git repository
 * @throws {RatchetError} `E_GIT` when git itself fails (missing, timed out)
 */
export async function findRepository(dir, { env = process.env, gitBin = 'git', timeoutSec = DEFAULT_TIMEOUT_SEC } = {}) {
  if (typeof dir !== 'string' || !isDirectory(resolve(dir))) return null
  const cwd = resolve(dir)
  const probe = await runGit({ args: ['rev-parse', '--is-bare-repository', '--absolute-git-dir'], cwd, env, gitBin, timeoutSec })
  if (probe.state !== 'pass') {
    if (/not a git repository/i.test(probe.stderr)) return null
    throw gitFailure(probe)
  }
  const [bareText, gitDir] = probe.stdout.split('\n')
  if (bareText === 'true') return { topLevel: gitDir, gitDir, bare: true }
  const top = await runGit({ args: ['rev-parse', '--show-toplevel'], cwd, env, gitBin, timeoutSec })
  if (top.state !== 'pass') {
    if (/must be run in a work tree/i.test(top.stderr)) return null
    throw gitFailure(top)
  }
  return { topLevel: top.stdout.replace(/\n$/, ''), gitDir, bare: false }
}

/**
 * Create a new, empty git repository through the wrapper: no template (so no hooks), no remotes.
 * @param {object} options
 * @param {string} options.dir absolute path; created when missing
 * @param {boolean} [options.bare] default false
 * @param {string} [options.branch] initial branch (default `main`)
 * @param {'sha1' | 'sha256'} [options.objectFormat] default `sha1`
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string} [options.gitBin]
 * @returns {Promise<string>} `dir`
 * @throws {RatchetError} `E_GIT`
 */
export async function initRepository({ dir, bare = false, branch = SCRATCH_BRANCH, objectFormat = 'sha1', env = process.env, gitBin = 'git' }) {
  if (typeof dir !== 'string' || !isAbsolute(dir)) throw new TypeError('initRepository: dir must be an absolute path')
  ensureDir(dir)
  const args = ['init', '--quiet', '--template=', `--initial-branch=${branch}`, `--object-format=${objectFormat}`]
  if (bare) args.push('--bare')
  const result = await runGit({ args: [...args, '.'], cwd: dir, env, gitBin })
  if (result.state !== 'pass') throw gitFailure(result)
  return dir
}

/**
 * Split NUL-terminated output into its records.
 * @param {string} text
 * @returns {string[]}
 */
function splitZ(text) {
  if (text === '') return []
  const parts = text.split('\0')
  if (parts.at(-1) === '') parts.pop()
  return parts
}

/**
 * @param {unknown} rev
 * @param {string} [what]
 * @returns {string} `rev`
 * @throws {TypeError} for anything git could take for an option or that cannot be one revision
 */
function assertRev(rev, what = 'revision') {
  if (typeof rev !== 'string' || rev === '' || rev.startsWith('-') || /[\0\n\r]/.test(rev)) {
    throw new TypeError(`git: invalid ${what}: ${JSON.stringify(rev)}`)
  }
  return rev
}

/**
 * @param {unknown} id
 * @param {string} [what]
 * @returns {string} `id`
 * @throws {TypeError} unless `id` is a full object id
 */
function assertObjectId(id, what = 'object id') {
  if (typeof id !== 'string' || !OBJECT_ID.test(id)) throw new TypeError(`git: invalid ${what}: ${JSON.stringify(id)}`)
  return id
}

/**
 * Validate a repository-relative POSIX path used as a tree path.
 * @param {unknown} path
 * @returns {string} `path`
 * @throws {RatchetError} `E_GIT_PATH` for an absolute, empty or unnormalized path, or one under `.git`
 */
function assertTreePath(path) {
  const bad = () => new RatchetError('E_GIT_PATH', `not a repository-relative path: ${JSON.stringify(path)}`, { path })
  if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.includes('\0')) throw bad()
  const segments = path.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) throw bad()
  if (segments.some((segment) => segment.toLowerCase() === '.git')) throw bad()
  return path
}

/**
 * Quote a path for `GIT_ALTERNATE_OBJECT_DIRECTORIES`, whose entries are separated by colons.
 * @param {string} path
 * @returns {string}
 */
function quoteAlternate(path) {
  if (!/[:"\n\\]/.test(path)) return path
  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`
}

/**
 * Split a list of paths into batches that each fit comfortably on one command line.
 * @param {string[]} paths
 * @returns {string[][]}
 */
function chunkPaths(paths) {
  const chunks = []
  let current = []
  let bytes = 0
  for (const path of paths) {
    const size = Buffer.byteLength(path) + 1
    if (current.length > 0 && bytes + size > ARG_CHUNK_BYTES) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(path)
    bytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/**
 * Parse one `ls-tree` record (`<mode> <type> <id>[ <size>]\t<path>`).
 * @param {string} record
 * @returns {{ mode: string, type: string, sha: string, size: number | null, path: string }}
 */
function parseTreeRecord(record) {
  const tab = record.indexOf('\t')
  const [mode, type, sha, size] = record.slice(0, tab).split(/ +/)
  return { mode, type, sha, size: size === undefined || size === '-' ? null : Number(size), path: record.slice(tab + 1) }
}

/**
 * Bind the git helpers to one repository. This is `ctx.git`.
 *
 * Every helper is asynchronous. Revisions may be any commit-ish unless a full object id is asked for.
 * Paths are repository-relative POSIX paths.
 *
 * | Helper | Result |
 * |---|---|
 * | `run(args, options)` | the tri-state result of one git command in this repository; never throws for a git failure |
 * | `ok(args, options)` | its stdout; throws `E_GIT` unless the command passed |
 * | `info()` | `{ gitDir, commonDir, objectsDir, bare, objectFormat, nullId }` |
 * | `gitPath(name)` | absolute path of a file inside the git directory (`info/exclude`) |
 * | `checkVersion()`, `assertVersion()` | as `checkGitVersion`, `assertGitVersion` |
 * | `resolveCommit(rev)` | commit id, or `null` when `rev` does not name a commit |
 * | `resolveRef(ref)` | the id a full ref name points at, or `null` when the ref does not exist |
 * | `treeOf(rev)` | tree id of a commit or tree, or `null` |
 * | `objectExists(id)` | boolean |
 * | `emptyTree()` | id of the empty tree (written if missing) |
 * | `isAncestor(a, b)` | whether commit `a` is `b` or an ancestor of `b` |
 * | `mergeBase(a, b)` | best common ancestor, or `null` |
 * | `listRefs(prefix, { merged, unmerged })` | `[{ ref, sha }]` under `prefix`, sorted by name, optionally filtered by reachability from one tip |
 * | `updateRef(ref, to, from, { message })` | compare-and-swap: `{ ok: true }` or `{ ok: false, actual }` when the ref is not at `from` (`from` null: the ref must not exist) |
 * | `deleteRef(ref, from)` | `{ ok: true, existed }` or `{ ok: false, actual }`; without `from` the delete is unconditional |
 * | `branchCheckouts(branch)` | paths of the worktrees that have the branch checked out |
 * | `isBranchCheckedOut(branch)` | boolean |
 * | `listTree(rev, { paths, recursive })` | `[{ mode, type, sha, size, path }]` |
 * | `readBlob(id, { maxBytes })` | `{ data, truncated }` |
 * | `readFile(rev, path, { maxBytes })` | `{ mode, type, sha, size, data, truncated }`, or `null` when the path is absent |
 * | `inspectLinks(rev, paths)` | `{ symlinks: [{ path, sha, target }], gitlinks: [{ path, sha }] }` |
 * | `diffTree(a, b)` | changed paths without rename detection: `[{ path, status, oldMode, newMode, oldSha, newSha }]` |
 * | `numstat(a, b)` | `{ files: [{ path, added, deleted, binary }], added, deleted }` |
 * | `diffPatch(a, b, { maxBytes })` | `{ patch, truncated }` |
 * | `hashObject(data)` | id of a blob written to the object store |
 * | `commitTree({ tree, parents, message })` | commit id |
 * | `buildCommit({ base, parents, take, remove, files, message })` | `{ commit, tree }` |
 * | `mergeTree({ base, ours, theirs })` | `{ conflict: false, tree }` or `{ conflict: true, tree, paths, messages }` |
 * | `snapshot({ dir, parent, message })` | `{ commit, tree, parent, changed }` |
 * | `changedFileSizes({ dir, base })` | `{ files: [{ path, bytes, kind }], totalBytes }` |
 * | `listIgnored({ dir, base })` | git-ignored paths, directories collapsed (`node_modules/`) |
 * | `hashDirectory({ dir, base })` | tree id of the directory's content |
 * | `openDirHasher({ dir, base })` | `{ hash(), close() }` for repeated hashing |
 * | `materialize({ commit, dir, verify })` | `{ dir, commit, tree }`: a scratch repository |
 * | `withScratch({ commit, dir }, fn)` | the result of `fn`, with the scratch repository removed afterwards |
 *
 * @param {object} options
 * @param {string} options.repo absolute path of the repository (working tree root, or a bare repository)
 * @param {Record<string, string | undefined>} [options.env] base environment (default: this process's)
 * @param {{ now(): Date } | null} [options.clock] source of commit dates (default: git's own clock)
 * @param {number} [options.timeoutSec] timeout of an ordinary command (default 120)
 * @param {number} [options.heavyTimeoutSec] timeout of a command that reads or writes a whole tree of
 *   files (default 900)
 * @param {string} [options.gitBin] the git program (default `git`)
 * @param {string} [options.tmpRoot] where temporary indexes are created (default: the system temp dir)
 * @param {() => void} [options.confirm] called before every ref update and ref deletion; it throws to
 *   refuse. The context passes the supervisor lock's `confirm` here, so no ref is written by a process
 *   that has lost the lock (section 9.1)
 * @returns {Readonly<Record<string, Function>>}
 */
export function createGit({
  repo,
  env = process.env,
  clock = null,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  heavyTimeoutSec = DEFAULT_HEAVY_TIMEOUT_SEC,
  gitBin = 'git',
  tmpRoot = tmpdir(),
  confirm = () => {},
}) {
  if (typeof repo !== 'string' || !isAbsolute(repo)) throw new TypeError('createGit: repo must be an absolute path')
  const repoDir = resolve(repo)
  /** An index path that never exists: a command that reads an index by accident sees an empty one. */
  const guardIndex = join(tmpRoot, `ratchet-no-index-${randomBytes(6).toString('hex')}`)
  let infoPromise = null

  /**
   * Run git outside this repository's context (no `GIT_DIR`), for `init` and for commands inside a
   * scratch repository.
   */
  const plain = (args, { cwd, extraEnv = {}, stdin = null, heavy = false, signal = null } = {}) =>
    runGit({ args, cwd, env, extraEnv, clock, stdin, timeoutSec: heavy ? heavyTimeoutSec : timeoutSec, signal, gitBin })

  /**
   * Read where the repository keeps its data. Cached after the first success.
   * @returns {Promise<{ gitDir: string, commonDir: string, objectsDir: string, bare: boolean, objectFormat: string, nullId: string }>}
   * @throws {RatchetError} `E_GIT_NOT_A_REPOSITORY`
   */
  function info() {
    infoPromise ??= loadInfo().catch((error) => {
      infoPromise = null
      throw error
    })
    return infoPromise
  }

  async function loadInfo() {
    const notRepo = (why) => new RatchetError('E_GIT_NOT_A_REPOSITORY', `not a git repository: ${repoDir}${why ? ` (${why})` : ''}`, { repo: repoDir })
    if (!isDirectory(repoDir)) throw notRepo('no such directory')
    const result = await plain(
      ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir', '--git-path', 'objects', '--is-bare-repository', '--show-object-format'],
      { cwd: repoDir },
    )
    if (result.state !== 'pass') {
      if (/not a git repository/i.test(result.stderr)) throw notRepo('')
      throw gitFailure(result)
    }
    const [gitDir, commonDir, objectsDir, bare, objectFormat] = result.stdout.split('\n')
    return Object.freeze({
      gitDir,
      commonDir,
      objectsDir,
      bare: bare === 'true',
      objectFormat,
      nullId: '0'.repeat(objectFormat === 'sha256' ? 64 : 40),
    })
  }

  /**
   * Run one git command in this repository. `index` is a temporary index file, `workTree` a directory
   * outside the project used as the working tree, `objects` a throwaway object directory (new objects go
   * there, existing ones are read from the repository).
   */
  async function run(args, { index = null, workTree = null, objects = null, stdin = null, encoding = 'utf8', heavy = false, maxCaptureBytes, signal = null } = {}) {
    const { gitDir, objectsDir } = await info()
    const extraEnv = { GIT_DIR: gitDir, GIT_INDEX_FILE: index ?? guardIndex }
    if (workTree !== null) extraEnv.GIT_WORK_TREE = workTree
    if (objects !== null) {
      extraEnv.GIT_OBJECT_DIRECTORY = objects
      extraEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = quoteAlternate(objectsDir)
    }
    return runGit({
      args,
      cwd: workTree ?? repoDir,
      env,
      extraEnv,
      clock,
      stdin,
      encoding,
      maxCaptureBytes,
      timeoutSec: heavy ? heavyTimeoutSec : timeoutSec,
      signal,
      gitBin,
    })
  }

  /** Run a command that must pass; returns its stdout. */
  async function ok(args, options) {
    const result = await run(args, options)
    if (result.state !== 'pass') throw gitFailure(result)
    return result.stdout
  }

  /** Run `fn` with a new temporary directory that is removed afterwards. */
  async function withTemp(fn) {
    const dir = makeTempDir(tmpRoot, 'ratchet-git-')
    try {
      return await fn(dir)
    } finally {
      removeRecursive(dir)
    }
  }

  /** @returns {string} `dir`, checked to be an existing absolute directory */
  function assertWorkDir(dir) {
    if (typeof dir !== 'string' || !isAbsolute(dir)) throw new TypeError('git: dir must be an absolute path')
    if (!isDirectory(dir)) throw new RatchetError('E_GIT_WORKDIR', `not a directory: ${dir}`, { dir })
    return resolve(dir)
  }

  async function gitPath(name) {
    if (typeof name !== 'string' || name === '' || name.startsWith('-')) throw new TypeError('gitPath: name must be a relative path')
    return (await ok(['rev-parse', '--path-format=absolute', '--git-path', name])).replace(/\n$/, '')
  }

  async function resolveTo(rev, kind) {
    if (typeof rev !== 'string') throw new TypeError(`git: invalid revision: ${JSON.stringify(rev)}`)
    // Text that git would take for an option, or that cannot be one revision, names nothing.
    if (rev === '' || rev.startsWith('-') || /[\0\n\r]/.test(rev)) return null
    const result = await run(['rev-parse', '--verify', '--quiet', `${rev}^{${kind}}`])
    if (result.state === 'pass') return result.stdout.trim()
    if (result.state === 'fail') return null
    throw gitFailure(result)
  }

  const resolveCommit = (rev) => resolveTo(rev, 'commit')
  const treeOf = (rev) => resolveTo(rev, 'tree')

  async function requireCommit(rev, what = 'commit') {
    const sha = await resolveCommit(rev)
    if (sha === null) throw new RatchetError('E_GIT_NOT_FOUND', `${what} not found: ${rev}`, { rev })
    return sha
  }

  async function requireTree(rev, what = 'tree') {
    const sha = await treeOf(rev)
    if (sha === null) throw new RatchetError('E_GIT_NOT_FOUND', `${what} not found: ${rev}`, { rev })
    return sha
  }

  async function resolveRef(ref) {
    if (typeof ref !== 'string' || !ref.startsWith('refs/')) throw new TypeError(`git: not a full ref name: ${JSON.stringify(ref)}`)
    const result = await run(['rev-parse', '--verify', '--quiet', assertRev(ref, 'ref')])
    if (result.state === 'pass') return result.stdout.trim()
    if (result.state === 'fail') return null
    throw gitFailure(result)
  }

  async function objectExists(id) {
    const result = await run(['rev-parse', '--verify', '--quiet', `${assertObjectId(id)}^{object}`])
    if (result.state === 'pass') return true
    if (result.state === 'fail') return false
    throw gitFailure(result)
  }

  async function emptyTree() {
    return (await ok(['mktree'], { stdin: '' })).trim()
  }

  async function isAncestor(ancestor, descendant) {
    const result = await run(['merge-base', '--is-ancestor', assertRev(ancestor), assertRev(descendant)])
    if (result.state === 'pass') return true
    if (result.state === 'fail') return false
    throw gitFailure(result)
  }

  async function mergeBase(a, b) {
    const result = await run(['merge-base', assertRev(a), assertRev(b)])
    if (result.state === 'pass') return result.stdout.trim()
    if (result.state === 'fail') return null
    throw gitFailure(result)
  }

  async function listRefs(prefix, { merged = null, unmerged = null } = {}) {
    if (typeof prefix !== 'string' || !prefix.startsWith('refs/') || /[*?[\\]/.test(prefix)) {
      throw new TypeError(`git: not a ref prefix: ${JSON.stringify(prefix)}`)
    }
    // for-each-ref matches whole path components, so ask for the directory and filter by the prefix.
    const pattern = prefix.slice(0, prefix.lastIndexOf('/'))
    if (merged !== null && unmerged !== null) throw new TypeError('git: choose one reachability filter')
    const reachability = []
    if (merged !== null) reachability.push(`--merged=${assertRev(merged)}`)
    if (unmerged !== null) reachability.push(`--no-merged=${assertRev(unmerged)}`)
    const out = await ok(['for-each-ref', ...reachability, '--format=%(objectname) %(refname)', assertRev(pattern, 'ref prefix')])
    return out.split('\n').filter(Boolean)
      .map((line) => ({ sha: line.slice(0, line.indexOf(' ')), ref: line.slice(line.indexOf(' ') + 1) }))
      .filter((entry) => entry.ref.startsWith(prefix))
      .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
  }

  /** @throws {RatchetError} `E_GIT_REF_FORBIDDEN` unless the ref is one ratchet may write */
  function assertOwnedRef(ref) {
    const valid = typeof ref === 'string' && ref.startsWith(OWNED_REF_PREFIX) && ref.length > OWNED_REF_PREFIX.length
      && !/[\0-\x20~^:?*[\\\x7f]/.test(ref) && !ref.includes('..') && !ref.includes('//') && !ref.includes('@{')
      && !ref.endsWith('/') && !ref.endsWith('.') && !ref.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))
    if (!valid) {
      throw new RatchetError('E_GIT_REF_FORBIDDEN', `ratchet only writes refs under ${OWNED_REF_PREFIX}: ${JSON.stringify(ref)}`, { ref })
    }
    return ref
  }

  async function updateRef(ref, to, from = null, { message = 'ratchet' } = {}) {
    assertOwnedRef(ref)
    assertObjectId(to, 'new value')
    if (from !== null) assertObjectId(from, 'expected value')
    const { nullId } = await info()
    confirm()
    const result = await run(['update-ref', '--no-deref', '-m', String(message), ref, to, from ?? nullId])
    if (result.state === 'pass') return { ok: true }
    const actual = await resolveRef(ref)
    if (actual !== from) return { ok: false, actual }
    throw gitFailure(result)
  }

  async function deleteRef(ref, from = null) {
    assertOwnedRef(ref)
    if (from !== null) assertObjectId(from, 'expected value')
    const before = await resolveRef(ref)
    if (before === null) return { ok: true, existed: false }
    if (from !== null && before !== from) return { ok: false, actual: before }
    confirm()
    const result = await run(['update-ref', '--no-deref', '-d', ref, from ?? before])
    if (result.state === 'pass') return { ok: true, existed: true }
    const actual = await resolveRef(ref)
    if (actual === null) return { ok: true, existed: true }
    if (actual !== before) return from === null ? deleteRef(ref, null) : { ok: false, actual }
    throw gitFailure(result)
  }

  async function branchCheckouts(branch) {
    if (typeof branch !== 'string' || branch === '') throw new TypeError('git: branch must be a non-empty string')
    const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`
    const out = await ok(['worktree', 'list', '--porcelain'])
    const paths = []
    for (const block of out.split('\n\n')) {
      const lines = block.split('\n').filter(Boolean)
      const worktree = lines.find((line) => line.startsWith('worktree '))
      if (!worktree || lines.some((line) => line === 'prunable' || line.startsWith('prunable '))) continue
      if (lines.includes(`branch ${ref}`)) paths.push(worktree.slice('worktree '.length))
    }
    return paths
  }

  async function isBranchCheckedOut(branch) {
    return (await branchCheckouts(branch)).length > 0
  }

  async function listTree(rev, { paths = null, recursive = true } = {}) {
    const args = ['ls-tree', '-z', '-l', '--full-tree']
    if (recursive) args.push('-r')
    args.push(assertRev(rev))
    if (paths === null) return splitZ(await ok(args)).map(parseTreeRecord)
    const chunks = chunkPaths(paths.map(assertTreePath))
    if (chunks.length === 0) return []
    if (chunks.length === 1) return splitZ(await ok([...args, '--', ...chunks[0]])).map(parseTreeRecord)
    // Too many paths for one command line: ask in batches and merge.
    const found = new Map()
    for (const chunk of chunks) {
      for (const record of splitZ(await ok([...args, '--', ...chunk]))) {
        const entry = parseTreeRecord(record)
        found.set(entry.path, entry)
      }
    }
    return [...found.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }

  async function readBlob(id, { maxBytes = DEFAULT_READ_BYTES } = {}) {
    const result = await run(['cat-file', 'blob', assertObjectId(id)], { encoding: 'buffer', maxCaptureBytes: maxBytes })
    if (result.state === 'pass') return { data: result.stdout, truncated: false }
    if (result.reason === 'output' && result.exitCode === 0) return { data: result.stdout, truncated: true }
    throw gitFailure(result)
  }

  async function readFile(rev, path, { maxBytes = DEFAULT_READ_BYTES } = {}) {
    const [entry] = await listTree(rev, { paths: [path], recursive: false })
    if (!entry || entry.path !== path) return null
    if (entry.type !== 'blob') return { ...entry, data: null, truncated: false }
    const { data, truncated } = await readBlob(entry.sha, { maxBytes })
    return { ...entry, data, truncated }
  }

  /** Read several small blobs with one process. Returns a Map from id to content (absent when missing). */
  async function readBlobs(ids) {
    const found = new Map()
    if (ids.length === 0) return found
    const result = await run(['cat-file', '--batch'], { stdin: `${ids.map((id) => assertObjectId(id)).join('\n')}\n`, encoding: 'buffer' })
    if (result.state !== 'pass') throw gitFailure(result)
    const out = result.stdout
    let offset = 0
    while (offset < out.length) {
      const lineEnd = out.indexOf(0x0a, offset)
      if (lineEnd === -1) break
      const [id, type, size] = out.toString('utf8', offset, lineEnd).split(' ')
      offset = lineEnd + 1
      if (type === 'missing' || size === undefined) continue
      const length = Number(size)
      found.set(id, out.subarray(offset, offset + length))
      offset += length + 1
    }
    return found
  }

  async function inspectLinks(rev, paths = null) {
    const entries = await listTree(rev, { paths })
    const links = entries.filter((entry) => entry.mode === MODE_SYMLINK)
    const targets = await readBlobs([...new Set(links.map((entry) => entry.sha))])
    return {
      symlinks: links.map((entry) => ({ path: entry.path, sha: entry.sha, target: (targets.get(entry.sha) ?? Buffer.alloc(0)).toString('utf8') })),
      gitlinks: entries.filter((entry) => entry.mode === MODE_GITLINK).map((entry) => ({ path: entry.path, sha: entry.sha })),
    }
  }

  async function diffTree(a, b) {
    const out = await ok(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', '--no-commit-id', assertRev(a), assertRev(b)])
    const tokens = splitZ(out)
    const changes = []
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const [oldMode, newMode, oldSha, newSha, status] = tokens[i].slice(1).split(' ')
      changes.push({ path: tokens[i + 1], status: status[0], oldMode, newMode, oldSha, newSha })
    }
    return changes
  }

  async function numstat(a, b) {
    const out = await ok(['diff-tree', '-r', '-z', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-commit-id', assertRev(a), assertRev(b)])
    const files = splitZ(out).map((record) => {
      const first = record.indexOf('\t')
      const second = record.indexOf('\t', first + 1)
      const added = record.slice(0, first)
      const deleted = record.slice(first + 1, second)
      const binary = added === '-' || deleted === '-'
      return { path: record.slice(second + 1), added: binary ? 0 : Number(added), deleted: binary ? 0 : Number(deleted), binary }
    })
    return {
      files,
      added: files.reduce((sum, file) => sum + file.added, 0),
      deleted: files.reduce((sum, file) => sum + file.deleted, 0),
    }
  }

  async function diffPatch(a, b, { maxBytes = DEFAULT_PATCH_BYTES } = {}) {
    const result = await run(
      ['diff-tree', '-r', '-p', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--full-index', '--no-commit-id', assertRev(a), assertRev(b)],
      { maxCaptureBytes: maxBytes, heavy: true },
    )
    if (result.state === 'pass') return { patch: result.stdout, truncated: false }
    if (result.reason === 'output' && result.exitCode === 0) return { patch: result.stdout, truncated: true }
    throw gitFailure(result)
  }

  async function hashObject(data) {
    if (typeof data !== 'string' && !(data instanceof Uint8Array)) throw new TypeError('hashObject: data must be a string or bytes')
    return (await ok(['hash-object', '-w', '--stdin'], { stdin: data })).trim()
  }

  async function commitTree({ tree, parents = [], message = 'ratchet' }) {
    assertObjectId(tree, 'tree')
    if (typeof message !== 'string' || message.trim() === '') throw new TypeError('commitTree: message must be a non-blank string')
    const args = ['commit-tree', tree]
    for (const parent of parents) args.push('-p', assertObjectId(parent, 'parent'))
    args.push('-F', '-')
    return (await ok(args, { stdin: message.endsWith('\n') ? message : `${message}\n` })).trim()
  }

  /**
   * Build a commit without a checkout, from a base tree and a list of changes applied through a
   * temporary index:
   *
   * - `remove`: paths (files or directories) that are absent from the result.
   * - `take`: `[{ from, paths }]`; each path gets exactly the state it has in commit `from` (a file, a
   *   whole directory, or nothing, in which case the path is removed).
   * - `files`: `{ path: content | { content, mode } }`; new blobs.
   *
   * Later groups win over earlier ones, in the order remove, take, files.
   */
  async function buildCommit({ base = null, parents = [], take = [], remove = [], files = {}, message = 'ratchet' }) {
    const baseTree = base === null ? null : await requireTree(base, 'base')
    const parentIds = []
    for (const parent of parents) parentIds.push(await requireCommit(parent, 'parent'))
    const takes = []
    for (const group of take) takes.push({ from: await requireCommit(group.from, 'source commit'), paths: group.paths.map(assertTreePath) })
    const removePaths = remove.map(assertTreePath)
    const fileEntries = Object.entries(files).map(([path, value]) => {
      const spec = typeof value === 'string' || value instanceof Uint8Array ? { content: value } : value
      const mode = spec.mode ?? '100644'
      if (mode !== '100644' && mode !== '100755' && mode !== MODE_SYMLINK) throw new TypeError(`buildCommit: invalid mode for ${path}: ${JSON.stringify(mode)}`)
      return { path: assertTreePath(path), content: spec.content, mode }
    })
    const { nullId } = await info()

    return withTemp(async (tmp) => {
      const index = join(tmp, 'index')
      await ok(baseTree === null ? ['read-tree', '--empty'] : ['read-tree', baseTree], { index })
      const changes = new Map()
      const replaced = [...removePaths, ...takes.flatMap((group) => group.paths)]
      if (baseTree !== null && replaced.length > 0) {
        for (const entry of await listTree(baseTree, { paths: replaced })) changes.set(entry.path, null)
      }
      for (const group of takes) {
        for (const entry of await listTree(group.from, { paths: group.paths })) changes.set(entry.path, { mode: entry.mode, sha: entry.sha })
      }
      for (const file of fileEntries) changes.set(file.path, { mode: file.mode, sha: await hashObject(file.content) })

      const removals = []
      const additions = []
      for (const [path, entry] of changes) {
        if (entry === null) removals.push(`0 ${nullId}\t${path}\0`)
        else additions.push(`${entry.mode} ${entry.sha}\t${path}\0`)
      }
      if (removals.length + additions.length > 0) {
        await ok(['update-index', '-z', '--add', '--replace', '--index-info'], { index, stdin: removals.join('') + additions.join('') })
      }
      const tree = (await ok(['write-tree'], { index })).trim()
      const commit = await commitTree({ tree, parents: parentIds, message })
      return { commit, tree }
    })
  }

  /**
   * Three-way merge of two commits without a checkout. With `base` the merge base is that commit (so
   * `mergeTree({ base: B, ours: X, theirs: C })` applies the change `B..C` onto `X`); without it git
   * computes the merge base. A content conflict is a result; any other failure throws `E_GIT`.
   */
  async function mergeTree({ base = null, ours, theirs }) {
    const args = ['merge-tree', '--write-tree', '-z', '--name-only']
    if (base !== null) args.push(`--merge-base=${await requireCommit(base, 'merge base')}`)
    args.push(await requireCommit(ours, 'ours'), await requireCommit(theirs, 'theirs'))
    const result = await run(args, { heavy: true })
    if (result.state === 'undetermined') throw gitFailure(result)
    const tokens = result.stdout.split('\0')
    const tree = tokens[0]
    if (!OBJECT_ID.test(tree)) throw gitFailure({ ...result, detail: `unexpected output ${JSON.stringify(result.stdout.slice(0, 80))}` })
    if (result.state === 'pass') return { conflict: false, tree }
    const paths = []
    let i = 1
    for (; i < tokens.length && tokens[i] !== ''; i++) {
      if (!paths.includes(tokens[i])) paths.push(tokens[i])
    }
    const messages = []
    for (i += 1; i < tokens.length; ) {
      const count = Number(tokens[i])
      if (tokens[i] === '' || !Number.isInteger(count)) break
      const about = tokens.slice(i + 1, i + 1 + count)
      const type = tokens[i + 1 + count]
      const text = tokens[i + 2 + count]
      if (type === undefined || text === undefined) break
      messages.push({ paths: about, type, message: text.trim() })
      i += count + 3
    }
    return { conflict: true, tree, paths, messages }
  }

  /**
   * Stage everything in `dir` (honouring `.gitignore`) into a temporary index. `dir`'s own `.git` is
   * never read: the git directory is this repository's and the index is the temporary one.
   * @throws {RatchetError} `E_GIT_EMBEDDED_REPO` when `dir` holds a nested repository without a commit
   *   (git cannot record it), `E_GIT_UNREADABLE` when git could not read a file of `dir`; both carry
   *   `details.paths` and describe the directory's content, not a broken git. `E_GIT` for anything else
   */
  async function stageAll(dir, index, { objects = null, tolerant = false } = {}) {
    const args = tolerant ? ['add', '--all', '--ignore-errors'] : ['add', '--all']
    const result = await run(args, { index, workTree: dir, objects, heavy: true })
    if (result.state === 'pass') return
    if (tolerant && result.state === 'fail') return
    const stderr = String(result.stderr)
    const named = (pattern) => [...stderr.matchAll(pattern)].map((match) => match[1].replace(/\/$/, ''))
    const embedded = named(/^error: '(.*)' does not have a commit checked out$/gm)
    if (embedded.length > 0) {
      throw new RatchetError(
        'E_GIT_EMBEDDED_REPO',
        `the directory contains a git repository without a commit, which cannot be recorded: ${embedded.join(', ')}`,
        { paths: embedded },
      )
    }
    const unreadable = named(/^error: unable to index file '(.*)'$/gm)
    if (unreadable.length > 0) {
      throw new RatchetError('E_GIT_UNREADABLE', `git could not read a file of the directory: ${unreadable.join(', ')}`, { paths: unreadable })
    }
    throw gitFailure(result)
  }

  /**
   * RR-28: the files the directory's own index holds that `index` does not, and that are still in the
   * directory as a regular file or a symbolic link. After `stageAll` these are the git-ignored files the
   * worker added itself (`git add -f`). Only the list of paths of the directory's `.git/index` is taken: the
   * file (a regular file under a real `.git` directory) is copied and read by this repository's git, so
   * the directory's config, HEAD, hooks and exclude files are never read, and the content comes from the
   * directory, never from the worker's objects. An index that is absent or cannot be read lists nothing.
   * @returns {Promise<string[]>} sorted
   */
  async function ownIndexExtras(workDir, index, tmp) {
    const gitDir = join(workDir, '.git')
    const ownIndex = join(gitDir, 'index')
    if (fileType(gitDir) !== 'dir' || fileType(ownIndex) !== 'file') return []
    const copy = join(tmp, 'own-index')
    try {
      copyFileSync(ownIndex, copy)
    } catch {
      return []
    }
    const listed = await run(['ls-files', '-z', '--cached'], { index: copy })
    if (listed.state !== 'pass') return []
    const held = new Set(splitZ(await ok(['ls-files', '-z', '--cached'], { index })))
    const extras = new Set()
    for (const path of splitZ(listed.stdout)) {
      if (held.has(path) || path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..' || segment.toLowerCase() === '.git')) continue
      const kind = fileType(join(workDir, path))
      if (kind === 'file' || kind === 'symlink') extras.add(path)
    }
    return [...extras].sort()
  }

  /**
   * RR-28: stage, into `index`, the git-ignored files the worker added to the directory's own index
   * (`ownIndexExtras`). A path git refuses on its own (inside a nested repository, say) is left out.
   * @returns {Promise<string[]>} the paths staged, sorted
   */
  async function stageForceAdded(workDir, index) {
    return withTemp(async (tmp) => {
      const extras = await ownIndexExtras(workDir, index, tmp)
      if (extras.length === 0) return []
      const add = (paths) => run(['--literal-pathspecs', 'add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], { index, workTree: workDir, stdin: `${paths.join('\0')}\0`, heavy: true })
      if ((await add(extras)).state !== 'pass') {
        for (const path of extras) await add([path])
      }
      const held = new Set(splitZ(await ok(['ls-files', '-z', '--cached'], { index })))
      return extras.filter((path) => held.has(path))
    })
  }

  /**
   * Snapshot a directory as a commit with the given parent (section 7.2 step 1): this repository's
   * object store, a temporary index that starts as the parent's tree, and `dir` as the working tree with
   * `.gitignore` honoured. RR-28: a git-ignored file the worker added to the directory's own index
   * (`git add -f`) is staged as well, from the directory; `forced` lists them. The directory's own HEAD,
   * config, hooks and objects are never read, and of its index only the list of paths. Content git cannot
   * record is reported as `E_GIT_EMBEDDED_REPO` or `E_GIT_UNREADABLE` (see `stageAll`).
   */
  async function snapshot({ dir, parent, message = 'ratchet: candidate' }) {
    const workDir = assertWorkDir(dir)
    const parentId = await requireCommit(parent, 'parent')
    const parentTree = await requireTree(parentId)
    return withTemp(async (tmp) => {
      const index = join(tmp, 'index')
      await ok(['read-tree', parentTree], { index })
      await stageAll(workDir, index)
      const forced = await stageForceAdded(workDir, index)
      const tree = (await ok(['write-tree'], { index })).trim()
      const commit = await commitTree({ tree, parents: [parentId], message })
      return { commit, tree, parent: parentId, changed: tree !== parentTree, forced }
    })
  }

  /**
   * Untracked (not ignored) and modified files of a directory relative to a base commit, with their
   * sizes on disk; RR-28: also the git-ignored files the worker added to the directory's own index, which
   * `snapshot` takes. Nothing is staged and no object is written.
   */
  async function changedFileSizes({ dir, base }) {
    const workDir = assertWorkDir(dir)
    const baseTree = await requireTree(base, 'base')
    return withTemp(async (tmp) => {
      const index = join(tmp, 'index')
      await ok(['read-tree', baseTree], { index })
      const out = await ok(['ls-files', '-z', '--modified', '--others', '--exclude-standard'], { index, workTree: workDir, heavy: true })
      const files = []
      let totalBytes = 0
      for (const listed of new Set([...splitZ(out), ...await ownIndexExtras(workDir, index, tmp)])) {
        const path = listed.replace(/\/$/, '')
        let stat
        try {
          stat = lstatSync(join(workDir, path))
        } catch (error) {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
          throw error
        }
        const kind = stat.isSymbolicLink() ? 'symlink' : stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other'
        const bytes = kind === 'file' || kind === 'symlink' ? stat.size : 0
        files.push({ path, bytes, kind })
        totalBytes += bytes
      }
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      return { files, totalBytes }
    })
  }

  /** Git-ignored paths present in a directory, whole ignored directories collapsed to `name/`. */
  async function listIgnored({ dir, base = null }) {
    const workDir = assertWorkDir(dir)
    const baseTree = base === null ? null : await requireTree(base, 'base')
    return withTemp(async (tmp) => {
      const index = join(tmp, 'index')
      await ok(baseTree === null ? ['read-tree', '--empty'] : ['read-tree', baseTree], { index })
      const out = await ok(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { index, workTree: workDir, heavy: true })
      return splitZ(out).sort()
    })
  }

  /**
   * Open a hasher for a directory's content: each `hash()` is the git tree id of the directory, computed
   * with a temporary index that is kept between calls (so unchanged files are not read again) and a
   * throwaway object directory (so nothing is written into the repository). Files that vanish while the
   * hash is being taken are skipped.
   */
  async function openDirHasher({ dir, base = null }) {
    const workDir = assertWorkDir(dir)
    const baseTree = base === null ? null : await requireTree(base, 'base')
    const tmp = makeTempDir(tmpRoot, 'ratchet-git-')
    const index = join(tmp, 'index')
    const objects = join(tmp, 'objects')
    let primed = false
    let closed = false
    return {
      async hash() {
        if (closed) throw new Error('openDirHasher: hash() after close()')
        emptyDir(objects)
        if (!primed) {
          await ok(baseTree === null ? ['read-tree', '--empty'] : ['read-tree', baseTree], { index, objects })
          primed = true
        }
        await stageAll(workDir, index, { objects, tolerant: true })
        return (await ok(['write-tree', '--missing-ok'], { index, objects })).trim()
      },
      close() {
        closed = true
        removeRecursive(tmp)
      },
    }
  }

  async function hashDirectory({ dir, base = null }) {
    const hasher = await openDirHasher({ dir, base })
    try {
      return await hasher.hash()
    } finally {
      hasher.close()
    }
  }

  /**
   * Materialize a commit as a scratch repository (section 2): the files of the commit's tree written
   * into a fresh directory, then that directory's own new repository with a single commit of those
   * files (no history, no remotes, no hooks). With `verify` (the default) the written files are hashed
   * back and must reproduce the commit's tree exactly; a filesystem that cannot hold the tree faithfully
   * (names that differ only in case, for example) fails with `E_GIT_MATERIALIZE` instead of handing out
   * a directory that already differs from its commit. On any failure the directory is removed.
   */
  async function materialize({ commit, dir, verify = true }) {
    if (typeof dir !== 'string' || !isAbsolute(dir)) throw new TypeError('materialize: dir must be an absolute path')
    const target = resolve(dir)
    const commitId = await requireCommit(commit)
    const tree = await requireTree(commitId)
    const kind = fileType(target)
    if (kind !== null && (kind !== 'dir' || listDir(target).length > 0)) {
      throw new RatchetError('E_GIT_SCRATCH_EXISTS', `a scratch repository needs a fresh directory; ${target} already exists`, { dir: target })
    }
    const { objectFormat } = await info()
    ensureDir(target)
    try {
      await withTemp(async (tmp) => {
        const index = join(tmp, 'index')
        await ok(['read-tree', tree], { index })
        await ok(['checkout-index', '--all', '--force', '-u'], { index, workTree: target, heavy: true })
        if (!verify) return
        const unfaithful = (paths) => new RatchetError(
          'E_GIT_MATERIALIZE',
          `the files of ${commitId} could not be written faithfully into ${target}; differing paths: ${paths.slice(0, 20).join(', ')}`,
          { commit: commitId, dir: target, paths },
        )
        // Every file of the tree must be there under its own name. Two names the filesystem treats as
        // one (they differ only in case, or in Unicode normalization) leave a single file behind, and
        // git itself, told to ignore case, would call that unchanged.
        const present = new Set(walkFiles(target).map((path) => path.normalize('NFC')))
        const absent = (await listTree(tree)).filter((entry) => entry.mode !== MODE_GITLINK && !present.has(entry.path.normalize('NFC')))
        if (absent.length > 0) throw unfaithful(absent.map((entry) => entry.path))
        // And hashed back, the directory must be the commit's tree.
        const objects = ensureDir(join(tmp, 'objects'))
        await stageAll(target, index, { objects })
        const written = (await ok(['write-tree', '--missing-ok'], { index, objects })).trim()
        if (written === tree) return
        throw unfaithful(splitZ(await ok(['diff-index', '--cached', '--name-only', '-z', '--no-renames', tree], { index, objects })))
      })
      await initRepository({ dir: target, branch: SCRATCH_BRANCH, objectFormat, env, gitBin })
      const scratchEnv = { GIT_DIR: join(target, '.git'), GIT_WORK_TREE: target }
      const added = await plain(['add', '--all', '--force'], { cwd: target, extraEnv: scratchEnv, heavy: true })
      if (added.state !== 'pass') throw gitFailure(added)
      const committed = await plain(['commit', '--quiet', '--allow-empty', '--no-verify', '-m', `ratchet: scratch of ${commitId}`], { cwd: target, extraEnv: scratchEnv, heavy: true })
      if (committed.state !== 'pass') throw gitFailure(committed)
      appendFile(join(target, '.git', 'config'), `[user]\n\tname = ${HARNESS_IDENTITY.name}\n\temail = ${HARNESS_IDENTITY.email}\n`)
    } catch (error) {
      removeRecursive(target)
      throw error
    }
    return { dir: target, commit: commitId, tree }
  }

  /** Materialize a scratch repository, run `fn(dir)`, and remove the directory on every exit path. */
  async function withScratch({ commit, dir, verify = true }, fn) {
    await materialize({ commit, dir, verify })
    try {
      return await fn(resolve(dir))
    } finally {
      removeRecursive(resolve(dir))
    }
  }

  return Object.freeze({
    repo: repoDir,
    run,
    ok,
    info,
    gitPath,
    checkVersion: () => checkGitVersion({ env, gitBin }),
    assertVersion: () => assertGitVersion({ env, gitBin }),
    resolveCommit,
    resolveRef,
    treeOf,
    objectExists,
    emptyTree,
    isAncestor,
    mergeBase,
    listRefs,
    updateRef,
    deleteRef,
    branchCheckouts,
    isBranchCheckedOut,
    listTree,
    readBlob,
    readFile,
    inspectLinks,
    diffTree,
    numstat,
    diffPatch,
    hashObject,
    commitTree,
    buildCommit,
    mergeTree,
    snapshot,
    changedFileSizes,
    listIgnored,
    hashDirectory,
    openDirHasher,
    materialize,
    withScratch,
  })
}
