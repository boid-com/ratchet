import { isObject } from './records.mjs'
import { loadDiscovery, elementRevision, discoveryTaskProblems, stageElementReferences } from './discovery.mjs'
/**
 * One attempt (DESIGN.md section 6.3): lease, base, re-admission, brief, run, report, gate, metric,
 * verification, integration, and exactly one outcome.
 *
 * An attempt runs in two halves so that the attempts of a batch can work side by side while their
 * results are integrated one at a time (sections 6.2 and 7.5):
 *
 * - `beginAttempt` takes the lease and does steps 1 to 7: it builds the contract base, creates the
 *   worker's directory, re-admits the task, writes the brief, runs the worker under the monitors, reads
 *   the report and runs the done gate. It never throws for what the worker, a command or git did: the
 *   draft it returns says what was decided so far.
 * - `finishAttempt` does steps 8 and 9: the metric gate, verification and integration of a candidate
 *   that passed the gate, then the one outcome of the attempt with its counting (section 6.3 "Counting",
 *   "Infra", "Blocked report"), the attempt record, `outcome.json`, `attempt.end`, the escalation the
 *   outcome asks for, and the clean-up of the worker's directory, the I/O directory and the wip branch.
 * - `runAttempt` is both, for a task that runs alone.
 *
 * `recordLostAttempt` closes an attempt whose supervisor is gone (recovery records it as `crashed`) or
 * can no longer carry it out.
 *
 * The integrity manifest is verified after the worker exits and after each gate, before its result is
 * used (section 9.6). A violation ends the attempt as `infra`, integrates nothing, and is handed to the
 * caller in the result's `halt`, which must halt the supervisor.
 *
 * What an attempt throws: `E_LOCK_LOST` (the supervisor lock is gone: nothing more may be written),
 * errors that are the supervisor's own (a bug, a full disk), and any error after the integration ref may
 * have moved (`state.integrating` names the attempt: it can only end `accepted`). All leave the task
 * leased; the tick closes such leases (`recordLostAttempt`, which reconciles an integration in flight
 * first) or lets the next tick's recovery do it.
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beginActivity, endActivity, withActivity } from './activity.mjs'
import { coachDue, runCoach } from './coach.mjs'
import { composeFeedback, digestAttempt, pluginTaskFile, priorAttemptsFile, priorAttemptsText, wholeGoalText, workerBrief } from './brief.mjs'
import { workerTestsBlock } from './tests-brief.mjs'
import { chargeBudget, refundBudget, settleBudget } from './budget.mjs'
import { availability, chooseRunner, noteAvailable, noteFallback, noteUnavailable, recognizeRefusal } from './providers.mjs'
import { buildContractBase, integrationTip, previousStart, readmit, startFrom } from './contract.mjs'
import { isRatchetError } from './errors.mjs'
import { assertSealed, openEscalation, taskEscalation } from './escalations.mjs'
import { ensureDir, exists, readFileLimited, removeRecursive, sha256, writeAtomic, writeJson } from './fsx.mjs'
import { listIgnoredPaths, runDoneGate, runSetup } from './gate.mjs'
import { collectGuidance, livePreset } from './guidance.mjs'
import { newGuidanceCode } from './inbox.mjs'
import { faultPoint, integrateCandidate, integrationInFlight, reconcileIntegration } from './integrate.mjs'
import { journalFiles } from './journal.mjs'
import {
  areaOfTaskId,
  FAILED_OUTCOMES, KILL_REASONS, REPORT_GAP_FIELDS, addFlags, countOutcome, decideOutcome, effectiveProtected, evidenceRel, gapItems, loadTask, markGuidance, reportGaps,
  newAttemptRecord, nextAttemptNumber, transitionTask, wipRef, withAttempt,
  HUMAN_HOLD,
} from './ledger.mjs'
import { areasBetween } from './areas.mjs'
import { runLook } from './look.mjs'
import { runMetricGate } from './metricgate.mjs'
import { cancelRequest, clearCancel } from './cancel.mjs'
import { refusesTrespass, runMonitored, trespassRules } from './monitor.mjs'
import { runnerSlots, serialized } from './pipeline.mjs'
import { changeState } from './regression.mjs'
import { createIo, formatReportsExitStatus, getRunner, removeIo, scratchDirOf } from './runners.mjs'
import { withInputNote } from './agent-commands.mjs'
import { attentionOf, createStepRecorder } from './steps.mjs'
import { loadState } from './state.mjs'
import { REPORT_SPLIT_FEEDBACK, SPLIT_FEEDBACK, disputeEscalation, splitDisputedCheck, splitReportedChecks, verificationRecord, verifyCandidate } from './verifier.mjs'

/** The largest report file that is read (section 8.2); a larger one does not validate. */
export const MAX_REPORT_BYTES = 1024 * 1024

/** Outcomes whose attempt record carries feedback for the next brief (section 8.1 item 5). */
const CARRIES_FEEDBACK = Object.freeze([...FAILED_OUTCOMES, 'verify-fail', 'integration-conflict'])

/** Outcomes after which a kept worker directory is of no use (`retention.keepFailedWorktrees`). */
const NOT_A_FAILURE = Object.freeze(['accepted', 'satisfied', 'verify-held'])

const REPORT_TEXT_FIELDS = Object.freeze(['summary', 'blocker', 'request', 'resumeCondition'])

/**
 * Validate a worker's structured report (section 8.2):
 * `{ status: "done" | "blocked", summary, blocker, request, resumeCondition, verification: [commands] }`.
 * Only `status` is required; a `blocked` report also needs a non-empty `blocker`. Unknown fields are
 * ignored. `resume_condition` (the spelling of the plugin tool's argument) is read as `resumeCondition`.
 *
 * @param {unknown} value the parsed report file
 * @returns {{ ok: true, blocked: boolean, report: { status: string, summary: string, blocker: string, request: string, resumeCondition: string, verification: string[] } } | { ok: false, problem: string }}
 *   `blocked` is true for a valid blocked report (section 6.3 step 6)
 */
export function validateReport(value) {
  const bad = (problem) => ({ ok: false, problem })
  if (!isObject(value)) return bad('the report must be a JSON object')
  if (value.status !== 'done' && value.status !== 'blocked') return bad('status must be "done" or "blocked"')
  const source = { ...value }
  if (source.resumeCondition === undefined && source.resume_condition !== undefined) source.resumeCondition = source.resume_condition
  const report = { status: value.status, summary: '', blocker: '', request: '', resumeCondition: '', verification: [] }
  for (const field of REPORT_TEXT_FIELDS) {
    const given = source[field]
    if (given === undefined || given === null) continue
    if (typeof given !== 'string') return bad(`${field} must be a string`)
    report[field] = given
  }
  if (source.verification !== undefined && source.verification !== null) {
    if (!Array.isArray(source.verification) || !source.verification.every((item) => typeof item === 'string')) {
      return bad('verification must be an array of strings')
    }
    report.verification = [...source.verification]
  }
  if (report.status === 'blocked' && report.blocker.trim() === '') return bad('a blocked report needs a non-empty blocker')
  // FLOW.md F5.3: what the worker left open, and what it claims without having run it. Optional, kept only
  // when given, and never a reason to refuse a report: a string is one item, anything else is ignored.
  for (const field of REPORT_GAP_FIELDS) {
    const items = gapItems(source[field])
    if (items.length > 0) report[field] = items
  }
  return { ok: true, blocked: report.status === 'blocked', report }
}

/**
 * Read the worker's report file, if any, and copy it into the attempt's evidence: `report.json` when it
 * validates, `report.invalid.json` when it does not (section 6.3 step 6). A report that does not
 * validate is otherwise ignored.
 *
 * @param {{ reportFile: string, evidence(name: string): string }} place
 * @returns {{ present: boolean, valid: boolean, blocked: boolean, report: object | null, problem: string | null }}
 */
function takeReport({ reportFile, evidence }) {
  const none = { present: false, valid: false, blocked: false, report: null, problem: null }
  let read
  try {
    read = readFileLimited(reportFile, MAX_REPORT_BYTES)
  } catch (error) {
    if (!isRatchetError(error, 'E_FILE_NOT_REGULAR')) throw error
    // A link, a FIFO or a directory where the report should be: nothing of it is copied.
    writeAtomic(evidence('report.invalid.json'), `${JSON.stringify({ problem: 'the report path is not a regular file' })}\n`)
    return { ...none, present: true, problem: 'the report path is not a regular file' }
  }
  if (read === null) return none
  const invalid = (problem) => {
    writeAtomic(evidence('report.invalid.json'), read.data)
    return { ...none, present: true, problem }
  }
  if (read.truncated) return invalid(`the report is larger than ${MAX_REPORT_BYTES} bytes`)
  let value
  try {
    value = JSON.parse(read.data.toString('utf8'))
  } catch {
    return invalid('the report is not valid JSON')
  }
  const checked = validateReport(value)
  if (!checked.ok) return invalid(checked.problem)
  writeAtomic(evidence('report.json'), read.data)
  return { present: true, valid: true, blocked: checked.blocked, report: checked.report, problem: null }
}

/**
 * The newest journal event that satisfies a predicate, or null. Reads the journal files from the newest
 * backwards and stops at the first match, so a recent event is found without reading the whole journal.
 *
 * @param {{ paths: object }} ctx
 * @param {(event: object) => boolean} matches
 * @returns {object | null}
 */
export function lastJournalEvent(ctx, matches) {
  for (const file of [...journalFiles(ctx.paths)].reverse()) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    const lines = text.split('\n')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (lines[index] === '') continue
      let event
      try {
        event = JSON.parse(lines[index])
      } catch {
        continue
      }
      if (isObject(event) && matches(event)) return event
    }
  }
  return null
}

/**
 * Whether the `HALT` sentinel exists (section 6.1, "Sentinels during a tick").
 * @param {{ paths: { halt(): string } }} ctx
 * @returns {boolean}
 */
function halted(ctx) {
  return exists(ctx.paths.halt())
}

/**
 * What a step of the attempt decided.
 * @param {string} outcome one of the outcomes of section 6.3
 * @param {object} [extra] `cause`, `detail`, `paths`, `restored`, `verification`, `integration`, `block`, `hold`, `waiting`, `halt`
 * @returns {object}
 */
function decided(outcome, extra = {}) {
  return { outcome, cause: null, detail: null, ...extra }
}

/**
 * What the caller needs of an integrity violation to stop the tick: `restored` when operator files were
 * only put back (section 9.6), which ends the tick without halting.
 * @param {RatchetError} error
 * @returns {{ message: string, paths: string[], violations: object[], restored: boolean }}
 */
function haltOf(error) {
  return { message: error.message, paths: error.details?.paths ?? [], violations: error.details?.violations ?? [], restored: error.details?.restored === true }
}

/**
 * Turn an error thrown inside an attempt into the outcome it means, or rethrow it.
 *
 * - `E_LOCK_LOST`: rethrown; nothing more may be written.
 * - `E_INTEGRITY_VIOLATION`: outcome `infra` (cause `runner` when it was found right after the worker
 *   ran, otherwise `gate`), with `halt` for the caller (section 9.6).
 * - `E_GIT...`: outcome `infra` with cause `git` (section 2, "Git wrapper").
 * - anything else is the supervisor's own failure: rethrown.
 *
 * @param {{ phase: string }} draft
 * @param {unknown} error
 * @returns {object} a decision
 */
function decisionFor(draft, error) {
  if (isRatchetError(error, 'E_LOCK_LOST')) throw error
  if (isRatchetError(error, 'E_INTEGRITY_VIOLATION')) {
    return decided('infra', {
      cause: draft.phase === 'run' ? 'runner' : 'gate',
      detail: error.message,
      halt: haltOf(error),
    })
  }
  if (isRatchetError(error, 'E_GIT')) return decided('infra', { cause: 'git', detail: error.message })
  throw error
}

/**
 * Whether the worker's run left its directory as it started (section 6.3, "Runner faults"): the done gate
 * found no change against CB, or the snapshot of the directory (`C`, before any tamper restore) has the
 * tree of the commit the directory was materialized from.
 * @param {object} ctx
 * @param {{ gate: object, start: { commit: string } }} facts
 * @returns {Promise<boolean>}
 */
async function runChangedNothing(ctx, { gate, start }) {
  if (gate.result === 'no-change') return true
  if (gate.snapshot === null || gate.snapshot === undefined || start === null) return false
  return (await ctx.git.treeOf(gate.snapshot)) === (await ctx.git.treeOf(start.commit))
}

/**
 * Section 6.3 step 3, reused re-admission: what identifies the checks a re-admission runs, besides the
 * tree of the contract base.
 * @param {object} ctx
 * @param {object} task
 * @returns {string}
 */
export function readmissionKey(ctx, task) {
  const { project, shell, env, limits, checks, mission, plan, verification, audit } = ctx.config
  return sha256(JSON.stringify({
    setup: project.setup,
    shell, env, checks, mission,
    protected: [project.protected, task.protected, task.contract?.files],
    timeouts: [plan?.timeoutSec, verification?.timeoutSec, audit?.timeoutSec],
    outputTailChars: limits.outputTailChars,
    origin: task.origin,
    check: task.check,
    extraChecks: task.extraChecks,
    element: [task.elementRevision ?? null, task.element ? elementRevision(ctx, loadDiscovery(ctx), task.element) : null],
  }))
}

/**
 * The newest earlier attempt of the task whose re-admission proceeded on the same contract-base tree with
 * the same checks, or null (section 6.3 step 3).
 * @param {object} task
 * @param {{ tree: string, key: string }} facts
 * @returns {{ from: number, reference: object, reproduction: object } | null}
 */
export function reusableReadmission(task, { tree, key }) {
  for (let index = task.attempts.length - 1; index >= 0; index -= 1) {
    const attempt = task.attempts[index]
    const kept = attempt.readmission
    if (!isObject(kept) || !isObject(kept.reference) || !isObject(kept.reproduction)) continue
    if (kept.tree !== tree || kept.key !== key || kept.reproduction.origin === 'verifier') continue
    return { from: Number.isInteger(kept.from) ? kept.from : attempt.n, reference: kept.reference, reproduction: kept.reproduction }
  }
  return null
}

/**
 * RR-26: the brief's section about this task's earlier attempts, oldest first, with each attempt's own change in
 * a file beside the brief. A worker that sees only the last finding repeats the first attempt's mistake; the
 * digests say what each try was told, and the file lets it read the code of the one it is about to repeat.
 * @param {object} ctx
 * @param {object} task the task record before this attempt (its `attempts` are the earlier tries)
 * @param {string} ioDir the directory of this attempt, where the file is written
 * @returns {string | null} the section, or null when this is the task's first attempt
 */
function priorAttempts(ctx, task, ioDir) {
  const count = ctx.config.brief.priorAttempts
  if (count === 0 || task.attempts.length === 0) return null
  const past = task.attempts.slice(-count)
  const entries = past.map((earlier) => {
    const patch = typeof earlier.evidence === 'string' ? join(ctx.stateDir, earlier.evidence, 'diff.patch') : null
    const diff = patch !== null && exists(patch) ? readFileSync(patch, 'utf8') : ''
    return { digest: digestAttempt(earlier, diff), diff }
  })
  const path = join(ioDir, 'previous-attempts.md')
  writeAtomic(path, priorAttemptsFile(entries))
  return priorAttemptsText(entries.map((entry) => entry.digest), { path })
}

/** Interrupted and deferred work shares the same uncharged attempt outcome. */
function aborted(detail, extra = {}) {
  return decided('aborted', { detail, ...extra })
}

/**
 * Steps 2 to 7 of section 6.3 for a leased attempt.
 * @param {object} ctx
 * @param {object} draft the attempt so far (see `beginAttempt`); filled in as the steps run
 * @param {{ state: object | null, signal: AbortSignal | null, runSignal: AbortSignal | null }} options
 * @returns {Promise<object | null>} the decision, or null when the done gate passed (the candidate goes
 *   on to the metric gate, verification and integration)
 */
async function prepare(ctx, draft, { state, signal, runSignal }) {
  const evidence = (name) => ctx.paths.evidence(draft.taskId, draft.attempt, name)
  const setup = await prepareCheckout(ctx, draft, { state, signal, evidence })
  if (setup.outcome) return setup
  const admission = await readmitAttempt(ctx, draft, signal)
  if (admission !== null) return admission
  const input = await writeWorkerInputs(ctx, draft, { advice: setup.advice, evidence })
  if (input.outcome) return input
  const early = await executeWorker(ctx, draft, input, { state, signal, runSignal, evidence })
  if (early !== null) return early
  return evaluateWorkerChanges(ctx, draft, { state, signal, ignoredBefore: setup.ignoredBefore })
}

/** Choose the worker's starting tree and run setup. Return its inputs or a terminal decision. */
async function prepareCheckout(ctx, draft, { state, signal, evidence }) {
  const { task, taskId, attempt, record } = draft
  const stopped = () => signal?.aborted === true
  const reviewWaiting = discoveryTaskProblems(ctx, task, { dispatch: true })
  if (reviewWaiting.length) return aborted(reviewWaiting.join('; '), { waiting: true })

  // Step 2: the contract base.
  const contract = await buildContractBase(ctx, { task, base: draft.base })
  if (contract.conflict) return decided('contract-conflict', { detail: contract.detail, paths: contract.paths })
  draft.contractBase = contract.commit
  record.contractBase = contract.commit
  // RR-11: whether the previous attempt's changes can be carried into this one is found before the coach runs, so
  // that the coach, like the brief, is told the start the worker really gets.
  const always = ctx.config.attempts.retryFrom === 'previous'
  const coached = coachDue(ctx, task)
  const carry = always || coached ? await previousStart(ctx, { task, base: draft.base, contractBase: contract.commit }) : { carried: false, why: 'none' }

  // Section 6.5: a retry is coached first, when a coach is configured and the last attempt failed.
  let advice = null
  if (coached) {
    advice = await withActivity(ctx, { kind: 'coach', taskId, attempt, runner: ctx.config.roles.coach, detail: task.title },
      () => runCoach(ctx, { task, attempt, base: draft.base, carry, always, state, signal }))
    if (stopped()) return aborted('the supervisor was interrupted while the coach ran')
    if (advice !== null) record.coaching = { runner: advice.runner, startFrom: advice.startFrom, files: advice.files }
  }

  // The commit the worker starts from (the coach may say to continue from the previous attempt's changes, as
  // retryFrom "previous" does), the worker's directory, setup.
  const start = startFrom({ carry, wanted: always || advice?.startFrom === 'previous', contractBase: contract.commit })
  draft.start = start
  // Sealed with the attempt: which start it got, when the previous attempt's changes were asked for.
  if (start.from === 'previous' || start.lost !== undefined) {
    record.start = {
      from: start.from,
      ...(start.attempt === undefined ? {} : { attempt: start.attempt }),
      ...(start.replayed === true ? { replayed: true } : {}),
      ...(start.lost === undefined ? {} : { lost: start.lost.why, paths: start.lost.paths }),
    }
  }
  draft.dir = ctx.paths.scratch({ taskId, attempt, purpose: 'worker' })
  await ctx.git.materialize({ commit: start.commit, dir: draft.dir })
  const setup = await withActivity(ctx, { kind: 'setup', taskId, attempt, detail: "preparing the worker's copy" },
    () => runSetup(ctx, { cwd: draft.dir, outputFile: evidence('worker-setup.out'), signal }))
  if (setup.aborted === true || stopped()) return aborted("the supervisor was interrupted while project.setup ran in the worker's directory")
  if (setup.state !== 'skipped' && setup.state !== 'pass') {
    return decided('infra', { cause: 'setup', detail: `project.setup did not pass in the worker's directory: ${setup.detail}` })
  }
  const ignoredBefore = await listIgnoredPaths(ctx, { dir: draft.dir, base: start.commit })
  return { advice, ignoredBefore }
}

/** A successful re-admission is recorded on the draft. Otherwise return the reason to stop here. */
async function readmitAttempt(ctx, draft, signal) {
  const { task, taskId, attempt, record } = draft
  // Step 3: re-admission on the contract base, or the result of an earlier one on the same tree.
  const cbTree = await ctx.git.treeOf(draft.contractBase)
  const key = readmissionKey(ctx, task)
  const reused = ctx.config.attempts.reuseReadmission === true ? reusableReadmission(task, { tree: cbTree, key }) : null
  let readmission
  if (reused !== null) {
    readmission = { result: 'proceed', cause: null, detail: `as attempt ${reused.from} found on the same contract base`, reference: reused.reference, reproduction: { ...reused.reproduction, outputFile: null } }
    ctx.journal.append('readmit.reused', { taskId, attempt, from: reused.from })
  } else {
    readmission = await withActivity(ctx, { kind: 'check', taskId, attempt, detail: 'checking that the task is still to do' },
      () => readmit(ctx, { task, attempt, contractBase: draft.contractBase, signal }))
  }
  if (readmission.result === 'proceed' && readmission.reproduction !== null && readmission.reproduction.origin !== 'verifier' && readmission.reference !== null) {
    const { outputFile: _outputFile, ...reproduction } = readmission.reproduction
    const max = ctx.config.limits.outputTailChars
    record.readmission = {
      tree: cbTree, key, reference: readmission.reference, from: reused?.from ?? attempt,
      reproduction: { ...reproduction, tail: max > 0 && typeof reproduction.tail === 'string' ? reproduction.tail.slice(-max) : '' },
    }
  }
  draft.readmission = readmission
  // Its result can close the task as satisfied: the manifest is verified before it is used (section 9.6).
  assertSealed(ctx, 're-admission ran')
  if (readmission.result === 'aborted' || signal?.aborted) return aborted('the supervisor was interrupted during re-admission')
  if (readmission.result === 'satisfied') return decided('satisfied', { detail: readmission.detail })
  if (readmission.result === 'infra') return decided('infra', { cause: readmission.cause, detail: readmission.detail })
  // FLOW.md F15.3: no worker runs, no try is charged; the task waits for its file.
  if (readmission.result === 'check-missing') return decided('check-missing', { detail: readmission.detail, paths: readmission.paths })
  return null
}

/** Build the brief and task file together, after reading the latest guidance. */
async function writeWorkerInputs(ctx, draft, { advice, evidence }) {
  const { task, taskId, attempt, readmission, start } = draft
  // Step 4: the brief, stored exactly as the worker receives it, and the plugin's task file. The guidance
  // waiting for the task is read now, so an entry added since the lease is included (section 11.5).
  const waiting = (loadTask(ctx, taskId).guidance ?? []).filter((entry) => entry.state === 'pending')
  const guidanceCode = task.lease?.guidanceCode ?? null
  const channel = guidanceCode === null ? null : { code: guidanceCode, preset: livePreset(ctx, draft.runner) }
  draft.io = createIo(ctx, { role: 'worker', taskId, attempt, guidanceCode })
  // QUALITY.md Q7: a focused brief names a file beside it that holds the whole project brief.
  const goalFile = ctx.config.brief.layout === 'focused' ? join(draft.io.dir, 'project-brief.md') : null
  // QUALITY.md Q9: with the scope guard, a directory for what is not part of the change.
  const scratchDir = ctx.config.plugin.scopeGuard === true ? ensureDir(scratchDirOf(draft.io)) : null
  // Only a DSH worker loads the plugin, so only its brief may promise that a write is refused.
  const writeGuard = getRunner(ctx.config, draft.runner).preset === 'dsh'
  // FLOW.md F11.8: the tests most likely to catch a mistake in this task. Advice only: it never fails a try.
  let testsBlock = null
  try {
    testsBlock = await workerTestsBlock(ctx, task, { dir: scratchDir ?? draft.io.dir })
  } catch (error) {
    ctx.log('warn', `the tests block of ${taskId} could not be made: ${error.message}`)
  }
  let brief = workerBrief(ctx, { task, reproduction: readmission.reproduction, changesPresent: start.from === 'previous', start, advice, guidance: waiting, goalFile, scratch: scratchDir !== null, writeGuard, channel, testsBlock, prior: priorAttempts(ctx, task, draft.io.dir) })
  if (goalFile !== null) writeAtomic(goalFile, wholeGoalText(ctx))
  let references
  try {
    references = stageElementReferences(ctx, task, draft.io.outDir)
  } catch (error) {
    return aborted('Client review references could not be prepared: ' + error.message, { waiting: true })
  }
  if (references.length) brief += '\n\nClient review reference artifacts (inspect their status: accepted dependency or previous version needing changes):\n' + JSON.stringify(references)
  // FLOW.md F13.1.
  brief = withInputNote(ctx.config, brief)
  writeAtomic(evidence('brief.md'), brief)
  if (waiting.length > 0) {
    const briefed = markGuidance(ctx, taskId, waiting.map((entry) => entry.id), { state: 'briefed', from: ['pending'], attempt })
    if (briefed.length > 0) ctx.journal.append('guidance.briefed', { taskId, attempt, guidanceIds: briefed })
  }
  const protectedSet = await effectiveProtected(ctx, task, { base: draft.base })
  // FLOW.md F23: what the plugin and the Claude hook refuse, the state directory and the repository as digests.
  const trespass = trespassRules(ctx, { cwd: draft.dir, ioDir: draft.io.dir })
  const taskFile = pluginTaskFile({ config: ctx.config, task, attempt, cwd: draft.dir, reportFile: draft.io.reportFile, protectedSet, scratchDir, inbox: draft.io.inbox, guidanceCode, trespass })
  writeJson(draft.io.taskFile, taskFile)
  return { brief, taskFile, trespass }
}

/** Keep worker slots and budget accounting paired even if process startup fails. */
async function executeWorker(ctx, draft, { brief, taskFile, trespass }, { state, signal, runSignal, evidence }) {
  const { task, taskId, attempt, start } = draft
  const stopped = () => signal?.aborted === true
  // Step 5: the run, charged to the frontier budget before it starts and watched by the monitors. Only
  // the run takes one of the runner's slots (section 6.4): with the pipeline, the attempts before this one
  // are gated, verified and integrated meanwhile.
  if (stopped() || halted(ctx)) return aborted('the supervisor was stopped before the worker started')
  const slot = runnerSlots(ctx, draft.runner)
  if (!(await slot.acquire(runSignal ?? signal))) return aborted('the supervisor was stopped while the attempt waited for its worker to be free')
  let charged = null
  let activity = null
  let run = null
  let killJournaled = false
  const steps = []
  try {
    if (stopped() || halted(ctx)) return aborted('the supervisor was stopped before the worker started')
    const open = availability(ctx, state, draft.runner)
    if (!open.available) {
      return aborted(`the worker's runner ${draft.runner} cannot be used until ${open.record.until} (${open.record.cause})`, { waiting: true })
    }
    charged = chargeBudget(ctx, { role: 'worker', runner: draft.runner, state })
    if (!charged.ok) {
      return aborted(`the frontier budget no longer allows starting ${draft.runner} today (${charged.reason})`, { waiting: true })
    }
    draft.phase = 'run'
    activity = beginActivity(ctx, { kind: 'worker', taskId, attempt, runner: draft.runner, detail: task.title, io: draft.io.dir })
    // QUALITY.md Q12: one small line per event of the run, in evidence, and kept for the measures.
    const stepsFile = evidence('steps.jsonl')
    writeAtomic(stepsFile, '')
    // The checks the worker can see; a hidden check's command never reaches the record.
    const stepOf = createStepRecorder({
      checks: [{ id: 'check', cmd: task.check.cmd }, ...task.extraChecks.filter((extra) => extra.origin !== 'verifier').map(({ id, cmd }) => ({ id, cmd }))],
      exitStatus: formatReportsExitStatus(getRunner(ctx.config, draft.runner).format),
      reportFile: draft.io.reportFile,
    })
    // FLOW.md F2: when the worker held its slot, for the flow measures.
    draft.ranAt = ctx.clock.iso()
    run = await runMonitored(ctx, {
      onStep: (event, sinceStartMs) => {
        const step = stepOf(event, sinceStartMs)
        if (step === null) return
        steps.push(step)
        appendFileSync(stepsFile, `${JSON.stringify(step)}\n`)
      },
      runner: draft.runner,
      role: 'worker',
      cwd: draft.dir,
      io: draft.io,
      prompt: brief,
      taskId,
      attempt,
      stdoutFile: evidence('worker.out'),
      stderrFile: evidence('worker.err'),
      checks: taskFile.checks,
      contentBase: start.commit,
      signal: runSignal,
      cancelled: () => cancelRequest(ctx, taskId, attempt)?.reason ?? null,
      refuses: trespass !== null && refusesTrespass(ctx.config, draft.runner),
      onKill: (reason, detail) => {
        killJournaled = true
        ctx.journal.append('attempt.kill', { taskId, attempt, reason, detail })
      },
    })
  } finally {
    if (draft.ranAt !== undefined) draft.ranTo = ctx.clock.iso()
    endActivity(ctx, activity)
    slot.release()
    // FLOW.md F21.2: a run its provider refused at once costs nothing; one cut off mid-run is charged its run.
    const limit = recognizeRefusal(ctx, { runner: draft.runner, run, subject: `worker:${taskId}:${attempt}`, state })
    if (charged?.ok === true) {
      if (limit !== null && (run.toolCalls ?? 0) === 0) refundBudget(ctx, { charge: charged.charge, state })
      else settleBudget(ctx, { charge: charged.charge, result: run, state })
    }
    draft.providerLimit = limit
    draft.onRunEnd?.()
  }
  return collectWorkerResult(ctx, draft, { state, signal, evidence, run, steps, killJournaled })
}

/** Finalize worker evidence and handle exceptional endings before any candidate is built. */
async function collectWorkerResult(ctx, draft, { state, signal, evidence, run, steps, killJournaled }) {
  const { task, taskId, attempt, record } = draft
  draft.run = run
  if (draft.providerLimit !== null && draft.providerLimit !== undefined) {
    await noteUnavailable(ctx, { runner: draft.runner, role: 'worker', limit: draft.providerLimit, state, signal })
  } else if (run !== null && run.started !== false) {
    noteAvailable(ctx, { runner: draft.runner, role: 'worker', state })
  }
  // Section 11.9: the operator's cancel of this run, read before its sentinel goes.
  const cancel = run.ended === 'killed' && run.killReason === 'cancel' ? cancelRequest(ctx, taskId, attempt) : null
  clearCancel(ctx, taskId, attempt)
  // Section 11.5: what the operator told the worker while it ran, recorded before anything is decided.
  if (collectGuidance(ctx, { taskId, attempt, inbox: draft.io.inbox, code: draft.io.guidanceCode, file: evidence('steer.jsonl') }) > 0) record.steered = true
  record.ended = run.ended
  record.killReason = KILL_REASONS.includes(run.killReason) ? run.killReason : null
  if (run.ended === 'killed' && !killJournaled) ctx.journal.append('attempt.kill', { taskId, attempt, reason: run.killReason ?? 'aborted', detail: run.killDetail ?? null })
  assertSealed(ctx, 'the worker ran')
  draft.phase = 'gate'
  // QUALITY.md Q12: what the worker spent its calls on, counted from the supervisor's own record.
  if (steps.length > 0) {
    const prefix = `${draft.dir}/`
    record.attention = attentionOf(steps, { scope: task.scope, relative: (target) => (target.startsWith(prefix) ? target.slice(prefix.length) : target.startsWith('/') || /\s/.test(target) ? null : target.replace(/^\.\//, '')) })
  }

  // Step 6: the report.
  draft.report = takeReport({ reportFile: draft.io.reportFile, evidence })
  record.claimedDone = run.ended === 'normal' && !draft.report.blocked
  // FLOW.md F5.3: what the worker says it left open or did not run, kept with the try in the sealed ledger.
  if (draft.report.valid) Object.assign(record, reportGaps(draft.report.report))

  if (run.fault !== null) {
    return decided('infra', { cause: 'runner', detail: `the runner ${draft.runner} did not start cleanly (${run.fault}): ${run.faultDetail ?? 'no detail'}` })
  }
  // Section 9.4, trespass: a tool call named the supervisor's records or the user's repository. The run is
  // a failed attempt whatever its files, its report or a later stop say. No done gate runs: a change made
  // after reading held-out checks or evidence proves nothing, and none is kept as the start of a retry.
  if (run.ended === 'killed' && run.killReason === 'trespass') {
    addFlags(ctx, taskId, ['trespass'])
    return decided('trespass', { detail: run.killDetail ?? null })
  }
  if (run.ended === 'killed' && run.killReason === 'cancel') {
    return aborted(run.killDetail ?? 'the operator cancelled this try', { held: cancel?.hold === true })
  }
  if (run.ended === 'killed' && (run.killReason === 'aborted' || run.killReason === 'halt')) {
    return aborted(run.killReason === 'halt' ? 'the supervisor was halted during the run' : 'the supervisor was interrupted during the run')
  }
  if (signal?.aborted || halted(ctx)) return aborted('the supervisor was stopped after the run')
  return null
}

/** Only the supervisor's checks decide whether the worker change advances to verification. */
async function evaluateWorkerChanges(ctx, draft, { state, signal, ignoredBefore }) {
  const { task, taskId, attempt, readmission, start, run, record } = draft
  // Step 7: the done gate, on whatever is in the worker's directory, however the run ended.
  const gate = await runDoneGate(ctx, {
    task,
    attempt,
    dir: draft.dir,
    base: draft.base,
    contractBase: draft.contractBase,
    ignoredBefore,
    reference: readmission.reference,
    state,
    signal,
  })
  draft.gate = gate
  record.commit = gate.candidate
  record.tree = gate.tree
  faultPoint(ctx, 'after-gate')
  assertSealed(ctx, 'the done gate ran')
  if (gate.flags.length > 0) addFlags(ctx, taskId, gate.flags)
  if (gate.result === 'aborted') return aborted('the supervisor was interrupted while the done gate ran')
  if (gate.result === 'pass') {
    // Section 6.3: a killed run whose change passes the gate anyway is accepted work with a flag.
    if (run.ended === 'killed') addFlags(ctx, taskId, ['anomalous-end'])
    return null
  }
  // FLOW.md F21.3: a run its provider stopped is no failed attempt; the next try runs on a runner that can
  // serve (with attempts.retryFrom "previous", from the files this one left).
  if (draft.providerLimit !== null && draft.providerLimit !== undefined) {
    const { cause, message } = draft.providerLimit
    return decided('infra', { cause: 'provider', detail: `the provider of ${draft.runner} stopped the run (${cause}: ${message})` })
  }
  // A valid blocked report with a gate that did not pass is a valid ending, whatever the gate said.
  if (draft.report.blocked) return decided('blocked-report', { detail: draft.report.report.blocker })
  // Section 6.3, "Runner faults": the run's own changes are what counts, measured against the commit the
  // worker's directory started from. With `retryFrom: "previous"` that is the previous candidate, which
  // already differs from CB, so the gate's `no-change` (against CB) alone would miss a dead runner.
  if (run.ended === 'abnormal' && run.toolCalls === 0 && await runChangedNothing(ctx, { gate, start })) {
    const said = (run.stderrTail || run.errors.join('; ')).trim().slice(-400)
    return decided('infra', { cause: 'runner', detail: `the runner ${draft.runner} ended abnormally without a tool call or a change (exit code ${run.exitCode ?? 'none'})${said === '' ? '' : `: ${said}`}` })
  }
  if (gate.result === 'infra') return decided('infra', { cause: gate.cause, detail: gate.detail })
  return decided(gate.result, { detail: gate.feedback ?? gate.detail, restored: ctx.config.limits.onTamper === 'restore' ? gate.tamper : [] })
}

/**
 * Take the lease of an attempt and run steps 1 to 7 of section 6.3: `attempt.start`, the contract base,
 * the worker's directory with setup, re-admission, the brief, the monitored run, the report and the done
 * gate. Call `finishAttempt` with the draft afterwards, always: the outcome is recorded there.
 *
 * @param {object} ctx the project context; the supervisor lock must be held
 * @param {object} options
 * @param {object} options.task a `ready` task record (the record before this attempt)
 * @param {string | null} [options.base] `B`, the integration tip the attempt is built on (default:
 *   `state.integration`, else the integration branch); the tasks of a batch get the same one
 * @param {object | null} [options.state] the caller's state document, kept in step with `state.json`
 * @param {AbortSignal | null} [options.signal] aborting it cuts every command of the attempt short
 *   (outcome `aborted`)
 * @param {AbortSignal | null} [options.runSignal] the signal that kills the worker itself (default:
 *   `signal`). The tick passes the signal of an interruption only, so that a `HALT` is left to the run
 *   monitor, which records `killReason: "halt"`
 * @param {(() => void) | null} [options.onRunEnd] called once when the worker's run has ended (or when the
 *   attempt ends without one): the pipeline's cue to prepare the next attempt (section 6.4)
 * @returns {Promise<object>} the draft: `{ taskId, attempt, tier, runner, base, startedAt, task,
 *   contractBase, start, dir, io, readmission, run, report, gate, record, phase, decided }`. `decided` is
 *   null when the done gate passed, otherwise `{ outcome, cause, detail, ... }`
 * @throws {RatchetError} `E_LOCK_LOST`; `E_TRANSITION` when the task is not `ready`
 */
export async function beginAttempt(ctx, { task, base = null, state = null, signal = null, runSignal = signal, onRunEnd = null }) {
  if (ctx.lock === null) throw new TypeError('beginAttempt: the supervisor lock must be held')
  const ladder = ctx.config.roles.worker
  if (ladder.length === 0) throw new TypeError('beginAttempt: roles.worker names no runner')
  const tier = Math.min(task.tier, ladder.length - 1)
  // FLOW.md F21.4: while the tier runner's provider is out, the first of its fallbacks that can serve runs
  // the try; the attempt records the runner that ran. With none, the try waits uncharged (step 6).
  const chosen = chooseRunner(ctx, state, ladder[tier])
  const runner = chosen.runner ?? ladder[tier]
  if (chosen.fallback) await noteFallback(ctx, { role: 'worker', from: ladder[tier], to: runner, state, signal })
  const attempt = nextAttemptNumber(task)
  const tip = base ?? state?.integration ?? await integrationTip(ctx)
  const startedAt = ctx.clock.iso()
  ensureDir(ctx.paths.evidenceDir(task.id, attempt))

  // Step 1: the lease, with the try's code when its worker can be given guidance while it runs (section 11.5).
  const guidanceCode = livePreset(ctx, runner) === null ? null : newGuidanceCode()
  const lease = { lockToken: ctx.lock.token, attempt, startedAt, ...(guidanceCode === null ? {} : { guidanceCode }) }
  const leased = transitionTask(ctx, task.id, 'running', { reason: 'attempt', lease })
  ctx.journal.append('attempt.start', { taskId: task.id, attempt, tier, runner, base: tip })
  const draft = {
    taskId: task.id,
    attempt,
    tier,
    runner,
    base: tip,
    startedAt,
    task: leased,
    contractBase: null,
    start: null,
    dir: null,
    io: null,
    readmission: null,
    run: null,
    report: null,
    gate: null,
    phase: 'prepare',
    record: newAttemptRecord({ n: attempt, tier, runner, base: tip, startedAt, evidence: evidenceRel(ctx, task.id, attempt) }),
    decided: null,
  }
  // Section 6.4: the pipeline starts the next attempt once this one's worker no longer needs the model.
  let runEnded = false
  draft.onRunEnd = () => {
    if (runEnded) return
    runEnded = true
    onRunEnd?.()
  }
  faultPoint(ctx, 'after-lease')
  try {
    draft.decided = await prepare(ctx, draft, { state, signal, runSignal })
  } catch (error) {
    draft.decided = decisionFor(draft, error)
  } finally {
    draft.onRunEnd()
  }
  return draft
}

/**
 * Step 8 of section 6.3 for a candidate that passed the done gate: the metric gate (`kind: "improve"`),
 * verification, integration.
 * @param {object} ctx
 * @param {object} draft
 * @param {{ state: object | null, signal: AbortSignal | null }} options
 * @returns {Promise<object>} the decision
 */
async function conclude(ctx, draft, { state, signal }) {
  const { taskId, attempt, gate } = draft
  const candidate = gate.candidate
  let task = loadTask(ctx, taskId)

  if (task.kind === 'improve') {
    const metric = await runMetricGate(ctx, { task, attempt, base: draft.contractBase, candidate, signal })
    draft.metric = metric
    assertSealed(ctx, 'the metric gate ran')
    if (metric.outcome === 'aborted') return decided('aborted', { detail: metric.detail })
    if (metric.outcome === 'infra') return decided('infra', { cause: metric.cause ?? 'gate', detail: metric.detail })
    if (metric.outcome === 'not-improved') return decided('not-improved', { detail: metric.feedback ?? metric.detail })
  }

  if (signal?.aborted === true || halted(ctx)) return decided('aborted', { detail: 'the supervisor was stopped before verification' })
  // FLOW.md F6.4: the task's look, on the candidate the gates passed, so that the reviewer can see it. It is
  // part of the review: a look that fails or makes nothing never fails the try.
  let look = null
  if (task.look) {
    look = await withActivity(ctx, { kind: 'verify', taskId, attempt, detail: `look: ${task.title}` }, () => runLook(ctx, { task, attempt, candidate, signal }))
    if (look.aborted) return decided('aborted', { detail: look.detail })
  }
  const verification = await withActivity(ctx, { kind: 'verify', taskId, attempt, runner: ctx.config.roles.verifier, detail: task.title },
    () => verifyCandidate(ctx, { task, attempt, candidate, contractBase: draft.contractBase, state, signal, gaps: reportGaps(draft.record), look: look === null ? null : { images: look.images }, worker: draft.runner }))
  draft.verification = verification
  // Sealed with the attempt: which images the try's look made, and whether the reviewer was shown them.
  if (look !== null) draft.record.look = { images: look.images, looked: verification.looked === true, state: look.state }
  if (verification.aborted) return decided('aborted', { detail: verification.detail })
  if (verification.candidateMissing) return decided('infra', { cause: 'git', detail: verification.detail })
  if (verification.outcome === 'verify-fail') return decided('verify-fail', { detail: verification.feedback, verification })
  if (!verification.proceed) {
    if (verification.block) {
      return decided('verify-held', { detail: verification.detail, verification, block: { reason: 'verify-disputed', dispute: 'objection' } })
    }
    if (verification.capped) {
      return decided('verify-held', { detail: verification.detail, verification, block: { reason: 'verify-undetermined', dispute: 'undetermined' } })
    }
    return decided('verify-held', { detail: verification.detail, verification })
  }
  if (verification.flags.length > 0) addFlags(ctx, taskId, verification.flags)

  if (signal?.aborted === true || halted(ctx)) return decided('aborted', { detail: 'the supervisor was stopped before integration' })
  // Section 6.4: one candidate at a time advances the integration branch.
  const integration = await serialized(ctx, 'integrate', () => withActivity(ctx, { kind: 'integrate', taskId, attempt, detail: task.title }, () => integrateCandidate(ctx, {
    taskId,
    attempt,
    candidate,
    base: draft.base,
    receipt: gate.receiptRel,
    reference: draft.readmission.reference,
    // FLOW.md F5.1: the accepted try keeps its review's decision in the sealed ledger, where assurance reads it.
    record: { ...draft.record, endedAt: null, verification: verificationRecord(ctx, verification) },
    state,
    signal,
  })))
  draft.integration = integration
  if (Array.isArray(integration.flags) && integration.flags.length > 0) addFlags(ctx, taskId, integration.flags)
  switch (integration.result) {
    case 'accepted':
      return decided('accepted', { integration })
    case 'held':
      // The integration branch is checked out: nothing moved, the candidate waits as a gated task.
      return decided('verify-held', { detail: integration.detail, reason: integration.hold, hold: integration.hold })
    case 'integration-conflict':
      return decided('integration-conflict', { detail: integration.feedback ?? integration.detail, paths: integration.paths ?? [] })
    case 'infra':
      return decided('infra', { cause: integration.cause, detail: integration.detail })
    case 'aborted':
      return decided('aborted', { detail: integration.detail })
    default:
      throw new TypeError(`attempt: integration returned an unknown result ${JSON.stringify(integration.result)}`)
  }
}

/**
 * Apply an outcome's counting to the supervisor state (section 6.3 "Counting" and "Infra"):
 * `failedAttemptsSinceProgress` and `consecutiveInfra`. Writes only when a value changes.
 * @param {object} ctx
 * @param {object | null} state the caller's state document
 * @param {{ progress: string, infra: string }} decision from `ledger.decideOutcome`
 * @returns {void}
 */
function countInState(ctx, state, decision, taskId = null) {
  const before = state ?? loadState(ctx)
  const after = countOutcome(before, decision, { taskId })
  const sameTasks = JSON.stringify(after.failedTasksSinceProgress) === JSON.stringify(before.failedTasksSinceProgress ?? [])
  if (after.failedAttemptsSinceProgress === before.failedAttemptsSinceProgress && after.consecutiveInfra === before.consecutiveInfra && sameTasks) return
  changeState(ctx, state, (stored) => {
    const next = countOutcome(stored, decision, { taskId })
    stored.failedAttemptsSinceProgress = next.failedAttemptsSinceProgress
    stored.consecutiveInfra = next.consecutiveInfra
    if (next.failedTasksSinceProgress.length > 0 || Array.isArray(stored.failedTasksSinceProgress)) stored.failedTasksSinceProgress = next.failedTasksSinceProgress
  })
}

/**
 * The text the next brief gets from this attempt (section 8.1 item 5), or null.
 * @param {object} draft
 * @param {object} decision
 * @returns {string | null}
 */
function feedbackOf(draft, decision) {
  const { run } = draft
  const { outcome } = decision
  // A kill by a run monitor is told to the next worker; a kill by the supervisor's own stop or the
  // operator's cancel (section 11.9) is not.
  const monitorKill = run !== null && run.ended === 'killed' && KILL_REASONS.includes(run.killReason) && run.killReason !== 'halt' && run.killReason !== 'cancel'
  const kill = monitorKill ? { reason: run.killReason, detail: run.killDetail } : null
  // A trespass gets one fixed line: the patterns it matched name the state directory or the repository.
  if (outcome === 'trespass') return composeFeedback({ outcome })
  if (CARRIES_FEEDBACK.includes(outcome)) return composeFeedback({ outcome, detail: decision.detail, kill, restored: decision.restored ?? [] })
  // A blocked report or an infra outcome carries nothing of the attempt's content over (the next worker
  // must not see the report), only the fact of a monitor's kill.
  if (kill !== null && (outcome === 'infra' || outcome === 'blocked-report')) return composeFeedback({ outcome, kill })
  return null
}

/** FLOW.md F3.1, a measure: the areas an integration conflict is between (only with areas on). */
function conflictAreas(ctx, draft, record) {
  if (record.outcome !== 'integration-conflict') return {}
  const between = areasBetween(ctx, { taskId: draft.taskId, attempt: draft.attempt, areaOf: areaOfTaskId(ctx) })
  return between === null ? {} : { areas: between }
}

/**
 * The fields `attempt.end` carries beyond the required ones.
 * @param {object} draft
 * @param {object} record the attempt record
 * @returns {object}
 */
function endEvent(draft, record) {
  return {
    taskId: draft.taskId,
    attempt: draft.attempt,
    outcome: record.outcome,
    ended: record.ended,
    claimedDone: record.claimedDone,
    cause: record.cause,
    killReason: record.killReason,
    ...(record.detail === undefined ? {} : { detail: record.detail }),
    tier: draft.tier,
    runner: draft.runner,
    ms: draft.run === null ? 0 : Math.round(draft.run.ms ?? 0),
    // Section 6.4: the part of the run spent waiting on tool calls (not model time).
    toolWaitMs: Number.isFinite(draft.run?.toolWaitMs) ? draft.run.toolWaitMs : null,
    toolCalls: draft.run === null ? 0 : draft.run.toolCalls,
    // Section 7.8: the work budget is measured from these.
    outputTokens: Number.isFinite(draft.run?.usage?.tokens?.output) ? draft.run.usage.tokens.output : null,
    // QUALITY.md Q12: the attention measures of the run.
    ...(record.attention === undefined ? {} : { attention: record.attention }),
    // FLOW.md F2: when the worker's run started and ended.
    ...(draft.ranAt === undefined || draft.ranTo === undefined ? {} : { ranAt: draft.ranAt, ranTo: draft.ranTo }),
  }
}

/**
 * Record an attempt that was integrated: `integrate.integrateCandidate` has written the task, the
 * attempt record, `outcome.json` and the state; what is left is the counting of `consecutiveInfra` and
 * `attempt.end`.
 * @param {object} ctx
 * @param {object} draft
 * @param {object} decision
 * @param {{ state: object | null }} options
 * @returns {object} the attempt's result
 */
function closeAccepted(ctx, draft, decision, { state }) {
  const before = draft.task
  const counting = decideOutcome({ task: before, outcome: 'accepted', config: ctx.config })
  let halt = null
  try {
    countInState(ctx, state, counting)
  } catch (error) {
    if (!isRatchetError(error, 'E_INTEGRITY_VIOLATION')) throw error
    halt = haltOf(error)
  }
  const task = loadTask(ctx, draft.taskId)
  const record = task.attempts.find((entry) => entry.n === draft.attempt)
  ctx.journal.append('attempt.end', { ...endEvent(draft, record), ...conflictAreas(ctx, draft, record) })
  return resultOf(draft, { decision, record, task, counting, escalation: null, halt })
}

/**
 * Record an attempt that did not end in an acceptance: the attempt record with its one outcome, the
 * task's counters and status, the state counters, `outcome.json`, `attempt.end`, and the escalation the
 * outcome asks for.
 * @param {object} ctx
 * @param {object} draft
 * @param {object} decision
 * @param {{ state: object | null, signal: AbortSignal | null }} options
 * @returns {Promise<object>} the attempt's result
 */
async function closeOther(ctx, draft, decision, { state, signal }) {
  const { taskId, attempt } = draft
  const { outcome } = decision
  const cause = outcome === 'infra' ? decision.cause : null
  const feedback = feedbackOf(draft, decision)
  const record = { ...draft.record, endedAt: ctx.clock.iso(), outcome, cause, feedback }
  // A try returned before its worker starts has no transcript to explain why it waited (T1-9).
  if (draft.run === null && outcome === 'aborted') record.detail = decision.detail ?? null
  // A gated candidate carries what its verification found in the sealed ledger, where a late
  // verification reads it (section 7.4); never from the evidence file, which candidate code can write.
  // So does the re-admission's reference, which attributes the steps of a re-gate after a replay.
  if (outcome === 'verify-held') {
    if (draft.verification !== undefined && draft.verification !== null) record.verification = verificationRecord(ctx, draft.verification)
    if (draft.readmission?.reference !== undefined && draft.readmission.reference !== null) record.reference = draft.readmission.reference
  }

  const before = loadTask(ctx, taskId)
  // QUALITY.md Q10: a hidden check whose failure would now be put before a person moves to a task of its
  // own instead, and this task goes on without it.
  const current = { ended: record.ended, killReason: record.killReason }
  let split = null
  if (outcome === 'verify-fail' && draft.gate?.result === 'verify-fail') {
    split = splitDisputedCheck(ctx, { task: before, step: draft.gate.step, feedback })
    if (split !== null) record.feedback = SPLIT_FEEDBACK
  } else if (outcome === 'blocked-report' && decideOutcome({ task: before, outcome, cause, config: ctx.config, current }).status === 'blocked') {
    // The same for a worker that reports a block instead of failing the hidden check at the gate, which
    // is what a real worker does with a check it cannot satisfy. A monitor's kill is still told.
    split = splitReportedChecks(ctx, { task: before, report: draft.report?.report ?? null, feedback: draft.gate?.feedback ?? null })
    if (split !== null) record.feedback = feedback === null ? REPORT_SPLIT_FEEDBACK : `${REPORT_SPLIT_FEEDBACK}\n\n${feedback}`
  }
  const decidedCounting = decideOutcome({ task: before, outcome, cause, config: ctx.config, current, split: split !== null })
  // The role retry cap and a blocked objection end a first verification as `blocked`, not `gated`: the
  // task did not reach `gated`, so the no-progress counter is not reset.
  const counting = decision.block ? { ...decidedCounting, progress: 'none' } : decidedCounting
  // Section 11.9: a try cancelled with --hold leaves its task held, as `task hold` would.
  const status = decision.block || decision.held ? 'blocked' : counting.status
  const reason = decision.block?.reason ?? (decision.held ? HUMAN_HOLD : null) ?? decision.reason ?? counting.reason
  const task = transitionTask(ctx, taskId, status, {
    reason,
    change: (stored) => {
      Object.assign(stored, counting.counters)
      stored.attempts = withAttempt(stored, record).attempts
      if (outcome === 'check-missing') stored.checkMissing = { paths: decision.paths ?? [], at: ctx.clock.iso() }
    },
  })

  let halt = decision.halt ?? null
  try {
    countInState(ctx, state, counting, taskId)
  } catch (error) {
    if (!isRatchetError(error, 'E_INTEGRITY_VIOLATION')) throw error
    halt ??= haltOf(error)
  }
  writeJson(ctx.paths.evidence(taskId, attempt, 'outcome.json'), record)
  ctx.journal.append('attempt.end', { ...endEvent(draft, record), ...conflictAreas(ctx, draft, record) })

  let content = null
  if (decision.block) {
    content = disputeEscalation(ctx, { task, attempt, reason: decision.block.dispute, verification: decision.verification ?? null })
  } else if (counting.escalation === 'verify-disputed') {
    content = disputeEscalation(ctx, { task, attempt, reason: 'rounds', feedback, verification: decision.verification ?? null })
  } else if (counting.escalation === 'task-blocked') {
    content = taskEscalation({ kind: 'task-blocked', task, attempt, detail: decision.detail ?? '', report: draft.report?.report ?? null })
  } else if (counting.escalation === 'contract-conflict') {
    content = taskEscalation({ kind: 'contract-conflict', task, attempt, detail: decision.detail ?? '', paths: decision.paths ?? [] })
  } else if (counting.escalation === 'check-missing') {
    content = taskEscalation({ kind: 'check-missing', task, attempt, detail: decision.detail ?? '', paths: decision.paths ?? [] })
  } else if (counting.escalation !== null) {
    content = taskEscalation({ kind: counting.escalation, task, attempt, detail: feedback ?? decision.detail ?? '' })
  }
  const escalation = content === null ? null : await openEscalation(ctx, { ...content, signal })
  return resultOf(draft, { decision, record, task, counting, escalation, halt })
}

/**
 * The result of an attempt, as `finishAttempt` returns it.
 * @param {object} draft
 * @param {{ decision: object, record: object, task: object, counting: object, escalation: object | null, halt: object | null }} facts
 * @returns {object}
 */
function resultOf(draft, { decision, record, task, counting, escalation, halt }) {
  return {
    taskId: draft.taskId,
    attempt: draft.attempt,
    tier: draft.tier,
    runner: draft.runner,
    base: draft.base,
    outcome: record.outcome,
    cause: record.cause,
    detail: decision.detail ?? null,
    feedback: record.feedback,
    ended: record.ended,
    killReason: record.killReason,
    claimedDone: record.claimedDone,
    status: task.status,
    statusReason: task.statusReason,
    task,
    record,
    failedAttempt: counting.failedAttempt,
    tierMoved: counting.tierMoved,
    escalation,
    hold: decision.hold ?? null,
    waiting: decision.waiting === true,
    aborted: record.outcome === 'aborted',
    halt,
  }
}

/**
 * Remove the worker's directory and its I/O directory, once; the draft then names neither.
 * @param {object} draft
 * @returns {void}
 */
function removeWorkerDirs(draft) {
  if (draft.dir !== null) removeRecursive(draft.dir)
  if (draft.io !== null) removeIo(draft.io)
  draft.dir = null
  draft.io = null
}

/**
 * Remove what an attempt leaves behind (section 6.3, last paragraph): the worker's directory and the
 * I/O directory (kept after an attempt that did not succeed only with `retention.keepFailedWorktrees`),
 * and the wip branch unless the task is `gated`.
 * @param {object} ctx
 * @param {object} draft
 * @param {object} result
 * @returns {Promise<void>}
 */
async function cleanUp(ctx, draft, result) {
  const keep = ctx.config.retention.keepFailedWorktrees && !NOT_A_FAILURE.includes(result.outcome)
  if (!keep) {
    removeWorkerDirs(draft)
  } else if (draft.io !== null) {
    // A kept I/O directory stays beside those of later roles until the retention sweep. The report and the
    // task file are in evidence already; leaving them there would let a later verifier or auditor read
    // the worker's report (principle 6).
    for (const file of [draft.io.reportFile, draft.io.taskFile]) removeRecursive(file)
  }
  if (result.status === 'gated') return
  try {
    await ctx.git.deleteRef(wipRef(draft.taskId, draft.attempt))
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    // The branch is swept by the next housekeeping; the attempt's outcome stands.
    ctx.log('warn', `the wip branch of ${draft.taskId} attempt ${draft.attempt} could not be deleted: ${error.message}`)
  }
}

/**
 * Finish an attempt begun with `beginAttempt`: steps 8 and 9 of section 6.3.
 *
 * A candidate that passed the done gate goes through the metric gate (`kind: "improve"`), verification
 * and integration. Then exactly one outcome is recorded:
 *
 * - the attempt record is appended to the task together with the task's new counters and status
 *   (`ledger.decideOutcome`), in one write that also clears the lease;
 * - `state.failedAttemptsSinceProgress` and `state.consecutiveInfra` are counted;
 * - `outcome.json` is written and `attempt.end` journaled;
 * - the escalation the outcome asks for is opened (`task-failed`, `task-blocked`, `verify-disputed`,
 *   `contract-conflict`, `infra`);
 * - the worker's directory, the I/O directory and the wip branch are removed (the wip branch is kept
 *   while the task is `gated`).
 *
 * @param {object} ctx
 * @param {object} draft from `beginAttempt`
 * @param {{ state?: object | null, signal?: AbortSignal | null }} [options]
 * @returns {Promise<{ taskId: string, attempt: number, tier: number, runner: string, base: string, outcome: string,
 *   cause: string | null, detail: string | null, feedback: string | null, ended: string | null, killReason: string | null,
 *   claimedDone: boolean, status: string, statusReason: string, task: object, record: object, failedAttempt: boolean,
 *   tierMoved: boolean, escalation: object | null, hold: string | null, waiting: boolean, aborted: boolean,
 *   halt: { message: string, paths: string[], violations: object[] } | null }>}
 *   `hold`: a dispatch hold the caller must add by refreshing the holds (`integration-checked-out`);
 *   `waiting`: the task could not start for lack of frontier budget and must not be dispatched again in
 *   this tick; `halt`: an integrity violation was found: the caller halts the supervisor
 * @throws {RatchetError} `E_LOCK_LOST`; `E_INTEGRITY_VIOLATION` when the task file itself was changed
 *   outside ratchet
 */
export async function finishAttempt(ctx, draft, { state = null, signal = null } = {}) {
  let decision = draft.decided
  if (decision === null) {
    // Principle 6 and section 3: no fresh-context role runs while the worker's directory and its I/O
    // directory (report, task file) lie beside its own. The candidate is a commit on the wip branch and
    // the report is in evidence, so nothing of them is needed any more.
    removeWorkerDirs(draft)
    try {
      decision = await conclude(ctx, draft, { state, signal })
    } catch (error) {
      // Section 7.5: once the integration ref may have moved to this attempt's candidate, the attempt can
      // only end `accepted`. It is left to reconciliation (the tick closes its leases through
      // `recordLostAttempt`, which reconciles first, or the next tick's step 4 does).
      if (integrationInFlight(ctx, { taskId: draft.taskId, attempt: draft.attempt })) throw error
      decision = decisionFor(draft, error)
    }
  }
  const result = decision.outcome === 'accepted'
    ? closeAccepted(ctx, draft, decision, { state })
    : await closeOther(ctx, draft, decision, { state, signal })
  await cleanUp(ctx, draft, result)
  return result
}

/**
 * Run one attempt of a task from the lease to its outcome (section 6.3): `beginAttempt`, then
 * `finishAttempt`.
 * @param {object} ctx the project context; the supervisor lock must be held
 * @param {{ task: object, base?: string | null, state?: object | null, signal?: AbortSignal | null, runSignal?: AbortSignal | null }} options
 *   as for `beginAttempt`
 * @returns {Promise<object>} as `finishAttempt`
 */
export async function runAttempt(ctx, { task, base = null, state = null, signal = null, runSignal = signal }) {
  const draft = await beginAttempt(ctx, { task, base, state, signal, runSignal })
  return finishAttempt(ctx, draft, { state, signal })
}

/**
 * Reconcile the in-flight integration of a lost attempt (section 7.5).
 * @param {object} ctx
 * @param {{ taskId: string, attempt: number, state: object | null }} about
 * @returns {Promise<object | 'cleared' | null>} the attempt's result when the acceptance was completed;
 *   `cleared` when the ref had not moved (the attempt is recorded as usual); null when reconciliation
 *   could not be done now: the task stays `running` and the next tick's step 4 reconciles it (its lease
 *   is not live once this supervisor's lock is released)
 * @throws {RatchetError} `E_LOCK_LOST`
 */
async function reconcileLostIntegration(ctx, { taskId, attempt, state }) {
  let reconciled
  try {
    // The file is what counts; the caller's document follows it (the tick refreshes it the same way).
    if (state !== null) Object.assign(state, loadState(ctx))
    reconciled = await reconcileIntegration(ctx, { state })
  } catch (error) {
    if (isRatchetError(error, 'E_LOCK_LOST') || !isRatchetError(error)) throw error
    ctx.log('warn', `the interrupted integration of ${taskId} attempt ${attempt} could not be reconciled now (${error.message}); the next tick reconciles it`)
    return null
  }
  if (reconciled.action !== 'completed') return 'cleared'
  const task = loadTask(ctx, taskId)
  const record = task.attempts.find((entry) => entry.n === attempt) ?? null
  ctx.journal.append('attempt.end', {
    taskId, attempt, outcome: 'accepted', ended: record?.ended ?? null, claimedDone: record?.claimedDone ?? false, cause: null, killReason: record?.killReason ?? null,
    tier: record?.tier ?? task.tier, runner: record?.runner ?? null, ms: 0, toolCalls: 0, reconciled: true,
  })
  return { taskId, attempt, outcome: 'accepted', status: task.status, task, escalation: null }
}

/**
 * Close the attempt of a `running` task whose supervisor is no longer carrying it out: recovery after a
 * crash (outcome `crashed`), an internal error, an interruption (`aborted`) or an integrity violation
 * (`infra`). The attempt is recorded with what is known of it (its number and start from the lease; its
 * tier, runner and base from its `attempt.start` event), the task returns to the status the outcome
 * means (`ready` for `crashed` and `aborted`), `outcome.json` is written and `attempt.end` journaled.
 *
 * An attempt that `state.integrating` names is reconciled first (section 7.5): when the integration ref
 * already points at its candidate the acceptance is completed and the attempt recorded `accepted`; when
 * reconciliation cannot be done now (git fails) nothing is recorded and the task stays `running`, for the
 * next tick's step 4.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.taskId
 * @param {'crashed' | 'aborted' | 'infra'} [options.outcome]
 * @param {string | null} [options.cause] for `infra`
 * @param {boolean} [options.recovered] journal `recover.crash { taskId, attempt }` (tick step 4)
 * @param {object | null} [options.state] the caller's state document
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ taskId: string, attempt: number, outcome: string, status: string, task: object, escalation: object | null } | null>}
 *   null when the task is not `running`, or its in-flight integration could not be reconciled now;
 *   `outcome: "accepted"` when reconciliation completed it
 */
export async function recordLostAttempt(ctx, { taskId, outcome = 'crashed', cause = null, recovered = false, state = null, signal = null }) {
  let before = loadTask(ctx, taskId)
  if (before.status !== 'running') return null
  const ladder = ctx.config.roles.worker
  const attempt = Number.isInteger(before.lease?.attempt) && before.lease.attempt >= 1 ? before.lease.attempt : nextAttemptNumber(before)

  // Section 7.5: an attempt whose integration may already have moved the ref is never recorded as
  // crashed, aborted or infra. Reconciliation completes it (`accepted`) or finds the ref unmoved.
  if (integrationInFlight(ctx, { taskId, attempt })) {
    const settled = await reconcileLostIntegration(ctx, { taskId, attempt, state })
    if (settled === null) return null
    if (settled !== 'cleared') return settled
    before = loadTask(ctx, taskId)
    if (before.status !== 'running') return null
  }
  const started = lastJournalEvent(ctx, (event) => event.type === 'attempt.start' && event.taskId === taskId && event.attempt === attempt)
  const tier = Number.isInteger(started?.tier) && started.tier >= 0 ? started.tier : Math.max(0, Math.min(before.tier, ladder.length - 1))
  const now = ctx.clock.iso()
  const record = newAttemptRecord({
    n: attempt,
    tier,
    runner: typeof started?.runner === 'string' && started.runner !== '' ? started.runner : ladder[tier] ?? null,
    base: typeof started?.base === 'string' && started.base !== '' ? started.base : null,
    startedAt: typeof before.lease?.startedAt === 'string' && before.lease.startedAt !== '' ? before.lease.startedAt : now,
    endedAt: now,
    outcome,
    cause: outcome === 'infra' ? cause ?? 'gate' : null,
    evidence: evidenceRel(ctx, taskId, attempt),
  })
  const counting = decideOutcome({ task: before, outcome, cause: record.cause, config: ctx.config })
  const task = transitionTask(ctx, taskId, counting.status, {
    reason: counting.reason,
    change: (stored) => {
      Object.assign(stored, counting.counters)
      stored.attempts = withAttempt(stored, record).attempts
    },
  })
  countInState(ctx, state, counting)
  writeJson(ctx.paths.evidence(taskId, attempt, 'outcome.json'), record)
  if (recovered) ctx.journal.append('recover.crash', { taskId, attempt })
  ctx.journal.append('attempt.end', {
    taskId, attempt, outcome, ended: record.ended, claimedDone: record.claimedDone, cause: record.cause, killReason: null, tier, runner: record.runner, ms: 0, toolCalls: 0,
  })
  const escalation = counting.escalation === null
    ? null
    : await openEscalation(ctx, { ...taskEscalation({ kind: counting.escalation, task, attempt, detail: `the attempt was recorded as ${outcome}${record.cause === null ? '' : ` (${record.cause})`} because its supervisor could not finish it` }), signal })
  return { taskId, attempt, outcome, status: task.status, task, escalation }
}
