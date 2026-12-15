/** Select a reviewer and check availability, canary freshness, fallback and sampling policy. */
import { createHash } from 'node:crypto'
import { budgetStatus } from './budget.mjs'
import { openEscalations } from './escalations.mjs'
import { sha256 } from './fsx.mjs'
import { canonicalJson } from './monitor.mjs'
import { availability, chooseRunner } from './providers.mjs'
import { isObject } from './records.mjs'
import { loadState } from './state.mjs'

const USD_EPSILON = 1e-9

const HOUR_MS = 3_600_000

/**
 * The reviewer runners, each with its own canary (section 7.4, "A canary per reviewer"): `roles.verifier`
 * and, when it is set and another runner, `verification.routine.runner`.
 * @param {object} ctx
 * @returns {string[]}
 */
export function reviewerRunners(ctx, state = null) {
  const { roles, verification } = ctx.config
  const configured = [roles.verifier, verification.routine?.runner ?? null].filter((runner) => runner !== null)
  // FLOW.md F21.4: a fallback serving in a reviewer's place needs a canary of its own.
  const serving = state === null ? [] : configured.map((runner) => chooseRunner(ctx, state, runner).runner).filter((runner) => runner !== null)
  return [...configured, ...serving].filter((runner, index, all) => all.indexOf(runner) === index)
}

/**
 * FLOW.md F21.4: whether a runner may review the work of a worker runner. A reviewer is worth something because
 * another model looks at the change: a fallback reviewer may not be the worker's runner, or run the same model.
 * @param {object} config
 * @param {string} reviewer
 * @param {string | null} worker
 * @returns {boolean}
 */
export function sameModel(config, reviewer, worker) {
  if (worker === null || worker === undefined) return false
  if (reviewer === worker) return true
  const model = modelOf(config.runners[reviewer])
  return model !== null && model === modelOf(config.runners[worker])
}

/**
 * The model a runner names, when its configuration says: a `claude` runner's `model`, a `command` runner's
 * `--model`/`-m` argument, a `dsh` runner's `followModel`. Null when it does not say.
 * @param {object | undefined} runner
 * @returns {string | null}
 */
function modelOf(runner) {
  if (runner === undefined) return null
  if (runner.preset === 'claude') return typeof runner.model === 'string' && runner.model !== '' ? runner.model : null
  if (runner.preset === 'dsh') return typeof runner.followModel === 'string' ? runner.followModel : null
  const argv = runner.argv ?? []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if ((arg === '--model' || arg === '-m') && typeof argv[i + 1] === 'string') return argv[i + 1]
    if (typeof arg === 'string' && arg.startsWith('--model=')) return arg.slice('--model='.length)
  }
  return null
}

/**
 * The canary record of a reviewer runner: `state.canary` for `roles.verifier`, `state.canaries[runner]`
 * for any other (section 5.3).
 * @param {object} ctx
 * @param {object} state
 * @param {string} runner
 * @returns {object | null} `{ at, passed, detail, runner, fingerprint, wrongInARow }` or null; `fingerprint` is
 *   missing from a record written before T1-3
 */
export function canaryRecord(ctx, state, runner) {
  if (runner === ctx.config.roles.verifier) return state.canary ?? null
  const record = isObject(state.canaries) ? state.canaries[runner] : undefined
  return isObject(record) ? record : null
}

/**
 * Keys of a runner's definition that change nothing the runner is run as or answers, so a canary's pass
 * survives a change to them (T1-3): `fallback` names other runners, each with its own canary (FLOW.md F21.4);
 * `limitMessages` only tells the supervisor that the provider stopped serving (F21.1); `frontier`, `where` and
 * `capacityKey` are the supervisor's own bookkeeping (the budget, words for the page, how many run at once).
 */
const UNFINGERPRINTED = Object.freeze(['fallback', 'limitMessages', 'frontier', 'where', 'capacityKey'])

/**
 * The fingerprint of a runner's definition (T1-3): the SHA-256 of the canonical JSON of its configuration as
 * validated (its preset's defaults filled in), without the keys of `UNFINGERPRINTED`. Every other key changes
 * it: the preset, the model, `argv`, `env`, the format, and any key a later release adds.
 * @param {object} config
 * @param {string} runner
 * @returns {string | null} null when the configuration does not define the runner
 */
export function runnerFingerprint(config, runner) {
  const definition = config.runners?.[runner]
  if (!isObject(definition)) return null
  const kept = Object.fromEntries(Object.entries(definition).filter(([key]) => !UNFINGERPRINTED.includes(key)))
  return createHash('sha256').update(canonicalJson(kept)).digest('hex')
}

/**
 * Whether a canary record was made with the runner's definition as it reads now (T1-3). A record without a
 * fingerprint, written before T1-3, counts as made with it, as it did then.
 * @param {object} ctx
 * @param {object} canary
 * @param {string} runner
 * @returns {boolean}
 */
function sameDefinition(ctx, canary, runner) {
  return canary.fingerprint === undefined || canary.fingerprint === runnerFingerprint(ctx.config, runner)
}

/**
 * The open `canary` escalations about a runner. With one reviewer runner every one counts; with two, the
 * one whose context names the runner (an escalation without one is the verifier's).
 * @param {object} ctx
 * @param {string} runner
 * @returns {object[]}
 */
export function canaryEscalations(ctx, runner) {
  const open = openEscalations(ctx, { kind: 'canary' })
  if (reviewerRunners(ctx).length < 2) return open
  return open.filter((escalation) => (isObject(escalation.context) && typeof escalation.context.runner === 'string' ? escalation.context.runner : ctx.config.roles.verifier) === runner)
}

/**
 * Whether the day's frontier budget can pay a canary's two verifier calls on this runner (one the budget would
 * cut in half proves nothing and costs a call). Read-only.
 * @param {object} ctx
 * @param {object} state
 * @param {string} runner
 * @returns {boolean}
 */
export function canaryFits(ctx, state, runner) {
  const funds = budgetStatus(ctx, { runner, role: 'verifier', state })
  const { assumeUsdPerCall } = ctx.config.budget.frontier
  return !funds.frontier
    || (funds.frontierCalls + 2 <= funds.maxCallsPerDay && funds.frontierUsd + 2 * assumeUsdPerCall <= funds.maxUsdPerDay + USD_EPSILON)
}

/**
 * Whether a reviewer runner needs a canary: none fresh, and not stopped after two wrong results in a row
 * while that runner's `canary` escalation is open.
 * @param {object} ctx
 * @param {object} state
 * @param {string} runner
 * @returns {boolean}
 */
export function canaryStale(ctx, state, runner) {
  if (canaryFresh(ctx, { state, runner })) return false
  // FLOW.md F21.2: no canary for a runner whose provider is out, nor before an undetermined canary's back-off ends.
  if (!availability(ctx, state, runner).available) return false
  // RR-9: nor while the day's budget cannot pay its two calls: it would be refused on every tick until the day rolls.
  if (!canaryFits(ctx, state, runner)) return false
  const retry = isObject(state.canaryRetry) ? state.canaryRetry[runner] : undefined
  if (isObject(retry) && Date.parse(retry.until) > ctx.clock.now().getTime()) return false
  const canary = canaryRecord(ctx, state, runner)
  const twiceWrong = canary !== null && canary.runner === runner && canary.passed !== true && (canary.wrongInARow ?? 0) >= 2
  return !(twiceWrong && canaryEscalations(ctx, runner).length > 0)
}

/**
 * Whether a canary for this runner, as it is defined now (T1-3), passed within `verification.canary.maxAgeHours`.
 * @param {object} ctx
 * @param {{ state: object, runner: string }} options
 * @returns {boolean}
 */
export function canaryFresh(ctx, { state, runner }) {
  const canary = canaryRecord(ctx, state, runner)
  if (canary === null || canary.passed !== true || canary.runner !== runner || !sameDefinition(ctx, canary, runner)) return false
  const at = Date.parse(canary.at)
  if (Number.isNaN(at)) return false
  return ctx.clock.now().getTime() - at <= ctx.config.verification.canary.maxAgeHours * HOUR_MS
}

/**
 * Whether verification is available (section 7.4): the frontier budget allows the call and, with
 * `canary.required`, a canary for the reviewer runner passed within `maxAgeHours`. Read-only.
 *
 * @param {object} ctx
 * With FLOW.md F21.4, while the runner's provider is out, the first of its fallbacks that can serve and is not
 * the worker's runner or model (`worker`) is asked about instead (`runner` names it); with none, `provider`.
 * @param {{ state?: object | null, runner?: string | null, worker?: string | null }} [options] `state` default:
 *   `state.json` as it is on disk; `runner` default: `roles.verifier` (the routine reviewer is asked about by
 *   name); `worker`: the runner that made the change under review
 * @returns {{ available: boolean, reason: 'off' | 'budget' | 'canary' | 'provider' | null, runner: string | null,
 *   fallbackFor?: string | null, budgetReason: 'calls' | 'usd' | null, detail: string }} `fallbackFor`: the
 *   configured runner the fallback `runner` stands in for
 */
export function verificationAvailability(ctx, { state = null, runner: asked = null, worker = null } = {}) {
  const { verification, roles } = ctx.config
  const configured = asked ?? roles.verifier
  if (verification.mode === 'off' || configured === null) {
    return { available: false, reason: 'off', runner: configured, budgetReason: null, detail: 'verification.mode is "off"' }
  }
  const current = state ?? loadState(ctx)
  const serving = chooseRunner(ctx, current, configured, { exclude: (name) => sameModel(ctx.config, name, worker) })
  if (serving.runner === null) {
    const record = serving.waiting
    const others = (ctx.config.runners[configured]?.fallback ?? []).length > 0 ? '; no fallback that can serve is independent of the worker' : ''
    return { available: false, reason: 'provider', runner: configured, budgetReason: null, detail: `${configured} cannot be used until ${record?.until ?? 'later'} (${record?.cause ?? 'unavailable'})${others}` }
  }
  const runner = serving.runner
  const fallbackFor = serving.fallback ? configured : null
  const budget = budgetStatus(ctx, { runner, role: 'verifier', state: current })
  if (!budget.available) {
    return { available: false, reason: 'budget', runner, fallbackFor, budgetReason: budget.reason, detail: `the frontier budget does not allow another call of ${runner} today (${budget.reason})` }
  }
  if (verification.canary.required && !canaryFresh(ctx, { state: current, runner })) {
    const canary = canaryRecord(ctx, current, runner)
    const why = canary === null || canary.runner !== runner
      ? `no canary has run for ${runner}`
      : !sameDefinition(ctx, canary, runner) ? `the last canary of ${runner} (${canary.at}) ran with an earlier definition of it`
        : canary.passed ? `the last passing canary (${canary.at}) is older than ${verification.canary.maxAgeHours} hours` : `the last canary was ${canary.detail} (${canary.at})`
    return { available: false, reason: 'canary', runner, fallbackFor, budgetReason: null, detail: `verification needs a passing canary: ${why}` }
  }
  return { available: true, reason: null, runner, fallbackFor, budgetReason: null, detail: '' }
}

/**
 * Whether a canary is due (section 7.4): `canary.required`, verification is not off, a task is `gated`
 * or an attempt is about to be dispatched, and the last passing canary of a reviewer runner (the
 * verifier, or the routine reviewer) is older than `maxAgeHours` or ran with an earlier definition of the
 * runner (T1-3). After two wrong results in a row that
 * runner is unavailable and its canary is not run again by the supervisor until the human has resolved
 * its `canary` escalation (`ratchet canary` still runs one).
 *
 * @param {object} ctx
 * @param {{ state: object, tasks?: readonly object[], dispatching?: boolean }} options `dispatching`: an
 *   attempt is about to be dispatched
 * @returns {boolean}
 */
export function canaryDue(ctx, { state, tasks = [], dispatching = false }) {
  const { verification, roles } = ctx.config
  if (!verification.canary.required || verification.mode === 'off' || roles.verifier === null) return false
  if (!dispatching && !tasks.some((task) => task.status === 'gated')) return false
  return reviewerRunners(ctx, state).some((runner) => canaryStale(ctx, state, runner))
}

/**
 * Whether a candidate is routine (section 7.4, "Which reviewer"): its change against its contract base
 * is at most `verification.routine.maxLines` added plus deleted lines, and its task has had no
 * `verify-fail` (no attempt with that outcome, `verifyRounds` 0, no verifier-origin extra check) and
 * carries no flag `objection`.
 * @param {object} task
 * @param {number} lines added plus deleted lines of the change
 * @param {number} maxLines
 * @returns {boolean}
 */
export function isRoutine(task, lines, maxLines) {
  if (lines > maxLines) return false
  if (task.verifyRounds > 0 || task.flags.includes('objection')) return false
  if (task.attempts.some((attempt) => attempt.outcome === 'verify-fail')) return false
  return !task.extraChecks.some((extra) => extra.origin === 'verifier')
}

/**
 * Whether a routine candidate is drawn for review (section 7.4, "Sampled review"): the first 8 hex
 * digits of `sha256("<taskId>:<attempt>")` divided by 2^32 is below `sample`. Pure, so a late
 * verification of the same attempt, or a rerun, decides the same.
 * @param {string} taskId
 * @param {number} attempt
 * @param {number} sample `verification.sample`, in (0, 1]
 * @returns {boolean}
 */
export function sampledForReview(taskId, attempt, sample) {
  if (sample >= 1) return true
  return Number.parseInt(sha256(`${taskId}:${attempt}`).slice(0, 8), 16) / 2 ** 32 < sample
}

/**
 * Who reviews a candidate (section 7.4): whether it is routine, whether it is drawn for review, and the
 * runner to ask first. Without a routine runner and with `sample` 1 nothing is measured: the verifier.
 * @param {object} ctx
 * @param {{ task: object, attempt: number, candidate: string, contractBase: string | null }} facts
 * @returns {Promise<{ routine: boolean, sampled: boolean, runner: string, lines: number | null }>}
 */
export async function chooseReviewer(ctx, { task, attempt, candidate, contractBase }) {
  const { verification, roles } = ctx.config
  const routineRunner = verification.routine?.runner ?? null
  const sample = verification.sample ?? 1
  if (routineRunner === null && sample >= 1) return { routine: false, sampled: true, runner: roles.verifier, lines: null }
  const stat = await ctx.git.numstat(contractBase ?? `${candidate}^`, candidate)
  const lines = stat.added + stat.deleted
  const routine = isRoutine(task, lines, verification.routine?.maxLines ?? 0)
  if (!routine) return { routine: false, sampled: true, runner: roles.verifier, lines }
  return { routine: true, sampled: sampledForReview(task.id, attempt, sample), runner: routineRunner ?? roles.verifier, lines }
}
