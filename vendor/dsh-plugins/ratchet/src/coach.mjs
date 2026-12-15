/**
 * Coaching a retry (DESIGN.md section 6.5): before an attempt whose task's previous attempt failed, a
 * fresh-context coach (usually the frontier runner) reads the task, the previous attempt's feedback and
 * the diff of its candidate, and writes a diagnosis, an approach, the files to change and whether to
 * continue from the previous candidate. The advice goes into the worker's brief; the gates still decide.
 */
import { lastJournalEvent } from './attempt.mjs'
import { block, projectTexts } from './brief.mjs'
import { writeJson } from './fsx.mjs'
import { FAILED_OUTCOMES } from './ledger.mjs'
import { budgetText, workBudget } from './sizing.mjs'
import { runFreshRole } from './verifier.mjs'

/** Outcomes after which the next attempt is coached: counted failures except a trespass, and a verify-fail. */
export const COACHED_AFTER = Object.freeze([...FAILED_OUTCOMES.filter((outcome) => outcome !== 'trespass'), 'verify-fail'])

/** Status reasons that start a task's count of coachings again: a human retry, a split, a test fix. */
const FRESH_STARTS = Object.freeze(['human-retry', 'split', 'test-fixed'])

/** The longest diff the coach is shown, in characters. */
export const MAX_DIFF_CHARS = 60000

/**
 * Whether the next attempt of a task is coached (section 6.5): a coach is configured, the previous attempt
 * failed, and the task has had fewer than `coach.maxPerTask` coachings since it last started fresh.
 * @param {object} ctx
 * @param {object} task the task record before the attempt
 * @returns {boolean}
 */
export function coachDue(ctx, task) {
  if (ctx.config.roles.coach === null || ctx.config.roles.coach === undefined) return false
  const previous = task.attempts.at(-1)
  if (previous === undefined || !COACHED_AFTER.includes(previous.outcome)) return false
  const fresh = lastJournalEvent(ctx, (event) => event.type === 'task.status' && event.taskId === task.id && event.to === 'ready' && FRESH_STARTS.includes(event.reason))
  const since = fresh === null ? null : Date.parse(fresh.ts)
  const coached = task.attempts.filter((attempt) => attempt.coaching !== undefined && attempt.coaching !== null
    && (since === null || !Number.isFinite(since) || Date.parse(attempt.startedAt) > since)).length
  return coached < ctx.config.coach.maxPerTask
}

/**
 * The coach's prompt (section 6.5).
 * @param {{ goal: string, decisions: string, task: object, outcome: string, feedback: string, diff: string, diffTruncated: boolean, budget: string, onPrevious: boolean,
 *   start?: { carry: 'as-is' | 'replayed' | 'conflict' | 'gone' | 'none', paths?: string[], always?: boolean, earlier?: boolean } }} input `start` (RR-11):
 *   what the worker's directory can start from, as `coachStart` finds it; the default is the last attempt's candidate
 *   as it is, when the answer asks for it
 * @returns {string}
 */
export function coachPrompt({ goal, decisions, task, outcome, feedback, diff, diffTruncated, budget, onPrevious, start = { carry: 'as-is' } }) {
  return `${[
    '# Coaching a retry',
    `You coach a worker in an unattended run supervised by ratchet. The worker is a smaller local model. Its last attempt at the task below did not pass (outcome: ${outcome}). Another attempt starts after you. Work out why it failed and tell the worker how to succeed. You do not write the code yourself: anything you change in this directory is discarded.`,
    start.earlier && (start.carry === 'as-is' || start.carry === 'replayed')
      ? "This directory holds the project with an earlier attempt's changes applied (the last attempt left none), as the worker can get them, so you can read what was done and run commands to see what fails."
      : onPrevious
        ? `This directory holds the project with the previous attempt's changes applied, so you can read what it did and run commands to see what fails.${DIRECTORY_NOTES[start.carry] ?? ''}`
        : 'This directory holds the project as the next attempt will start from it; the previous attempt\'s changes are in the diff below.',
    '## The goal of the project',
    block('GOAL.md', goal),
    '## Standing decisions',
    decisions.trim() === '' ? 'No human decisions are recorded yet.' : block('DECISIONS.md', decisions),
    '## The task',
    [
      `${task.id}: ${task.title}`,
      `Goal: ${task.goal}`,
      ...(task.acceptance.length === 0 ? [] : ['Acceptance:', ...task.acceptance.map((line) => `- ${line}`)]),
      `Check (it decides whether the task is done): \`${task.check.cmd}\``,
      ...(task.contract?.files?.length > 0 ? [`Its test files (the worker cannot change them): ${task.contract.files.join(', ')}`] : []),
      ...(task.scope.length > 0 ? [`The worker may change only: ${task.scope.join(', ')}`] : []),
    ].join('\n'),
    '## What the supervisor told the worker about its last attempt',
    feedback.trim() === '' ? 'Nothing beyond the outcome.' : block('feedback', feedback),
    '## The changes the last attempt made',
    diff.trim() === '' ? 'None.' : `${block('diff', diff)}${diffTruncated ? '\n(The diff was cut short.)' : ''}`,
    ...(budget === '' ? [] : ['## How much one worker attempt can do', budget]),
    '## Diagnosis discipline',
    'Separate observed facts from hypotheses. First choose a small discriminating probe using the installed APIs. Do not repeat a failed approach with cosmetic command changes. A successful tool envelope or summary is not a passing job; inspect process status and fatal diagnostics. If evidence identifies a broken protected test, report that instead of modifying healthy product code.',
    '## Your advice',
    [
      'Write coach.json in the directory named by the environment variable RATCHET_OUT_DIR:',
      '',
      '{ "diagnosis": "why the last attempt failed, in two or three sentences",',
      '  "approach": "what the next attempt should do, step by step, concretely",',
      '  "files": ["the files to change"],',
      '  "startFrom": "previous" | "fresh" }',
      '',
      startFromLine(start),
      '- Be specific: name functions, values and the failing assertion. The worker has a limited budget; an approach it can finish in one attempt is worth more than a complete one.',
      '- Do not suggest changing the test files or anything outside the task\'s scope: the worker cannot.',
    ].join('\n'),
  ].join('\n\n')}\n`
}

/** RR-11: what the coach's directory is, beyond the previous attempt's changes, by what the worker can start from. */
const DIRECTORY_NOTES = Object.freeze({
  replayed: ' The project changed since that attempt: the changes are shown here applied on top of what it is now, as the worker can get them.',
  conflict: ' It is the project as that attempt saw it: what changed since is not in it.',
  gone: ' It is the project as that attempt saw it: what changed since is not in it.',
})

/**
 * RR-11: the line of the coach's prompt about `startFrom`, true to what the worker's directory will hold. Before, the
 * prompt always offered "previous", also when the integration tip had moved and the worker would start without the
 * last attempt's files whatever the coach answered.
 * @param {{ carry: 'as-is' | 'replayed' | 'conflict' | 'gone' | 'none', paths?: string[], always?: boolean, earlier?: boolean }} start
 *   `earlier`: the changes that can be carried are an earlier attempt's (the last one left none)
 * @returns {string}
 */
function startFromLine({ carry, paths = [], always = false, earlier = false }) {
  const without = "Whatever you answer, the next attempt starts from the project without them: nothing an earlier attempt wrote will be in the worker's directory. So describe everything the finished change must contain, and never tell the worker that a file or a change of an earlier attempt is already there."
  const lostOnes = earlier ? "an earlier attempt's changes (the last attempt left none)" : "the last attempt's changes"
  if (carry === 'conflict') {
    const where = paths.length === 0 ? '' : ` (they conflict in ${paths.slice(0, 8).join(', ')}${paths.length > 8 ? ` and ${paths.length - 8} more` : ''})`
    return `- "startFrom": the project changed since, and ${lostOnes} do not apply on top of what it is now${where}. ${without}`
  }
  if (carry === 'gone') return `- "startFrom": ${lostOnes} cannot be carried over. ${without}`
  if (carry === 'none') {
    return '- "startFrom": the last attempt left no changes to continue from. Whatever you answer, the next attempt starts from the project without them: describe everything the finished change must contain.'
  }
  const whose = earlier ? "an earlier attempt's changes (the last attempt left none)" : "the last attempt's changes"
  const choice = earlier
    ? `- "startFrom": "previous" when ${whose} are mostly right and the next attempt should continue from them; "fresh" when it should start again from the project without them.`
    : '- "startFrom": "previous" when the last attempt\'s changes are mostly right and the next attempt should continue from them; "fresh" when it should start again from the project without them.'
  const onTop = carry === 'replayed' ? ` The project changed since that attempt; its changes apply on top of what it is now, and that is how the worker gets them.` : ''
  if (always) {
    return `- "startFrom": this run continues from ${whose} whenever they can be carried over, and they can: the worker's directory will hold them whatever you answer.${onTop} Answer "previous" when they are mostly right; with "fresh", say in the approach what the worker must undo first.`
  }
  return `${choice}${onTop}`
}

/**
 * What the coach is told about the start of the next attempt, from `contract.previousStart`.
 * @param {{ carried: boolean, replayed?: boolean, attempt?: number, why?: string, paths?: string[] } | null} carry
 * @param {boolean} always `attempts.retryFrom: "previous"`
 * @param {number | null} [last] the number of the last attempt: carried changes of another are an earlier attempt's
 * @returns {{ carry: 'as-is' | 'replayed' | 'conflict' | 'gone' | 'none', paths: string[], always: boolean, earlier: boolean }}
 */
export function coachStart(carry, always, last = null) {
  if (carry === null) return { carry: 'as-is', paths: [], always, earlier: false }
  if (carry.carried) return { carry: carry.replayed ? 'replayed' : 'as-is', paths: [], always, earlier: last !== null && carry.attempt !== last }
  const kind = carry.why === 'none' ? 'none' : carry.why === 'conflict' ? 'conflict' : 'gone'
  return { carry: kind, paths: carry.paths ?? [], always, earlier: kind !== 'none' && last !== null && Number.isInteger(carry.attempt) && carry.attempt !== last }
}

/**
 * The brief's section with the coach's advice (section 8.1 item 5).
 * @param {{ diagnosis: string, approach: string, files: string[] }} advice
 * @returns {string}
 */
export function adviceSection(advice) {
  return [
    '## Advice for this attempt',
    'A reviewer looked at the last attempt and suggests the following. It is advice: the check still decides, and you may find a better way.',
    `Why the last attempt failed: ${advice.diagnosis.trim()}`,
    `What to do: ${advice.approach.trim()}`,
    ...(advice.files.length > 0 ? [`Files to change: ${advice.files.join(', ')}`] : []),
  ].join('\n\n')
}

/**
 * Run the coach for one attempt (section 6.5).
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.task the task record before the attempt
 * @param {number} options.attempt the number of the attempt being coached
 * @param {string} options.base the integration tip the attempt is built on
 * @param {object | null} [options.carry] `contract.previousStart(...)` for this attempt (RR-11): the coach reads the
 *   previous attempt's changes as the worker can get them, and its prompt says which start that is
 * @param {boolean} [options.always] `attempts.retryFrom: "previous"`: the start does not depend on the answer
 * @param {object | null} [options.state]
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ diagnosis: string, approach: string, files: string[], startFrom: 'previous' | 'fresh', runner: string } | null>}
 *   null when the coach did not run or wrote nothing usable
 */
export async function runCoach(ctx, { task, attempt, base, carry = null, always = false, state = null, signal = null }) {
  const runner = ctx.config.roles.coach
  const previous = task.attempts.at(-1)
  const candidate = previous?.commit ? await ctx.git.resolveCommit(previous.commit) : null
  const from = previous?.contractBase ? await ctx.git.resolveCommit(previous.contractBase) : null
  let diff = ''
  let diffTruncated = false
  if (candidate !== null && from !== null) {
    const patch = await ctx.git.diffPatch(from, candidate, { maxBytes: MAX_DIFF_CHARS * 2 })
    diff = patch.patch.slice(0, MAX_DIFF_CHARS)
    diffTruncated = patch.truncated || patch.patch.length > MAX_DIFF_CHARS
  }
  const { goal, decisions } = projectTexts(ctx, { task, role: 'coach' })
  const workerRunner = ctx.config.roles.worker[Math.min(task.tier, ctx.config.roles.worker.length - 1)] ?? null
  const budget = workerRunner === null ? '' : budgetText(workBudget(ctx, { runner: workerRunner }), { attemptSeconds: ctx.config.limits.attemptSeconds, audience: 'planner' })
  const recordFile = (name) => ctx.paths.evidence(task.id, attempt, name)
  const role = await runFreshRole(ctx, {
    role: 'coach',
    runner,
    // The previous attempt's changes as the worker can get them (on the tip, when it moved), else as they were made.
    commit: carry?.carried === true ? carry.commit : candidate ?? base,
    output: 'coach',
    purpose: 'coach',
    taskId: task.id,
    attempt,
    recordFile,
    state,
    signal,
    prompt: () => coachPrompt({
      goal,
      decisions,
      task,
      outcome: previous.outcome,
      feedback: typeof previous.feedback === 'string' ? previous.feedback : '',
      diff,
      diffTruncated,
      budget,
      onPrevious: candidate !== null,
      start: carry === null && candidate === null ? { carry: 'none', paths: [], always, earlier: false } : coachStart(carry, always, previous.n),
    }),
  })
  const result = role.blocked !== null ? 'blocked' : role.aborted ? 'aborted' : role.state
  if (role.state !== 'ok') {
    ctx.journal.append('coach.result', { taskId: task.id, attempt, runner, result, startFrom: null, files: [], detail: role.detail })
    return null
  }
  const advice = { ...role.value, runner }
  writeJson(recordFile('coach.json'), advice)
  ctx.journal.append('coach.result', { taskId: task.id, attempt, runner, result: 'ok', startFrom: advice.startFrom, files: advice.files })
  return advice
}
