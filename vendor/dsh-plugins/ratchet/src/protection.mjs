/**
 * The protection score (QUALITY.md section Q5): how well the tests protect one source file, measured by
 * planting small deliberate bugs (mutants, `mutate.mjs`) in it and counting how many the file's
 * protecting checks catch.
 *
 * A measurement runs in one scratch checkout of one commit, after `project.setup`:
 *
 * 1. **Controls.** Every protecting check must pass on the unchanged file, and again with the null mutant
 *    (a line break appended). A check that fails either way would "catch" every mutant for a reason that
 *    has nothing to do with the mutant, so the measurement is `undetermined` and yields no number.
 * 2. **Mutants.** For each sampled mutant the file is rewritten, the checks run in order until one fails,
 *    and the file is put back. A determinate failure is *caught*, and so is a check that does not finish
 *    within the planted limit (`mutate.plantedTimeoutSec`) when the unchanged code, run again at once, passes
 *    within half of it (`mutate.loadControlSeconds`): the bug, not a loaded machine, made the code run on
 *    (NX-15); otherwise the stop is *undetermined*. Every check
 *    passing is *survived*; a check that decides nothing (a missing command) with none failing is
 *    *undetermined* and counts neither way.
 * 3. **Score.** `caught / (caught + survived)`, or null when that sum is 0.
 *
 * Results are remembered in `state.protection`, by path, bound to the blob id of the file they were
 * measured on: a record of another version of the file answers nothing.
 *
 * `changeLicence` is the same measurement on the lines a refactoring touched, in the done gate.
 * This module and `gate.mjs` import each other (the gate's setup step here, the licence step there);
 * both use the other's functions only when called.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withActivity } from './activity.mjs'
import { hasCommand } from './config.mjs'
import { runSetup } from './gate.mjs'
import { matchAny } from './globs.mjs'
import { applyMutant, describeMutant, listMutants, loadControlSeconds, nullMutant, plantedTimeoutSec, removedLines, sampleMutants } from './mutate.mjs'
import { changeState, runStep } from './regression.mjs'

/** How many files `state.protection` remembers (the newest measurements are kept). */
export const PROTECTION_KEEP = 300

/** How many surviving mutants a record keeps, each with the line it sits on. */
export const SURVIVORS_KEEP = 12

/** How many task checks protect one file at most (the newest accepted tasks first). */
const MAX_TASK_CHECKS = 5

/** The check timeout of a `stewardship.tests.map` entry that names none. */
const DEFAULT_MAP_TIMEOUT_SEC = 300

/**
 * The checks of accepted tasks, by the paths those tasks changed: a task's check was written to prove
 * the behaviour of exactly the files its accepted change touched, which makes the ledger a map from
 * source files to the tests that watch them.
 *
 * @param {object} ctx
 * @param {{ tasks: readonly object[] }} options every task of the ledger
 * @returns {Promise<Map<string, { cmd: string, timeoutSec: number, from: string }[]>>} per path, newest
 *   accepted task first; checks a reviewer added are not included (their files are held out)
 */
export async function taskCheckMap(ctx, { tasks }) {
  const map = new Map()
  const accepted = tasks
    .filter((task) => task.accepted !== null && typeof task.accepted === 'object' && hasCommand(task.check?.cmd))
    .sort((a, b) => String(b.accepted.at).localeCompare(String(a.accepted.at)))
  for (const task of accepted) {
    const checks = [
      { cmd: task.check.cmd, timeoutSec: task.check.timeoutSec, from: `task:${task.id}` },
      ...task.extraChecks.filter((extra) => extra.origin !== 'verifier').map((extra) => ({ cmd: extra.cmd, timeoutSec: extra.timeoutSec, from: `task:${task.id}` })),
    ]
    const changes = await ctx.git.diffTree(task.accepted.base, task.accepted.commit)
    for (const change of changes) {
      if (change.status === 'D') continue
      const list = map.get(change.path) ?? []
      for (const check of checks) {
        if (!list.some((known) => known.cmd === check.cmd)) list.push(check)
      }
      map.set(change.path, list)
    }
  }
  return map
}

/**
 * The protecting checks of a file (QUALITY.md Q5), in this order of preference:
 *
 * 1. the commands of the `stewardship.tests.map` entries whose `sources` match the path;
 * 2. the checks of the accepted tasks that changed the file (`taskCheckMap`), at most five;
 * 3. the regression command, when the suite is known to take no longer than
 *    `stewardship.mutation.maxSuiteSeconds`.
 *
 * @param {object} config `ctx.config`
 * @param {{ path: string, taskChecks?: Map<string, object[]> | null, suiteMs?: number | null }} options
 *   `suiteMs`: how long the full suite took at its newest run (`metrics.suiteTime`), null when unknown
 * @returns {{ cmd: string, timeoutSec: number, from: string }[]} empty when nothing is known to protect it
 */
export function protectingChecks(config, { path, taskChecks = null, suiteMs = null }) {
  const mapped = (config.stewardship.tests.map ?? [])
    .filter((entry) => matchAny(entry.sources ?? [], path))
    .map((entry) => ({ cmd: entry.cmd, timeoutSec: entry.timeoutSec ?? DEFAULT_MAP_TIMEOUT_SEC, from: 'map' }))
  if (mapped.length > 0) return mapped
  const fromTasks = (taskChecks?.get(path) ?? []).slice(0, MAX_TASK_CHECKS)
  if (fromTasks.length > 0) return fromTasks
  const { cmd, timeoutSec } = config.project.regression
  const limitMs = config.stewardship.mutation.maxSuiteSeconds * 1000
  if (hasCommand(cmd) && Number.isFinite(suiteMs) && suiteMs <= limitMs) return [{ cmd, timeoutSec, from: 'suite' }]
  return []
}

/**
 * Run the checks on a checkout in order until one decides against it.
 * @param {object} ctx
 * @param {{ checks: readonly object[], cwd: string, signal: AbortSignal | null, cleanMs?: Map<string, number> | null }} options
 *   `cleanMs`: given for a run with a bug planted, the time each command took on the unchanged code. A
 *   command is then stopped after `plantedTimeoutSec`, and the series ends there (`stopped`)
 * @returns {Promise<{ verdict: 'pass' | 'fail' | 'stopped' | 'undetermined', by: string | null, limitSec?: number, aborted: boolean, ms: Map<string, number> }>}
 *   `fail` as soon as one check fails; `stopped` (with `limitSec`) when a check with a bug planted was stopped at
 *   its limit, which `judgeStop` decides once the file is put back; `pass` when every check passes; otherwise
 *   `undetermined`. `by` is the command that decided; `ms`: how long each command that ran took
 */
async function runChecksOn(ctx, { checks, cwd, signal, cleanMs = null }) {
  let undecided = null
  const ms = new Map()
  for (const check of checks) {
    const timeoutSec = cleanMs === null ? check.timeoutSec : plantedTimeoutSec(cleanMs.get(check.cmd) ?? 0, check.timeoutSec)
    const result = await runStep(ctx, { cmd: check.cmd, timeoutSec, cwd, signal })
    if (result.aborted === true) return { verdict: 'undetermined', by: check.cmd, aborted: true, ms }
    ms.set(check.cmd, result.ms ?? 0)
    if (result.state === 'fail') return { verdict: 'fail', by: check.cmd, aborted: false, ms }
    // QUALITY.md Q5: with a bug planted, tests that do not finish did not pass, unless the machine made them slow.
    if (cleanMs !== null && result.timedOut === true) return { verdict: 'stopped', by: check.cmd, limitSec: timeoutSec, aborted: false, ms }
    if (result.state !== 'pass') undecided = check.cmd
  }
  return undecided === null ? { verdict: 'pass', by: null, aborted: false, ms } : { verdict: 'undetermined', by: undecided, aborted: false, ms }
}

/**
 * A check stopped at the planted limit, on the file put back (NX-15): caught when the unchanged code now passes
 * within `loadControlSeconds` of that limit, else undetermined.
 * @param {object} ctx
 * @param {{ outcome: { by: string, limitSec: number, ms: Map<string, number> }, cwd: string, signal: AbortSignal | null }} options
 * @returns {Promise<{ verdict: 'fail' | 'undetermined', by: string, aborted: boolean, ms: Map<string, number> }>}
 */
async function judgeStop(ctx, { outcome, cwd, signal }) {
  const again = await runStep(ctx, { cmd: outcome.by, timeoutSec: loadControlSeconds(outcome.limitSec), cwd, signal })
  return { verdict: again.state === 'pass' ? 'fail' : 'undetermined', by: outcome.by, aborted: again.aborted === true, ms: outcome.ms }
}

/**
 * @param {string} state `unknown` or `undetermined`
 * @param {string} reason
 * @param {object} base the fields every record carries
 * @returns {object} a record without a score
 */
function noScore(state, reason, base) {
  return { ...base, state, reason, sample: 0, caught: 0, survived: 0, undetermined: 0, score: null, survivors: [], caughtMutants: [] }
}

/**
 * Measure the protection score of one file at one commit.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.commit the commit to measure
 * @param {string} options.path the source file, repository-relative
 * @param {readonly { cmd: string, timeoutSec: number, from?: string }[]} options.checks its protecting checks
 * @param {Iterable<number> | null} [options.lines] only mutate these 1-based lines (default: the whole file)
 * @param {number} [options.sample] how many mutants at most (default `stewardship.mutation.sample`)
 * @param {number | string} [options.seed] default `stewardship.mutation.seed`
 * @param {number} [options.maxSeconds] stop starting mutants after this long (default
 *   `stewardship.mutation.maxSeconds`)
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ path: string, commit: string, blob: string | null, at: string, checks: string[], state: 'measured' | 'unknown' | 'undetermined',
 *   reason: string, sample: number, caught: number, survived: number, undetermined: number, score: number | null,
 *   survivors: { id: string, line: number, operator: string, before: string, after: string, text: string, description: string }[],
 *   caughtMutants: { path: string, id: string, line: number, column: number, operator: string, before: string, after: string }[], ms: number, aborted: boolean }>}
 *   `caughtMutants`: the planted bugs the checks caught, for a caller that must show later that they are
 *   still caught. `unknown`: there is nothing to measure with (`no-check`, `no-file`, `no-mutant`). `undetermined`: the
 *   controls did not hold (`setup-failed`, `control-failed`, `null-mutant-caught`) or the supervisor was
 *   interrupted (`aborted`). Neither carries a score
 */
export async function measureProtection(ctx, { commit, path, checks, lines = null, sample = null, seed = null, maxSeconds = null, signal = null }) {
  const { mutation } = ctx.config.stewardship
  const started = ctx.clock.mono()
  const base = { path, commit, blob: null, at: ctx.clock.iso(), checks: checks.map((check) => check.cmd) }
  const done = (record, aborted = false) => ({ ...record, ms: Math.round(ctx.clock.mono() - started), aborted })
  if (checks.length === 0) return done(noScore('unknown', 'no-check', base))
  const budgetMs = (maxSeconds ?? mutation.maxSeconds) * 1000
  const scratch = ctx.paths.scratch({ purpose: 'protection' })
  return withActivity(ctx, { kind: 'check', detail: `measuring how well the tests protect ${path}` }, () => ctx.git.withScratch({ commit, dir: scratch }, async (cwd) => {
    const file = join(cwd, path)
    let original
    try {
      original = readFileSync(file, 'utf8')
    } catch {
      return done(noScore('unknown', 'no-file', base))
    }
    base.blob = (await ctx.git.ok(['rev-parse', `${commit}:${path}`])).trim()
    const all = listMutants(original, { path, lines })
    const picked = sampleMutants(all, { count: sample ?? mutation.sample, seed: seed ?? mutation.seed })
    if (picked.length === 0) return done(noScore('unknown', 'no-mutant', base))

    const setup = await runSetup(ctx, { cwd, signal })
    if (setup.aborted === true) return done(noScore('undetermined', 'aborted', base), true)
    if (setup.state !== 'skipped' && setup.state !== 'pass') return done(noScore('undetermined', 'setup-failed', base))

    // Controls: the checks must pass on the file as it is, and with a change no program can observe.
    const clean = await runChecksOn(ctx, { checks, cwd, signal })
    if (clean.aborted) return done(noScore('undetermined', 'aborted', base), true)
    if (clean.verdict !== 'pass') return done({ ...noScore('undetermined', 'control-failed', base), detail: `on the unchanged file, \`${clean.by}\` did not pass` })
    writeFileSync(file, applyMutant(original, nullMutant(path)))
    const control = await runChecksOn(ctx, { checks, cwd, signal })
    writeFileSync(file, original)
    if (control.aborted) return done(noScore('undetermined', 'aborted', base), true)
    if (control.verdict !== 'pass') return done({ ...noScore('undetermined', 'null-mutant-caught', base), detail: `\`${control.by}\` does not pass after a line break is appended to the file, so it would report every planted bug as caught` })
    // The controls also say how long each check takes: the measure for a planted bug that never ends.
    const cleanMs = new Map(checks.map(({ cmd }) => [cmd, Math.max(clean.ms.get(cmd) ?? 0, control.ms.get(cmd) ?? 0)]))

    const sourceLines = original.split('\n')
    const counts = { caught: 0, survived: 0, undetermined: 0 }
    const survivors = []
    const caughtMutants = []
    let ran = 0
    for (const mutant of picked) {
      if (ctx.clock.mono() - started > budgetMs) break
      writeFileSync(file, applyMutant(original, mutant))
      let outcome
      try {
        outcome = await runChecksOn(ctx, { checks, cwd, signal, cleanMs })
      } finally {
        writeFileSync(file, original)
      }
      if (outcome.verdict === 'stopped') outcome = await judgeStop(ctx, { outcome, cwd, signal })
      if (outcome.aborted) return done(noScore('undetermined', 'aborted', base), true)
      ran += 1
      if (outcome.verdict === 'fail') {
        counts.caught += 1
        caughtMutants.push({ path, id: mutant.id, line: mutant.line, column: mutant.column, operator: mutant.operator, before: mutant.before, after: mutant.after })
      } else if (outcome.verdict === 'undetermined') counts.undetermined += 1
      else {
        counts.survived += 1
        if (survivors.length < SURVIVORS_KEEP) {
          const text = (sourceLines[mutant.line - 1] ?? '').trim()
          survivors.push({ id: mutant.id, line: mutant.line, column: mutant.column, operator: mutant.operator, before: mutant.before, after: mutant.after, text, description: describeMutant(mutant, text) })
        }
      }
    }
    const decided = counts.caught + counts.survived
    return done({
      ...base,
      state: decided === 0 ? 'undetermined' : 'measured',
      reason: decided === 0 ? 'no-mutant-decided' : '',
      sample: ran,
      ...counts,
      score: decided === 0 ? null : Math.round((counts.caught / decided) * 1000) / 1000,
      survivors,
      caughtMutants,
    })
  }))
}

/** How many changed source files the licence at the change measures (those with the most changed lines). */
const MAX_CHANGE_FILES = 3

/**
 * The licence at the change (QUALITY.md Q5): a refactoring may only move, rewrite or delete code whose
 * tests would notice a mistake in it. The licence the steward checks before it makes a task is a sample
 * of a whole file; this is the proof for the lines the candidate really touched.
 *
 * Bugs are planted in exactly the lines the candidate removed from each source file, in the code as it
 * was before the change, and the file's protecting checks run against each. The share caught must reach
 * `stewardship.refactor.minProtection`. A changed file that no check is known to cover fails: what
 * cannot be shown to be protected is not refactored. A measurement that fails is remembered as the
 * file's protection record, so the steward asks for tests of exactly those lines.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.base the commit the candidate was made from
 * @param {string} options.candidate the candidate commit
 * @param {readonly object[]} options.tasks every task of the ledger, for the checks of accepted tasks
 * @param {(path: string) => boolean} options.isSource whether a path is a source file a worker may change
 * @param {number | null} [options.suiteMs] how long the full suite took at its newest run
 * @param {object | null} [options.state] the caller's in-memory state document
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ state: 'pass' | 'fail' | 'undetermined' | 'skipped', minProtection: number, paths: string[],
 *   sample: number, caught: number, survived: number, score: number | null, unprotected: string[],
 *   feedback: string | null, aborted: boolean }>} `skipped`: the licence is switched off
 *   (`minProtection` 0) or the candidate removed no line of a source file; `pass` with a null score: the
 *   removed lines offer nothing to plant; `unprotected`: one line per planted bug no test noticed, or per
 *   file no test covers; `feedback`: the text for the worker when the step fails
 */
export async function changeLicence(ctx, { base, candidate, tasks, isSource, suiteMs = null, state = null, signal = null }) {
  const { refactor, mutation } = ctx.config.stewardship
  const minProtection = refactor.minProtection
  const result = (verdict, extra = {}) => ({ state: verdict, minProtection, paths: [], sample: 0, caught: 0, survived: 0, score: null, unprotected: [], feedback: null, aborted: false, ...extra })
  if (!(minProtection > 0)) return result('skipped')

  const { patch } = await ctx.git.diffPatch(base, candidate)
  const touched = (await ctx.git.diffTree(base, candidate))
    .filter((change) => change.status !== 'A' && isSource(change.path))
    .map((change) => ({ path: change.path, lines: removedLines(patch, change.path) }))
    .filter((file) => file.lines.size > 0)
    .sort((a, b) => b.lines.size - a.lines.size)
    .slice(0, MAX_CHANGE_FILES)
  if (touched.length === 0) return result('skipped')
  const paths = touched.map((file) => file.path)

  const taskChecks = await taskCheckMap(ctx, { tasks })
  const totals = { sample: 0, caught: 0, survived: 0 }
  const unprotected = []
  const records = []
  let uncovered = false
  for (const { path, lines } of touched) {
    const checks = protectingChecks(ctx.config, { path, taskChecks, suiteMs })
    if (checks.length === 0) {
      unprotected.push(`${path}: no test is known to cover this file`)
      uncovered = true
      continue
    }
    const record = await measureProtection(ctx, {
      commit: base, path, checks, lines, sample: Math.max(1, Math.ceil(mutation.sample / touched.length)), maxSeconds: mutation.maxSeconds / touched.length, signal,
    })
    if (record.aborted) return result('undetermined', { paths, aborted: true })
    if (record.state === 'undetermined') return result('undetermined', { paths })
    if (record.state !== 'measured') continue
    records.push(record)
    totals.sample += record.sample
    totals.caught += record.caught
    totals.survived += record.survived
    for (const survivor of record.survivors) unprotected.push(survivor.description)
  }
  const decided = totals.caught + totals.survived
  const score = decided === 0 ? null : Math.round((totals.caught / decided) * 1000) / 1000
  if (!uncovered && (score === null || score >= minProtection)) return result('pass', { paths, ...totals, score })

  for (const record of records) recordProtection(ctx, state, record)
  const counted = decided === 0 ? '' : ` (${totals.caught} of ${decided} planted mistakes were noticed; at least ${Math.round(minProtection * 100)}% must be)`
  return result('fail', {
    paths, ...totals, score, unprotected,
    feedback: [
      `gate-fail: this refactoring moved or changed code that the tests do not protect${counted}. With each of these mistakes planted in the code as it was before your change, every test still passed:`,
      ...unprotected.map((line) => `- ${line}`),
      'A refactoring may only touch code whose tests would notice a mistake in it. Move or change only code that the tests cover, and leave the rest exactly where it is. Do not write tests in this task.',
    ].join('\n'),
  })
}

/**
 * Remember a measurement in `state.protection` and journal it (`protection.measured`). Only a
 * measurement that was not interrupted is remembered.
 * @param {object} ctx
 * @param {object | null} state the caller's in-memory state document, updated along with the file
 * @param {object} record from `measureProtection`
 * @returns {void}
 */
export function recordProtection(ctx, state, record) {
  if (record.aborted) return
  // The caught mutants are a working result for the caller (the kill set of a test rewrite), not part of
  // the remembered score.
  const { aborted, caughtMutants, ...kept } = record
  changeState(ctx, state, (current) => {
    const all = { ...(current.protection ?? {}), [record.path]: kept }
    const paths = Object.keys(all)
    if (paths.length > PROTECTION_KEEP) {
      const newest = paths.sort((a, b) => String(all[b].at).localeCompare(String(all[a].at))).slice(0, PROTECTION_KEEP)
      current.protection = Object.fromEntries(newest.map((path) => [path, all[path]]))
    } else {
      current.protection = all
    }
  })
  ctx.journal.append('protection.measured', {
    path: record.path, commit: record.commit, state: record.state, reason: record.reason, score: record.score,
    sample: record.sample, caught: record.caught, survived: record.survived, undetermined: record.undetermined, ms: record.ms,
  })
}

/**
 * The remembered measurement of a file, when it was taken on this very version of the file.
 * @param {object} state the state document
 * @param {{ path: string, blob: string }} file the path and the blob id of the file now
 * @returns {object | null} the record, or null when none exists or the file changed since
 */
export function protectionOf(state, { path, blob }) {
  const record = state?.protection?.[path] ?? null
  return record !== null && typeof record === 'object' && record.blob === blob ? record : null
}

/**
 * Whether a file may be refactored (QUALITY.md Q5): its protection score, measured on this version of
 * the file, is at or above `stewardship.refactor.minProtection`.
 * @param {object} config `ctx.config`
 * @param {object | null} record from `protectionOf`
 * @returns {{ ok: boolean, reason: 'licensed' | 'not-measured' | 'unknown' | 'undetermined' | 'below-threshold', score: number | null }}
 */
export function refactorLicence(config, record) {
  if (record === null) return { ok: false, reason: 'not-measured', score: null }
  if (record.state !== 'measured' || record.score === null) return { ok: false, reason: record.state === 'unknown' ? 'unknown' : 'undetermined', score: null }
  const ok = record.score >= config.stewardship.refactor.minProtection
  return { ok, reason: ok ? 'licensed' : 'below-threshold', score: record.score }
}
