/**
 * Teeth at acceptance (QUALITY.md section Q13): would a task's own check have noticed a bug in the lines
 * the task accepted?
 *
 * Fail-first proves that a check fails before the work. This asks the other half: mutants are planted on
 * the lines an accepted change added, at the accepted commit, and run against that task's own checks. A
 * check that lets them all through accepted the change and would have accepted almost any other.
 *
 * The measurement decides nothing about the task it is made on. It is taken in idle time, recorded once
 * per task in `state.teeth`, and its survivors become test tasks through the steward.
 */
import { changedLines } from './mutate.mjs'
import { profileOf } from './profiles.mjs'
import { measureProtection } from './protection.mjs'
import { changeState } from './regression.mjs'

/** How many tasks `state.teeth` remembers (the newest measurements are kept). */
export const TEETH_KEEP = 300

/** How many source files of one accepted change are measured. */
const MAX_TEETH_FILES = 2

/**
 * The next task to measure: the newest accepted `builder` task without a record in `state.teeth`.
 * @param {readonly object[]} tasks every task of the ledger
 * @param {object} state the state document
 * @returns {object | null}
 */
export function nextTeethTask(tasks, state) {
  const measured = state.teeth ?? {}
  return tasks
    .filter((task) => task.accepted !== null && typeof task.accepted === 'object' && profileOf(task) === 'builder' && !Object.hasOwn(measured, task.id))
    .sort((a, b) => String(b.accepted.at).localeCompare(String(a.accepted.at)))[0] ?? null
}

/**
 * Measure the teeth of one accepted task.
 *
 * @param {object} ctx
 * @param {{ task: object, isSource: (path: string) => boolean, signal?: AbortSignal | null }} options
 *   `isSource`: whether a path is a source file worth measuring (not protected, not generated)
 * @returns {Promise<{ record: { at: string, commit: string, state: 'measured' | 'unknown' | 'undetermined', reason: string, score: number | null, caught: number, survived: number, sample: number, files: string[] },
 *   survivors: { path: string, survivor: object }[], aborted: boolean }>} `unknown`: the change touched no
 *   source file, or its lines offer no mutant; `undetermined`: a control did not hold
 */
export async function measureTeeth(ctx, { task, isSource, signal = null }) {
  const { mutation } = ctx.config.stewardship
  const { base, commit } = task.accepted
  const record = (state, reason, extra = {}) => ({ at: ctx.clock.iso(), commit, state, reason, score: null, caught: 0, survived: 0, sample: 0, files: [], ...extra })
  const files = (await ctx.git.diffTree(base, commit)).filter((change) => change.status !== 'D' && isSource(change.path)).map((change) => change.path).slice(0, MAX_TEETH_FILES)
  if (files.length === 0) return { record: record('unknown', 'no-source-file'), survivors: [], aborted: false }

  const { patch } = await ctx.git.diffPatch(base, commit)
  const checks = [
    { cmd: task.check.cmd, timeoutSec: task.check.timeoutSec },
    ...task.extraChecks.filter((extra) => extra.origin !== 'verifier').map((extra) => ({ cmd: extra.cmd, timeoutSec: extra.timeoutSec })),
  ]
  const totals = { caught: 0, survived: 0, sample: 0 }
  const survivors = []
  let undecided = null
  for (const path of files) {
    const lines = changedLines(patch, path)
    if (lines.size === 0) continue
    const measured = await measureProtection(ctx, {
      commit, path, checks, lines, sample: Math.max(1, Math.ceil(mutation.sample / files.length)), maxSeconds: mutation.maxSeconds / files.length, signal,
    })
    if (measured.aborted) return { record: record('undetermined', 'aborted', { files }), survivors: [], aborted: true }
    if (measured.state === 'undetermined') undecided = measured.reason
    totals.caught += measured.caught
    totals.survived += measured.survived
    totals.sample += measured.sample
    for (const survivor of measured.survivors) survivors.push({ path, survivor })
  }
  const decided = totals.caught + totals.survived
  if (decided === 0) return { record: record(undecided === null ? 'unknown' : 'undetermined', undecided ?? 'no-mutant', { files }), survivors: [], aborted: false }
  return {
    record: record('measured', '', { ...totals, score: Math.round((totals.caught / decided) * 1000) / 1000, files }),
    survivors,
    aborted: false,
  }
}

/**
 * Remember the teeth of a task in `state.teeth` and journal them (`task.teeth`).
 * @param {object} ctx
 * @param {object | null} state the caller's in-memory state document, updated along with the file
 * @param {string} taskId
 * @param {object} record from `measureTeeth`
 * @returns {void}
 */
export function recordTeeth(ctx, state, taskId, record) {
  changeState(ctx, state, (current) => {
    const all = { ...(current.teeth ?? {}), [taskId]: record }
    const ids = Object.keys(all)
    current.teeth = ids.length <= TEETH_KEEP
      ? all
      : Object.fromEntries(ids.sort((a, b) => String(all[b].at).localeCompare(String(all[a].at))).slice(0, TEETH_KEEP).map((id) => [id, all[id]]))
  })
  ctx.journal.append('task.teeth', { taskId, state: record.state, reason: record.reason, score: record.score, caught: record.caught, survived: record.survived, sample: record.sample })
}

/**
 * The `teeth` metric (QUALITY.md Q13): over the tasks whose teeth were measured.
 * @param {object} state the state document
 * @returns {{ tasks: number, median: number | null, withoutTeeth: number } | null} null when no task was
 *   measured to a score
 */
export function teethSummary(state) {
  const scores = Object.values(state.teeth ?? {}).filter((record) => record?.state === 'measured' && Number.isFinite(record.score)).map((record) => record.score).sort((a, b) => a - b)
  if (scores.length === 0) return null
  const middle = Math.floor(scores.length / 2)
  return {
    tasks: scores.length,
    median: scores.length % 2 === 1 ? scores[middle] : Math.round(((scores[middle - 1] + scores[middle]) / 2) * 1000) / 1000,
    withoutTeeth: scores.filter((score) => score === 0).length,
  }
}
