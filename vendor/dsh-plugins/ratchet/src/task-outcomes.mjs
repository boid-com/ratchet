/** The counting and retry rules of section 6.3. Their caller applies the resulting transitions. */
import { capacityKills } from './sizing.mjs'
import { INFRA_CAUSES, OUTCOMES } from './task-fields.mjs'

/**
 * The counters `task retry` and `decide --retry` reset (section 6.3): `failedInTier`, `verifyRounds` and
 * `rebaseRetries` become 0 and `blockedBumped` false; `tier` and `attempts` stay.
 * @param {object} task
 * @returns {object} a copy with the counters reset
 */
export function resetForRetry(task) {
  return { ...task, failedInTier: 0, verifyRounds: 0, rebaseRetries: 0, blockedBumped: false }
}

/**
 * The counting rules of section 6.3: what one attempt outcome does to its task.
 *
 * Pure. `task` is the record before this attempt is stored (so `task.attempts.at(-1)` is the previous
 * attempt). The answer says what to write; nothing is written here.
 *
 * | Field | Meaning |
 * |---|---|
 * | `status`, `reason` | the status the task takes and its `statusReason` |
 * | `counters` | new `tier`, `failedInTier`, `verifyRounds`, `rebaseRetries`, `blockedBumped` |
 * | `failedAttempt` | the outcome counts as a failed attempt |
 * | `escalation` | kind of the escalation to open, or null |
 * | `tierMoved` | the task moved to the next tier |
 * | `progress` | `failed` (add 1 to `state.failedAttemptsSinceProgress`), `reset` (the task reached `gated` or `accepted`) or `none` |
 * | `infra` | `count` (add 1 to `state.consecutiveInfra`) or `reset` |
 *
 * @param {object} options
 * @param {object} options.task
 * @param {string} options.outcome one of `OUTCOMES`
 * @param {string | null} [options.cause] for `infra`: `runner`, `setup`, `gate` or `git`
 * @param {object} options.config `ctx.config` (`attempts`, `roles.worker`, `verification.maxRounds`)
 * @param {boolean} [options.split] for `verify-fail`: the check that failed was split off into a
 *   follow-up task (QUALITY.md Q10), so there is no dispute left to block the task for: it stays `ready`
 *   and its round count is not changed. For `blocked-report`: the task's reviewer-added checks were split
 *   off, so it stays `ready` with its counters as they are and nobody is asked
 * @returns {{ status: string, reason: string, counters: { tier: number, failedInTier: number, verifyRounds: number, rebaseRetries: number, blockedBumped: boolean }, failedAttempt: boolean, escalation: string | null, tierMoved: boolean, progress: 'failed' | 'reset' | 'none', infra: 'count' | 'reset' }}
 */
export function decideOutcome({ task, outcome, cause = null, config, current = null, split = false }) {
  if (!OUTCOMES.includes(outcome)) throw new TypeError(`decideOutcome: unknown outcome ${JSON.stringify(outcome)}`)
  if (outcome === 'infra' && !INFRA_CAUSES.includes(cause)) throw new TypeError('decideOutcome: an infra outcome needs a cause (runner, setup, gate, git or provider)')
  const counters = {
    tier: task.tier,
    failedInTier: task.failedInTier,
    verifyRounds: task.verifyRounds,
    rebaseRetries: task.rebaseRetries,
    blockedBumped: task.blockedBumped,
  }
  const decision = {
    status: 'ready',
    reason: outcome,
    counters,
    failedAttempt: false,
    escalation: null,
    tierMoved: false,
    progress: 'none',
    infra: outcome === 'infra' && (cause === 'runner' || cause === 'setup') ? 'count' : 'reset',
  }
  const higherTier = task.tier + 1 < config.roles.worker.length
  const chargeFailedAttempt = () => {
    decision.failedAttempt = true
    decision.progress = 'failed'
    // Section 7.8: a task whose attempts keep running out of room is split, not retried or moved up.
    const splitAfter = config.sizing?.splitAfter ?? 0
    if (splitAfter > 0 && current !== null && capacityKills(task, current) >= splitAfter) {
      counters.failedInTier += 1
      decision.status = 'blocked'
      decision.reason = 'needs-split'
      decision.escalation = config.roles.planner === null ? 'task-too-large' : null
      return
    }
    counters.failedInTier += 1
    if (counters.failedInTier < config.attempts.perTier) return
    if (higherTier) {
      counters.tier += 1
      counters.failedInTier = 0
      decision.tierMoved = true
      return
    }
    decision.status = 'failed'
    decision.reason = 'attempts-exhausted'
    decision.escalation = 'task-failed'
  }

  switch (outcome) {
    case 'accepted':
      decision.status = 'accepted'
      decision.progress = 'reset'
      break
    case 'satisfied':
      decision.status = 'satisfied'
      break
    case 'contract-conflict':
      decision.status = 'blocked'
      decision.escalation = 'contract-conflict'
      break
    // FLOW.md F15.3: held before any try is spent, until the file arrives.
    case 'check-missing':
      decision.status = 'blocked'
      decision.escalation = 'check-missing'
      break
    case 'verify-held':
      decision.status = 'gated'
      decision.progress = 'reset'
      break
    case 'verify-fail':
      // The round count is left as it is: every later finding on this task is a late one.
      if (split) break
      if (task.verifyRounds >= config.verification.maxRounds) {
        decision.status = 'blocked'
        decision.reason = 'verify-disputed'
        decision.escalation = 'verify-disputed'
      }
      counters.verifyRounds += 1
      break
    case 'integration-conflict':
      if (task.rebaseRetries >= config.attempts.maxRebaseRetries) {
        counters.rebaseRetries = 0
        chargeFailedAttempt()
      } else {
        counters.rebaseRetries += 1
      }
      break
    case 'blocked-report':
      // The hidden checks the worker could not see were moved away: the task is tried again without them.
      if (split) break
      if (config.attempts.blockedEscalatesTierFirst && higherTier && !task.blockedBumped) {
        counters.tier += 1
        counters.failedInTier = 0
        counters.blockedBumped = true
        decision.tierMoved = true
      } else {
        decision.status = 'blocked'
        decision.escalation = 'task-blocked'
      }
      break
    case 'infra': {
      const previous = task.attempts.at(-1)
      const repeated = (cause === 'gate' || cause === 'git') && previous?.outcome === 'infra' && (previous.cause === 'gate' || previous.cause === 'git')
      if (repeated) {
        decision.status = 'blocked'
        decision.reason = `infra-${cause}`
        decision.escalation = 'infra'
      }
      break
    }
    case 'aborted':
    case 'crashed':
      break
    default:
      chargeFailedAttempt()
  }
  return decision
}

/**
 * Apply a decision's counting to the supervisor state counters (section 6.3 "Counting" and "Infra").
 * Pure: returns the new values, and whether the `infra` hold is now due (two consecutive `infra`
 * outcomes with cause `runner` or `setup`, across tasks).
 *
 * @param {{ failedAttemptsSinceProgress: number, consecutiveInfra: number }} state
 * @param {{ progress: 'failed' | 'reset' | 'none', infra: 'count' | 'reset' }} decision from `decideOutcome`
 * @returns {{ failedAttemptsSinceProgress: number, consecutiveInfra: number, infraHold: boolean }}
 */
export function countOutcome(state, decision, { taskId = null } = {}) {
  const failedAttemptsSinceProgress = decision.progress === 'failed'
    ? state.failedAttemptsSinceProgress + 1
    : decision.progress === 'reset' ? 0 : state.failedAttemptsSinceProgress
  // Section 7.8: the ids of the tasks that failed since the last progress, for the no-progress hold.
  const before = Array.isArray(state.failedTasksSinceProgress) ? state.failedTasksSinceProgress : []
  const failedTasksSinceProgress = decision.progress === 'reset'
    ? []
    : decision.progress === 'failed' && taskId !== null && !before.includes(taskId) ? [...before, taskId] : before
  const consecutiveInfra = decision.infra === 'count' ? state.consecutiveInfra + 1 : 0
  return { failedAttemptsSinceProgress, failedTasksSinceProgress, consecutiveInfra, infraHold: consecutiveInfra >= 2 }
}
