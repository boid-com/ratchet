/** Setup, ordinary checks and isolated held-out checks. These primitives are reused by admission and verification. */
import { chmodSync, copyFileSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, posix } from 'node:path'
import { boundedTimeout } from './config.mjs'
import { isRatchetError } from './errors.mjs'
import { fileType, isTempName, removeFile, removeRecursive, sha256, walkFiles } from './fsx.mjs'
import { repoPathProblem } from './ledger.mjs'
import { runStep } from './regression.mjs'

/** What a held-out file's name is replaced with in text that goes back to a worker (SPEC-ISSUES D-4). */
export const HIDDEN_FILE = '[hidden check file]'

/** The shortest held-out base name that is hidden on its own (a full held-out path is always hidden). */
const MIN_HIDDEN_BASE = 4

/** The detail of a verifier-origin check whose held-out files could not be written; the reason stays in the receipt. */
const HELDOUT_UNWRITABLE = 'its held-out files could not be written into the checkout'

/**
 * Write held-out files into one of the supervisor's own checkouts (sections 7.3 and 7.4). A file is
 * never written through a symbolic link: a path whose parent is not a real directory of the checkout is
 * refused, and an existing file or link at the target is replaced by the held-out file.
 *
 * @param {object} options
 * @param {string} options.sourceDir directory inside `.ratchet/heldout/` that holds the files
 * @param {string} options.dir the checkout
 * @param {readonly string[] | null} [options.files] paths relative to `sourceDir` (default: every file below it)
 * @returns {{ ok: boolean, written: string[], problem: string | null }} `problem` names the first file
 *   that could not be written and why; nothing after it is written. A file system error in the checkout
 *   (the candidate's setup can leave a directory read-only) is such a problem, never a thrown error
 */
export function writeHeldoutFiles({ sourceDir, dir, files = null }) {
  const list = files ?? walkFiles(sourceDir).filter((rel) => !isTempName(posix.basename(rel)))
  const written = []
  for (const rel of list) {
    const bad = (why) => ({ ok: false, written, problem: `${rel}: ${why}` })
    const pathProblem = repoPathProblem(rel)
    if (pathProblem !== null) return bad(pathProblem)
    const segments = rel.split('/')
    const source = join(sourceDir, ...segments)
    if (fileType(source) !== 'file') return bad('the held-out file does not exist')
    try {
      let parent = dir
      let blocked = null
      for (const [index, segment] of segments.slice(0, -1).entries()) {
        parent = join(parent, segment)
        const kind = fileType(parent)
        if (kind === null) mkdirSync(parent)
        else if (kind !== 'dir') blocked = segments.slice(0, index + 1).join('/')
        if (blocked !== null) break
      }
      if (blocked !== null) return bad(`${blocked} in the checkout is not a directory`)
      const target = join(parent, segments.at(-1))
      const kind = fileType(target)
      if (kind === 'dir') return bad('a directory is in its place in the checkout')
      if (kind !== null) removeFile(target)
      copyFileSync(source, target)
      chmodSync(target, statSync(source).mode & 0o111 ? 0o755 : 0o644)
    } catch (error) {
      if (isRatchetError(error) || typeof error?.code !== 'string') throw error
      return bad(`it cannot be written into the checkout (${error.code})`)
    }
    written.push(rel)
  }
  return { ok: true, written, problem: null }
}

/**
 * Hide the names of held-out files in a text that goes back to a worker (sections 7.4 and 8.1; SPEC-ISSUES
 * D-4): every held-out path, and every base name of at least four characters, is replaced by
 * `[hidden check file]` where it stands as a name of its own (not inside a longer file name). One pass,
 * longest names first, so a replacement is never rewritten.
 *
 * @param {string} text
 * @param {readonly string[]} paths held-out file paths relative to the checkout they are written into
 * @returns {string}
 */
export function hideHeldoutNames(text, paths) {
  const names = new Set()
  for (const path of paths) {
    if (path === '') continue
    names.add(path)
    const base = path.split('/').at(-1)
    if (base.length >= MIN_HIDDEN_BASE) names.add(base)
  }
  if (names.size === 0 || typeof text !== 'string' || text === '') return text
  const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const alternatives = [...names].sort((a, b) => b.length - a.length).map(escape).join('|')
  // Not preceded by a file-name character, not followed by one (a "." counts only when a name continues).
  const pattern = new RegExp(`(?<![A-Za-z0-9_.-])(?:${alternatives})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_])`, 'g')
  return text.replace(pattern, HIDDEN_FILE)
}

/**
 * The held-out file paths of every verifier-origin check of a task, relative to the checkout they are
 * written into.
 * @param {object} ctx
 * @param {object} task
 * @returns {string[]}
 */
export function heldoutPaths(ctx, task) {
  const paths = new Set()
  for (const extra of task.extraChecks) {
    if (extra.origin !== 'verifier') continue
    for (const rel of walkFiles(ctx.paths.heldoutCheckDir(task.id, extra.id))) paths.add(rel)
  }
  return [...paths].sort()
}

/**
 * A step result for a step that could not be run at all.
 * @param {string} cmd
 * @param {string} detail
 * @returns {object} shaped like a command result, state `undetermined`
 */
export function unrunnable(cmd, detail) {
  return {
    configured: true, cmd, state: 'undetermined', reason: 'spawn', detail, exitCode: null, signal: null, timedOut: false, aborted: false,
    ms: 0, outputFile: null, outputBytes: 0, truncated: false, outputSha256: sha256(''), tail: '',
  }
}

/**
 * The states of setup, check and extra checks on a reference commit, as attribution needs them
 * (section 7.2 step 8, "determinate on CB in step 3 of this attempt").
 * @param {{ setup: object, check: object | null, extraChecks: { id: string, result: object | null }[] }} steps
 * @returns {{ setup: string, check: string | null, extraChecks: Record<string, string> }}
 */
export function referenceOf(steps) {
  return {
    setup: steps.setup.state,
    check: steps.check?.state ?? null,
    extraChecks: Object.fromEntries(steps.extraChecks.filter((extra) => extra.result !== null).map((extra) => [extra.id, extra.result.state])),
  }
}

/**
 * Run `project.setup` in a checkout.
 * @param {object} ctx
 * @param {{ cwd: string, outputFile?: string | null, signal?: AbortSignal | null }} options
 * @returns {Promise<object>} from `regression.runStep`: `state` is `skipped` when no setup is configured
 */
export async function runSetup(ctx, { cwd, outputFile = null, signal = null }) {
  const { cmd, timeoutSec } = ctx.config.project.setup
  return runStep(ctx, { cmd, timeoutSec, cwd, outputFile, signal })
}

/**
 * Run one verifier-origin extra check (sections 7.2 step 6 and 7.4). With a held-out checkout its files
 * are written there, after that checkout's own `project.setup`, which runs once when the first such check
 * needs it; without one they are written into `cwd`.
 *
 * @param {object} ctx
 * @param {{ task: object, extra: object, cwd: string, place: { commit: string, dir: string, made: boolean, setup: object | null } | null, outputFile: (name: string) => string | null, signal: AbortSignal | null, run: (dir: string) => Promise<object> }} options
 *   `run(dir)` runs the check's command in `dir` once its held-out files are there
 * @returns {Promise<object>} a step result. One that could not run is `undetermined` and carries
 *   `heldoutSetup` (the state of a setup that did not pass) or `problem` (why a held-out file could not be
 *   written); neither is ever shown to a worker
 */
async function runVerifierCheck(ctx, { task, extra, cwd, place, outputFile, signal, run }) {
  let dir = cwd
  if (place !== null) {
    if (!place.made) {
      await ctx.git.materialize({ commit: place.commit, dir: place.dir })
      place.made = true
      ctx.gateInputs?.attach(place.dir)
      place.setup = await runSetup(ctx, { cwd: place.dir, outputFile: outputFile('heldout-setup'), signal })
    }
    const { setup } = place
    if (setup.state !== 'skipped' && setup.state !== 'pass') {
      const detail = `project.setup did not pass in the separate checkout the hidden checks run in: ${setup.detail}`
      return { ...unrunnable(extra.cmd, detail), heldoutSetup: setup.state, aborted: setup.aborted === true }
    }
    dir = place.dir
  }
  return runHeldout(ctx, { task, extra, dir, run })
}

/**
 * Write a reviewer-added check's held-out files into `dir` and run it there.
 * @param {object} ctx
 * @param {{ task: object, extra: object, dir: string, run: (dir: string) => Promise<object> }} options
 * @returns {Promise<object>} the step result
 */
function runHeldout(ctx, { task, extra, dir, run }) {
  const heldout = writeHeldoutFiles({ sourceDir: ctx.paths.heldoutCheckDir(task.id, extra.id), dir })
  if (!heldout.ok) return { ...unrunnable(extra.cmd, HELDOUT_UNWRITABLE), problem: heldout.problem }
  ctx.gateInputs?.protectHeldout(dir, heldout.written)
  return run(dir)
}

/**
 * Run a task's check and then its extra checks, in array order (after setup).
 *
 * The check and every extra check that is not of origin `verifier` run in `cwd`. A verifier-origin check
 * runs in `heldoutCheckout` when it is given: a second scratch repository of the same commit, made on the
 * first such check, prepared with `project.setup`, removed before this returns. Its held-out files are
 * written there and nowhere else, so `cwd` never holds a held-out file or anything a held-out command
 * left behind, and whatever later runs in `cwd` (other extra checks, `project.regression`) sees the
 * commit alone. Without `heldoutCheckout` the held-out files are written into `cwd` itself.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.task
 * @param {string} options.cwd the checkout
 * @param {(name: string) => string | null} options.outputFile maps `check`, `extra-<id>` or
 *   `heldout-setup` to the file its output is stored in
 * @param {boolean} [options.stopAtFirst] stop at the first result that is not `pass` (the done gate);
 *   false runs every check (re-admission needs to know which were determinate)
 * @param {boolean} [options.deferVerifierUntilCheckPass] baseline-only: leave verifier probes
 *   unobserved when the primary check determinately fails; never enabled by candidate grading
 * @param {{ commit: string, dir: string } | null} [options.heldoutCheckout] where verifier-origin checks
 *   run: the commit `cwd` was made from and a fresh scratch directory path (`ctx.paths.scratch(...)`)
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ check: object, extraChecks: { id: string, origin: string, acceptance: number | null, cmd: string, result: object | null }[], heldoutSetup: object | null }>}
 *   `result` is null for an extra check that did not run; `heldoutSetup` is the setup result of the
 *   held-out checkout, null when none was made
 * @throws {RatchetError} `E_GIT...` when the held-out checkout cannot be made
 */
export async function runChecks(ctx, { task, cwd, outputFile, stopAtFirst = true, deferVerifierUntilCheckPass = false, heldoutCheckout = null, signal = null, flaky = null }) {
  // FLOW.md F8.2: with `flaky`, a check that fails runs once more, in a fresh copy of the candidate set up
  // anew (`flaky.rerunIn`): nothing the first run left behind is there for the second. The result is the
  // first run's unless the check may be judged on its rerun (an open, confirmed record) and the rerun passed.
  // Either way `rerun` says both. Each run also gets its own empty TMPDIR (and XDG_RUNTIME_DIR when set),
  // beside its copy: it narrows what code that counts its runs can do; an absolute path such as /tmp or
  // ~/.cache still outlives a run.
  const fresh = (name, dirOf) => {
    if (flaky === null) return { env: {}, dirs: [] }
    const dir = join(dirname(dirOf), `${basename(dirOf)}.tmp-${name}`)
    const runtime = `${dir}-runtime`
    for (const each of [dir, runtime]) {
      rmSync(each, { recursive: true, force: true })
      mkdirSync(each, { recursive: true })
    }
    return { env: { TMPDIR: dir, ...(ctx.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: runtime } : {}) }, dirs: [dir, runtime] }
  }
  const step = async (cmd, timeoutSec, name, dirOf = cwd) => {
    const { env, dirs } = fresh(name, dirOf)
    try {
      return await runStep(ctx, { cmd, timeoutSec, cwd: dirOf, outputFile: outputFile(name), env, signal })
    } finally {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    }
  }
  // `rerunAt(dir)` runs the check again in the fresh copy `dir`.
  const withRerun = async (checkId, cmd, name, first, rerunAt) => {
    // An extra check named `main` would share the key of the task's own check (FLOW.md F8.1): no rerun for it.
    if (flaky === null || first.state !== 'fail' || (checkId === 'main' && name !== 'check')) return first
    const second = await flaky.rerunIn(rerunAt)
    const rerun = { first: { state: first.state, exitCode: first.exitCode, evidence: `${name}.out` }, second: { state: second.state, exitCode: second.exitCode, evidence: `${name}-rerun.out` } }
    // A rerun the supervisor cut short decides nothing: the gate is aborted, as for a first run cut short.
    if (second.aborted === true) return { ...second, rerun }
    const tails = { firstTail: first.tail, secondTail: second.tail }
    if (second.state === 'pass' && flaky.judgeOnRerun(checkId, cmd)) return { ...second, rerun, acceptedAfterRerun: true, ...tails }
    return { ...first, rerun, ...tails }
  }
  const runCheck = async (checkId, cmd, timeoutSec, name) =>
    withRerun(checkId, cmd, name, await step(cmd, timeoutSec, name), (dir) => step(cmd, timeoutSec, `${name}-rerun`, dir))
  // A timeout an agent chose runs no longer than the configured maximum for that agent (config.boundedTimeout),
  // also for a record stored before the planner's timeouts were bounded.
  const check = task.check.cmd.trim() === ''
    ? unrunnable(task.check.cmd, 'the task has no check command')
    : await runCheck('main', task.check.cmd, boundedTimeout(ctx.config, task.origin, task.check.timeoutSec), 'check')
  let stopped = stopAtFirst && check.state !== 'pass'
  const extraChecks = []
  const place = heldoutCheckout === null ? null : { commit: heldoutCheckout.commit, dir: heldoutCheckout.dir, made: false, setup: null }
  try {
    for (const extra of task.extraChecks) {
      const entry = { id: extra.id, origin: extra.origin, acceptance: extra.acceptance, cmd: extra.cmd, result: null }
      extraChecks.push(entry)
      if (stopped) continue
      // Re-admission may prove the feature is absent before a verifier probe can even load it.
      // Leave such probes unobserved on that baseline; the candidate gate still runs every probe.
      if (deferVerifierUntilCheckPass && check.state === 'fail' && extra.origin === 'verifier') continue
      const timeoutSec = boundedTimeout(ctx.config, extra.origin, extra.timeoutSec)
      const name = `extra-${extra.id}`
      // NX-9: a reviewer's hidden check is rerun as any check is (FLOW.md F8.2), its held-out files written into
      // the rerun's fresh copy, which no worker sees.
      if (extra.origin === 'verifier') {
        const first = await runVerifierCheck(ctx, { task, extra, cwd, place, outputFile, signal, run: (dir) => step(extra.cmd, timeoutSec, name, dir) })
        entry.result = await withRerun(extra.id, extra.cmd, name, first, (dir) => runHeldout(ctx, { task, extra, dir, run: (at) => step(extra.cmd, timeoutSec, `${name}-rerun`, at) }))
      } else {
        entry.result = await runCheck(extra.id, extra.cmd, timeoutSec, name)
      }
      if (stopAtFirst && entry.result.state !== 'pass') stopped = true
    }
  } finally {
    if (place?.made) removeRecursive(place.dir)
  }
  return { check, extraChecks, heldoutSetup: place?.setup ?? null }
}
