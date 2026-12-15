/**
 * "The goal is met", said by an empty plan (FLOW.md F12, FL-12). With `goalClaims.mode: "check"` a plan that
 * proposes no task is not a planner failure: it is a claim, checked against what Ratchet knows. The
 * requirement audit (FL-4) is run without its auditor; where requirements are not working yet, the next plan
 * is asked for exactly those, by id, at most `goalClaims.handbacks` times in a row; where none is left, or the
 * project states no requirement, the owner is asked plainly whether the goal is met. A claim never accepts
 * anything and never marks a requirement met.
 */
import { amendEscalation, openEscalations, openEscalation, resolveEscalation } from './escalations.mjs'
import { readRun, runRequirementAudit } from './requirement-audit.mjs'
import { changeState } from './regression.mjs'
import { linkCandidates, linksOn } from './links.mjs'

/** Requirements a planner's prompt names in full, and the statements of each. */
const PROMPT_REQUIREMENTS = 10
const PROMPT_STATEMENTS = 6
/** Characters of one statement in the prompt. */
const STATEMENT_CHARS = 200

/** Keep the audit behind a replan visible when its empty answer reaches the owner (T1-4). */
function replanWords(findings) {
  if (findings === null) return ''
  const lines = (findings.findings ?? []).slice(0, 8).map((finding) => {
    const claim = String(finding.claim ?? '').replace(/\s+/g, ' ').slice(0, 800)
    const evidence = (finding.evidence ?? []).flatMap((item) => item.violations ?? []).slice(0, 6)
      .map((line) => String(line).replace(/\s+/g, ' ').slice(0, 400))
    return `- ${claim}${evidence.length === 0 ? '' : ` Reproduced: ${evidence.join('; ')}`}`
  })
  return `\n\nThe audit that requested replanning (${findings.n}) reported:\n${lines.join('\n')}`
}

/**
 * @param {object} config
 * @returns {boolean} whether an empty plan is a claim to check (`goalClaims.mode: "check"`)
 */
export function claimsOn(config) {
  return config.goalClaims?.mode === 'check'
}

/**
 * Whether the owner is being asked about a claim: automatic planning waits for the answer.
 * @param {object} ctx
 * @param {object} state
 * @returns {boolean}
 */
export function claimAsked(ctx, state) {
  const asked = state.goalClaim?.asked ?? null
  return typeof asked === 'string' && openEscalations(ctx, { kind: 'goal-claim' }).some((escalation) => escalation.id === asked)
}

/**
 * The statuses a plan is asked about (F4.3): `open` is left out, as tasks for it exist and are not settled
 * (blocked, or waiting for approval); planning more for it would duplicate them.
 */
const HANDED_BACK = Object.freeze(['partly', 'wrong', 'noTask'])

/** The requirements of a sealed audit run a plan is asked about, with their statements not proven. */
function gapsOf(run) {
  return (run?.requirements ?? []).filter((row) => HANDED_BACK.includes(row.status)).map((row) => ({
    id: row.id,
    status: row.status,
    statements: row.statements.filter((statement) => statement.status !== 'proven').map((statement) => ({ index: statement.index, text: statement.text, status: statement.status })),
  }))
}

/**
 * The section of the next planner prompt after a claim was handed back (FLOW.md F12.2), or null. With
 * `requirementLinks.mode: "ask"` it tells apart the gaps accepted work may serve, to link, from the gaps no
 * accepted work serves, to plan (F14.4).
 * @param {object} ctx
 * @param {object} state
 * @param {readonly object[]} [tasks] every task (F14.4)
 * @returns {string | null}
 */
export function claimSection(ctx, state, tasks = []) {
  const claim = state.goalClaim ?? null
  if (!claimsOn(ctx.config) || claim === null || typeof claim.asked === 'string' || !Number.isInteger(claim.audit)) return null
  let run = null
  try {
    run = readRun(ctx, claim.audit)
  } catch {
    run = null
  }
  const gaps = gapsOf(run).filter((gap) => claim.gaps.includes(gap.id))
  if (gaps.length === 0) return null
  const clip = (text) => (text.length <= STATEMENT_CHARS ? text : `${text.slice(0, STATEMENT_CHARS - 1)}…`)
  const lines = gaps.slice(0, PROMPT_REQUIREMENTS).flatMap((gap) => [
    `- ${gap.id} (${gap.status}):`,
    ...gap.statements.slice(0, PROMPT_STATEMENTS).map((statement) => `  - ${clip(statement.text.replace(/\s+/g, ' '))} (${statement.status})`),
  ])
  const more = gaps.length > PROMPT_REQUIREMENTS ? [`and ${gaps.length - PROMPT_REQUIREMENTS} more`] : []
  const head = `Your last plan proposed nothing, as if the goal were met. The requirement audit says these requirements do not work yet (hand-back ${claim.handbacks} of ${ctx.config.goalClaims.handbacks}):`
  if (!linksOn(ctx.config)) {
    return [
      head,
      ...lines,
      ...more,
      'Plan tasks for these requirements, each naming in `requirements` the ids it serves. Propose nothing again only if each of them is met; the supervisor then asks the owner.',
    ].join('\n')
  }
  // FLOW.md F14.4: link what accepted work proves, plan what none does. A failing proof is a fix to plan.
  const rows = new Map(run.requirements.map((row) => [row.id, row]))
  const unlinked = new Set((run.unlinked?.tasks ?? []).map((task) => task.id))
  const sorted = gaps.slice(0, PROMPT_REQUIREMENTS).map((gap) => ({ gap, candidates: gap.status === 'wrong' ? [] : linkCandidates(ctx, rows.get(gap.id), tasks, unlinked) }))
  const numbered = (gap) => gap.statements.slice(0, PROMPT_STATEMENTS).map((statement) => `  ${statement.index + 1}. ${clip(statement.text.replace(/\s+/g, ' '))} (${statement.status})`)
  const title = (task) => `${task.id} "${clip(String(task.title).replace(/\s+/g, ' ')).slice(0, 80)}"`
  const served = sorted.filter((entry) => entry.candidates.length > 0)
  const unserved = sorted.filter((entry) => entry.candidates.length === 0)
  return [
    head,
    ...(served.length === 0 ? [] : [
      'Accepted work may serve these: link each statement a task\'s check proves; plan what no accepted task proves.',
      ...served.flatMap(({ gap, candidates }) => [`- ${gap.id} (${gap.status}), maybe served by ${candidates.map(title).join(', ')}:`, ...numbered(gap)]),
    ]),
    ...(unserved.length === 0 ? [] : [
      'No accepted work serves these: plan them.',
      ...unserved.flatMap(({ gap }) => [`- ${gap.id} (${gap.status}):`, ...numbered(gap)]),
    ]),
    ...more,
    'A planned task names in `requirements` the ids it serves and copies into `acceptance`, word for word, each statement its check proves. A link: "links": [{ "task": "T0010", "requirement": "API-1", "statements": [1, 2], "reason": "what in its check proves them" }], statements numbered as above. Link only what the task\'s check exercises: the audit judges a linked statement by that check. Propose nothing again only if each of them is met; the supervisor then asks the owner.',
  ].join('\n')
}

/**
 * What the goal check says about the tip (section 6.1 step 6 runs it at the start of a cycle, before planning:
 * a pass holds planning, so a claim never meets one).
 * @param {object} ctx
 * @param {object} state
 * @returns {string} a sentence with a leading space, or '' without `goal.doneCmd`
 */
function goalCheckWords(ctx, state) {
  if (ctx.config.goal.doneCmd.trim() === '' || state.goalMet !== null || state.integration === null) return ''
  return state.goalCheckedCommit === state.integration
    ? ' The goal check (goal.doneCmd) does not pass on the tip.'
    : ' The goal check (goal.doneCmd) has not run on this tip yet; the next cycle runs it.'
}

/**
 * The owner's question (F12.3): what the planner says, and what the audit says, plainly.
 * @param {{ n: number, run: object | null, gaps: string[], handbacks: number, goalCheck: string }} facts
 * @returns {string}
 */
function claimQuestion({ n, run, gaps, handbacks, goalCheck }) {
  const said = `The planner says the goal is met (plan ${n}): it proposed no task, and no task is left to run.${goalCheck}`
  if (run === null) return `${said} The requirement audit could not run to check it. Is the goal met?`
  const total = run.requirements.length
  if (total === 0) return `${said} The project states no requirements to check that against. Is the goal met?`
  const counts = Object.entries(run.counts).filter(([, count]) => count > 0).map(([status, count]) => `${count} ${status}`).join(', ')
  // FLOW.md F14.3: how much of that rests on links, which say which check to read, not that it fits.
  const linked = run.requirements.flatMap((row) => row.statements).filter((statement) => statement.status === 'proven' && (statement.links ?? []).length > 0).length
  const viaLinks = linked === 0 ? '' : ` ${linked} of the proven statements are proven through links to accepted work ("ratchet link list"): a link says which check to read, not that the check tests the statement.`
  if (gaps.length === 0) return `${said} The requirement audit of ${total} requirements says: ${counts}.${viaLinks} Is the goal met?`
  return `${said} The requirement audit of ${total} requirements says: ${counts}; not working yet: ${gaps.join(', ')}, shown to the planner ${handbacks} time${handbacks === 1 ? '' : 's'}.${viaLinks} Is the goal met, or what is missing?`
}

/**
 * Check a plan's claim that the goal is met (FLOW.md F12.1): run the requirement audit without its auditor,
 * then hand the gaps back to the next plan, or ask the owner. Never counted toward the planner's retry cap.
 * @param {object} ctx holding the supervisor lock
 * @param {{ n: number, state: object, tasks: readonly object[], findings?: object | null, signal?: AbortSignal | null }} facts
 * @returns {Promise<{ decision: 'handed-back' | 'asked' | 'aborted', gaps: string[], escalation: object | null }>}
 */
export async function checkGoalClaim(ctx, { n, state, tasks, findings = null, signal = null }) {
  let audit = null
  try {
    audit = await runRequirementAudit(ctx, { trigger: 'goal-claim', state, tasks, auditor: null, signal })
  } catch (error) {
    // Without an audit the claim cannot be checked: the owner is asked, saying so.
    ctx.log('warn', `the requirement audit for plan ${n}'s claim could not run: ${error?.message ?? error}`)
  }
  if (audit?.aborted) return { decision: 'aborted', gaps: [], escalation: null }
  const run = audit?.run ?? null
  const gaps = gapsOf(run).map((gap) => gap.id)
  const previous = state.goalClaim ?? null
  const replan = findings ?? previous?.replan ?? null
  const replanContext = replan === null ? {} : { replan }
  const recommendation = (replan === null
    ? 'Nothing is broken: the planner proposed no task because it believes the work is done.'
    : 'The planner proposed no new task. Review the audit findings above before deciding whether the goal is met.') +
    ' Automatic planning waits for your answer. If something is missing, say what (ratchet decide <id> "<what is missing>"): the next plan reads it. If the goal is met, "ratchet pause" stops the run. "ratchet audit requirements --show last" shows the audit.'
  const at = ctx.clock.iso()
  const auditN = run?.n ?? null
  // A plan made while the owner is still asked (`ratchet plan`) restates that question, not a second one.
  if (claimAsked(ctx, state)) {
    const { handbacks } = previous
    amendEscalation(ctx, previous.asked, {
      question: claimQuestion({ n, run, gaps, handbacks, goalCheck: goalCheckWords(ctx, state) }) + replanWords(replan),
      recommendation,
      context: { goalClaim: true, plan: n, audit: auditN, gaps, handbacks, ...replanContext },
    })
    changeState(ctx, state, (stored) => {
      stored.goalClaim = { ...previous, n, at, gaps, audit: auditN, ...replanContext }
    })
    ctx.journal.append('plan.claim', { n, decision: 'asked', gaps, handback: handbacks, audit: auditN, escalation: previous.asked })
    return { decision: 'asked', gaps, escalation: null }
  }
  // The owner's answer to an earlier question starts the count again.
  const handbacks = typeof previous?.asked === 'string' ? 0 : previous?.handbacks ?? 0
  if (gaps.length > 0 && handbacks < ctx.config.goalClaims.handbacks) {
    changeState(ctx, state, (stored) => {
      stored.goalClaim = { n, at, handbacks: handbacks + 1, gaps, audit: auditN, ...replanContext }
    })
    ctx.journal.append('plan.claim', { n, decision: 'handed-back', gaps, handback: handbacks + 1, audit: auditN })
    return { decision: 'handed-back', gaps, escalation: null }
  }
  const question = claimQuestion({ n, run, gaps, handbacks, goalCheck: goalCheckWords(ctx, state) }) + replanWords(replan)
  const escalation = await openEscalation(ctx, {
    kind: 'goal-claim',
    taskId: null,
    question,
    recommendation,
    context: { goalClaim: true, plan: n, audit: auditN, gaps, handbacks, ...replanContext },
    signal,
  })
  changeState(ctx, state, (stored) => {
    stored.goalClaim = { n, at, handbacks, gaps, audit: auditN, asked: escalation.id, ...replanContext }
  })
  ctx.journal.append('plan.claim', { n, decision: 'asked', gaps, handback: handbacks, audit: auditN, escalation: escalation.id })
  return { decision: 'asked', gaps, escalation }
}

/**
 * Forget a claim once a plan admitted work (FLOW.md F12.1); a question still open about it is answered by
 * that plan.
 * @param {object} ctx
 * @param {object} state
 * @param {number} n the plan that admitted work
 * @returns {void}
 */
export function clearGoalClaim(ctx, state, n) {
  if (state.goalClaim === undefined || state.goalClaim === null) return
  if (claimAsked(ctx, state)) resolveEscalation(ctx, state.goalClaim.asked, { answer: `Plan ${n} admitted new work.`, by: 'ratchet' })
  changeState(ctx, state, (stored) => {
    delete stored.goalClaim
  })
}
