import { prepareElementReview } from './discovery-runner.mjs'
import { loadDiscovery, discoveryView, requirementTrace } from './discovery.mjs'
import { runnerSlots, setRunnerCapacity } from './pipeline.mjs'
import { mkdtempSync, writeFileSync, readFileSync, lstatSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { reviewCheck } from './sizer.mjs'
import { runTestFix } from './testfix.mjs'
import { diagnoseFailure } from './diagnosis.mjs'
/** Hourly frontier alignment review. The model proposes; sealed, bounded supervisor actions execute. */
import { basename, join, relative } from 'node:path'
import { loadTasks, loadTask, updateTask, transitionTask, resetForRetry, dispatchCandidates } from './ledger.mjs'
import { loadState } from './state.mjs'
import { changeState, runStep } from './regression.mjs'
import { missionProblems, missionHash, missionRefreshPlan } from './mission.mjs'
import { evidenceWatchPlan } from './evidence-watch.mjs'
import { projectTexts } from './brief.mjs'
import { runFreshRole } from './verifier.mjs'
import { runPlan } from './planner.mjs'
import { exists, writeJson } from './fsx.mjs'
import { withActivity } from './activity.mjs'
import { journalSince, lastJournalSeq } from './journal.mjs'
import { applyDisposal, countManagerRun, undisposedFeedback } from './feedback.mjs'
import { addNote } from './notes.mjs'
import { projectAuthorized } from './authorization.mjs'
import { listEscalations, readEscalation, resolveEscalation } from './escalations.mjs'
import { batchOf } from './batch.mjs'
import { providerRecords } from './providers.mjs'
import { reviewQueueHealth } from './metrics.mjs'

export const MANAGER_ACTIONS = ['note', 'replan', 'prioritize', 'coach', 'retry', 'park', 'review-check', 'capacity', 'present-element', 'dispose', 'answer']

/**
 * RR-7: the questions an authorized manager answers. Each is raised "for a person", but it is about the run, not
 * the product: a task that failed, could not be reviewed or is blocked, the suite or its environment, a flaky check,
 * a reviewer's canary, a run that stopped progressing. The owner's questions (the goal, discovery, rulings on the
 * work, test-fix approvals, set-aside work, integrity, scope) are never the manager's.
 */
export const TECHNICAL_QUESTIONS = Object.freeze(['infra', 'verify-disputed', 'task-failed', 'task-blocked', 'flaky', 'canary', 'no-progress', 'crash-loop'])
/**
 * RR-9: the kinds whose retry-cap question (the planner or the auditor stopped after `limits.roleRetries` failures in
 * a row, `holds.noteRoleResult`) is about the run too. Only that question: an `audit` question that reports findings
 * about the product stays the owner's.
 */
const RETRY_CAP_KINDS = Object.freeze(['plan', 'audit'])

/**
 * Whether an authorized manager may answer a question: a technical kind, or a planner's or auditor's retry cap. Of a
 * retry cap only the first question of a streak (`context.failures` at most `limits.roleRetries`): the try an answer
 * gives is one, and a role that fails it again asks again with a higher count, which is a person's to answer. Without
 * this the manager, whose own review shows the shared runner serving, could answer every question of a role broken
 * on its own, and each answer costs a review and a plan (RR-9 review).
 * @param {{ kind: string, context?: unknown }} question
 * @param {{ limits: { roleRetries: number } }} config
 * @returns {boolean}
 */
export function isTechnicalQuestion(question, config) {
  if (TECHNICAL_QUESTIONS.includes(question.kind)) return true
  const context = question.context !== null && typeof question.context === 'object' ? question.context : null
  if (!RETRY_CAP_KINDS.includes(question.kind) || context?.roleRetryCap !== question.kind) return false
  return typeof context.failures === 'number' && context.failures <= config.limits.roleRetries
}
/** RR-7: the last attempt outcomes after which an answer may retry a task: ones a retry can change. */
const ANSWER_RETRY_OUTCOMES = Object.freeze(['gate-fail', 'verify-fail', 'verify-held', 'no-change', 'infra', 'too-large', 'not-improved', 'crashed', 'aborted', 'integration-conflict'])
const QUESTION_CHARS = 1500
const CONTEXT_CHARS = 3000
/** RR-7: the batched suite runs the snapshot carries. */
const SUITE_RUNS = 3

/**
 * RR-7: the open technical questions an authorized manager may answer, oldest first.
 * @param {object} ctx
 * @returns {object[]}
 */
export function technicalQuestions(ctx) {
  if (!projectAuthorized(ctx.config)) return []
  return listEscalations(ctx).filter((question) => question.status === 'open' && isTechnicalQuestion(question, ctx.config))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
}

/**
 * RR-7: whether a technical question has waited `manager.incidentMinutes` with no review since it was raised: a
 * review is then due at once, not at the next hour. Off at 0 (the default).
 * @param {object} ctx
 * @param {object} state
 * @returns {object | null} the oldest such question
 */
export function incidentDue(ctx, state) {
  const minutes = ctx.config.manager.incidentMinutes ?? 0
  if (minutes <= 0) return null
  const now = ctx.clock.now().getTime()
  const last = Date.parse(state?.manager?.lastAt ?? '')
  return technicalQuestions(ctx).find((question) => {
    const raised = Date.parse(question.createdAt)
    return Number.isFinite(raised) && now - raised >= minutes * 60000 && !(Number.isFinite(last) && last >= raised)
  }) ?? null
}
/** How the manager disposes of the owner's remarks (FLOW.md F9.3); in its prompt only when remarks wait. */
const DISPOSE_TEXT = `\nThe owner's remarks (ownerRemarks in the snapshot) each need exactly one disposition, as an action {"kind":"dispose","feedback":"<remark id>","as":"task|guidance|ruling|no-action","observation":"what you checked","reason":"why this disposition","approach":"for task: what the work must achieve; for guidance: the message to the worker","taskId":"for guidance: the task it concerns","ruling":"for ruling: the rule, in one or two sentences","about":"for ruling: its topic in a few words"}. task: the remark names something to change in the product (the planner is asked for work, citing it). guidance: it concerns one task's work (a running try reads it at once; otherwise its next try). ruling: it states a rule that should hold from now on, for every task it concerns. no-action: nothing needs doing; say why. Look at what the remark is about (its image, the commit it names) before you decide.\n`
/** RR-7: how the manager answers the run's technical questions; in its prompt only when one is open. */
const ANSWER_TEXT = `\nTechnical questions are open (questions in the snapshot). Each was raised for a person, but it is about the run, not the product, and under the project's authorization it is yours. For each, establish the cause from evidence: the question's context, suite.runs (what each batched run measured, the tests it lost, the tests it found flaky), providers (runners whose provider could not serve), the tasks' last attempts, and the files in this checkout. Then answer it: {"kind":"answer","escalation":"<id>","ruling":"the cause and what happens now, in a sentence or two for the owner","effect":"retry|none","observation":"what you checked","reason":"why the answer is true"}. effect retry returns the question's failed or blocked task to ready (it is redone through every gate; your observation and approach, which a retry needs, reach its next brief); use it when the cause is gone or was never the work: a provider that could not serve, a flaky test, an environment fault, a fix that has landed since. effect none closes a question whose cause has cleared or that needs no task change; it is refused while the question's task is failed or blocked, or the hold or provider it asks about still stands (those close by themselves). Never answer by weakening a test, a check or a requirement, and never call a failure flaky without two measurements of the same code that disagree. A plan or audit question says the planner or the auditor stopped after failing several times in a row (its context names the record): read that record (why each run failed) and providers. Answer it with effect none only when the cause was outside the role and is gone, for example its provider could not serve and serves again; a plan question answered gives the planner one more try, an audit question answered closes and the audit runs at its normal interval. When the records show the role's own fault (output that does not parse, a prompt it refuses), leave it open and say why in a note: a person must look. You answer only the first question of a run of failures. When the cause needs work (a flaky test to stabilise, a harness to repair), ask for it with replan, citing the question, and leave the question open. When you cannot establish the cause, leave it open and say why in a note.\n`
const stopped = (ctx, signal) => signal?.aborted || exists(ctx.paths.pause()) || exists(ctx.paths.halt())

/**
 * Why no manager review can run now, whatever the interval: `{ code, message }`, or null when one can
 * (`runManager`'s conditions). `manager --now` refuses with it (section 11.6).
 */
export function managerBlocker(ctx, state) {
  if (!ctx.config.roles.manager) return { code: 'E_PRECONDITION_NO_MANAGER', message: 'no manager is configured: set roles.manager to a runner' }
  const discovery = loadDiscovery(ctx)
  if (discovery && !discovery.approved) return { code: 'E_PRECONDITION_DISCOVERY', message: 'product discovery has no approved plan yet; the manager reviews against the approved plan' }
  if (state.goalMet) return { code: 'E_PRECONDITION_GOAL_MET', message: 'the goal is met: there is nothing for the manager to align' }
  if (stopped(ctx)) return { code: 'E_PRECONDITION_STOPPED', message: 'the supervisor is halted or paused' }
  if (!state.integration) return { code: 'E_PRECONDITION_NO_INTEGRATION', message: 'no work has been integrated yet: the manager reviews the integration branch' }
  return null
}

/**
 * When the next review is due, in epoch milliseconds: the start of the last one plus
 * `manager.intervalMinutes`; null when none is on record.
 */
function nextReviewAt(ctx, state) {
  const last = Date.parse(state?.manager?.lastAt ?? '')
  return Number.isFinite(last) ? last + ctx.config.manager.intervalMinutes * 60000 : null
}

export function managerDue(ctx, state, { force = false } = {}) {
  if (loadDiscovery(ctx) && !loadDiscovery(ctx).approved) return false
  if (!ctx.config.roles.manager || state.goalMet || stopped(ctx)) return false
  // Section 11.6: `manager --now` skips only the interval.
  if (force) return true
  const next = nextReviewAt(ctx, state)
  return next === null || ctx.clock.now().getTime() >= next || incidentDue(ctx, state) !== null
}

/**
 * FLOW.md F22: end each park whose time has come, journaling `task.unparked { taskId }`. The caller holds
 * the supervisor lock.
 * @param {object} ctx
 * @param {object[]} tasks the tasks of the ledger, as loaded
 * @returns {object[]} the same tasks, each one unparked as written
 */
export function unparkDue(ctx, tasks) {
  const now = ctx.clock.now().getTime()
  return tasks.map((task) => {
    if (task.parkedUntil === undefined || Date.parse(task.parkedUntil) > now) return task
    const written = updateTask(ctx, task.id, (t) => { delete t.parkedUntil })
    ctx.journal.append('task.unparked', { taskId: task.id })
    return written
  })
}

export function managerSnapshot(ctx, state) {
  const tasks = loadTasks(ctx)
  const trace = requirementTrace(loadDiscovery(ctx)?.approved, tasks)
  return { lastManagerReview: typeof state.manager?.result === 'object' ? state.manager.result : state.manager?.previousResult ?? null, requirementTrace: trace && {
      withoutFinishedTask: trace.requirements.filter((r) => !r.finished.length).map((r) => r.id),
      unlinkedTasks: trace.unlinked.length,
    }, discovery: discoveryView(ctx), integration: state.integration, holds: state.holds, notices: state.notices,
    reviewQueue: { awaitingReview: tasks.filter((t) => t.status === 'accepted').length,
      limit: ctx.config.humanQueue.maxAwaitingReview, onFull: ctx.config.humanQueue.onFull,
      ...reviewQueueHealth(tasks, ctx.journal.read(), ctx.clock.now().getTime()) },
    missionEvidence: state.missionEvidence ?? null, evidenceFresh: state.missionEvidence?.commit === state.integration && state.missionEvidence?.policyHash === missionHash(ctx.config), runnable: dispatchCandidates(tasks, ctx).map((t) => t.id),
    tasks: tasks.filter((t) => !['merged', 'superseded', 'rejected'].includes(t.status)).slice(0, 100).map((t) => ({
      id: t.id, title: t.title, goal: t.goal, requirements: t.requirements ?? [], status: t.status,
      statusReason: t.statusReason, ...(t.parkedUntil === undefined ? {} : { parkedUntil: t.parkedUntil }), deps: t.deps, alignmentProblems: missionProblems(ctx, t),
      recoveries: state.manager?.recoveries?.[t.id] ?? 0,
      lastAttempts: t.attempts.slice(-3).map((a) => ({ outcome: a.outcome, killReason: a.killReason, feedback: a.feedback?.slice(0, 2000), diagnosis: diagnoseFailure(a.feedback, a) })),
    })), ...incidentDossier(ctx, state) }
}

/**
 * RR-7: what an incident review needs that no worker sees: the open technical questions with their context, the
 * last batched suite runs (what each measured, the tests it lost, what it found flaky, and, RR-8, which tasks it took
 * back out and why), the runners whose provider is out, and the open flaky records. Empty when no technical question
 * is open.
 * @param {object} ctx
 * @param {object} state
 * @returns {{ questions?: object[], suite?: object, providers?: object }}
 */
export function incidentDossier(ctx, state) {
  const questions = technicalQuestions(ctx)
  if (questions.length === 0) return {}
  const cut = (text, chars) => (typeof text === 'string' && text.length > chars ? `${text.slice(0, chars)}…` : text ?? null)
  const runs = ctx.journal.read().filter((event) => event.type === 'batch.result').slice(-SUITE_RUNS)
    .map(({ n, ts, result, tip, green, culprit, commit, reverted, takeBack, reason, measured, flakes, summary }) => ({ n, at: ts, result, tip, green, culprit, commit, reverted, takeBack: takeBack ?? null, reason: reason ?? null, measured, flakes: flakes ?? [], summary }))
  const { green, failing } = batchOf(state)
  return {
    questions: questions.map((question) => ({
      id: question.id, kind: question.kind, taskId: question.taskId, raised: question.createdAt,
      question: cut(question.question, QUESTION_CHARS), recommendation: cut(question.recommendation, QUESTION_CHARS),
      context: cut(JSON.stringify(question.context ?? null), CONTEXT_CHARS),
    })),
    suite: { command: ctx.config.project.regression.cmd || null, green, failing, runs },
    providers: providerRecords(state),
  }
}

export function managerPrompt(ctx, state, evidence = [], outputDir = null, note = null, remarks = [], refresh = null, evidenceWatches = null) {
  const { goal, decisions } = projectTexts(ctx, { role: 'manager' })
  const snapshot = managerSnapshot(ctx, state)
  if (refresh !== null) snapshot.missionRefresh = refresh
  if (evidenceWatches?.enabled) snapshot.evidenceWatches = evidenceWatches
  // FLOW.md F9.3: the owner's remarks waiting for a disposition, their images copied into this checkout.
  if (remarks.length > 0) snapshot.ownerRemarks = remarks
  if (snapshot.discovery) {
    const { phase, revision, elements } = snapshot.discovery
    snapshot.discovery = { phase, revision, elements: elements.map(({ id, state, blockedBy, presentation }) => ({ id, state, blockedBy, presentation })) }
  }
  return `# Hourly mission manager\nYou are the frontier manager of this unattended project. Independently compare the product and current work with the ORIGINAL approved requirements. Inspect actual source and evidence; do not accept an agent's completion claim. Identify scope drift, weakened criteria, inadequate product journeys, repeated ineffective approaches, stale evidence and coordination blockers. You may diagnose in this disposable checkout; all edits are discarded. You cannot accept work, change requirements/tests/config, spend beyond the budget, publish, or undo a user stop.\n\nOriginal goal:\n${goal}\n\nStanding operator decisions:\n${decisions}${note ? `\n\nOperator note (from the human operator, for this review; it does not change the approved requirements):\n${note}` : ''}\n\nSupervisor snapshot:\n${JSON.stringify(snapshot, null, 2)}\n\nCopied evidence in this checkout (verify these yourself):\n${JSON.stringify(evidence)}\n\nAvailable diagnostic check IDs (only these may be requested):\n${JSON.stringify(Object.keys(ctx.config.checks))}\n\nWrite ${outputDir ? join(outputDir, "manager.json") : "manager.json in RATCHET_OUT_DIR"}. If writing is unavailable, return exactly one fenced json block containing the same object. Required format: {"summary":"observed progress and highest risk","actions":[{"kind":"note|replan|prioritize|coach|retry|park|review-check|capacity|present-element|answer","taskId":"task ID or null","observation":"measured fact","reason":"why this action advances an original requirement","approach":"next concrete approach","probe":"configured check ID or null","expect":"pass|fail","priority":0,"runner":"worker runner name","capacity":1,"element":"approved element ID","escalation":"question ID, for answer","ruling":"for answer: the cause and what happens now","effect":"retry|none"}]}. At most ${ctx.config.manager.maxActions} actions.\n${remarks.length > 0 ? DISPOSE_TEXT : ''}${snapshot.questions ? ANSWER_TEXT : ''}Prioritize, coach, retry, park and review-check each require one existing task ID. Use note for general observations. Distinguish observations from hypotheses. Retry requires a registered diagnostic probe with the expected determinate result, a changed approach, and a recoverable failed/blocked task. Do not retry an authorization, integrity, scope or human-decision blocker. Park only ready tasks that should not run before your next review; explain why. A park defers the task to your next review (parkedUntil); it never blocks it or asks a person. Replan asks the planner for scoped work, it does not relax requirements. Use present-element to prepare a concrete client review through its approved preview producer; never fabricate acceptance or ask the client to judge an unfinished/no-evidence result. A capacity action may change a worker capacity by one, within parallel.max, only after a registered telemetry probe reports a fresh observedAt, queueSeconds, waiting, errors and gpuUtil. It cannot invent utilization measurements. For each evidence watch marked stale-source, use replan to request a scoped refresh when none is already pending, carrying the watch refreshGoal and changed paths. For unknown evidence, investigate before requesting a fix. A fresh-source watch covers declared source only; runtime and environment remain untracked. Never claim refresh complete until new evidence is produced and checked. Prefer one targeted fix over another full suite or cosmetic bookkeeping. If no action is justified, return an empty action list.\n`
}

/**
 * @param {object} [options]
 * @param {(taskId: string) => boolean} [options.humanPriority] whether a human set the task's priority while
 *   this review ran (section 11.4): the review's `prioritize` for it is then not applied
 */
export async function applyManagerAction(ctx, action, { state, signal, humanPriority = () => false } = {}) {
  if (stopped(ctx, signal)) return { applied: false, reason: 'stopped' }
  if (!MANAGER_ACTIONS.includes(action.kind)) return { applied: false, reason: 'unsupported action' }
  if (!action.reason?.trim() || !action.observation?.trim()) return { applied: false, reason: 'observation and reason required' }
  if (action.kind === 'dispose') return applyDisposal(ctx, action, { state, signal, by: 'manager' })
  if (action.kind === 'present-element') {
    const prepared = await prepareElementReview(ctx, action.element, { state, signal })
    return { applied: prepared.prepared, ...prepared }
  }
  if (action.kind === 'capacity') {
    if (!ctx.config.roles.worker.includes(action.runner) || !Object.hasOwn(ctx.config.checks, action.probe)) return { applied: false, reason: 'worker runner and registered telemetry probe required' }
    const observed = await ctx.git.withScratch({ commit: state.integration, dir: ctx.paths.scratch({ purpose: 'capacity-probe' }) },
      (cwd) => runStep(ctx, { cmd: action.probe, cwd, timeoutSec: Math.min(30, ctx.config.manager.timeoutSec), signal }))
    const data = observed.evidence?.context
    const age = ctx.clock.now().getTime() - Date.parse(data?.observedAt ?? '')
    if (stopped(ctx, signal) || observed.state !== 'pass' || !data || !Number.isFinite(age) || age < -5000 || age > 60000
      || !['queueSeconds', 'waiting', 'errors', 'gpuUtil'].every((key) => Number.isFinite(data[key]) && data[key] >= 0)
      || data.gpuUtil > 100 || !Number.isInteger(data.waiting) || !Number.isInteger(data.errors)) return { applied: false, reason: 'fresh measured provider telemetry required' }
    const current = runnerSlots(ctx, action.runner).capacity
    const next = data.queueSeconds > 30 || data.errors > 0 ? Math.max(1, current - 1)
      : data.gpuUtil < 60 && data.waiting === 0 && dispatchCandidates(loadTasks(ctx), ctx).length > current ? Math.min(ctx.config.parallel.max, current + 1) : current
    if (action.capacity !== next || next === current) return { applied: false, reason: 'telemetry does not justify that capacity change' }
    const key = ctx.config.runners[action.runner].capacityKey || action.runner
    changeState(ctx, state, (s) => { s.manager.capacity = { ...s.manager.capacity, [key]: { value: next, at: ctx.clock.iso() } } })
    setRunnerCapacity(ctx, action.runner, next)
    return { applied: true, reason: action.reason, capacity: next, telemetry: data }
  }
  if (action.kind === 'note') return { applied: true, reason: action.reason }
  if (action.kind === 'answer') return answerQuestion(ctx, action, { state })
  if (action.kind === 'replan') {
    if (!ctx.config.roles.planner) return { applied: false, reason: 'no planner configured' }
    const guidance = { observation: action.observation, reason: action.reason, approach: action.approach }
    const result = await withActivity(ctx, {
      kind: 'plan', runner: ctx.config.roles.planner, detail: 'planning the next tasks requested by the manager',
    }, () => runPlan(ctx, { state, signal, refill: true, guidance }))
    return { applied: result.admitted > 0, reason: result.detail || result.result, result: result.result, admitted: result.admitted, plan: result.n }
  }
  if (!action.taskId) return { applied: false, reason: `${action.kind} requires an existing task ID` }
  let task
  try { task = loadTask(ctx, action.taskId) } catch { return { applied: false, reason: 'unknown task' } }
  if (action.kind === 'park') {
    if (task.status !== 'ready') return { applied: false, reason: 'only ready tasks may be parked' }
    // FLOW.md F22: the task stays ready and waits for the next review; it is never blocked, nobody is asked.
    const until = new Date(nextReviewAt(ctx, state) ?? ctx.clock.now().getTime() + ctx.config.manager.intervalMinutes * 60000).toISOString()
    updateTask(ctx, task.id, (t) => { t.parkedUntil = until; t.managerAdvice = action })
    ctx.journal.append('task.parked', { taskId: task.id, until, reason: action.reason })
    return { applied: true, reason: action.reason, until }
  }
  const alignment = missionProblems(ctx, task)
  if (alignment.length) return { applied: false, reason: alignment.join('; ') }
  if (action.kind === 'review-check') {
    const reviewed = await reviewCheck(ctx, { task, state, signal })
    if (stopped(ctx, signal)) return { applied: false, reason: 'stopped' }
    const fixed = await runTestFix(ctx, { taskId: task.id, state, signal })
    return { applied: reviewed.verdict !== 'not-due' || fixed.result !== 'not-due', reason: 'protected harness review and repair', review: reviewed.verdict, fix: fixed.result }
  }
  if (action.kind === 'prioritize' || action.kind === 'coach') {
    if (task.status !== 'ready') return { applied: false, reason: 'task is not ready' }
    if (action.kind === 'prioritize' && humanPriority(task.id)) return { applied: false, reason: 'a human set this task’s priority while the review ran' }
    updateTask(ctx, task.id, (t) => {
      if (action.kind === 'prioritize') t.priority = action.priority
      t.managerAdvice = action
    })
    return { applied: true, reason: action.reason }
  }
  const attempts = state.manager?.recoveries?.[task.id] ?? 0
  const previous = task.attempts.at(-1)
  // 'manager-parked': a task an older Ratchet parked by blocking it (FLOW.md F22).
  const safe = task.statusReason === 'manager-parked' || ['gate-fail', 'verify-fail', 'no-change', 'infra', 'too-large'].includes(previous?.outcome)
    && !['trespass', 'halt'].includes(previous?.killReason)
  if (!['failed', 'blocked'].includes(task.status) || !safe || /human|authorization|integrity|scope|dependency/.test(task.statusReason)
      || attempts >= ctx.config.manager.maxRecoveriesPerTask || !action.approach?.trim()) return { applied: false, reason: 'not a recoverable task or retry budget exhausted' }
  if (!Object.hasOwn(ctx.config.checks, action.probe) || !['pass', 'fail'].includes(action.expect)) return { applied: false, reason: 'registered diagnostic probe required' }
  const probe = await ctx.git.withScratch({ commit: state.integration, dir: ctx.paths.scratch({ purpose: 'manager-probe' }) },
    (cwd) => runStep(ctx, { cmd: action.probe, cwd, timeoutSec: ctx.config.manager.timeoutSec, signal }))
  if (stopped(ctx, signal) || probe.state !== action.expect) return { applied: false, reason: `probe ${probe.state}; expected ${action.expect}` }
  if (loadTask(ctx, task.id).updatedAt !== task.updatedAt) return { applied: false, reason: 'task changed during diagnosis; review it again' }
  // Charge before changing the task: interruption may consume a retry, but never grants an extra one.
  changeState(ctx, state, (s) => { s.manager ??= {}; s.manager.recoveries ??= {}; s.manager.recoveries[task.id] = attempts + 1 })
  transitionTask(ctx, task.id, 'ready', { by: 'manager', reason: 'manager-recovery', change: (t) => {
    Object.assign(t, resetForRetry(t)); t.managerAdvice = action
  } })
  return { applied: true, reason: action.reason, diagnostic: { state: probe.state, evidence: probe.evidence ?? null } }
}

/**
 * RR-7: answer a technical question as an authorized operator would with "ratchet decide <id> <answer> [--retry]":
 * the question is resolved by the manager with its ruling, and with `effect: "retry"` its failed or blocked task
 * goes back to ready with the manager's advice in its next brief. A retry is one of the task's
 * `manager.maxRecoveriesPerTask`, charged before the task changes. The ruling is the question's answer, not a
 * standing decision: nothing is added to DECISIONS.md.
 * @param {object} ctx holding the supervisor lock
 * @param {object} action
 * @param {{ state: object }} options
 * @returns {{ applied: boolean, reason: string, escalation?: string, effect?: string }}
 */
function answerQuestion(ctx, action, { state }) {
  if (!projectAuthorized(ctx.config)) return { applied: false, reason: 'the project is not under project authorization: its questions are a person\'s' }
  const question = typeof action.escalation === 'string' ? readEscalation(ctx, action.escalation) : null
  if (question === null || question.status !== 'open') return { applied: false, reason: 'no open question with that id' }
  if (!isTechnicalQuestion(question, ctx.config)) return { applied: false, reason: `a ${question.kind} question is the owner's` }
  const ruling = typeof action.ruling === 'string' ? action.ruling.trim() : ''
  if (ruling === '') return { applied: false, reason: 'an answer needs a ruling' }
  const effect = action.effect === 'retry' ? 'retry' : 'none'
  const words = `${ruling} (answered by the manager: ${action.observation.trim()})`
  let task = null
  if (question.taskId !== null) {
    try { task = loadTask(ctx, question.taskId) } catch { task = null }
  }
  if (effect === 'none') {
    // A question that something still waits on is not closed by words alone: nothing would ask it again.
    if (task !== null && ['failed', 'blocked'].includes(task.status)) return { applied: false, reason: `task ${task.id} is ${task.status}: answer with a retry, or leave the question open for a person` }
    const hold = question.context?.hold
    if (typeof hold === 'string' && (state.holds ?? []).some((entry) => entry.kind === hold)) return { applied: false, reason: `the ${hold} hold it asks about still stands; the question closes by itself when it clears` }
    const provider = question.context?.provider
    if (typeof provider === 'string' && providerRecords(state)[provider] !== undefined) return { applied: false, reason: `${provider} still cannot serve; the question closes by itself when it does` }
    resolveEscalation(ctx, question.id, { answer: words, by: 'manager' })
    return { applied: true, reason: action.reason, escalation: question.id, effect }
  }
  if (question.taskId === null) return { applied: false, reason: `${question.id} is not about a task, so it cannot be answered with a retry` }
  if (task === null) return { applied: false, reason: 'unknown task' }
  if (!['failed', 'blocked'].includes(task.status)) return { applied: false, reason: `task ${task.id} is ${task.status}; only a failed or blocked task is retried` }
  // The rules of the manager's own retry: never past an attempt that tampered, trespassed or left its scope, a
  // halt, a person's or the owner's blocker, or a task out of line with the mission; and a changed approach.
  const previous = task.attempts.at(-1)
  if (previous !== undefined && (!ANSWER_RETRY_OUTCOMES.includes(previous.outcome) || ['trespass', 'halt'].includes(previous.killReason))) {
    return { applied: false, reason: `the last attempt of ${task.id} ended ${previous.outcome}${previous.killReason ? ` (${previous.killReason})` : ''}, which a retry does not answer` }
  }
  if (/human|authorization|integrity|scope|dependency|tamper|trespass|check-missing|contract/.test(task.statusReason ?? '')) return { applied: false, reason: `task ${task.id} is blocked for a reason a retry does not change (${task.statusReason})` }
  const alignment = missionProblems(ctx, task)
  if (alignment.length) return { applied: false, reason: alignment.join('; ') }
  if (!action.approach?.trim()) return { applied: false, reason: 'a retry needs the approach the next try takes' }
  const recoveries = state.manager?.recoveries?.[task.id] ?? 0
  if (recoveries >= ctx.config.manager.maxRecoveriesPerTask) return { applied: false, reason: 'the task\'s recovery budget is spent' }
  changeState(ctx, state, (s) => { s.manager ??= {}; s.manager.recoveries ??= {}; s.manager.recoveries[task.id] = recoveries + 1 })
  resolveEscalation(ctx, question.id, { answer: words, by: 'manager' })
  transitionTask(ctx, task.id, 'ready', { by: 'manager', reason: 'manager-answer', change: (t) => {
    Object.assign(t, resetForRetry(t)); t.managerAdvice = action
  } })
  return { applied: true, reason: action.reason, escalation: question.id, effect }
}

export async function runManager(ctx, { state = loadState(ctx), signal = null, force = false, note = null } = {}) {
  if (!managerDue(ctx, state, { force }) || stopped(ctx, signal) || !state.integration) return null
  // Section 11.4: a priority a human sets while the review runs (task priority takes no lock) is kept.
  const startSeq = lastJournalSeq(ctx.paths)
  let edited = null
  const humanPriority = (taskId) => {
    edited ??= new Set(journalSince(ctx.paths, startSeq).filter((e) => e.type === 'task.edited' && Array.isArray(e.fields) && e.fields.includes('priority')).map((e) => e.taskId))
    return edited.has(taskId)
  }
  // RR-7: a review due because a technical question waits says which.
  const incident = force || nextReviewAt(ctx, state) === null || ctx.clock.now().getTime() >= nextReviewAt(ctx, state) ? null : incidentDue(ctx, state)
  const n = (state.manager?.reviews ?? 0) + 1
  // One instant for the stored state and this copy: a park lasts until the next review is due (FLOW.md F22).
  const startedAt = ctx.clock.iso()
  changeState(ctx, state, (s) => { s.manager = { ...s.manager, previousResult: s.manager?.result ?? null, lastAt: startedAt, reviews: n, recoveries: s.manager?.recoveries ?? {}, result: 'running' } })
  const dir = join(ctx.stateDir, 'manager', String(n))
  let result
  try {
    result = await withActivity(ctx, { kind: 'manager', runner: ctx.config.roles.manager, detail: incident === null ? 'checking mission alignment and recovering blocked work' : `looking into ${incident.id}, a question about the run` }, () => runFreshRole(ctx, {
    role: 'manager', runner: ctx.config.roles.manager, commit: state.integration, output: 'manager', subject: 'prompt',
    recordFile: (name) => join(dir, name), prompt: async ({ cwd, io }) => {
      const copied = []; let total = 0
      let evidenceDir
      for (const proof of Object.values(state.missionEvidence?.requirements ?? {})) for (const check of proof.checks ?? []) for (const artifact of check.evidence?.artifacts ?? []) {
        try {
          if (!artifact.storedPath || total + artifact.bytes > 64 * 1024 * 1024) continue
          const stat = lstatSync(artifact.storedPath)
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== artifact.bytes || stat.size > 64 * 1024 * 1024) continue
          const data = readFileSync(artifact.storedPath)
          if (createHash('sha256').update(data).digest('hex') !== artifact.sha256) continue
          evidenceDir ??= mkdtempSync(join(cwd, '.manager-evidence-'))
          const target = relative(cwd, join(evidenceDir, `${copied.length}-${basename(artifact.storedPath)}`))
          writeFileSync(join(cwd, target), data, { flag: 'wx' })
          total += data.length
          copied.push({ path: target, sha256: artifact.sha256, sourceCommit: state.missionEvidence.commit })
        } catch {}
      }
      const remarks = undisposedFeedback(ctx).map((remark) => {
        let image = null
        try {
          if (remark.image) {
            const data = readFileSync(ctx.paths.fromStateRel(remark.image.file))
            if (createHash('sha256').update(data).digest('hex') === remark.image.sha256) {
              evidenceDir ??= mkdtempSync(join(cwd, '.manager-evidence-'))
              image = relative(cwd, join(evidenceDir, `${remark.id}.${remark.image.type}`))
              writeFileSync(join(cwd, image), data, { flag: 'wx' })
            }
          }
        } catch {}
        return { id: remark.id, on: `${remark.on.kind}:${remark.on.ref}`, at: remark.at, text: remark.text, commit: remark.commit, image }
      })
      return managerPrompt(ctx, state, copied, io.outDir, note, remarks, await missionRefreshPlan(ctx, state), await evidenceWatchPlan(ctx, state))
    }, state, signal,
  }))
  } catch (error) {
    if (/^E_(INTEGRITY|LOCK)/.test(error.code ?? '')) throw error
    result = { state: 'undetermined', reason: 'manager-runtime', detail: String(error.message).slice(0, 2000) }
  }
  const actions = []
  if (result.state === 'ok' && !stopped(ctx, signal)) {
    for (const action of result.value.actions.slice(0, ctx.config.manager.maxActions)) {
      if (stopped(ctx, signal)) break
      let receipt
      try { receipt = await applyManagerAction(ctx, action, { state, signal, humanPriority }) }
      catch (error) {
        if (/^E_(INTEGRITY|LOCK)/.test(error.code ?? '')) throw error
        receipt = { applied: false, reason: String(error.message).slice(0, 2000) }
      }
      actions.push({ action, ...receipt })
      ctx.journal.append('manager.action', { n, action: action.kind, taskId: action.taskId, ...receipt })
    }
  }
  // FLOW.md F9.3: a remark that waits a second review without a disposition is raised to the owner.
  if (result.state === 'ok') {
    for (const remark of countManagerRun(ctx)) {
      addNote(ctx, { from: 'ratchet', text: `The owner's remark ${remark.id} has waited two manager reviews without a disposition: "${remark.text}". Dispose of it with ratchet feedback dispose ${remark.id}, or let the next review do it.` })
    }
  }
  const receipt = {
    n, at: ctx.clock.iso(), state: result.state, reason: result.reason, summary: result.value?.summary ?? result.detail, actions,
    // Section 11.6: a review the human asked for now.
    ...(force ? { forced: true, noteChars: note === null ? 0 : note.length } : {}),
    ...(incident === null ? {} : { incident: incident.id }),
  }
  writeJson(join(dir, 'result.json'), receipt)
  changeState(ctx, state, (s) => { s.manager.result = receipt })
  ctx.journal.append('manager.result', receipt)
  return receipt
}
