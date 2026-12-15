/**
 * The verifier and the canary (DESIGN.md section 7.4).
 *
 * After the done gate (and the metric gate) pass, a verifier tries to break the candidate from a fresh
 * context. It runs in its own scratch repository of the candidate, is given the task first and the diff
 * last as a file path, and writes `verdict.json`. The supervisor never takes its word:
 *
 * - every counterexample is re-executed by the supervisor in a fresh scratch repository of the candidate,
 *   after `project.setup`, with the counterexample's files written first (new paths only), and classified
 *   `reproduced` (fails and prints a `RATCHET-VIOLATION:` line), `invalid` (fails without that line: a
 *   broken probe), `not-reproduced` (passes) or `undetermined`;
 * - only a reproduced counterexample has consequences: it becomes an extra check of origin `verifier`,
 *   with its files kept under `heldout/<taskId>/<checkId>/`, and the worker gets back the violated
 *   acceptance statement and the violation lines of the supervisor's own run (file names hidden), never
 *   the verifier's title, command, files, ambiguities or the rest of the output;
 * - a verifier that did not end normally, wrote no parseable verdict, or could not be started is
 *   `undetermined`, which is never treated as a pass.
 *
 * `verifyCandidate` is one verification of one candidate. `verifyGated` is the late verification of a
 * `gated` task: the same attempt, whose record is rewritten in place. `runCanary` tests a reviewer runner
 * itself on fixed fixtures in a throwaway repository under the system temp directory.
 *
 * Which runner reviews (section 7.4, "Which reviewer" and "Sampled review"): a small change of a task
 * without a `verify-fail` or an objection is *routine*; it goes to `verification.routine.runner` when that
 * is set and available, and with `verification.sample` below 1 only a deterministic share of routine
 * changes is reviewed at all. Every reviewer runner has its own canary, which counts only for the definition
 * of the runner it passed with (T1-3, `runnerFingerprint`).
 *
 * `runFreshRole` is how every fresh-context role (verifier, planner, auditor) is run: a scratch
 * repository of one commit, a new I/O directory, the frontier budget, the run monitors, the integrity
 * check after the runner exits, and the structured output.
 */
import { violationLines } from './brief.mjs'
import { journalBudgetBlock } from './budget.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { openEscalation, taskEscalation } from './escalations.mjs'
import { readTextIfExists, writeAtomic, writeJson } from './fsx.mjs'
import { hideHeldoutNames } from './gate.mjs'
import { capGatedTask, roleCapReached } from './holds.mjs'
import { integrateCandidate, integrationInFlight } from './integrate.mjs'
import {
  INFRA_CAUSES, addFlags, decideOutcome, loadTask, reportGaps, transitionTask, updateTask, wipRef,
  withAttempt,
} from './ledger.mjs'
import { isImage } from './look.mjs'
import { MAX_CONFIRMATIONS, holds, needsConfirmation, observationFeedback, observationOutcome } from './observations.mjs'
import { isTestRewrite, rewritesTests } from './profiles.mjs'
import { noteFallback } from './providers.mjs'
import { isObject } from './records.mjs'
import { changeState } from './regression.mjs'
import {
  adoptCounterexamples, deferCounterexamples, deferObservations, deferralRoom, defersLateFindings,
  heldOut,
} from './review-followups.mjs'
import { askAmbiguities, confirmObservation, countClasses, examine, verificationOutcome } from './review-probes.mjs'
import { runFreshRole, summarizeRun } from './review-runner.mjs'
import { chooseReviewer, verificationAvailability } from './review-selection.mjs'

export { CANARY_DETAILS, CANARY_FILES, CANARY_TASK, CANARY_TASK_ID, runCanary } from './review-canary.mjs'
export {
  REPORT_SPLIT_FEEDBACK, SPLIT_FEEDBACK, deferredKeys, defersLateFindings, reportNamesHiddenCheck,
  splitDisputedCheck, splitReportedChecks, violationsOfCheck,
} from './review-followups.mjs'
export { MAX_COUNTEREXAMPLES, classifyCounterexample, verificationOutcome } from './review-probes.mjs'
export { nextRecordNumber, runFreshRole } from './review-runner.mjs'
export {
  canaryDue, canaryFresh, canaryRecord, isRoutine, reviewerRunners, runnerFingerprint, sameModel,
  sampledForReview, verificationAvailability,
} from './review-selection.mjs'

const MAX_SHOWN_DIFF_CHARS = 8000

/**
 * What returns to the worker after a reproduced counterexample (section 7.4): the text of the violated
 * acceptance statement and the `RATCHET-VIOLATION:` lines of the supervisor's own re-execution, with every
 * name of the counterexample's files hidden (`gate.hideHeldoutNames`, the rule the done gate's feedback for
 * a verifier-origin check uses). Never the title, the command, the files or their contents, `ambiguities`,
 * or the rest of the output: a stack trace or code frame in it can quote a probe's source, which is the
 * content of its files.
 *
 * @param {{ acceptance: readonly string[] }} task
 * @param {readonly { checkId: string | null, acceptance: number, violations: string[], tail?: string, files: Record<string, string> }[]} reproduced
 *   `tail` is not used
 * @returns {string | null} null when nothing was reproduced
 */
export function workerFeedback(task, reproduced) {
  if (reproduced.length === 0) return null
  const lines = ['verify-fail: an independent check of the change found a violation of an acceptance statement. The change passes the task\'s own check, but that is not enough.']
  for (const entry of reproduced) {
    const paths = Object.keys(entry.files ?? {})
    const statement = task.acceptance[entry.acceptance]
    lines.push('')
    if (entry.checkId !== null && entry.checkId !== undefined) lines.push(`Extra check ${entry.checkId} (hidden) was added to the task; it must pass as well.`)
    if (typeof statement === 'string') lines.push(`Violated acceptance statement: ${statement}`)
    lines.push(...entry.violations.map((line) => hideHeldoutNames(line, paths)))
    lines.push('Its command, its files and the rest of its output are not shown.')
  }
  return lines.join('\n')
}

/** How much of a rewrite's diff the reviewer is given. */
const MAX_REWRITE_DIFF_BYTES = 400_000

/** What returns to a worker whose rewrite the reviewer found weaker. Fixed text: no reviewer prose reaches a worker (principle 6). */
export const REWRITE_WEAKENED_FEEDBACK = 'verify-fail: an independent review of the rewritten tests found that they assert less than the tests they replace. Every case the old tests covered must still be covered, with the same strictness; remove duplication, not assertions.'

/**
 * The reviewer's prompt for a rewrite of tests (QUALITY.md Q11).
 * @param {{ task: object, diffFile: string }} input
 * @returns {string}
 */
export function testRewriteReviewPrompt({ task, diffFile }) {
  return `${[
    '# Test rewrite review',
    'You are an independent reviewer in an unattended run supervised by ratchet. A worker rewrote existing tests to remove duplication or to make them faster. A rewrite must leave what the tests prove untouched: every behaviour the old tests checked must still be checked, as strictly as before. This directory holds the project with the rewrite applied. You have none of the worker\'s reasoning; judge the change in front of you.',
    '## The task',
    [
      `${task.title}`,
      `Goal: ${task.goal}`,
      `The tests it may rewrite: ${task.rewrites.join(', ')}`,
      `Check: \`${task.check.cmd}\` (it passes here)`,
    ].join('\n'),
    '## What to look for',
    [
      '- a test case, an input or an expected value that the old tests had and the new ones do not;',
      '- an assertion removed, loosened (an exact comparison turned into a range, a type check or a truthiness check) or made unreachable;',
      '- a test skipped, disabled, made conditional, or no longer run by the command that ran it;',
      '- a shared helper that swallows a failure, retries until it passes, or compares less than the code it replaced;',
      '- a timeout raised or a wait added that would hide a failure.',
      'Moving code into a shared helper, renaming, reordering and deleting a test that repeats another one exactly are what a rewrite is for: they are a pass.',
    ].join('\n'),
    '## Your verdict',
    [
      'Write testfix-review.json in the directory named by the environment variable RATCHET_OUT_DIR:',
      '',
      '{ "verdict": "pass" | "weakened", "findings": ["..."] }',
      '',
      '- "weakened": name in findings each thing the old tests proved that the new ones do not (file, test and what changed).',
    ].join('\n'),
    '## The change',
    `The diff of the rewrite is in this file:\n\n${diffFile}`,
  ].join('\n\n')}\n`
}

/**
 * What a verification found, as the attempt record keeps it in the sealed ledger (`verification` of an
 * attempt record): `{ candidate, decision, undeterminedInARow, at }`. A late verification reads it from
 * there (whether the candidate was already verified, and how many undetermined runs came before), never
 * from `verify.json`, which lies in evidence where code run in a gate or a reproduction can write
 * (section 9.6 does not cover evidence).
 *
 * @param {{ clock: { iso(): string } }} ctx
 * @param {{ candidate: string, decision: string, undeterminedInARow: number }} result of `verifyCandidate`
 * @returns {{ candidate: string, decision: string, undeterminedInARow: number, at: string }}
 */
export function verificationRecord(ctx, result) {
  return { candidate: result.candidate, decision: result.decision, undeterminedInARow: result.undeterminedInARow, at: ctx.clock.iso() }
}

/**
 * How many verifier runs on this candidate ended undetermined in a row, as the sealed record of the
 * previous verification says (0 when there is none, or it is about another candidate).
 * @param {object | null} previous `verificationRecord` of the previous verification of the attempt
 * @param {string} candidate
 * @returns {number}
 */
function undeterminedRuns(previous, candidate) {
  return isObject(previous) && previous.candidate === candidate && Number.isInteger(previous.undeterminedInARow) && previous.undeterminedInARow > 0
    ? previous.undeterminedInARow
    : 0
}

/**
 * Verify one candidate (section 7.4). Call it after the done gate (and the metric gate) passed, and for
 * every later verification of a `gated` task, with the same attempt number.
 *
 * What it does: checks availability; runs the verifier in its own scratch repository of the candidate;
 * re-executes each counterexample; applies the decision table; for a `verify-fail` stores the reproduced
 * counterexamples as held-out extra checks of the task; writes `verify.json`, `verifier.out` and
 * `counterexample-<n>.out` into the attempt's evidence (replacing those of an earlier verification);
 * journals `verify.result`. It does not change the task's status or attempt records: the result says
 * what the caller must do.
 *
 * | Field | Meaning |
 * |---|---|
 * | `decision` | `verified`, `verify-fail`, `objection`, `undetermined`, or `off` (`verification.mode: "off"`: nothing ran) |
 * | `proceed` | integrate the candidate now |
 * | `outcome` | the attempt outcome when it does not proceed: `verify-fail`, `verify-held`, or `aborted` |
 * | `block` | an objection under `onUnreproduced: "block"`: the task becomes `blocked` with a `verify-disputed` escalation |
 * | `flags` | task flags to add: `objection`, `unverified` |
 * | `feedback` | for `verify-fail`: the text for the attempt's `feedback` (what may return to the worker) |
 * | `extraChecks` | the extra checks this verification added to the task |
 * | `ran` | a verifier was started (false: unavailable, blocked by the budget, mode off) |
 * | `reason`, `detail` | why an undetermined result is undetermined |
 * | `undeterminedInARow`, `capped` | consecutive undetermined verifier runs on this candidate, and whether that reaches `limits.roleRetries` (section 9.3: block the task, `holds.capGatedTask`) |
 * | `candidateMissing` | the candidate commit does not exist (a late verification returns the task to `ready`) |
 * | `aborted` | the supervisor was interrupted; nothing was recorded |
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.task the task record
 * @param {number} options.attempt the attempt the candidate belongs to (`RATCHET_ATTEMPT`)
 * @param {string} options.candidate `C'`, the commit the done gate passed
 * @param {string | null} [options.contractBase] `CB`; the diff shown to the verifier is `CB..C'`
 *   (default: the candidate's parent)
 * @param {object | null} [options.previous] the attempt record's `verification` (`verificationRecord` of
 *   the previous verification of this attempt), from the sealed ledger; it carries the count of
 *   undetermined runs in a row. None for a first verification
 * @param {object | null} [options.state] the caller's state document
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<object>} see the table; also `candidate`, `verdict`, `counterexamples`, `ambiguities`,
 *   `reproduced`, `invalid`, `notReproduced`, `undetermined` (counts), `runner`, `run`
 */
export async function verifyCandidate(ctx, { task, attempt, candidate, contractBase = null, previous = null, state = null, signal = null, gaps = {}, look = null, worker = null }) {
  const { verification, limits } = ctx.config
  // FLOW.md F21.4: the runner that made the change; a fallback reviewer may not be it, or run its model.
  const madeBy = worker ?? (task.attempts ?? []).find((entry) => entry.n === attempt)?.runner ?? null
  const base = {
    decision: 'undetermined', proceed: false, outcome: 'verify-held', block: false, flags: [], feedback: null, extraChecks: [], ran: false,
    reason: null, detail: '', undeterminedInARow: 0, capped: false, candidateMissing: false, aborted: false, candidate, verdict: null, counterexamples: [],
    ambiguities: [], reproduced: 0, invalid: 0, notReproduced: 0, undetermined: 0, runner: ctx.config.roles.verifier, run: null,
    observations: [], looked: false, questions: [],
  }
  if (verification.mode === 'off') {
    // QUALITY.md Q11: a test rewrite is never accepted unreviewed. Admission refuses one without a
    // reviewer; a rewrite admitted before verification was switched off waits for a person.
    if (rewritesTests(ctx.config, task)) return { ...base, reason: 'off', capped: true, detail: 'a test rewrite is never accepted unreviewed, and verification.mode is "off"' }
    return { ...base, decision: 'off', proceed: true, outcome: null, flags: ['unverified'], reason: 'off', detail: 'verification.mode is "off"' }
  }
  const evidence = (name) => ctx.paths.evidence(task.id, attempt, name)
  let routine = false
  const journal = (result) => {
    // Section 7.4, "Review time": the runner that was asked and how long it ran.
    ctx.journal.append('verify.result', {
      taskId: task.id, attempt, decision: result.decision, reproduced: result.reproduced, invalid: result.invalid, notReproduced: result.notReproduced,
      undetermined: result.undetermined, ran: result.ran, reason: result.reason, runner: result.ran ? result.runner : null, ms: result.ran ? result.run?.ms ?? 0 : 0,
      ...(routine ? { routine: true } : {}),
      ...(result.followUps === undefined ? {} : { followUps: result.followUps, dropped: result.dropped }),
      ...(result.heldBack === undefined ? {} : { heldBack: result.heldBack }),
      ...(verification.observations === 'off' || !result.ran ? {} : { observations: result.observations.length, held: result.observations.filter(holds).length }),
    })
    return result
  }
  /** A verification that did not run: undetermined, and what that means under the configured mode. */
  const notRun = (reason, detail, extra = {}) => {
    const consequence = verificationOutcome({ verdict: null, mode: verification.mode, onUnreproduced: verification.onUnreproduced })
    return journal({ ...base, ...consequence, reason, detail, ...extra })
  }

  if ((await ctx.git.resolveCommit(candidate)) === null) {
    return notRun('candidate-missing', `the candidate ${candidate} does not exist`, { proceed: false, outcome: 'verify-held', flags: [], candidateMissing: true })
  }
  // Consecutive undetermined verifier runs on this candidate, as the sealed record of the previous
  // verification says. A verification that does not run (unavailable) neither adds to the row nor ends it.
  base.undeterminedInARow = undeterminedRuns(previous, candidate)
  // QUALITY.md Q11: a rewrite of tests always goes to the verifier; it is never routine and never unsampled.
  const rewrite = isTestRewrite(task)
  let choice
  try {
    choice = rewrite ? { runner: ctx.config.roles.verifier, routine: false, sampled: true, lines: 0 } : await chooseReviewer(ctx, { task, attempt, candidate, contractBase })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return notRun('git', `git failed while the size of the change was measured: ${error.message}`)
  }
  routine = choice.routine
  if (!choice.sampled) {
    // Section 7.4, "Sampled review": a routine change that is not drawn proceeds unreviewed, flagged.
    return journal({
      ...base, decision: 'unsampled', proceed: true, outcome: null, flags: ['unverified'], reason: 'unsampled', runner: null,
      detail: `a routine change (${choice.lines} lines) that was not drawn for review (verification.sample ${verification.sample})`,
    })
  }
  let availability = verificationAvailability(ctx, { state, runner: choice.runner, worker: madeBy })
  // The routine reviewer without budget or a fresh canary: the change goes to the verifier instead.
  if (!availability.available && choice.runner !== ctx.config.roles.verifier) availability = verificationAvailability(ctx, { state, worker: madeBy })
  base.runner = availability.runner
  // FLOW.md F21.4: a fallback that reviews in the configured reviewer's place is journaled once per switch.
  if (availability.available && typeof availability.fallbackFor === 'string') await noteFallback(ctx, { role: 'verifier', from: availability.fallbackFor, to: availability.runner, state, signal })
  if (!availability.available) {
    if (availability.reason === 'budget') journalBudgetBlock(ctx, { role: 'verifier', runner: availability.runner, reason: availability.budgetReason })
    return notRun(`unavailable-${availability.reason}`, availability.detail)
  }

  if (rewrite) {
    let review
    try {
      review = await reviewRewrite(ctx, { task, attempt, candidate, diffBase: contractBase ?? `${candidate}^`, runner: availability.runner, recordFile: evidence, state, signal })
    } catch (error) {
      if (!isRatchetError(error, 'E_GIT')) throw error
      return notRun('git', `git failed while the rewrite was reviewed: ${error.message}`)
    }
    return journal(review)
  }

  let examined
  try {
    examined = await examine(ctx, {
      git: ctx.git,
      runner: availability.runner,
      subject: task,
      attempt,
      candidate,
      diffBase: contractBase ?? `${candidate}^`,
      recordFile: evidence,
      setup: true,
      state,
      signal,
      // FLOW.md F5.3: the worker's own words about what it did not do, only where the project asks for them.
      gaps: ctx.config.reportGaps.reviewer === true ? gaps : null,
      observations: verification.observations,
      look,
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return notRun('git', `git failed while the candidate was verified: ${error.message}`)
  }
  const { role } = examined
  if (examined.aborted) {
    return { ...base, outcome: 'aborted', ran: role.started, reason: 'aborted', detail: 'the supervisor was interrupted during verification', aborted: true, run: summarizeRun(role.run) }
  }
  if (role.blocked !== null) return notRun(role.blocked === 'unavailable' ? 'unavailable-provider' : 'unavailable-budget', role.detail)

  const counted = examined.counterexamples.filter((entry) => entry.classification !== 'ignored')
  const decided = verificationOutcome({
    verdict: examined.verdict,
    classifications: counted.map((entry) => entry.classification),
    mode: verification.mode,
    onUnreproduced: verification.onUnreproduced,
  })
  const reproduced = counted.filter((entry) => entry.classification === 'reproduced')
  // QUALITY.md Q10: from the configured round on, a reproduced finding no longer holds the candidate
  // back. It passed its own check and every check reviewers added before; what was found now becomes
  // work of its own.
  // QUALITY.md Q10, the owner's decision: a finding that cannot become follow-up work holds the candidate
  // back as under "block"; nothing is deferred unless everything is (`deferralRoom`).
  let deferral = null
  let heldBack = null
  let consequence = decided
  const DEFERRED = { decision: 'deferred', proceed: true, outcome: null, block: false, flags: ['deferred'] }
  if (decided.decision === 'verify-fail' && defersLateFindings(ctx.config, task)) {
    const room = deferralRoom(ctx, task, { counterexamples: reproduced, observations: [] })
    if (room.ok) consequence = DEFERRED
    else heldBack = room.why
  }
  // FLOW.md F6.3: observations, after the table of section 7.4 and Q10's deferral. Under block-on-high a high
  // reading or look holds only when a second reviewer agrees; one is asked only when it could matter.
  const observed = examined.observations
  if (verification.observations === 'block-on-high' && consequence.proceed) {
    let asked = 0
    for (const entry of observed) {
      if (!needsConfirmation(entry) || asked >= MAX_CONFIRMATIONS) continue
      asked += 1
      const second = await confirmObservation(ctx, { runner: availability.runner, subject: task, attempt, candidate, entry, recordFile: evidence, state, signal })
      if (second.aborted) {
        return { ...base, outcome: 'aborted', ran: true, reason: 'aborted', detail: 'the supervisor was interrupted while an observation was checked', aborted: true, run: summarizeRun(role.run) }
      }
      entry.confirmed = second.confirmed
    }
  }
  const held = observed.filter(holds)
  const applied = observationOutcome({
    mode: verification.observations, consequence, held: held.length, round: task.verifyRounds + 1, deferFromRound: verification.deferFromRound,
  })
  consequence = applied.consequence
  let effect = applied.effect
  const failing = decided.decision === 'verify-fail' ? reproduced : []
  /**
   * Hold the candidate back as under "block": reproduced counterexamples fail it (held observations then
   * play no part, as when the counterexamples are not deferred); without any, the held observations do.
   */
  const holdBack = (why) => {
    heldBack = why
    consequence = failing.length > 0 ? decided : { decision: 'observation', proceed: false, outcome: 'verify-fail', block: false, flags: [] }
    effect = failing.length > 0 ? 'none' : 'failed'
  }
  if (effect === 'deferred') {
    const room = deferralRoom(ctx, task, { counterexamples: failing, observations: held })
    if (!room.ok) holdBack(room.why)
  }
  if (heldBack === null && consequence.decision === 'deferred') {
    const made = deferCounterexamples(ctx, task, failing)
    const later = effect === 'deferred' ? deferObservations(ctx, task, held, reproduced) : { followUps: [], notMade: 0 }
    deferral = { followUps: [...new Set([...made.followUps, ...later.followUps])], dropped: 0 }
    if (made.notMade + later.notMade > 0) holdBack('not-made')
  }
  if (effect === 'failed') for (const entry of held) entry.consequence = 'failed'
  // FLOW.md F6.4: a look the reviewer could not be shown; no failure follows from it.
  // A look that made no image was not seen either: the task asked for one.
  const notLooked = look !== null && (!look.images.some((image) => isImage(image.name)) || !examined.looked)
  if (notLooked) consequence = { ...consequence, flags: [...new Set([...consequence.flags, 'not-looked-at'])] }
  const extraChecks = consequence.decision === 'verify-fail' ? adoptCounterexamples(ctx, task.id, reproduced) : []
  let reason = null
  let detail = ''
  if (consequence.decision === 'undetermined') {
    reason = examined.verdict === 'fail' ? 'counterexample-undetermined' : role.reason
    detail = examined.verdict === 'fail'
      ? 'the verdict is "fail", no counterexample was reproduced and at least one could not be run to a result'
      : role.detail
  }

  const undeterminedInARow = consequence.decision === 'undetermined' ? base.undeterminedInARow + 1 : 0
  const result = {
    ...base,
    ...consequence,
    ran: true,
    reason,
    detail,
    verdict: examined.verdict,
    counterexamples: examined.counterexamples,
    ambiguities: examined.ambiguities,
    ...countClasses(counted),
    extraChecks,
    ...(deferral === null ? {} : { followUps: deferral.followUps, dropped: deferral.dropped }),
    ...(heldBack === null ? {} : { heldBack }),
    feedback: feedbackOf(ctx, consequence.decision, task, reproduced, verification.observations === 'off' ? [] : observed),
    observations: observed,
    looked: examined.looked,
    undeterminedInARow,
    capped: consequence.decision === 'undetermined' && !consequence.proceed && roleCapReached(ctx.config, undeterminedInARow),
    run: summarizeRun(role.run),
  }
  writeJson(evidence('verify.json'), {
    taskId: task.id,
    attempt,
    candidate,
    runner: availability.runner,
    at: ctx.clock.iso(),
    decision: result.decision,
    reason,
    detail,
    verdict: examined.verdict,
    source: role.source,
    problems: role.problems,
    counterexamples: examined.counterexamples.map((entry) => ({ ...entry, tail: entry.tail.slice(-limits.outputTailChars) })),
    ambiguities: examined.ambiguities,
    reproduced: result.reproduced,
    invalid: result.invalid,
    notReproduced: result.notReproduced,
    undetermined: result.undetermined,
    extraChecks: extraChecks.map((check) => check.id),
    ...(deferral === null ? {} : { followUps: deferral.followUps, dropped: deferral.dropped }),
    ...(heldBack === null ? {} : { heldBack }),
    ...(verification.observations === 'off' ? {} : { observations: observed }),
    ...(look === null ? {} : { look: { images: look.images.length, looked: examined.looked } }),
    undeterminedInARow,
    run: result.run,
  })
  // FLOW.md F6.5: under "ask", the reviewer's doubts about the task become questions for a person.
  if (verification.ambiguities === 'ask' && examined.ambiguities.length > 0) {
    result.questions = await askAmbiguities(ctx, { task, attempt, ambiguities: examined.ambiguities, signal })
  }
  return journal(result)
}

/**
 * The feedback a verification gives the next worker: the counterexamples' (section 7.4) with every told
 * observation after them, or the observations' when they failed the try (FLOW.md F6.3).
 * @param {object} ctx
 * @param {string} decision
 * @param {object} task
 * @param {object[]} reproduced
 * @param {readonly object[]} observed the examined observations (empty when they are off)
 * @returns {string | null}
 */
function feedbackOf(ctx, decision, task, reproduced, observed) {
  if (decision !== 'observation' && decision !== 'verify-fail') return null
  if (observed.length === 0) return decision === 'verify-fail' ? workerFeedback(task, reproduced) : null
  const held = heldOut(ctx, task.id, reproduced)
  if (decision === 'observation') return observationFeedback(observed, { failed: true, held })
  const told = observationFeedback(observed, { failed: false, held })
  const found = workerFeedback(task, reproduced)
  return told === null ? found : `${found}\n\n${told}`
}

/**
 * The review of a rewrite of tests (QUALITY.md Q11), from a fresh context, as a verification result:
 * `pass` is `verified`; `weakened` is a `verify-fail` whose feedback is a fixed text (the reviewer's
 * findings stay in `verify.json`, for a person); anything else is undetermined, with the consequence
 * `verification.mode` gives it.
 * @param {object} ctx
 * @param {{ task: object, attempt: number, candidate: string, diffBase: string, runner: string, recordFile: (name: string) => string, state: object | null, signal: AbortSignal | null }} options
 * @returns {Promise<object>} shaped like the result of `verifyCandidate`
 */
async function reviewRewrite(ctx, { task, attempt, candidate, diffBase, runner, recordFile, state, signal }) {
  const { verification } = ctx.config
  const base = {
    feedback: null, extraChecks: [], ran: true, reason: null, detail: '', undeterminedInARow: 0, capped: false, candidateMissing: false, aborted: false, candidate,
    verdict: null, counterexamples: [], ambiguities: [], reproduced: 0, invalid: 0, notReproduced: 0, undetermined: 0, runner, run: null, rewrite: true,
  }
  const role = await runFreshRole(ctx, {
    // FLOW.md F21.4: the reviewer chosen for this rewrite runs, never a fallback picked mid-call.
    fallback: false,
    role: 'verifier',
    runner,
    commit: candidate,
    output: 'testfix-review',
    purpose: 'rewrite-review',
    taskId: task.id,
    attempt,
    recordFile,
    state,
    signal,
    prompt: async ({ io }) => {
      const diff = await ctx.git.diffPatch(diffBase, candidate, { maxBytes: MAX_REWRITE_DIFF_BYTES })
      writeAtomic(io.diffFile, diff.truncated ? `${diff.patch}\n[the diff is longer than this file; it was cut here]\n` : diff.patch)
      return testRewriteReviewPrompt({ task, diffFile: io.diffFile })
    },
  })
  const run = summarizeRun(role.run)
  if (role.aborted) return { ...base, decision: 'undetermined', proceed: false, outcome: 'aborted', block: false, flags: [], ran: role.started, reason: 'aborted', detail: 'the supervisor was interrupted during the review', aborted: true, run }
  const verdict = role.state === 'ok' ? role.value.verdict : null
  const consequence = verdict === 'pass'
    ? { decision: 'verified', proceed: true, outcome: null, block: false, flags: [] }
    : verdict === 'weakened'
      ? { decision: 'verify-fail', proceed: false, outcome: 'verify-fail', block: false, flags: [] }
      : verificationOutcome({ verdict: null, mode: verification.mode, onUnreproduced: verification.onUnreproduced })
  const result = {
    ...base,
    ...consequence,
    verdict: verdict === 'pass' ? 'pass' : verdict === 'weakened' ? 'fail' : null,
    feedback: verdict === 'weakened' ? REWRITE_WEAKENED_FEEDBACK : null,
    reason: role.state === 'ok' ? null : role.reason,
    detail: role.state === 'ok' ? '' : role.detail,
    run,
  }
  writeJson(recordFile('verify.json'), {
    taskId: task.id, attempt, candidate, runner, at: ctx.clock.iso(), kind: 'test-rewrite', decision: result.decision, reason: result.reason, detail: result.detail,
    verdict, findings: role.state === 'ok' ? role.value.findings : [], source: role.source, problems: role.problems, run,
  })
  return result
}

/**
 * The content of a `verify-disputed` escalation (sections 6.3, 7.4 and 9.3). It shows the task, the diff
 * and the violations, the counterexamples with their commands and captured output, and offers
 * `task drop-check`. Pass the result to `escalations.openEscalation` (or `holds.capGatedTask`).
 *
 * @param {object} ctx
 * @param {object} facts
 * @param {object} facts.task the task record (as stored now, with its verifier-origin extra checks)
 * @param {number} facts.attempt
 * @param {'rounds' | 'objection' | 'undetermined'} facts.reason `rounds`: a `verify-fail` found
 *   `verifyRounds == verification.maxRounds`; `objection`: an unreproduced objection under
 *   `onUnreproduced: "block"`; `undetermined`: the role retry cap
 * @param {string | null} [facts.feedback] the attempt's feedback (it carries the violation lines)
 * @param {object | null} [facts.verification] the result of `verifyCandidate`, when one ran
 * @returns {{ kind: 'verify-disputed', taskId: string, question: string, recommendation: string, context: object }}
 */
export function disputeEscalation(ctx, { task, attempt, reason, feedback = null, verification = null }) {
  const diffFile = ctx.paths.evidence(task.id, attempt, 'diff.patch')
  const diffText = readTextIfExists(diffFile)
  const checks = task.extraChecks
    .filter((extra) => extra.origin === 'verifier')
    .map((extra) => ({ id: extra.id, acceptance: extra.acceptance, statement: extra.acceptance === null ? null : task.acceptance[extra.acceptance] ?? null, cmd: extra.cmd }))
  const counterexamples = (verification?.counterexamples ?? []).map((entry) => ({
    title: entry.title, acceptance: entry.acceptance, cmd: entry.cmd, classification: entry.classification, detail: entry.detail, output: entry.tail, violations: entry.violations,
  }))
  const violations = [...new Set([...violationLines(feedback ?? ''), ...counterexamples.flatMap((entry) => entry.violations)])]
  const name = `Task ${task.id} ("${task.title}")`
  // FLOW.md F6.3: a round held back by an observation added no check; say what the reviewer observed instead.
  const observed = verification?.decision === 'observation'
  const questions = {
    rounds: observed
      ? `${name}: after ${task.verifyRounds} verification rounds a reviewer still observes a problem that the task's check does not cover (no check was added). Is the observation right, or is the task's change right?`
      : `${name}: after ${task.verifyRounds} verification rounds the change still violates a check the verifier added. Is that check right, or is the task's change right?`,
    objection: `${name}: the verifier rejects the change, but none of its counterexamples could be reproduced. Is the objection justified?`,
    undetermined: `${name}: verification of the candidate ended without a usable result ${verification?.undeterminedInARow ?? 'several'} times in a row (${verification?.detail || 'no detail'}). Should the work be redone, or the verifier repaired?`,
  }
  if (!Object.hasOwn(questions, reason)) throw new TypeError(`disputeEscalation: unknown reason ${JSON.stringify(reason)}`)
  const dropChecks = checks.map((check) => `ratchet task drop-check ${task.id} ${check.id}`)
  const recommendation = [
    'Read the diff and the violations in the context.',
    dropChecks.length > 0
      ? `If a verifier check is wrong, remove it with "${dropChecks.join('" or "')}".`
      : `A verifier-added check can be removed with "ratchet task drop-check ${task.id} <checkId>".`,
    'Then run ratchet decide <this escalation\'s id> "<your ruling>" --retry to return the task to ready with your ruling in the next brief, or --supersede to withdraw it.',
  ].join(' ')
  return {
    kind: 'verify-disputed',
    taskId: task.id,
    question: questions[reason],
    recommendation,
    context: {
      reason,
      attempt,
      task: { id: task.id, title: task.title, goal: task.goal, acceptance: task.acceptance, check: task.check.cmd },
      candidate: task.attempts.find((entry) => entry.n === attempt)?.commit ?? null,
      diff: {
        file: ctx.paths.stateRel(diffFile),
        text: diffText === null ? null : diffText.length > MAX_SHOWN_DIFF_CHARS ? `${diffText.slice(0, MAX_SHOWN_DIFF_CHARS)}\n[cut: the whole diff is in the file]` : diffText,
      },
      violations,
      feedback,
      checks,
      counterexamples,
      ambiguities: verification?.ambiguities ?? [],
      ...(observed ? { observations: verification.observations } : {}),
      detail: verification?.detail ?? '',
    },
  }
}

/**
 * The states of setup and checks on the contract base that re-admission found for an attempt, as
 * `integrate.integrateCandidate` takes them (`reference`): the copy the attempt record keeps in the sealed
 * ledger, never `readmit.json` in evidence (attribution decides between a candidate's failure and infra).
 * @param {object} record the attempt record
 * @returns {{ setup: string, check: string | null, extraChecks: Record<string, string> } | null} null when the
 *   record has none (undetermined steps are then not attributed to the candidate)
 */
function readmitReference(record) {
  const reference = record.reference
  if (!isObject(reference) || typeof reference.setup !== 'string') return null
  return {
    setup: reference.setup,
    check: typeof reference.check === 'string' ? reference.check : null,
    extraChecks: isObject(reference.extraChecks) ? { ...reference.extraChecks } : {},
  }
}

/**
 * A verification of this candidate that already let it proceed, as the attempt record in the sealed
 * ledger keeps it (`verification`, see `verificationRecord`): `verified`, or an objection under
 * `onUnreproduced: "flag"`. A candidate can be verified and still `gated` (the integration branch was
 * checked out, or the re-gate was undetermined); it is then not verified a second time.
 *
 * `verify.json` is never read for this: it lies in evidence, which is not sealed and which code run in a
 * gate or a reproduction can write (section 9.6). A grading decision is taken only from the ledger.
 *
 * @param {object} ctx
 * @param {object} record the attempt record of the gated task
 * @returns {object | null} shaped like the result of `verifyCandidate`, with `reused: true`
 */
function settledVerification(ctx, record) {
  const stored = record.verification
  if (!isObject(stored) || stored.candidate !== record.commit) return null
  const flagged = stored.decision === 'objection' && ctx.config.verification.onUnreproduced === 'flag'
  // QUALITY.md Q10: a candidate whose late findings were deferred was let through and is not reviewed again.
  if (stored.decision !== 'verified' && stored.decision !== 'deferred' && !flagged) return null
  return {
    decision: stored.decision, proceed: true, outcome: null, block: false, flags: flagged ? ['objection'] : stored.decision === 'deferred' ? ['deferred'] : [], feedback: null, extraChecks: [], ran: false, reused: true,
    reason: null, detail: `verified at ${stored.at ?? 'an earlier tick'}`, undeterminedInARow: 0, capped: false, candidateMissing: false, aborted: false,
    candidate: record.commit, verdict: null, counterexamples: [], ambiguities: [],
  }
}

/**
 * Delete the wip branch of an attempt, whatever it points at. A missing branch is fine. A git failure
 * (another git process holds `packed-refs.lock`, say) is logged and leaves the branch to the housekeeping
 * sweep: what the late verification decided stands.
 * @param {object} ctx
 * @param {string} taskId
 * @param {number} attempt
 * @returns {Promise<void>}
 */
async function dropWipBranch(ctx, taskId, attempt) {
  try {
    await ctx.git.deleteRef(wipRef(taskId, attempt))
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    ctx.log('warn', `the wip branch of ${taskId} attempt ${attempt} could not be deleted (${error.message}); the housekeeping sweep removes it`)
  }
}

/** Integration results of one late-verified candidate that are `infra`, in a row, at which its task is blocked (section 6.3, "Infra"). */
export const LATE_INFRA_LIMIT = 2

/**
 * Late verification of a `gated` task (section 7.4): a later verification belongs to the same attempt.
 * The verifier gets the same `RATCHET_ATTEMPT`, its output replaces `verify.json` and `verifier.out`,
 * and the attempt's outcome is rewritten in place: `accepted`, `verify-fail` or `integration-conflict`;
 * it stays `verify-held` when the result is undetermined again. `outcome.json` is rewritten, and a second
 * `attempt.end` with `resumed: true` is journaled when the outcome changed. No attempt record is added
 * and no worker runs. A candidate whose earlier verification already let it proceed (it is `gated` only
 * because integration could not happen then) is integrated without asking the verifier again.
 *
 * What a verification found is kept on the attempt record in the sealed ledger (`verification`), and so
 * is the count of `infra` integration results in a row (`lateInfra`). Every decision here is taken from
 * the ledger, never from `verify.json`.
 *
 * | `action` | What happened |
 * |---|---|
 * | `accepted` | verified (or proceeding with a flag) and integrated: the task is `accepted` |
 * | `verify-fail` | a counterexample was reproduced: the task is `ready` again, or `blocked` (`verify-disputed`) when the rounds ran out |
 * | `integration-conflict` | the change no longer applies or passes on the new tip: `ready`, or `failed` |
 * | `held` | still `gated`: undetermined again, the integration branch is checked out (the verifier is then not asked), or the first `infra` result of integration in a row |
 * | `blocked` | the task became `blocked`: the role retry cap, an objection under `onUnreproduced: "block"`, or the `LATE_INFRA_LIMIT`th `infra` integration result in a row (an `infra` escalation, section 6.3) |
 * | `ready` | the candidate object is missing: the task returns to `ready` |
 * | `aborted` | the supervisor was interrupted; nothing changed |
 *
 * An escalation is opened right after the status write that asks for it, before anything else that could
 * fail (section 5.2: a `blocked` or `failed` task has an open escalation).
 *
 * @param {object} ctx
 * @param {{ taskId: string, state?: object | null, signal?: AbortSignal | null }} options
 * @returns {Promise<{ taskId: string, attempt: number | null, action: string, task: object, verification: object | null,
 *   integration: object | null, escalation: object | null }>} `integration` is the result of
 *   `integrate.integrateCandidate` when it ran (its `hold` names the hold to add)
 * @throws {RatchetError} `E_TRANSITION` when the task is not `gated`; `E_INTEGRITY_VIOLATION`; `E_LOCK_LOST`;
 *   any error after the integration ref may have moved (`integrate.integrationInFlight`): only
 *   reconciliation may finish that acceptance (section 7.5)
 */
export async function verifyGated(ctx, { taskId, state = null, signal = null }) {
  let task = loadTask(ctx, taskId)
  if (task.status !== 'gated') {
    throw new RatchetError('E_TRANSITION', `task ${taskId} is ${task.status}; late verification is for a gated task`, { taskId, from: task.status })
  }
  const record = task.attempts.findLast((entry) => entry.outcome === 'verify-held') ?? null
  const done = (action, extra = {}) => ({ taskId, attempt: record?.n ?? null, action, task, verification: null, integration: null, escalation: null, ...extra })
  if (record === null || record.commit === null || (await ctx.git.resolveCommit(record.commit)) === null) {
    task = transitionTask(ctx, taskId, 'ready', { reason: 'candidate-missing' })
    if (record !== null) await dropWipBranch(ctx, taskId, record.n)
    return done('ready')
  }
  const attempt = record.n
  const evidence = (name) => ctx.paths.evidence(taskId, attempt, name)
  const attemptOf = (taskRecord) => taskRecord.attempts.find((entry) => entry.n === attempt)
  /** Store the attempt record with a new outcome and say so: `outcome.json`, `attempt.end { resumed }`. */
  const rewritten = (current, outcome, feedback) => {
    const next = { ...attemptOf(current), outcome, feedback }
    current.attempts = withAttempt(current, next).attempts
  }
  const announce = (outcome) => {
    const now = attemptOf(task)
    writeJson(evidence('outcome.json'), now)
    ctx.journal.append('attempt.end', { taskId, attempt, outcome, ended: now.ended, claimedDone: now.claimedDone, resumed: true })
  }
  const applyCounters = (current, counters) => Object.assign(current, counters)
  /** Keep what this late verification learned on the sealed attempt record; the task stays gated. */
  const keep = (fields) => {
    task = updateTask(ctx, taskId, (current) => {
      current.attempts = withAttempt(current, { ...attemptOf(current), ...fields }).attempts
    })
  }

  // While the integration branch is checked out nothing can be integrated: asking the verifier now would
  // spend a call on a result that cannot be used yet.
  const { integrationBranch } = ctx.config
  if (ctx.config.verification.mode !== 'off' && await ctx.git.isBranchCheckedOut(integrationBranch)) {
    const held = { result: 'held', hold: 'integration-checked-out', detail: `${integrationBranch} is checked out in a worktree; it is not advanced while that is so` }
    return done('held', { integration: held })
  }
  const verification = settledVerification(ctx, record)
    ?? await verifyCandidate(ctx, {
      task, attempt, candidate: record.commit, contractBase: record.contractBase, previous: record.verification ?? null, state, signal, gaps: reportGaps(record),
      // FLOW.md F6.4: the look the try made, as its sealed record names it; its images are in the evidence.
      look: record.look ? { images: record.look.images } : null,
    })
  if (verification.aborted) return done('aborted', { verification })
  if (verification.candidateMissing) {
    task = transitionTask(ctx, taskId, 'ready', { reason: 'candidate-missing' })
    await dropWipBranch(ctx, taskId, attempt)
    return done('ready', { verification })
  }
  task = loadTask(ctx, taskId)
  // FLOW.md F6.4: the sealed record says what this late review was shown of the try's look.
  if (record.look && verification.ran === true && record.look.looked !== (verification.looked === true)) {
    keep({ look: { ...record.look, looked: verification.looked === true } })
  }
  const facts = verification.reused === true ? record.verification : verificationRecord(ctx, verification)

  // FLOW.md F6.3: an observation that holds the candidate back fails the try as a counterexample does.
  if (verification.decision === 'verify-fail' || verification.decision === 'observation') {
    const decision = decideOutcome({ task, outcome: 'verify-fail', config: ctx.config })
    task = transitionTask(ctx, taskId, decision.status, {
      reason: decision.reason,
      change: (current) => {
        applyCounters(current, decision.counters)
        rewritten(current, 'verify-fail', verification.feedback)
      },
    })
    announce('verify-fail')
    const escalation = decision.escalation === null
      ? null
      : await openEscalation(ctx, { ...disputeEscalation(ctx, { task, attempt, reason: 'rounds', feedback: verification.feedback, verification }), signal })
    await dropWipBranch(ctx, taskId, attempt)
    return done('verify-fail', { verification, escalation })
  }

  if (!verification.proceed) {
    if (verification.block) {
      const capped = await capGatedTask(ctx, { taskId, reason: 'verify-disputed', escalation: disputeEscalation(ctx, { task, attempt, reason: 'objection', verification }), signal })
      task = capped.task
      await dropWipBranch(ctx, taskId, attempt)
      return done('blocked', { verification, escalation: capped.escalation })
    }
    if (verification.capped) {
      const capped = await capGatedTask(ctx, { taskId, escalation: disputeEscalation(ctx, { task, attempt, reason: 'undetermined', verification }), signal })
      task = capped.task
      await dropWipBranch(ctx, taskId, attempt)
      return done('blocked', { verification, escalation: capped.escalation })
    }
    keep({ verification: facts })
    return done('held', { verification })
  }

  if (verification.flags.length > 0) task = addFlags(ctx, taskId, verification.flags)
  let integration
  try {
    integration = await integrateCandidate(ctx, {
      taskId,
      attempt,
      candidate: record.commit,
      base: record.base,
      receipt: ctx.paths.stateRel(evidence('gate.json')),
      reference: readmitReference(record),
      // FLOW.md F5.1: the accepted try keeps the decision of the review that let it in, not an earlier one.
      record: { ...record, verification: facts },
      state,
      signal,
    })
  } catch (error) {
    // Section 2: a git failure is `infra`, never a conflict. Not once the ref may have moved to the
    // candidate: that acceptance is finished by reconciliation only (section 7.5).
    if (!isRatchetError(error, 'E_GIT') || integrationInFlight(ctx, { taskId, attempt })) throw error
    integration = { result: 'infra', cause: 'git', detail: `git failed while the candidate was integrated: ${error.message}` }
  }
  if (Array.isArray(integration.flags) && integration.flags.length > 0) addFlags(ctx, taskId, integration.flags)
  if (integration.result === 'accepted') {
    task = loadTask(ctx, taskId)
    ctx.journal.append('attempt.end', { taskId, attempt, outcome: 'accepted', ended: record.ended, claimedDone: record.claimedDone, resumed: true })
    await dropWipBranch(ctx, taskId, attempt)
    return done('accepted', { verification, integration })
  }
  task = loadTask(ctx, taskId)
  if (integration.result === 'integration-conflict') {
    const decision = decideOutcome({ task, outcome: 'integration-conflict', config: ctx.config })
    const feedback = integration.feedback ?? integration.detail ?? null
    task = transitionTask(ctx, taskId, decision.status, {
      reason: decision.reason,
      change: (current) => {
        applyCounters(current, decision.counters)
        rewritten(current, 'integration-conflict', feedback)
      },
    })
    if (decision.progress === 'failed') {
      changeState(ctx, state, (current) => {
        current.failedAttemptsSinceProgress += 1
      })
    }
    announce('integration-conflict')
    const escalation = decision.escalation === null
      ? null
      : await openEscalation(ctx, { ...taskEscalation({ kind: decision.escalation, task, attempt, detail: feedback ?? '' }), signal })
    await dropWipBranch(ctx, taskId, attempt)
    return done('integration-conflict', { verification, integration, escalation })
  }
  if (integration.result === 'infra') {
    // Section 6.3, "Infra", for a candidate that waits as a gated task: its integration results that are
    // not the candidate's fault are counted in a row on its attempt record, and the second blocks the
    // task with an `infra` escalation, as two gate or git infra outcomes in a row do on the attempt path.
    // The candidate stays verified meanwhile; the attempt's outcome stays `verify-held`.
    const before = attemptOf(task).lateInfra
    const cause = INFRA_CAUSES.includes(integration.cause) ? integration.cause : 'gate'
    const lateInfra = { inARow: (isObject(before) && Number.isInteger(before.inARow) ? before.inARow : 0) + 1, cause, at: ctx.clock.iso() }
    if (lateInfra.inARow < LATE_INFRA_LIMIT) {
      keep({ verification: facts, lateInfra })
      return done('held', { verification, integration })
    }
    task = transitionTask(ctx, taskId, 'blocked', {
      reason: `infra-${cause}`,
      change: (current) => {
        current.attempts = withAttempt(current, { ...attemptOf(current), verification: facts, lateInfra }).attempts
      },
    })
    const escalation = await openEscalation(ctx, { ...taskEscalation({ kind: 'infra', task, attempt, detail: integration.detail ?? '' }), signal })
    await dropWipBranch(ctx, taskId, attempt)
    return done('blocked', { verification, integration, escalation })
  }
  // `held` (the integration branch is checked out) and `aborted` decide nothing: still gated, and the
  // verification stands.
  keep({ verification: facts })
  return done(integration.result === 'aborted' ? 'aborted' : 'held', { verification, integration })
}
