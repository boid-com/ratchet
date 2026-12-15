/**
 * The project context: the one object passed as the first argument of every function that touches a
 * project (docs/CONVENTIONS.md, "Context").
 *
 *   ctx = { repo, stateDir, workRoot, paths, config, clock, env, log, git, integrity, journal, lock }
 *
 * `openProject` builds it for an initialised project. `locateProject` and `createContext` are its two
 * halves, for `ratchet init`, which has to work before a configuration exists.
 */
import { chmodSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createClock } from './clock.mjs'
import { loadConfig, validateConfig } from './config.mjs'
import { RatchetError } from './errors.mjs'
import { isDirectory, isFile, realpathAllowMissing } from './fsx.mjs'
import { assertGitVersion, createGit, findRepository } from './git.mjs'
import { createIntegrity, dshPatchFiles } from './integrity.mjs'
import { createJournal } from './journal.mjs'
import { notify } from './escalations.mjs'
import { OPERATOR_FILES, restoredNote } from './lessons.mjs'
import { addNote } from './notes.mjs'
import { assertWorkRoot, configFile, createPaths, resolveStateDir, resolveWorkRoot } from './paths.mjs'

/** FLOW.md F17.1: a file put back this many times within this long halts instead of being put back again. */
const RESTORE_LIMIT = 3
const RESTORE_WINDOW_MS = 30 * 60_000

/**
 * Build `ctx.log`: `(level, message) => void`, writing one line per call to stderr and nothing to stdout.
 * Levels are `debug`, `info`, `warn` and `error`; `debug` lines are dropped unless `RATCHET_DEBUG` is set
 * to something other than `0`.
 * @param {Record<string, string | undefined>} [env]
 * @param {{ write(text: string): unknown }} [stream] default `process.stderr`
 * @returns {(level: string, message: string) => void}
 */
export function createLog(env = process.env, stream = process.stderr) {
  const debug = typeof env?.RATCHET_DEBUG === 'string' && env.RATCHET_DEBUG !== '' && env.RATCHET_DEBUG !== '0'
  return (level, message) => {
    if (level === 'debug' && !debug) return
    const prefix = level === 'info' ? 'ratchet:' : `ratchet: ${level}:`
    stream.write(`${prefix} ${String(message).trimEnd()}\n`)
  }
}

/**
 * Find the repository and the state directory a command is about.
 *
 * `repo` may be any directory inside the repository's working tree; the result names the root of the
 * working tree, as a real path. The state directory is `state` (the `--state` option), else
 * `RATCHET_STATE`, else `<repo>/.ratchet`; a relative override is resolved against `cwd`.
 *
 * @param {object} [options]
 * @param {string} [options.repo] the `--repo` option (default: `cwd`)
 * @param {string | null} [options.state] the `--state` option
 * @param {Record<string, string | undefined>} [options.env] default: this process's environment
 * @param {string} [options.cwd] default: the current directory
 * @param {boolean} [options.checkGit] refuse a git older than 2.40 (default true; `doctor` passes false and
 *   reports `git.checkGitVersion` itself)
 * @returns {Promise<{ repo: string, stateDir: string }>} absolute paths
 * @throws {RatchetError} `E_USAGE_REPO` when `repo` is not a directory or not inside a git repository;
 *   `E_PRECONDITION_GIT_VERSION` when git is missing or too old
 */
export async function locateProject({ repo, state = null, env = process.env, cwd = process.cwd(), checkGit = true } = {}) {
  if (checkGit) await assertGitVersion({ env })
  const given = realpathAllowMissing(resolve(cwd, typeof repo === 'string' && repo !== '' ? repo : '.'))
  if (!isDirectory(given)) throw new RatchetError('E_USAGE_REPO', `not a directory: ${given}`, { repo: given })
  const found = await findRepository(given, { env })
  if (found === null) {
    throw new RatchetError('E_USAGE_REPO', `not a git repository: ${given} (ratchet works on a git repository; pass --repo <dir>)`, { repo: given })
  }
  const root = realpathSync(found.topLevel)
  return { repo: root, stateDir: realpathAllowMissing(resolveStateDir({ repo: root, state, env, cwd })) }
}

/**
 * Assemble a context from its parts. The configuration is validated (and frozen) here, so the result
 * always carries a complete configuration.
 *
 * While `ctx.lock` is held, every sealed write (`ctx.integrity`) and every ref update or deletion
 * (`ctx.git`) first confirms the lock's token and throws `E_LOCK_LOST` instead of writing when the lock
 * is no longer this process's. Journal appends are not guarded.
 *
 * @param {object} options
 * @param {string} options.repo absolute real path of the repository
 * @param {string} options.stateDir absolute path of the state directory
 * @param {object} options.config a configuration (`loadConfig`, `initConfig` or `validateConfig` output)
 * @param {Record<string, string | undefined>} [options.env] default: this process's environment
 * @param {{ now(): Date, iso(): string, mono(): number }} [options.clock] default: `createClock(env)`
 * @param {(level: string, message: string) => void} [options.log] default: `createLog(env)`
 * @param {boolean} [options.setModes] make the operator files read-only now when
 *   `limits.operatorFilesReadOnly` is set (default true; the progress page passes false, since it opens the
 *   project every few seconds and must not undo a human's `chmod u+w`)
 * @returns {object} the context; sealed, so `lock` can be assigned but no field can be added
 * @throws {RatchetError} `E_CONFIG` for an invalid configuration, `E_USAGE_FAKE_NOW` for a bad `RATCHET_FAKE_NOW`
 */
export function createContext({ repo, stateDir, config, env = process.env, clock, log, setModes = true }) {
  const validated = validateConfig(config)
  const environment = Object.freeze({ ...env })
  const projectClock = clock ?? createClock(environment)
  const projectLog = log ?? createLog(environment)
  const workRoot = resolveWorkRoot({ repo, configured: validated.worktreeRoot, env: environment })
  const paths = createPaths({ stateDir, workRoot })
  let ctx = null
  // Section 9.1: the holder confirms its token before every ledger write and every ref update. Wiring
  // the check in here means no caller can forget it; a process without the lock is not affected.
  const confirmLock = () => {
    if (ctx !== null && ctx.lock !== null) ctx.lock.confirm()
  }
  const readOnlyKeys = () => (validated.limits.operatorFilesReadOnly ? Object.keys(OPERATOR_FILES) : [])
  // Section 9.6: an operator file edited outside ratchet is set aside and its sealed content put back.
  const restoreKeys = () => (validated.limits.onOperatorEdit === 'restore' ? Object.keys(OPERATOR_FILES) : [])
  // FLOW.md F17.1: with limits.onOutsideEdit "restore", state.json and the task records too.
  const outsideRestore = () => validated.limits.onOutsideEdit === 'restore'
  const restoreKey = (key) => restoreKeys().includes(key) || (outsideRestore() && (key === 'state.json' || /^tasks\/[^/]+\.json$/.test(key)))
  // FLOW.md F17.1: the same file put back RESTORE_LIMIT times within RESTORE_WINDOW_MS is a real halt.
  const restoreAllowed = (key) => {
    if (ctx === null) return true
    const since = projectClock.now().getTime() - RESTORE_WINDOW_MS
    const recent = ctx.journal.read().filter((event) => event.type === 'operator.restored' && event.path === key && Date.parse(event.ts) >= since)
    return recent.length < RESTORE_LIMIT
  }
  const onRestore = (restored) => {
    if (ctx === null) return
    for (const { path, setAside } of restored) {
      ctx.journal.append('operator.restored', { path, setAside: setAside === null ? null : paths.stateRel(setAside) })
    }
    const names = restored.map((entry) => entry.path).join(', ')
    // FLOW.md F17.3: the note names the command for what was edited, field by field.
    const read = (file) => {
      try {
        return readFileSync(file, 'utf8')
      } catch {
        return null
      }
    }
    const contents = (path, setAside) => ({ sealed: read(join(stateDir, path)), edited: setAside === null ? null : read(setAside) })
    try {
      addNote(ctx, { from: 'ratchet', text: restoredNote(restored, { contents }) })
    } catch (error) {
      projectLog('warn', `the note about the restored ${names} could not be written: ${error.message}`)
    }
    projectLog('warn', `${names} changed outside ratchet: the edit was set aside and the sealed version put back (see "ratchet notes")`)
    notify(ctx, { event: 'operator-edit', message: `${names} edited outside ratchet: the edit was set aside, nothing stopped (see "ratchet notes")` })
      .catch((error) => projectLog('warn', `notify.cmd failed for operator-edit: ${error.message}`))
  }
  const integrity = createIntegrity({
    paths,
    patchFiles: () => dshPatchFiles(validated),
    confirm: confirmLock,
    readOnlyKeys,
    // FLOW.md F15.2: state.json's last sealed content too, so `trust` can say which fields it accepted.
    copyKeys: () => [...Object.keys(OPERATOR_FILES), 'state.json'],
    restoreKeys,
    copyTasks: outsideRestore,
    restoreKey,
    restoreAllowed,
    onRestore,
    stamp: () => projectClock.iso(),
  })
  // Existing operator files take the mode at once, not only at their next sealed write.
  for (const key of setModes ? readOnlyKeys() : []) {
    try {
      chmodSync(join(paths.stateDir, key), 0o444)
    } catch (error) {
      if (error.code !== 'ENOENT') projectLog('warn', `${key} could not be made read-only: ${error.message}`)
    }
  }
  const journal = createJournal({
    paths,
    integrity,
    clock: projectClock,
    maxBytes: validated.journal.maxBytes,
    keep: validated.journal.keep,
    log: projectLog,
  })
  ctx = Object.seal({
    repo,
    stateDir: paths.stateDir,
    workRoot: paths.workRoot,
    paths,
    config: validated,
    clock: projectClock,
    env: environment,
    log: projectLog,
    git: createGit({ repo, env: environment, clock: projectClock, confirm: confirmLock }),
    integrity,
    journal,
    lock: null,
  })
  return ctx
}

/**
 * Open an initialised project and return its context.
 *
 * @param {object} [options]
 * @param {string} [options.repo] the `--repo` option: the repository, or a directory inside it (default:
 *   the current directory)
 * @param {string | null} [options.state] the `--state` option
 * @param {Record<string, string | undefined>} [options.env] default: this process's environment
 * @param {string} [options.cwd] what relative `repo` and `state` values are resolved against
 * @param {{ now(): Date, iso(): string, mono(): number }} [options.clock] for tests
 * @param {(level: string, message: string) => void} [options.log] for tests
 * @param {boolean} [options.checkWorkRoot] refuse a work root inside (or containing) the repository or
 *   the state directory (default true; `doctor` passes false and reports `paths.checkWorkRoot` itself)
 * @param {boolean} [options.checkGit] refuse a git older than 2.40 (default true; `doctor` passes false)
 * @param {boolean} [options.setModes] as for `createContext` (default true)
 * @returns {Promise<object>} `ctx`, as docs/CONVENTIONS.md defines it; `ctx.lock` is null
 * @throws {RatchetError} `E_PRECONDITION_GIT_VERSION` (git missing or older than 2.40), `E_USAGE_REPO` (not
 *   a git repository), `E_PRECONDITION_NOT_INITIALISED` (no `config.json` in the state directory: run
 *   `ratchet init`), `E_CONFIG` (invalid configuration), `E_CONFIG_WORKROOT` (misplaced work root); all
 *   are refusals (exit 3)
 */
export async function openProject({ repo, state = null, env = process.env, cwd = process.cwd(), clock, log, checkWorkRoot = true, checkGit = true, setModes = true } = {}) {
  const located = await locateProject({ repo, state, env, cwd, checkGit })
  const file = configFile(located.stateDir)
  if (!isFile(file)) {
    throw new RatchetError(
      'E_PRECONDITION_NOT_INITIALISED',
      `${located.repo} is not a ratchet project: ${file} does not exist. Run "ratchet init" in the repository first.`,
      { repo: located.repo, stateDir: located.stateDir },
    )
  }
  const ctx = createContext({ repo: located.repo, stateDir: located.stateDir, config: loadConfig(file), env, clock, log, setModes })
  if (checkWorkRoot) assertWorkRoot({ repo: ctx.repo, stateDir: ctx.stateDir, workRoot: ctx.workRoot })
  return ctx
}
