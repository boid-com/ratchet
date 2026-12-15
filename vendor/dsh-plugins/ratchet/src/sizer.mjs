/**
 * The sizer review of section 7.8 and the check review of section 7.9.
 *
 * Sizer review: before a task's first attempt, the planner runner judges whether one worker attempt can
 * finish it, whether what it builds on exists, and whether its check can pass at all. A missing
 * prerequisite or a check problem counts only when the supervisor reproduces it, as an audit finding is
 * reproduced (section 7.6). A confirmed check problem blocks the task as `check-broken` (a test fix
 * follows, `testfix.mjs`); a task that is too large, or that lacks a confirmed prerequisite, is blocked as
 * `needs-split`; both without an attempt.
 *
 * Check review: a task whose check failed the same way `sizing.suspectAfter` times since its last human
 * retry or test fix (the failure signature, `sizing.failureSignature`) is asked about once per signature:
 * is the check itself wrong? A `ready` task is reviewed before its next attempt, where the tick asks for
 * the sizer review (`sizingDue` / `reviewSize`); a `failed` one at tick step 13 (`checkReviewsDue` /
 * `reviewCheck`). A blocked worker report naming a specific protected file can also trigger a review.
 */
import { join } from 'node:path'
import { lastJournalEvent } from './attempt.mjs'
import { checkEvidence } from './auditor.mjs'
import { projectTexts, sizerPrompt } from './brief.mjs'
import { buildContractBase, integrationTip } from './contract.mjs'
import { isRatchetError } from './errors.mjs'
import { assertSealed, openEscalations } from './escalations.mjs'
import { ensureDir, listDir, sha256, writeJson } from './fsx.mjs'
import { loadTask, orderTasks, transitionTask } from './ledger.mjs'
import { budgetText, failureSignature, workBudget } from './sizing.mjs'
import { confirmedProblems, markCheckBroken } from './testfix.mjs'
import { runFreshRole } from './verifier.mjs'

/** Status reasons of a `task.status` to `ready` after which earlier failures no longer count (section 7.9). */
export const SUSPECT_RESET_REASONS = Object.freeze(['human-retry', 'test-fixed'])

/**
 * Whether a task still needs its first-dispatch sizer review (section 7.8): `sizing.review` is
 * `first-dispatch`, a planner runner is set, the task has no attempt yet, and no `sizing.result` was
 * journaled for it.
 * @param {object} ctx
 * @param {object} task
 * @returns {boolean}
 */
function firstReviewDue(ctx, task) {
  if (ctx.config.sizing.review !== 'first-dispatch' || ctx.config.roles.planner === null) return false
  if (task.attempts.length > 0) return false
  return lastJournalEvent(ctx, (event) => event.type === 'sizing.result' && event.taskId === task.id) === null
}

/**
 * Whether a task needs a review before its next attempt: its first-dispatch sizer review (section 7.8),
 * or, for a `ready` task, a check review (section 7.9, `checkReviewDue`).
 * @param {object} ctx
 * @param {object} task
 * @returns {boolean}
 */
export function sizingDue(ctx, task) {
  return firstReviewDue(ctx, task) || (task.status === 'ready' && checkReviewDue(ctx, task) !== null)
}

/**
 * Whether a task is suspect and gets a check review (section 7.9): `sizing.suspectAfter` is not 0, a
 * planner runner is set, the task is `ready` or `failed`, and among its attempts since its last human
 * retry or test fix at least `suspectAfter` are `gate-fail`s with the failure signature of the newest of
 * them, for which no check review was made yet. Also consider a worker-blocked task with a specific
 * protected file named as the source of the problem. The report itself does not prove the defect.
 *
 * Reads the ledger first and the journal only when the ledger already shows enough identical failures.
 * @param {object} ctx
 * @param {object} task
 * @returns {{ signature: string, attempts: number[], feedback: string } | null}
 */
export function checkReviewDue(ctx, task) {
  const { sizing, roles, limits } = ctx.config
  const after = sizing.suspectAfter
  if (!(after > 0) || roles.planner === null) return null
  if (task.status === 'blocked' && task.statusReason === 'blocked-report') {
    return reportedCheckProblem(ctx, task)
  }
  if (task.status !== 'ready' && task.status !== 'failed') return null
  const sign = (attempt) => failureSignature(attempt, { checkCmd: task.check.cmd, tailChars: limits.outputTailChars })
  const gateFails = task.attempts.filter((attempt) => attempt.outcome === 'gate-fail')
  if (gateFails.length < after) return null
  const newestOverall = sign(gateFails.at(-1))
  if (newestOverall === null || gateFails.filter((attempt) => sign(attempt) === newestOverall).length < after) return null

  const reset = lastJournalEvent(ctx, (event) => event.type === 'task.status' && event.taskId === task.id && event.to === 'ready' && SUSPECT_RESET_REASONS.includes(event.reason))
  const since = reset === null ? Number.NEGATIVE_INFINITY : Date.parse(reset.ts)
  const recent = gateFails.filter((attempt) => Date.parse(attempt.startedAt) >= since)
  if (recent.length < after) return null
  const newest = recent.at(-1)
  const signature = sign(newest)
  if (signature === null) return null
  const same = recent.filter((attempt) => sign(attempt) === signature)
  if (same.length < after) return null
  const reviewed = lastJournalEvent(ctx, (event) => event.type === 'checkreview.result' && event.taskId === task.id && event.signature === signature)
  if (reviewed !== null) return null
  return { signature, attempts: same.map((attempt) => attempt.n), feedback: newest.feedback ?? '' }
}

/** A worker can request one independent review by naming a concrete protected contract file. */
function reportedCheckProblem(ctx, task) {
  const latest = task.attempts.at(-1)
  if (latest?.outcome !== 'blocked-report') return null
  const pending = openEscalations(ctx, { taskId: task.id, kind: 'task-blocked' })
    .find((issue) => issue.context?.attempt === latest.n)
  const blocker = pending?.context?.blocker
  if (typeof blocker !== 'string') return null
  const mentioned = new Set((blocker.match(/[\w./-]+/g) ?? []).map((word) => word.replace(/^\.\//, '').replace(/\.+$/, '')))
  const named = [...(task.contract?.files ?? []), ...(task.protected ?? [])].filter((path) => mentioned.has(path))
  if (named.length === 0) return null
  const signature = `reported-check:${sha256(JSON.stringify([task.contract?.commit ?? null, task.check.cmd]))}`
  if (lastJournalEvent(ctx, (e) => e.type === 'checkreview.result' && e.taskId === task.id && e.signature === signature)) return null
  const feedback = [blocker, pending.context.request, pending.context.resumeCondition].filter(Boolean).join('\n').slice(0, 8000)
  return { signature, attempts: [latest.n], feedback, reported: true }
}

/**
 * The `failed` and worker-blocked tasks that get a check review at tick step 13 (section 7.9).
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @returns {object[]} in dispatch order
 */
export function checkReviewsDue(ctx, tasks) {
  return orderTasks(tasks.filter((task) => ['failed', 'blocked'].includes(task.status) && checkReviewDue(ctx, task) !== null))
}

/**
 * Check the evidence of the check problems a review reported, in fresh scratch repositories of the
 * contract base, and return the confirmed ones (section 7.9).
 * @param {object} ctx
 * @param {{ commit: string, problems: object[], recordFile: (name: string) => string, signal: AbortSignal | null }} options
 * @returns {Promise<{ confirmed: object[], aborted: boolean }>}
 */
async function confirmCheckProblems(ctx, { commit, problems, recordFile, signal }) {
  if (!problems.some((problem) => problem.evidence.length > 0)) return { confirmed: [], aborted: false }
  const checked = await checkEvidence(ctx, { commit, findings: problems, recordFile: (name) => recordFile(`check-${name}`), signal })
  if (checked.aborted) return { confirmed: [], aborted: true }
  return { confirmed: confirmedProblems(checked, problems), aborted: false }
}

/**
 * Run the review a task needs before its next attempt (`sizingDue`): its first-dispatch sizer review, or
 * a check review.
 * @param {object} ctx
 * @param {{ task: object, state?: object | null, signal?: AbortSignal | null }} options
 * @returns {Promise<{ taskId: string, verdict: string, confirmed: string[], blocked: boolean, checkBroken: boolean, detail: string, aborted: boolean }>}
 *   `verdict` is the reviewer's (`broken-check` whenever a check problem was confirmed), or
 *   `undetermined`; `blocked`: the task is now `blocked` / `needs-split`; `checkBroken`: the task is now
 *   `blocked` / `check-broken`
 */
export async function reviewSize(ctx, { task, state = null, signal = null }) {
  if (!firstReviewDue(ctx, task)) return reviewCheck(ctx, { task, state, signal })
  const runner = ctx.config.roles.planner
  const dir = ensureDir(ctx.paths.evidence(task.id, 0, 'sizing'))
  const recordFile = (name) => join(dir, name)
  const record = (verdict, fields = {}) => {
    const entry = { taskId: task.id, verdict, confirmed: [], estimate: null, ...fields }
    ctx.journal.append('sizing.result', entry)
    writeJson(recordFile('result.json'), { at: ctx.clock.iso(), runner, ...entry })
    return entry
  }
  const done = (entry, extra = {}) => ({ taskId: task.id, verdict: entry.verdict, confirmed: entry.confirmed, blocked: false, checkBroken: false, detail: entry.detail ?? '', aborted: false, ...extra })
  const interrupted = (detail) => ({ taskId: task.id, verdict: 'undetermined', confirmed: [], blocked: false, checkBroken: false, detail, aborted: true })

  let role
  let contractCommit
  try {
    const tip = await integrationTip(ctx)
    const base = await buildContractBase(ctx, { task, base: tip })
    // A contract that collides with the tip is the attempt's to report (outcome contract-conflict).
    if (base.conflict) return done(record('undetermined', { detail: base.detail }))
    contractCommit = base.commit
    const goal = projectTexts(ctx).goal
    const budget = ctx.config.roles.worker.length === 0
      ? ''
      : budgetText(workBudget(ctx, { runner: ctx.config.roles.worker[task.tier] ?? ctx.config.roles.worker[0] }), { attemptSeconds: ctx.config.limits.attemptSeconds, audience: 'planner' })
    role = await runFreshRole(ctx, {
      role: 'planner',
      runner,
      commit: contractCommit,
      output: 'sizing',
      purpose: 'sizing',
      taskId: task.id,
      attempt: 0,
      recordFile,
      state,
      signal,
      prompt: () => sizerPrompt({ goal, task, budget }),
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return done(record('undetermined', { detail: `git failed: ${error.message}` }))
  }
  if (role.aborted) return interrupted(role.detail)
  // A review that could not run or be read lets the task run: sizing must never stop work on its own failure.
  if (role.state !== 'ok') return done(record('undetermined', { detail: role.detail }))

  const { verdict, estimate, reason, prerequisites, checkProblems } = role.value
  let confirmed = []
  if (prerequisites.length > 0) {
    const checked = await checkEvidence(ctx, { commit: contractCommit, findings: prerequisites, recordFile, signal })
    if (checked.aborted) return interrupted('interrupted while the prerequisites were checked')
    confirmed = checked.findings.filter((finding) => finding.supported).map((finding) => finding.claim)
  }
  const broken = await confirmCheckProblems(ctx, { commit: contractCommit, problems: checkProblems, recordFile, signal })
  if (broken.aborted) return interrupted('interrupted while the check problems were checked')
  // The evidence commands ran project code: the manifest is verified before anything they confirmed counts.
  if (prerequisites.length > 0 || checkProblems.length > 0) assertSealed(ctx, 'the sizer review\'s evidence commands ran')
  const entry = record(verdict, { confirmed, estimate: estimate.toolCalls, detail: reason, checkProblems: broken.confirmed.map((problem) => problem.claim) })

  // Section 7.9: a check that cannot pass is mended by a test fix; a split would not help.
  if (broken.confirmed.length > 0) {
    const current = loadTask(ctx, task.id)
    if (current.status !== 'ready') return done(entry)
    markCheckBroken(ctx, current, { by: 'sizing', problems: broken.confirmed })
    return done(entry, { verdict: 'broken-check', checkBroken: true, detail: `its check cannot pass: ${broken.confirmed.map((problem) => problem.claim).join('; ')}` })
  }
  const block = verdict === 'too-large' || confirmed.length > 0
  if (!block) return done(entry)
  const current = loadTask(ctx, task.id)
  if (current.status !== 'ready') return done(entry)
  transitionTask(ctx, task.id, 'blocked', { reason: 'needs-split' })
  const why = verdict === 'too-large' ? `too large for one attempt${reason ? `: ${reason}` : ''}` : `missing prerequisites: ${confirmed.join('; ')}`
  return done(entry, { blocked: true, detail: why })
}

/**
 * The prompt of a check review (section 7.9).
 * @param {{ goal: string, task: object, signature: string, feedback: string, failures: number }} input
 * @returns {string}
 */
export function checkReviewPrompt({ goal, task, signature, feedback, failures, reported = false }) {
  const fence = (label, text) => `----- ${label} -----\n${String(text).replace(/\s+$/, '')}\n----- end of ${label} -----`
  return `${[
    '# Check review',
    `You review one task's check in an unattended run supervised by ratchet. ${reported ? 'A worker reported that a named protected file prevents the check from running. Treat its report as unverified evidence.' : `Workers have now failed this task's check ${failures} times in exactly the same way.`} Before another worker tries, decide whether the check itself is wrong: whether it can pass at all, however the task is done. This directory is the project as the worker receives it, with the task's contract test files. Read the contract files and every file they import, and check that each call the check makes can be satisfied by the code it calls. Workers may not change protected files (the contract files and the helpers they use), so a mistake there can never be repaired by a worker. You do not implement anything.`,
    '## The goal of the project',
    fence('GOAL.md', goal),
    '## The task',
    [
      `${task.id}: ${task.title}`,
      `Goal: ${task.goal}`,
      ...(task.acceptance.length === 0 ? [] : ['Acceptance:', ...task.acceptance.map((line) => `- ${line}`)]),
      `Check: \`${task.check.cmd}\``,
      ...(task.contract?.files?.length > 0 ? [`Contract files: ${task.contract.files.join(', ')}`] : []),
      ...(task.scope.length > 0 ? [`The worker may change: ${task.scope.join(', ')}`] : []),
    ].join('\n'),
    '## How the check failed',
    reported ? 'The worker reported the following blocker. Reproduce it independently.' : [`Every one of those failures came down to this line (digits shown as #):`, '', `    ${signature}`, '', 'The last failure, as the worker was told:'].join('\n'),
    fence('feedback', feedback || '(none)'),
    '## Your answer',
    [
      'Write checkreview.json in the directory named by the environment variable RATCHET_OUT_DIR:',
      '',
      '{ "verdict": "broken-check" | "check-ok", "reason": "...",',
      '  "checkProblems": [ { "claim": "...", "files": ["tests/helper.ts"], "evidence": [ { "type": "cmd", "cmd": "...", "expect": "fail" } ] } ] }',
      '',
      '- "broken-check": the check cannot pass however the task is done, because protected code it relies on cannot do what it asks (a helper that does not accept the arguments the test passes, a wait for a state the helper never matches, a screen the test expects that the project never reaches by the route the test takes). List each problem, with "files" naming the protected files at fault.',
      '- Each problem needs a command that shows it: run in a fresh copy of this directory, it must exit non-zero and print a line starting with RATCHET-VIOLATION: that states what the protected code does and what the check needs. A problem whose command does not do that is ignored.',
      '- "check-ok": the check can pass once the task is done; the workers\' changes were what went wrong. Say why in "reason".',
    ].join('\n'),
  ].join('\n\n')}\n`
}

/**
 * The number of the next check review record of a task (`evidence/<taskId>/0/checkreview-<k>/`).
 * @param {object} ctx
 * @param {string} taskId
 * @returns {number}
 */
function nextCheckReview(ctx, taskId) {
  const taken = listDir(ctx.paths.evidenceDir(taskId, 0)).map((name) => /^checkreview-([1-9]\d{0,8})$/.exec(name)).filter(Boolean).map((match) => Number(match[1]))
  return taken.reduce((highest, k) => Math.max(highest, k), 0) + 1
}

/**
 * Run the check review of a suspect task (section 7.9) and act on it: a confirmed problem blocks the task
 * as `check-broken` with a test fix due; anything else leaves it as it was. Journals
 * `checkreview.result { taskId, signature, verdict, confirmed }` once per task and signature, whatever
 * came of the review, so that a review that cannot run is not asked for again.
 * @param {object} ctx
 * @param {{ task: object, state?: object | null, signal?: AbortSignal | null }} options
 * @returns {Promise<{ taskId: string, verdict: string, confirmed: string[], blocked: boolean, checkBroken: boolean, detail: string, aborted: boolean }>}
 *   `verdict`: the reviewer's, `undetermined`, or `not-due` when the task is not suspect
 */
export async function reviewCheck(ctx, { task, state = null, signal = null }) {
  const out = (verdict, extra = {}) => ({ taskId: task.id, verdict, confirmed: [], blocked: false, checkBroken: false, detail: '', aborted: false, ...extra })
  const suspect = checkReviewDue(ctx, task)
  if (suspect === null) return out('not-due')
  const runner = ctx.config.roles.planner
  const dir = ensureDir(ctx.paths.evidence(task.id, 0, `checkreview-${nextCheckReview(ctx, task.id)}`))
  const recordFile = (name) => join(dir, name)
  const { signature } = suspect
  const record = (verdict, { confirmed = [], detail = '' } = {}) => {
    ctx.journal.append('checkreview.result', { taskId: task.id, signature, verdict, confirmed })
    writeJson(recordFile('result.json'), { at: ctx.clock.iso(), runner, taskId: task.id, signature, attempts: suspect.attempts, verdict, confirmed, detail })
    return out(verdict, { confirmed, detail })
  }

  let role
  let contractCommit
  try {
    const tip = await integrationTip(ctx)
    const base = await buildContractBase(ctx, { task, base: tip })
    if (base.conflict) return record('undetermined', { detail: base.detail })
    contractCommit = base.commit
    const goal = projectTexts(ctx).goal
    role = await runFreshRole(ctx, {
      role: 'planner',
      runner,
      commit: contractCommit,
      output: 'checkreview',
      purpose: 'checkreview',
      taskId: task.id,
      attempt: 0,
      recordFile,
      state,
      signal,
      prompt: () => checkReviewPrompt({ goal, task, signature, feedback: suspect.feedback, failures: suspect.attempts.length, reported: suspect.reported }),
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return record('undetermined', { detail: `git failed: ${error.message}` })
  }
  if (role.aborted) return out('undetermined', { detail: role.detail, aborted: true })
  // A review that could not run or be read leaves the task as it was.
  if (role.state !== 'ok') return record('undetermined', { detail: role.detail })

  const { verdict, reason, checkProblems } = role.value
  const broken = await confirmCheckProblems(ctx, { commit: contractCommit, problems: checkProblems, recordFile, signal })
  if (broken.aborted) return out('undetermined', { detail: 'interrupted while the check problems were checked', aborted: true })
  if (checkProblems.length > 0) assertSealed(ctx, 'the check review\'s evidence commands ran')
  const claims = broken.confirmed.map((problem) => problem.claim)
  const result = record(verdict, { confirmed: claims, detail: reason })
  if (claims.length === 0) return result
  const current = loadTask(ctx, task.id)
  if (current.status !== 'ready' && current.status !== 'failed' && !(suspect.reported && current.status === 'blocked' && current.statusReason === 'blocked-report')) return result
  markCheckBroken(ctx, current, { by: 'check-review', signature, problems: broken.confirmed })
  return { ...result, verdict: 'broken-check', checkBroken: true, detail: `its check cannot pass: ${claims.join('; ')}` }
}
