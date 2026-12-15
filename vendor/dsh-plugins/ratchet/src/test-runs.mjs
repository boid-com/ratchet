/**
 * Recording test runs for the catalogue (FLOW.md F11.3): one line per run in `tests/results/<day>.jsonl`, and
 * bounded statistics per test in `tests/stats.json`. Plain, unsealed files: nothing decides on them (the
 * catalogue only ranks and suggests), so their loss or tampering can at worst worsen a suggestion.
 *
 * One writer: only the process that holds the supervisor lock records, and it does so synchronously (read,
 * change, atomic replace), so two flows of one cycle never interleave. A worker's own run is counted apart and
 * never changes a test's stability.
 */
import { appendFile, listDir, readTextIfExists, removeFile, writeAtomic } from './fsx.mjs'

/** The version of `stats.json`. */
export const STATS_SCHEMA = 1
/** Weight of the newest run in a test's typical duration. */
const RECENT_WEIGHT = 0.3
/** How many of the slowest tests a results line names. */
const SLOWEST = 10
/** Characters of a test's recent outcomes kept: p pass, x fail, f fail-then-pass on one commit. */
const RECENT_MAX = 200

/** Who ran a test: the done gate, the batch (and the baselines the cycle measures), a scheduled run, a worker. */
export const RUN_BY = Object.freeze(['gate', 'batch', 'scheduled', 'worker'])

/**
 * @param {object} config
 * @returns {boolean} whether runs are recorded
 */
export function recording(config) {
  return config?.tests?.catalogue === 'on' && config.tests.results.record === 'on'
}

/**
 * The statistics; empty when the file is missing or unreadable (they are learned again).
 * @param {object} ctx
 * @returns {{ schema: number, tests: Record<string, object> }}
 */
export function readStats(ctx) {
  try {
    const parsed = JSON.parse(readTextIfExists(ctx.paths.testsStats()) ?? 'null')
    if (parsed?.schema === STATS_SCHEMA && parsed.tests !== null && typeof parsed.tests === 'object') return parsed
  } catch {
    // Unreadable: start again.
  }
  return { schema: STATS_SCHEMA, tests: {} }
}

/**
 * Fold one outcome into a test's statistics. Pure.
 * @param {object | undefined} stat
 * @param {{ state: string, ms?: number | null }} outcome `pass`, `fail` or `flaky` (failed, then passed on the
 *   same commit); anything else is not a run
 * @param {{ at: string, commit: string | null, by: string }} run
 * @returns {object}
 */
export function foldOutcome(stat, outcome, { at, commit, by }) {
  const next = { runs: 0, passes: 0, fails: 0, flaky: 0, msAvg: null, msMax: null, firstRunAt: at, lastRunAt: null, lastFailAt: null, lastFailCommit: null, lastFlakyAt: null, unseenFullRuns: 0, recent: '', workerRuns: 0, ...stat }
  if (by === 'worker') {
    next.workerRuns += 1
    return next
  }
  if (!['pass', 'fail', 'flaky'].includes(outcome.state)) return next
  next.runs += 1
  next.lastRunAt = at
  next.unseenFullRuns = 0
  if (outcome.state === 'pass') next.passes += 1
  if (outcome.state === 'fail') {
    next.fails += 1
    next.lastFailAt = at
    next.lastFailCommit = commit
  }
  if (outcome.state === 'flaky') {
    next.flaky += 1
    next.lastFlakyAt = at
  }
  next.recent = `${next.recent}${{ pass: 'p', fail: 'x', flaky: 'f' }[outcome.state]}`.slice(-RECENT_MAX)
  if (Number.isFinite(outcome.ms) && outcome.ms >= 0) {
    next.msAvg = next.msAvg === null ? outcome.ms : Math.round(next.msAvg * (1 - RECENT_WEIGHT) + outcome.ms * RECENT_WEIGHT)
    next.msMax = Math.max(next.msMax ?? 0, Math.round(outcome.ms))
  }
  return next
}

/**
 * Record one run (FLOW.md F11.3): its results line, and the statistics of every test in it. Does nothing
 * unless runs are recorded and this process holds the supervisor lock.
 *
 * @param {object} ctx
 * @param {object} run
 * @param {string} run.by one of `RUN_BY`
 * @param {string | null} [run.task]
 * @param {number | null} [run.attempt]
 * @param {string | null} [run.commit]
 * @param {string | null} [run.suite] the suite's id, for a suite run
 * @param {boolean} [run.full] a run of the whole suite: its targets not in it count as unseen once
 * @param {number | null} [run.ms] the run's length
 * @param {number | null} [run.jobs]
 * @param {{ id: string, state: string, ms?: number | null }[]} run.outcomes
 * @returns {boolean} whether it was recorded
 */
export function recordRun(ctx, { by, task = null, attempt = null, commit = null, suite = null, full = false, ms = null, jobs = null, outcomes }) {
  if (!recording(ctx.config) || ctx.lock === null || ctx.lock === undefined || outcomes.length === 0) return false
  const at = ctx.clock.iso()
  const stats = readStats(ctx)
  for (const outcome of outcomes) stats.tests[outcome.id] = foldOutcome(stats.tests[outcome.id], outcome, { at, commit, by })
  if (full && suite !== null && by !== 'worker') {
    const present = new Set(outcomes.map((outcome) => outcome.id))
    const prefix = `suite:${suite}:`
    for (const [id, stat] of Object.entries(stats.tests)) {
      if (id.startsWith(prefix) && !present.has(id)) stat.unseenFullRuns = (stat.unseenFullRuns ?? 0) + 1
    }
  }
  // Compact: one entry per test, thousands of them.
  writeAtomic(ctx.paths.testsStats(), `${JSON.stringify(stats)}\n`)
  const counts = { pass: 0, fail: 0, flaky: 0, other: 0 }
  for (const outcome of outcomes) counts[Object.hasOwn(counts, outcome.state) && outcome.state !== 'other' ? outcome.state : 'other'] += 1
  const slowest = outcomes.filter((outcome) => Number.isFinite(outcome.ms)).sort((a, b) => b.ms - a.ms || (a.id < b.id ? -1 : 1)).slice(0, SLOWEST).map((outcome) => [outcome.id, Math.round(outcome.ms)])
  const line = {
    at, by, task, attempt, commit, suite,
    targets: outcomes.length,
    ms: Number.isFinite(ms) ? Math.round(ms) : null,
    jobs,
    counts,
    failed: outcomes.filter((outcome) => outcome.state === 'fail').map((outcome) => outcome.id),
    flaky: outcomes.filter((outcome) => outcome.state === 'flaky').map((outcome) => outcome.id),
    slowest,
  }
  appendFile(ctx.paths.testsResults(at.slice(0, 10)), `${JSON.stringify(line)}\n`)
  return true
}

/**
 * What a task's check did in the done gate, for the statistics (FLOW.md F11.4): with FL-8's rerun
 * (`result.rerun`), a check that failed and then passed is one flaky run, never a pass, even when the try
 * was accepted on the rerun; otherwise its first run decides. Pure.
 * @param {{ state: string, rerun?: { first: { state: string }, second: { state: string } } | null }} result
 * @returns {string}
 */
export function checkOutcome(result) {
  const rerun = result.rerun ?? null
  if (rerun === null) return result.state
  return rerun.first.state === 'fail' && rerun.second.state === 'pass' ? 'flaky' : rerun.first.state
}

/**
 * The outcomes of one suite run measured from TAP (`regression.measureRun`), per target, and with a second run
 * of the same commit: a target that failed in the first run and passed in the second is `flaky`.
 * @param {string} suite
 * @param {{ passed: Record<string, number> | null, failed: Record<string, number> | null, present: string[] | null, state: string }} first
 * @param {object | null} [second]
 * @returns {{ id: string, state: string }[]} one `*` outcome with the run's state when the output named no test
 */
export function suiteOutcomes(suite, first, second = null) {
  if (!Array.isArray(first.present) || first.present.length === 0) {
    const flaky = first.state === 'fail' && second?.state === 'pass'
    return [{ id: `suite:${suite}:*`, state: flaky ? 'flaky' : first.state }]
  }
  return [...first.present].sort().map((target) => {
    const failedFirst = (first.failed?.[target] ?? 0) > 0
    const passedFirst = (first.passed?.[target] ?? 0) > 0
    const state = failedFirst ? (second !== null && (second.passed?.[target] ?? 0) > 0 && !((second.failed?.[target] ?? 0) > 0) ? 'flaky' : 'fail') : passedFirst ? 'pass' : 'skipped'
    return { id: `suite:${suite}:${target}`, state }
  })
}

/**
 * Remove the results of days older than `tests.results.keepDays` (the cycle's housekeeping).
 * @param {object} ctx
 * @returns {number} files removed
 */
export function pruneResults(ctx) {
  const before = new Date(ctx.clock.now().getTime() - ctx.config.tests.results.keepDays * 86_400_000).toISOString().slice(0, 10)
  let removed = 0
  for (const name of listDir(ctx.paths.testsResultsDir())) {
    const day = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)
    if (day !== null && day[1] < before) {
      removeFile(`${ctx.paths.testsResultsDir()}/${name}`)
      removed += 1
    }
  }
  return removed
}
