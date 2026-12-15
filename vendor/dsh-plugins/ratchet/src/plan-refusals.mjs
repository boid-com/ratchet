/**
 * Plans whose tasks the contract gate refused (FLOW.md F16, FL-16). Such a plan worked as a plan: the planner
 * read the goal and wrote tasks; the gate refused them. It is not a runner failure (`limits.roleRetries`
 * counts those: no output, unreadable output, a crash, git). Refused plans are counted on their own, one per
 * plan however many dependents fell with its tasks, in sealed state (`planRefusals`); `plan.maxRefusedPlans`
 * of them in a row put one question to the owner, saying which tasks were refused, how often and why, and
 * automatic planning waits for the answer. Only a plan that admits work, the owner's answer, or
 * `ratchet resume` starts the count again. Admission is untouched: a refused task stays refused.
 */
import { openEscalation, openEscalations, resolveEscalation } from './escalations.mjs'
import { changeState } from './regression.mjs'

/** Characters of a refusal's detail kept in the state and shown in the question. */
const DETAIL_CHARS = 300

/**
 * @param {string} reason a contract gate result
 * @returns {boolean} whether the task fell only because a task it depends on was refused or withdrawn
 */
export function isDependentRefusal(reason) {
  return String(reason).startsWith('dependency-')
}

/**
 * Whether the owner is being asked about refused plans: automatic planning waits for the answer.
 * @param {object} ctx
 * @param {object} state
 * @returns {boolean}
 */
export function refusalsAsked(ctx, state) {
  const asked = state.planRefusals?.asked ?? null
  return typeof asked === 'string' && openEscalations(ctx, { kind: 'plan-refused' }).some((escalation) => escalation.id === asked)
}

/**
 * The owner answered the question about refused plans: the count starts again (F16.3). Called before a plan.
 * @param {object} ctx
 * @param {object} state
 * @returns {void}
 */
export function settleAnsweredRefusals(ctx, state) {
  const asked = state.planRefusals?.asked
  if (typeof asked !== 'string' || refusalsAsked(ctx, state)) return
  changeState(ctx, state, (stored) => {
    delete stored.planRefusals
  })
}

/**
 * A plan admitted work (F16.1): the count starts again, and a question still open about refused plans is
 * answered by it.
 * @param {object} ctx
 * @param {object} state
 * @param {number} n the plan
 * @returns {void}
 */
export function clearRefusals(ctx, state, n) {
  if (state.planRefusals === undefined || state.planRefusals === null) return
  if (refusalsAsked(ctx, state)) resolveEscalation(ctx, state.planRefusals.asked, { answer: `Plan ${n} admitted work.`, by: 'ratchet' })
  changeState(ctx, state, (stored) => {
    delete stored.planRefusals
  })
}

/**
 * The owner's question at the bound (F16.3): which tasks were refused, how often and why. Nothing about the
 * runner, which worked.
 * @param {{ plans: { n: number, roots: { taskId: string, title: string, reason: string, detail: string }[], dependents: number }[] }} refusals
 * @returns {string}
 */
function refusalQuestion({ plans }) {
  const numbers = plans.map((plan) => plan.n).join(', ')
  const roots = plans.flatMap((plan) => plan.roots.map((root) => ({ ...root, n: plan.n })))
  const dependents = plans.reduce((sum, plan) => sum + plan.dependents, 0)
  const byReason = new Map()
  for (const root of roots) byReason.set(root.reason, { count: (byReason.get(root.reason)?.count ?? 0) + 1, detail: root.detail })
  const reasons = [...byReason].map(([reason, { count, detail }]) => `${reason}, ${count} time${count === 1 ? '' : 's'}${detail === '' ? '' : ` (newest: ${detail})`}`).join('; ')
  const tasks = roots.map((root) => `${root.taskId} "${root.title}" (plan ${root.n}, ${root.reason})`).join(', ')
  return `The last ${plans.length} plans (${numbers}) admitted nothing: the planner wrote tasks, and the contract gate refused them. Refused for their own reasons: ${tasks}. By reason: ${reasons}.${dependents === 0 ? '' : ` ${dependents} more task${dependents === 1 ? '' : 's'} fell with them as dependents.`} Each plan was shown the reasons of the plans before it. What should the planner be told?`
}

/**
 * Count a plan whose tasks the contract gate refused (F16.1), and ask the owner at the bound (F16.3). The
 * caller holds the supervisor lock.
 * @param {object} ctx
 * @param {object} state
 * @param {{ n: number, results: { taskId: string | null, title: string, result: string, detail: string }[], signal?: AbortSignal | null }} plan
 * @returns {Promise<{ count: number, escalation: object | null }>}
 */
export async function noteRefusedPlan(ctx, state, { n, results, signal = null }) {
  const roots = results.filter((entry) => !isDependentRefusal(entry.result)).map((entry) => ({
    taskId: entry.taskId ?? `#${entry.index}`, title: String(entry.title).replace(/\s+/g, ' ').slice(0, 120), reason: entry.result, detail: String(entry.detail ?? '').replace(/\s+/g, ' ').slice(0, DETAIL_CHARS),
  }))
  const dependents = results.length - roots.length
  const bound = ctx.config.plan.maxRefusedPlans
  const previous = state.planRefusals ?? { count: 0, plans: [] }
  const count = previous.count + 1
  const plans = [...previous.plans, { n, roots, dependents }].slice(-bound)
  changeState(ctx, state, (stored) => {
    stored.planRefusals = { ...(typeof previous.asked === 'string' ? { asked: previous.asked } : {}), count, plans }
  })
  ctx.journal.append('plan.refused', { n, count, roots: roots.map((root) => root.taskId), dependents })
  if (count < bound || refusalsAsked(ctx, state)) return { count, escalation: null }
  const escalation = await openEscalation(ctx, {
    kind: 'plan-refused',
    taskId: null,
    question: refusalQuestion({ plans }),
    recommendation: 'Tell the planner what it keeps getting wrong: ratchet decide <id> "<what to do instead>". The next plan reads your answer; automatic planning waits for it. ratchet plan --guidance "<text>" runs one plan now; ratchet resume lets planning go on without an answer. The refused tasks stay refused.',
    context: { planRefused: true, plans, count },
    signal,
  })
  changeState(ctx, state, (stored) => {
    stored.planRefusals = { ...stored.planRefusals, asked: escalation.id }
  })
  return { count, escalation }
}
