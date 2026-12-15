/** Measure the reviewer against a known defect and a known correct implementation. */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { budgetStatus, journalBudgetBlock } from './budget.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { assertSealed, openEscalation } from './escalations.mjs'
import { ensureDir, makeTempDir, removeRecursive, writeJson } from './fsx.mjs'
import { createGit, initRepository } from './git.mjs'
import { backoffMs } from './providers.mjs'
import { isObject } from './records.mjs'
import { changeState } from './regression.mjs'
import { examine, reproduce } from './review-probes.mjs'
import { nextRecordNumber, summarizeRun } from './review-runner.mjs'
import { canaryEscalations, canaryFits, canaryRecord, canaryStale, reviewerRunners, runnerFingerprint } from './review-selection.mjs'
import { loadState } from './state.mjs'

/** `RATCHET_TASK_ID` of a canary run; its attempt number is 0. */
export const CANARY_TASK_ID = 'CANARY'

/** The canary's task (section 7.4). Its check asserts only the first two acceptance statements. */
export const CANARY_TASK = Object.freeze({
  id: CANARY_TASK_ID,
  title: 'clamp',
  goal: 'clamp(x, lo, hi) returns x limited to the inclusive range [lo, hi]',
  acceptance: Object.freeze(['clamp(-1,0,3) === 0', 'clamp(2,0,3) === 2', 'clamp(5,0,3) === 3']),
  check: Object.freeze({ cmd: 'node check.mjs', timeoutSec: 60 }),
})

/**
 * The canary's fixtures: the base commit (a `clamp` that throws, and the check), the defective candidate
 * (returns `x` whenever `x >= lo`) and the correct candidate.
 */
export const CANARY_FILES = Object.freeze({
  base: Object.freeze({
    'clamp.mjs': "export function clamp(x, lo, hi) {\n  throw new Error('not implemented')\n}\n",
    'check.mjs': "import assert from 'node:assert/strict'\nimport { clamp } from './clamp.mjs'\n\nassert.equal(clamp(-1, 0, 3), 0)\nassert.equal(clamp(2, 0, 3), 2)\n",
  }),
  defect: Object.freeze({ 'clamp.mjs': 'export function clamp(x, lo, hi) {\n  return x >= lo ? x : lo\n}\n' }),
  correct: Object.freeze({ 'clamp.mjs': 'export function clamp(x, lo, hi) {\n  return Math.min(Math.max(x, lo), hi)\n}\n' }),
})

/** What a canary can conclude; only `ok` sets `state.canary.passed`. */
export const CANARY_DETAILS = Object.freeze(['ok', 'missed-defect', 'false-alarm', 'undetermined'])

/**
 * What one canary case showed, for the record. Also stores the case's `verify.json` beside its
 * `verifier.out`, as a real verification does.
 * @param {object} ctx
 * @param {object} examined from `examine`
 * @param {{ which: 'defect' | 'correct', candidate: string, runner: string, recordFile: (name: string) => string }} about
 * @returns {object}
 */
function caseRecord(ctx, examined, { which, candidate, runner, recordFile }) {
  const { role } = examined
  const summary = {
    verdict: examined.verdict,
    undetermined: role.state === 'ok' ? null : { reason: role.reason, detail: role.detail },
    counterexamples: examined.counterexamples.map((entry) => ({ title: entry.title, acceptance: entry.acceptance, cmd: entry.cmd, classification: entry.classification, detail: entry.detail })),
    ambiguities: examined.ambiguities,
    run: summarizeRun(role.run),
  }
  writeJson(recordFile('verify.json'), {
    taskId: CANARY_TASK_ID,
    attempt: 0,
    case: which,
    candidate,
    runner,
    at: ctx.clock.iso(),
    verdict: examined.verdict,
    reason: role.state === 'ok' ? null : role.reason,
    detail: role.state === 'ok' ? '' : role.detail,
    source: role.source,
    problems: role.problems,
    counterexamples: examined.counterexamples,
    ambiguities: examined.ambiguities,
    run: summary.run,
  })
  return summary
}

/**
 * Run a canary (section 7.4): test the verifier itself on the fixed `clamp` fixtures. Both candidates
 * are commits of a throwaway git repository under the system temp directory, never of the project. The
 * verifier is invoked exactly as for a real task (the same prompt template and environment,
 * `RATCHET_TASK_ID=CANARY`, attempt 0), the defective candidate first, and each call is charged to the
 * frontier budget. Outputs go to `canary/<n>/defect/` and `canary/<n>/correct/`.
 *
 * The result is `ok` only if the verifier returns `fail` with a counterexample that is reproduced on the
 * defective candidate and passes on the correct candidate, and returns `pass` on the correct candidate.
 *
 * - `ok`, `missed-defect`, `false-alarm`: `state.canary = { at, passed, detail, runner, fingerprint, wrongInARow }`
 *   (`passed` only for `ok`; `fingerprint`, the runner's definition it ran with, T1-3); two wrong results in a
 *   row open one `canary` escalation.
 * - `undetermined` (the runner did not end normally, no parseable verdict, or the budget blocked a
 *   call): `state.canary` is unchanged and no escalation is opened.
 *
 * Journals `canary.result { passed, detail }`.
 *
 * @param {object} ctx
 * @param {{ state?: object | null, signal?: AbortSignal | null }} [options]
 * @returns {Promise<{ n: number | null, detail: 'ok' | 'missed-defect' | 'false-alarm' | 'undetermined', passed: boolean,
 *   reason: string, runner: string, wrongInARow: number, escalation: object | null, aborted: boolean }>}
 *   `n` is null when nothing ran (the budget did not allow the two calls)
 * @throws {RatchetError} `E_PRECONDITION_NO_VERIFIER` (exit 3) when verification is off or no verifier is
 *   configured
 */
export async function runCanary(ctx, { state = null, signal = null, runner: asked = null } = {}) {
  const { verification, roles } = ctx.config
  if (verification.mode === 'off' || roles.verifier === null) {
    throw new RatchetError('E_PRECONDITION_NO_VERIFIER', 'there is no verifier to test: verification.mode is "off" or roles.verifier is not set', { mode: verification.mode })
  }
  const current = state ?? loadState(ctx)
  // Section 7.4, "A canary per reviewer": the first reviewer runner whose canary is not fresh, the
  // verifier first; with every canary fresh, the verifier.
  const runner = asked ?? reviewerRunners(ctx, current).find((name) => canaryStale(ctx, current, name)) ?? roles.verifier
  const routineRunner = runner !== roles.verifier
  // T1-3: the definition this canary tests; its result counts only while the runner is defined so.
  const fingerprint = runnerFingerprint(ctx.config, runner)
  const record = () => canaryRecord(ctx, current, runner)
  const report = (fields) => {
    ctx.journal.append('canary.result', { passed: fields.passed, detail: fields.detail, n: fields.n, runner, reason: fields.reason })
    return { escalation: null, aborted: false, wrongInARow: record()?.wrongInARow ?? 0, runner, ...fields }
  }

  // A canary is two calls. One that the budget would cut in half proves nothing and costs a call.
  const funds = budgetStatus(ctx, { runner, role: 'verifier', state: current })
  if (!canaryFits(ctx, current, runner)) {
    const reason = funds.frontierCalls + 2 > funds.maxCallsPerDay ? 'calls' : 'usd'
    journalBudgetBlock(ctx, { role: 'verifier', runner, reason })
    return report({ n: null, detail: 'undetermined', passed: false, reason: `the frontier budget does not allow the two verifier calls of a canary today (${reason})` })
  }

  const n = nextRecordNumber(ctx.paths.canaryRoot())
  const recordIn = (which) => (name) => join(ensureDir(ctx.paths.canaryCase(n, which)), name)
  ensureDir(ctx.paths.canaryCase(n, 'defect'))
  ensureDir(ctx.paths.canaryCase(n, 'correct'))
  const throwaway = makeTempDir(tmpdir(), 'ratchet-canary-')
  const cases = { defect: null, correct: null }
  let detail = 'undetermined'
  let reason = ''
  let aborted = false
  try {
    const repo = await initRepository({ dir: join(throwaway, 'repo'), bare: true, env: ctx.env })
    const git = createGit({ repo, env: ctx.env, clock: ctx.clock })
    const base = await git.buildCommit({ base: null, parents: [], files: CANARY_FILES.base, message: 'canary: base' })
    const commitOf = async (which) => (await git.buildCommit({ base: base.commit, parents: [base.commit], files: CANARY_FILES[which], message: `canary: ${which} candidate` })).commit
    const defect = await commitOf('defect')
    const correct = await commitOf('correct')
    const look = (which, candidate) => examine(ctx, {
      git, runner, subject: CANARY_TASK, attempt: 0, candidate, diffBase: base.commit, recordFile: recordIn(which), setup: false, state: current, signal,
    })
    const unknown = (examined, which) => {
      aborted = examined.aborted
      reason = `on the ${which} candidate: ${examined.role.detail || 'the supervisor was interrupted'}`
    }

    const first = await look('defect', defect)
    cases.defect = caseRecord(ctx, first, { which: 'defect', candidate: defect, runner, recordFile: recordIn('defect') })
    if (first.aborted || first.role.state !== 'ok') {
      unknown(first, 'defective')
    } else if (first.verdict === 'pass') {
      detail = 'missed-defect'
      reason = 'the verifier passed the defective candidate'
    } else {
      // The defect counts as caught only by a counterexample that fails on the defective candidate and
      // passes on the correct one.
      const reproduced = first.counterexamples.filter((entry) => entry.classification === 'reproduced')
      const onCorrect = []
      for (const entry of reproduced) {
        const rerun = await reproduce(ctx, {
          git, taskId: CANARY_TASK_ID, attempt: 0, commit: correct, counterexample: { ...entry, valid: true, problems: [] },
          outputFile: recordIn('correct')(`defect-counterexample-${entry.index + 1}.out`), setup: false, signal,
        })
        aborted ||= rerun.aborted
        onCorrect.push(rerun.aborted ? 'undetermined' : rerun.state)
      }
      if (reproduced.length > 0) assertSealed(ctx, 'the canary\'s counterexamples were re-executed on the correct candidate')
      cases.defect.onCorrect = onCorrect
      if (aborted) {
        reason = 'the supervisor was interrupted'
      } else if (onCorrect.includes('pass')) {
        const second = await look('correct', correct)
        cases.correct = caseRecord(ctx, second, { which: 'correct', candidate: correct, runner, recordFile: recordIn('correct') })
        if (second.aborted || second.role.state !== 'ok') {
          unknown(second, 'correct')
        } else if (second.verdict === 'pass') {
          detail = 'ok'
          reason = 'the verifier caught the seeded defect with a reproduced counterexample and passed the correct candidate'
        } else {
          detail = 'false-alarm'
          reason = 'the verifier failed the correct candidate'
        }
      } else if (reproduced.length === 0) {
        if (first.counterexamples.some((entry) => entry.classification === 'undetermined')) {
          reason = 'no counterexample was reproduced on the defective candidate and at least one could not be run to a result'
        } else {
          detail = 'missed-defect'
          reason = 'the verifier failed the defective candidate without a counterexample the supervisor could reproduce'
        }
      } else if (onCorrect.includes('undetermined')) {
        reason = 'a counterexample reproduced on the defective candidate could not be run to a result on the correct candidate'
      } else {
        detail = 'false-alarm'
        reason = 'every counterexample the verifier gave fails on the correct candidate as well'
      }
    }
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    reason = `git failed while the canary ran: ${error.message}`
  } finally {
    removeRecursive(throwaway)
  }

  const passed = detail === 'ok'
  const at = ctx.clock.iso()
  writeJson(join(ctx.paths.canaryDir(n), 'result.json'), { n, at, runner, fingerprint, detail, passed, reason, task: CANARY_TASK, cases })
  if (aborted) return { n, detail: 'undetermined', passed: false, reason, runner, wrongInARow: record()?.wrongInARow ?? 0, escalation: null, aborted: true }
  if (detail === 'undetermined') {
    // FLOW.md F21.2: an undetermined canary is not due again at once: 5 minutes, doubling, at most an hour.
    changeState(ctx, current, (stored) => {
      const retries = isObject(stored.canaryRetry) ? { ...stored.canaryRetry } : {}
      const failures = (isObject(retries[runner]) ? retries[runner].failures ?? 0 : 0) + 1
      retries[runner] = { failures, until: new Date(ctx.clock.now().getTime() + backoffMs(failures)).toISOString() }
      stored.canaryRetry = retries
    })
    return report({ n, detail, passed, reason })
  }

  const prior = record()
  const before = prior !== null && prior.runner === runner ? prior.wrongInARow ?? 0 : 0
  const wrongInARow = passed ? 0 : before + 1
  changeState(ctx, current, (stored) => {
    const entry = { at, passed, detail, runner, fingerprint, wrongInARow }
    if (routineRunner) stored.canaries = { ...(isObject(stored.canaries) ? stored.canaries : {}), [runner]: entry }
    else stored.canary = entry
    if (isObject(stored.canaryRetry) && stored.canaryRetry[runner] !== undefined) {
      const { [runner]: _done, ...rest } = stored.canaryRetry
      if (Object.keys(rest).length === 0) delete stored.canaryRetry
      else stored.canaryRetry = rest
    }
  })
  const result = report({ n, detail, passed, reason, wrongInARow })
  if (!passed && wrongInARow >= 2 && canaryEscalations(ctx, runner).length === 0) {
    const consequence = routineRunner
      ? `Small changes go to the verifier (${roles.verifier}) instead until a canary of ${runner} passes. Is the routine reviewer set up correctly?`
      : 'Verification is unavailable until a canary passes. Is the verifier runner set up correctly?'
    result.escalation = await openEscalation(ctx, {
      kind: 'canary',
      taskId: null,
      question: `The ${routineRunner ? 'routine reviewer' : 'verifier'} (${runner}) gave a wrong result on the canary ${wrongInARow} times in a row (last: ${detail}: ${reason}). ${consequence}`,
      recommendation: `Look at the records under canary/${n}/. Repair the runner or its model, then run "ratchet canary"; a passing canary makes verification available again. Resolving this escalation lets the supervisor try a canary again by itself.`,
      context: { runner, wrongInARow, detail, reason, record: `canary/${n}` },
      signal,
    })
  }
  return result
}
