/**
 * One policy for the tasks the supervisor makes for itself (QUALITY.md Q6, "Tasks the supervisor makes"; NX-7).
 * They are all of origin `steward`: the steward's refactorings, survivor tests and test rewrites (Q6, Q11, Q13),
 * a flaky check's race (FLOW.md F8.3), a budget's regression (F8.5) and the test selector's repair (F11.7).
 * For every one of them:
 *
 * - it is maintenance, as a task of profile `refactorer` or `test-steward` is, whoever made that one: the
 *   steward's share of worker time holds it (`stewardship.maxShare`, with stewardship on), and planning does
 *   not take it for planned work (`plan.readyTarget`, the empty-queue rule);
 * - one cap: none is made while `stewardship.maxPending` maintenance tasks wait for a worker, whether
 *   stewardship is on or not;
 * - one task per finding at a time: none while a task for the same finding (`finding.key`) is unfinished;
 * - one give-up rule: a finding whose tasks died `GIVE_UP_AFTER` times since it was last settled is not taken
 *   again. A test rewrite withdrawn because its kill set went stale did not die.
 *
 * A review's follow-ups (origin `verifier`) are the planned work they follow, capped per parent
 * (`verification.maxDeferred`); an auditor's proposal waits for a person (FLOW.md F4.5). Neither is made here.
 */
import { profileOf } from './profiles.mjs'

/** Statuses in which a task still counts as work for its finding. */
export const UNFINISHED = Object.freeze(['proposed', 'ready', 'running', 'gated', 'blocked'])
/** Statuses that count toward `stewardship.maxPending`: a blocked task waits for a person, not for a worker. */
const QUEUED = Object.freeze(['proposed', 'ready', 'running', 'gated'])
/** Statuses that settle a finding. */
const SETTLED = Object.freeze(['accepted', 'merged', 'satisfied'])
/** Statuses of a task that did not settle its finding. */
const DEAD = Object.freeze(['rejected', 'failed', 'superseded'])
/** After this many dead tasks a finding is not taken again. */
export const GIVE_UP_AFTER = 2
/** The reason a test rewrite is withdrawn with when its kill set no longer fits the code (QUALITY.md Q11). */
export const STALE_KILL_SET = 'kill-set-stale'

/**
 * @param {{ origin?: string, profile?: string }} task a task record
 * @returns {boolean} whether it is maintenance: made by the supervisor for itself, or of a profile other than
 *   `builder`
 */
export function isMaintenance(task) {
  return task.origin === 'steward' || profileOf(task) !== 'builder'
}

/**
 * How many maintenance tasks are queued for a worker.
 * @param {readonly object[]} tasks
 * @returns {number}
 */
export function queuedMaintenance(tasks) {
  return tasks.filter((task) => isMaintenance(task) && QUEUED.includes(task.status)).length
}

/**
 * What a finding's tasks say about it: `open` while one is unfinished; `given-up` once `GIVE_UP_AFTER` died
 * since the newest that settled it; `settled` when one settled it; else `free`.
 * @param {readonly object[]} tasks
 * @param {string} key the finding's key
 * @returns {'open' | 'given-up' | 'settled' | 'free'}
 */
export function findingStatus(tasks, key) {
  const own = tasks.filter((task) => task.finding?.key === key)
  if (own.some((task) => UNFINISHED.includes(task.status))) return 'open'
  const settledAt = own.filter((task) => SETTLED.includes(task.status)).map((task) => String(task.updatedAt)).sort().at(-1) ?? null
  const died = own.filter((task) => DEAD.includes(task.status) && task.statusReason !== STALE_KILL_SET && (settledAt === null || String(task.updatedAt) > settledAt))
  if (died.length >= GIVE_UP_AFTER) return 'given-up'
  return settledAt === null ? 'free' : 'settled'
}

/**
 * Why no task may be made for a finding now, or null when one may. A settled finding may be taken again: a
 * budget over its bound after a fix, or a selector that misses again after its repair, is new work. (The
 * steward, whose findings name the code as it is, does not take a settled one again.)
 * @param {object} config `ctx.config`
 * @param {readonly object[]} tasks every task of the ledger
 * @param {string} key the finding's key
 * @returns {'open' | 'given-up' | 'cap' | null}
 */
export function mintRefusal(config, tasks, key) {
  const status = findingStatus(tasks, key)
  if (status === 'open' || status === 'given-up') return status
  return queuedMaintenance(tasks) >= config.stewardship.maxPending ? 'cap' : null
}
