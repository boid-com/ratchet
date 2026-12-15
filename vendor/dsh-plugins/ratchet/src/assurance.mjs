/**
 * Assurance (FLOW.md F5): who has checked a piece of work, as one value derived from what the ledger holds.
 * It is never stored as a claim of its own; this module is the only place that decides it.
 *
 * | Level | Means |
 * |---|---|
 * | `none` | nobody has said it is done |
 * | `claimed` | the worker says so: its last try reported done, or the work was accepted on a check the worker could change (`self-graded`) |
 * | `checked` | accepted: the task's own check and the done gate passed on the integrated tree (its receipt) |
 * | `reviewed` | accepted, and the accepted try's independent review passed with nothing left open: decision `verified` (or `deferred` once its follow-ups are done), its look looked at, and no follow-up of the task unfinished |
 * | `seen` | accepted, and a person acknowledged it (`review ack`), or the client accepted its product element |
 *
 * The levels are ordered; a piece of work has the highest one that holds. `gaps` says, in words, what the
 * levels above it would need, so that a reader sees what nobody did.
 */

import { elementAccepted, loadDiscovery } from './discovery.mjs'

/** The levels, lowest first. */
export const ASSURANCE_LEVELS = Object.freeze(['none', 'claimed', 'checked', 'reviewed', 'seen'])

/**
 * Flags that mean an independent review did not pass cleanly, with the gap each leaves (FLOW.md F5.4). A
 * package that adds such a reason adds its flag here.
 */
export const NOT_REVIEWED_FLAGS = Object.freeze({
  unverified: 'no independent review ran (verification off, not sampled, or undetermined)',
  objection: 'the reviewer objected and its objection could not be reproduced',
  deferred: 'a reviewer finding is open in a follow-up task',
  'not-looked-at': 'the work has a look (images) that no reviewer could look at',
})

/** Statuses of a follow-up that closed the finding it was made for. */
const SETTLED = Object.freeze(['accepted', 'merged', 'satisfied'])

/**
 * The follow-ups of a task (QUALITY.md Q10, FLOW.md F6.3): the tasks a review made from its findings, which depend on it.
 * @param {readonly object[]} tasks every task of the ledger
 * @param {string} id the parent's id
 * @returns {object[]}
 */
export function followUpsOf(tasks, id) {
  return tasks.filter((task) => isFollowUp(task) && (task.deps ?? []).includes(id))
}

function isFollowUp(task) {
  return task.origin === 'verifier' && ['deferred', 'observation'].includes(task.finding?.kind)
}

/** Index findings once per report so each accepted task only visits its own follow-ups. */
export function findingsByParent(tasks) {
  const index = new Map()
  for (const task of tasks) {
    if (!isFollowUp(task)) continue
    for (const id of task.deps ?? []) {
      if (!index.has(id)) index.set(id, [])
      index.get(id).push(task)
    }
  }
  return index
}

/**
 * What keeps the accepted work from `reviewed` (NX-10), as `NOT_REVIEWED_FLAGS` keys. A task's flags are never
 * removed, so one an earlier try left (an objection to another candidate; `deferred` from a hidden check split off
 * before the accepted try) would hold the level down for ever. So the accepted try's own record decides when it
 * has one (FL-5 records its review's decision): its decision, and whether its look was looked at. A finding is
 * open while a follow-up of the task is unfinished, when the follow-ups are known; else the `deferred` flag says
 * so, as before. A try with no recorded decision (accepted before FL-5): the flags alone.
 * @param {object} task
 * @param {object | null} acceptedTry
 * @param {readonly object[] | null} followUps
 * @returns {string[]}
 */
function openReasons(task, acceptedTry, followUps) {
  const flags = task.flags ?? []
  const decision = acceptedTry?.verification?.decision ?? null
  const deferred = followUps === null
    ? flags.includes('deferred') || decision === 'deferred'
    : followUps.some((followUp) => !SETTLED.includes(followUp.status))
  if (decision === null) return Object.keys(NOT_REVIEWED_FLAGS).filter((flag) => (flag === 'deferred' ? deferred : flags.includes(flag)))
  return [
    ...(['verified', 'deferred', 'objection'].includes(decision) ? [] : ['unverified']),
    ...(decision === 'objection' ? ['objection'] : []),
    ...(deferred ? ['deferred'] : []),
    ...(acceptedTry.look !== undefined && acceptedTry.look.looked !== true ? ['not-looked-at'] : []),
  ]
}

/**
 * The attempt a task was accepted with: the newest attempt record whose outcome is `accepted`.
 * @param {object} task
 * @returns {object | null}
 */
function acceptedAttempt(task) {
  return task.attempts?.findLast((attempt) => attempt.outcome === 'accepted') ?? null
}

/**
 * The assurance of one task (FLOW.md F5.1). Reads only the task record of the sealed ledger, never evidence.
 *
 * @param {object} task a task record
 * @param {object} [facts]
 * @param {boolean} [facts.elementAccepted] the client accepted the task's product element (discovery)
 * @param {boolean} [facts.suitePending] the task was accepted under the batched suite, which has not yet passed
 *   on it (FL-11): its level is then at most `checked`
 * @param {readonly object[] | null} [facts.followUps] the task's follow-ups (`followUpsOf`); null when not known
 * @returns {{ level: string, basis: string[], gaps: string[] }} `basis`: what holds, lowest first
 */
export function assuranceOf(task, { elementAccepted = false, suitePending = false, followUps = null } = {}) {
  const flags = task.flags ?? []
  const accepted = (task.status === 'accepted' || task.status === 'merged') && task.accepted !== null && task.accepted !== undefined
  if (!accepted) {
    const claimed = task.attempts?.at(-1)?.claimedDone === true && !['rejected', 'superseded'].includes(task.status)
    return claimed
      ? { level: 'claimed', basis: ['the worker reported it done'], gaps: ['not accepted: its check or the gate has not passed on the integrated work'] }
      : { level: 'none', basis: [], gaps: ['nobody has reported it done'] }
  }

  const basis = []
  const gaps = []
  let level
  if (flags.includes('self-graded')) {
    level = 'claimed'
    basis.push('accepted on a check the worker could change (self-graded)')
    gaps.push('its check is not protected: nothing independent of the worker checked it')
  } else {
    level = 'checked'
    basis.push('its check and the done gate passed on the integrated work')
  }

  // Prefer the acceptance record. A flag on an earlier attempt can describe a superseded candidate.
  const acceptedTry = acceptedAttempt(task)
  const open = openReasons(task, acceptedTry, followUps)
  if (level === 'checked') {
    if (acceptedTry !== null && open.length === 0) {
      level = 'reviewed'
      basis.push('an independent review passed')
    } else if (open.length > 0) {
      gaps.push(...open.map((flag) => NOT_REVIEWED_FLAGS[flag]))
    } else {
      gaps.push('no try of it is on record, so no review either')
    }
  }

  const ackedAt = typeof task.review?.ackedAt === 'string' ? task.review.ackedAt : null
  if (ackedAt !== null || elementAccepted) {
    level = 'seen'
    basis.push(ackedAt !== null ? `a person acknowledged it (${ackedAt})` : 'the client accepted its product element')
  } else {
    gaps.push('no person has acknowledged it')
  }
  // FL-11: accepted on its tests, the full suite not yet passed on it: nobody knows yet that it broke nothing.
  if (suitePending) {
    if (ASSURANCE_LEVELS.indexOf(level) > ASSURANCE_LEVELS.indexOf('checked')) level = 'checked'
    gaps.unshift('the full suite has not run on it yet')
  }
  return { level, basis, gaps }
}

/**
 * How many finished tasks (accepted or merged) have each level, and which are only `checked` or less.
 * @param {readonly object[]} tasks
 * @param {(task: object) => boolean} [elementAccepted]
 * @param {(task: object) => boolean} [suitePending]
 * @returns {{ done: number, counts: Record<string, number>, checkedOnly: string[], claimedOnly: string[] }}
 */
export function assuranceCounts(tasks, elementAccepted = () => false, suitePending = () => false) {
  const counts = Object.fromEntries(ASSURANCE_LEVELS.map((level) => [level, 0]))
  const findings = findingsByParent(tasks)
  const checkedOnly = []
  const claimedOnly = []
  let done = 0
  for (const task of tasks) {
    if (task.status !== 'accepted' && task.status !== 'merged') continue
    done += 1
    const { level } = assuranceOf(task, { elementAccepted: elementAccepted(task), suitePending: suitePending(task), followUps: findings.get(task.id) ?? [] })
    counts[level] += 1
    if (level === 'checked') checkedOnly.push(task.id)
    if (level === 'claimed') claimedOnly.push(task.id)
  }
  return { done, counts, checkedOnly, claimedOnly }
}

/**
 * The sentence the digest and the progress report use: "69 done: 12 seen, 49 reviewed, 8 checked only".
 * @param {{ done: number, counts: Record<string, number> }} summary `assuranceCounts(...)`
 * @returns {string}
 */
export function assuranceSentence({ done, counts }) {
  if (done === 0) return 'nothing done yet'
  const parts = [
    counts.seen > 0 ? `${counts.seen} seen` : null,
    counts.reviewed > 0 ? `${counts.reviewed} reviewed` : null,
    counts.checked > 0 ? `${counts.checked} checked only` : null,
    counts.claimed > 0 ? `${counts.claimed} on the worker's word (self-graded)` : null,
  ].filter(Boolean)
  return `${done} done: ${parts.join(', ')}`
}

/**
 * Whether the client accepted the product element a task was made for (discovery), as a predicate over tasks;
 * always false in a project without discovery.
 * @param {object} ctx
 * @returns {(task: object) => boolean}
 */
export function elementAcceptance(ctx) {
  // A read command must not fail on a discovery record it cannot read (`loadDiscovery` refuses an invalid one):
  // the client's acceptance is then not known, and no level counts on it.
  let discovery
  try {
    discovery = loadDiscovery(ctx)
  } catch {
    return () => false
  }
  if (discovery === null) return () => false
  const memo = new Map()
  return (task) => {
    if (typeof task.element !== 'string') return false
    try {
      return elementAccepted(ctx, discovery, task.element, new Set(), memo)
    } catch {
      return false
    }
  }
}
