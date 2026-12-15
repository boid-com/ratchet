/**
 * The frontier budget (DESIGN.md section 9.5).
 *
 * Every invocation of a runner with `frontier: true` (any role, canaries included) is charged before it
 * starts: one call and `assumeUsdPerCall` dollars. When the run ends with a readable cost, the charge is
 * replaced by that cost; when it ends without one (killed, abnormal, or a stream format with no cost
 * field) it is replaced by the larger of `assumeUsdPerCall` and the run time in minutes multiplied by
 * `assumeUsdPerMinute`. When the day's calls or dollars would exceed a limit, the invocation does not
 * start and `budget.block` is journaled. The budget day is the UTC date.
 *
 * The budget lives in `state.json` (`budget: { day, frontierCalls, frontierUsd }`). Every change is one
 * atomic, durable read-modify-write of that file through `state.updateState`, finished before the
 * function returns, so the charge is on disk before a runner is started. A caller that keeps the state
 * document in memory passes it as `state`; its `budget` is then kept equal to what was written.
 *
 * A charge that has not been settled yet is also listed in `state.openCharges` (`{ id, role, runner, day,
 * usd, startedAt, lockToken }`), written with the charge and removed when it is settled or refunded. When
 * the supervisor dies during a frontier run, the next tick settles the charges its lock left open by
 * their run time (`settleOrphanCharges`), which the dead supervisor no longer could.
 */
import { randomUUID } from 'node:crypto'
import { utcDay } from './clock.mjs'
import { formatReportsCost, getRunner } from './runners.mjs'
import { availability, noteAvailable, noteUnavailable, recognizeRefusal } from './providers.mjs'
import { loadState, updateState } from './state.mjs'

/** Dollars are kept to a millionth, so repeated charging and replacing does not drift. */
const USD_SCALE = 1e6
/** Tolerance of the dollar limit, so 0.1 + 0.2 does not exceed 0.3. */
const USD_EPSILON = 1e-9

/**
 * @param {number} usd
 * @returns {number} the amount rounded to a millionth of a dollar, never negative
 */
function roundUsd(usd) {
  return Math.max(0, Math.round(usd * USD_SCALE) / USD_SCALE)
}

/**
 * The budget as it stands on a day: the stored counters when they are that day's, zero otherwise.
 * @param {{ day: string, frontierCalls: number, frontierUsd: number }} budget `state.budget`
 * @param {string} day `YYYY-MM-DD` (UTC)
 * @returns {{ day: string, frontierCalls: number, frontierUsd: number }} a new object
 */
export function budgetOn(budget, day) {
  if (budget.day === day) return { day, frontierCalls: budget.frontierCalls, frontierUsd: budget.frontierUsd }
  return { day, frontierCalls: 0, frontierUsd: 0 }
}

/** The roles whose calls may use the reserve: what keeps finished work moving (section 9.5). */
export const RESERVE_ROLES = Object.freeze(['manager', 'coach', 'verifier'])

/**
 * The limits a role's call is held to: the configured limits for a role that may use the reserve, and the
 * limits less `reserveCalls` and `reserveUsd` for every other role (the planner, the auditor, the worker).
 * `budgetStatus` and `chargeBudget` judge by the same limits, so a role that passes the first is charged by the
 * second (RR-9: the planner and the auditor passed the full limits, made a record and a scratch checkout, and were
 * refused by the reserve, every tick of the reserve band).
 * @param {{ maxCallsPerDay: number, maxUsdPerDay: number, reserveCalls?: number, reserveUsd?: number }} configured `config.budget.frontier`
 * @param {string | null} role who is invoked; null: the configured limits
 * @returns {object} the limits, shaped as `config.budget.frontier`
 */
export function roleLimits(configured, role) {
  if (role === null || RESERVE_ROLES.includes(role)) return configured
  return { ...configured,
    maxCallsPerDay: Math.max(0, configured.maxCallsPerDay - (configured.reserveCalls ?? 0)),
    maxUsdPerDay: Math.max(0, configured.maxUsdPerDay - (configured.reserveUsd ?? 0)),
  }
}

/**
 * Whether one more frontier call fits in a day's budget.
 * @param {{ frontierCalls: number, frontierUsd: number }} budget the day's counters
 * @param {{ maxCallsPerDay: number, maxUsdPerDay: number, assumeUsdPerCall: number }} limits `config.budget.frontier`
 * @returns {'calls' | 'usd' | null} the limit one more call would exceed, or null when it fits
 */
function exceeded(budget, limits) {
  if (budget.frontierCalls + 1 > limits.maxCallsPerDay) return 'calls'
  if (budget.frontierUsd + limits.assumeUsdPerCall > limits.maxUsdPerDay + USD_EPSILON) return 'usd'
  return null
}

/**
 * @param {object | null} state the caller's in-memory state document, if it keeps one
 * @param {{ budget: object }} written the state as written
 * @returns {void}
 */
function sync(state, written) {
  if (state !== null && state !== undefined) state.budget = { ...written.budget }
}

/**
 * Today's budget day.
 * @param {{ clock: { now(): Date } }} ctx
 * @returns {string} `YYYY-MM-DD` (UTC)
 */
export function budgetDay(ctx) {
  return utcDay(ctx.clock.now())
}

/**
 * Roll the budget to today when the stored day is another day (tick step 5). Durable; writes nothing
 * when the day has not changed.
 * @param {object} ctx
 * @param {{ state?: object | null }} [options] the caller's in-memory state, kept in step
 * @returns {{ rolled: boolean, budget: { day: string, frontierCalls: number, frontierUsd: number } }}
 */
export function rollBudgetDay(ctx, { state = null } = {}) {
  const day = budgetDay(ctx)
  const stored = loadState(ctx).budget
  if (stored.day === day) {
    sync(state, { budget: stored })
    return { rolled: false, budget: { ...stored } }
  }
  const written = updateState(ctx, (current) => {
    current.budget = budgetOn(current.budget, day)
  })
  sync(state, written)
  return { rolled: true, budget: { ...written.budget } }
}

/**
 * Whether an invocation of a runner could start now, as far as the budget goes. Read-only: nothing is
 * charged, written or journaled. A runner that is not `frontier` is always available.
 *
 * @param {object} ctx
 * @param {{ runner: string, role?: string | null, state?: object | null }} options `runner`: a name in `config.runners`;
 *   `role`: who would be invoked, so the limits are that role's (`roleLimits`; default: the configured limits);
 *   `state`: the state to judge by (default: `state.json` as it is on disk)
 * @returns {{ frontier: boolean, available: boolean, reason: 'calls' | 'usd' | null, day: string,
 *   frontierCalls: number, frontierUsd: number, maxCallsPerDay: number, maxUsdPerDay: number }}
 *   the counters are today's (zero when the stored day is another day); the maxima are the role's
 * @throws {import('./errors.mjs').RatchetError} `E_NOT_FOUND_RUNNER`
 */
export function budgetStatus(ctx, { runner, role = null, state = null }) {
  const frontier = getRunner(ctx.config, runner).frontier === true
  const limits = roleLimits(ctx.config.budget.frontier, role)
  const today = budgetOn((state ?? loadState(ctx)).budget, budgetDay(ctx))
  const reason = frontier ? exceeded(today, limits) : null
  return {
    frontier,
    available: reason === null,
    reason,
    day: today.day,
    frontierCalls: today.frontierCalls,
    frontierUsd: today.frontierUsd,
    maxCallsPerDay: limits.maxCallsPerDay,
    maxUsdPerDay: limits.maxUsdPerDay,
  }
}

/**
 * RR-9: the notice `frontier-budget` while the day's frontier budget refuses a role, so a run that waits for the UTC day to
 * roll says so instead of looking idle.
 * Two stages: the budget is down to its reserve (plans, audits and frontier workers wait; reviews, coaching and the
 * manager go on), or it is spent (every frontier role waits). The reason names the limit, not the running count,
 * so it does not change with every call. Read-only. Null while every role can call, or no runner is frontier.
 * @param {object} ctx
 * @param {object} state
 * @returns {{ kind: 'frontier-budget', reason: string } | null}
 */
export function budgetCondition(ctx, state) {
  if (!Object.values(ctx.config.runners).some((runner) => runner?.frontier === true)) return null
  const configured = ctx.config.budget.frontier
  const day = budgetDay(ctx)
  const today = budgetOn(state.budget, day)
  const reserveOnly = exceeded(today, roleLimits(configured, 'planner'))
  if (reserveOnly === null) return null
  const rolls = `${new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)} 00:00 UTC`
  const limit = `${configured.maxCallsPerDay} calls, ${configured.maxUsdPerDay} dollars a day`
  if (exceeded(today, configured) !== null) {
    return { kind: 'frontier-budget', reason: `the frontier budget for ${day} is spent (${limit}): reviews, coaching, the manager, plans and audits wait until ${rolls}` }
  }
  return { kind: 'frontier-budget', reason: `the frontier budget for ${day} is down to its reserve (${limit}, ${configured.reserveCalls ?? 0} calls kept for reviews, coaching and the manager): plans, audits and frontier workers wait until ${rolls}` }
}

/**
 * Journal that a frontier invocation did not start for lack of budget (`budget.block { role, runner }`).
 * `chargeBudget` does this itself; call it when a `budgetStatus` query already said no and the
 * invocation is given up without trying to charge it.
 * @param {object} ctx
 * @param {{ role: string, runner: string, reason?: string | null }} block `reason`: `calls` or `usd`
 * @returns {object} the journal event
 */
export function journalBudgetBlock(ctx, { role, runner, reason = null }) {
  return ctx.journal.append('budget.block', { role, runner, reason, day: budgetDay(ctx) })
}

/**
 * Charge one invocation of a runner before it starts: one call and `assumeUsdPerCall` dollars, written
 * durably to `state.json` before this returns. A runner that is not `frontier` costs nothing and is
 * always allowed. When the day's calls or dollars would exceed a limit nothing is charged,
 * `budget.block` is journaled and the invocation must not start.
 *
 * @param {object} ctx
 * @param {{ role: string, runner: string, state?: object | null }} options `role`: who is invoked
 *   (`worker`, `planner`, `verifier`, `auditor`); `runner`: a name in `config.runners`; `state`: the
 *   caller's in-memory state, kept in step
 * @returns {{ ok: boolean, frontier: boolean, reason: 'calls' | 'usd' | null, charge: object | null,
 *   budget: { day: string, frontierCalls: number, frontierUsd: number } | null }}
 *   `ok: false` means blocked. `charge` (frontier and allowed only) is the receipt to hand to
 *   `settleBudget` when the run has ended: `{ role, runner, day, calls: 1, usd, startedMono, settled }`.
 * @throws {import('./errors.mjs').RatchetError} `E_NOT_FOUND_RUNNER`; whatever `updateState` throws
 */
export function chargeBudget(ctx, { role, runner, state = null }) {
  if (getRunner(ctx.config, runner).frontier !== true) return { ok: true, frontier: false, reason: null, charge: null, budget: null }
  const limits = roleLimits(ctx.config.budget.frontier, role)
  const day = budgetDay(ctx)
  // The charge is also recorded as open, in the same write, so that the run can still be charged by its
  // run time when this supervisor dies before it settles it (`settleOrphanCharges`).
  const open = { id: randomUUID(), role, runner, day, usd: limits.assumeUsdPerCall, startedAt: ctx.clock.iso(), lockToken: ctx.lock?.token ?? null }
  let reason = null
  const written = updateState(ctx, (current) => {
    const today = budgetOn(current.budget, day)
    reason = exceeded(today, limits)
    if (reason === null) {
      today.frontierCalls += 1
      today.frontierUsd = roundUsd(today.frontierUsd + limits.assumeUsdPerCall)
      current.openCharges = [...openChargesOf(current), open]
    }
    current.budget = today
  })
  sync(state, written)
  const budget = { ...written.budget }
  if (reason !== null) {
    journalBudgetBlock(ctx, { role, runner, reason })
    return { ok: false, frontier: true, reason, charge: null, budget }
  }
  const charge = { id: open.id, role, runner, day, calls: 1, usd: limits.assumeUsdPerCall, startedMono: ctx.clock.mono(), settled: false }
  return { ok: true, frontier: true, reason: null, charge, budget }
}

/**
 * The open charges a state document records (`state.openCharges`): frontier invocations charged before
 * they started and not settled yet.
 * @param {object} state
 * @returns {{ id: string, role: string, runner: string, day: string, usd: number, startedAt: string, lockToken: string | null }[]}
 */
export function openChargesOf(state) {
  return Array.isArray(state.openCharges) ? state.openCharges.filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string') : []
}

/**
 * Take a charge off the open list (inside `updateState`). Writes the key only when the state has it.
 * @param {object} current the state being changed
 * @param {string | undefined} id
 * @returns {void}
 */
function closeCharge(current, id) {
  if (!Array.isArray(current.openCharges)) return
  current.openCharges = openChargesOf(current).filter((entry) => entry.id !== id)
}

/**
 * When a charge of a supervisor that is gone stopped running, as well as can be told: the run went on
 * until the lock was replaced (and its child processes killed) when the replaced lock still listed
 * children, otherwise until that lock's last heartbeat. A charge of any other lock is charged until now:
 * nothing says when it stopped, and the budget errs towards closing the day.
 * @param {{ lockToken: string | null, startedAt: string }} charge
 * @param {{ token?: string, heartbeatAt?: string | null, children?: number[] } | null} replaced
 * @param {number} now epoch milliseconds
 * @returns {number} epoch milliseconds
 */
function orphanEnd(charge, replaced, now) {
  if (replaced === null || replaced.token !== charge.lockToken) return now
  if (Array.isArray(replaced.children) && replaced.children.length > 0) return now
  const beat = Date.parse(replaced.heartbeatAt ?? '')
  return Number.isFinite(beat) ? Math.min(beat, now) : now
}

/**
 * Settle the open charges of supervisors that are gone (tick step 4, section 9.5): every open charge
 * whose lock token is not the current lock's. Each is charged like a run without a readable cost, the
 * larger of `assumeUsdPerCall` and its run time in minutes times `assumeUsdPerMinute`, the run time
 * reaching from its start to when it stopped (`orphanEnd`). As in `settleBudget`, the day's total is
 * changed only while the budget day is still the charge's day. Durable; writes nothing when there is
 * nothing to settle.
 *
 * @param {object} ctx the caller holds the supervisor lock
 * @param {{ state?: object | null, replaced?: object | null }} [options] `replaced`: the record of the
 *   stale lock this supervisor's lock replaced (`ctx.lock.replaced`)
 * @returns {{ settled: { id: string, role: string, runner: string, day: string, usd: number, ms: number, applied: boolean }[] }}
 */
export function settleOrphanCharges(ctx, { state = null, replaced = null } = {}) {
  const token = ctx.lock?.token ?? null
  if (!openChargesOf(loadState(ctx)).some((charge) => charge.lockToken !== token)) return { settled: [] }
  const limits = ctx.config.budget.frontier
  const now = ctx.clock.now().getTime()
  const settled = []
  const written = updateState(ctx, (current) => {
    const keep = []
    for (const charge of openChargesOf(current)) {
      if (charge.lockToken === token) {
        keep.push(charge)
        continue
      }
      const started = Date.parse(charge.startedAt ?? '')
      const ms = Number.isFinite(started) ? Math.max(0, orphanEnd(charge, replaced, now) - started) : 0
      const cost = invocationCost(limits, { ms })
      const applied = current.budget.day === charge.day
      const charged = typeof charge.usd === 'number' && Number.isFinite(charge.usd) ? charge.usd : limits.assumeUsdPerCall
      if (applied) current.budget.frontierUsd = roundUsd(current.budget.frontierUsd - charged + cost.usd)
      settled.push({ id: charge.id, role: charge.role, runner: charge.runner, day: charge.day, usd: cost.usd, ms, applied })
    }
    current.openCharges = keep
  })
  sync(state, written)
  return { settled }
}

/**
 * What a finished frontier invocation is charged: its reported cost when the result carries a readable
 * one (`usage.usd`, a finite number that is not negative), otherwise the larger of `assumeUsdPerCall` and
 * its run time in minutes multiplied by `assumeUsdPerMinute`.
 * @param {{ assumeUsdPerCall: number, assumeUsdPerMinute: number }} limits `config.budget.frontier`
 * @param {{ usage?: { usd?: number }, ms?: number } | null | undefined} result the runner result
 * @param {number} [fallbackMs] the run time to use when the result has none
 * @returns {{ usd: number, basis: 'reported' | 'run-time' }}
 */
export function invocationCost(limits, result, fallbackMs = 0) {
  const reported = result?.usage?.usd
  if (typeof reported === 'number' && Number.isFinite(reported) && reported >= 0) return { usd: reported, basis: 'reported' }
  const ms = typeof result?.ms === 'number' && Number.isFinite(result.ms) && result.ms >= 0 ? result.ms : Math.max(0, fallbackMs)
  return { usd: Math.max(limits.assumeUsdPerCall, (ms / 60000) * limits.assumeUsdPerMinute), basis: 'run-time' }
}

/**
 * Replace the charge made by `chargeBudget` with what the run cost, durably. Call it once when the run
 * has ended, however it ended. Without a result (the runner threw) the run time is the time since the
 * charge.
 *
 * The replacement applies to the day the invocation was charged on. If the budget has rolled to another
 * day meanwhile, nothing is changed: the call belongs to the day it started on.
 *
 * @param {object} ctx
 * @param {{ charge: object | null, result?: object | null, state?: object | null }} options `charge`:
 *   the receipt from `chargeBudget` (null for a runner that is not frontier: nothing happens)
 * @returns {{ settled: boolean, usd: number, basis: 'reported' | 'run-time' | null, applied: boolean,
 *   budget: { day: string, frontierCalls: number, frontierUsd: number } | null }}
 *   `usd`: what the invocation is charged; `applied`: whether the day's total was changed
 */
export function settleBudget(ctx, { charge, result = null, state = null }) {
  if (charge === null || charge === undefined || charge.settled) return { settled: false, usd: 0, basis: null, applied: false, budget: null }
  const cost = invocationCost(ctx.config.budget.frontier, result, ctx.clock.mono() - charge.startedMono)
  charge.settled = true
  const stored = loadState(ctx)
  const open = openChargesOf(stored).some((entry) => entry.id === charge.id)
  if (stored.budget.day !== charge.day && !open) {
    sync(state, stored)
    return { settled: true, usd: cost.usd, basis: cost.basis, applied: false, budget: { ...stored.budget } }
  }
  let applied = false
  const written = updateState(ctx, (current) => {
    closeCharge(current, charge.id)
    if (current.budget.day !== charge.day) return
    current.budget.frontierUsd = roundUsd(current.budget.frontierUsd - charge.usd + cost.usd)
    applied = true
  })
  sync(state, written)
  return { settled: true, usd: cost.usd, basis: cost.basis, applied, budget: { ...written.budget } }
}

/**
 * Undo a charge for an invocation that was never started (something stopped the supervisor between the
 * charge and the spawn), or that its provider refused at once (FLOW.md F21.2: no tool call, a limit message).
 * Not for a runner that was started and failed otherwise: that is settled by run time.
 * @param {object} ctx
 * @param {{ charge: object | null, state?: object | null }} options
 * @returns {{ refunded: boolean, budget: { day: string, frontierCalls: number, frontierUsd: number } | null }}
 */
export function refundBudget(ctx, { charge, state = null }) {
  if (charge === null || charge === undefined || charge.settled) return { refunded: false, budget: null }
  charge.settled = true
  let refunded = false
  const written = updateState(ctx, (current) => {
    closeCharge(current, charge.id)
    if (current.budget.day !== charge.day) return
    current.budget.frontierCalls = Math.max(0, current.budget.frontierCalls - charge.calls)
    current.budget.frontierUsd = roundUsd(current.budget.frontierUsd - charge.usd)
    refunded = true
  })
  sync(state, written)
  return { refunded, budget: { ...written.budget } }
}

/**
 * Run one invocation under the budget: charge, run, settle. `run` is not called when the budget blocks
 * the invocation, or while the runner's provider is unavailable (FLOW.md F21.2: nothing is charged). The
 * charge is settled even when `run` throws. A run its provider stopped (F21.1) is `blocked` too, with the
 * `limit` it hit and its `result`: a run with no tool call gets its call back, and the runner is recorded as
 * unavailable. Any other run closes an unavailability record the runner had.
 *
 * @template T
 * @param {object} ctx
 * @param {{ role: string, runner: string, subject?: string | null, state?: object | null, signal?: AbortSignal | null }} options as for
 *   `chargeBudget`; `subject`: which call this is (FLOW.md F21.7: a role and its task or attempt; default the role)
 * @param {() => Promise<T>} run starts the runner and resolves to its result (`{ usage, ms, ... }`)
 * @returns {Promise<{ blocked: true, reason: 'calls' | 'usd' | 'unavailable', result: T | null, limit?: object, until?: string }
 *   | { blocked: false, reason: null, result: T, usd: number | null }>}
 *   `usd`: what the invocation was charged, or null for a runner that is not frontier
 */
export async function withBudget(ctx, { role, runner, subject = null, state = null, signal = null }, run) {
  const open = availability(ctx, state, runner)
  if (!open.available) return { blocked: true, reason: 'unavailable', result: null, until: open.record.until }
  const charged = chargeBudget(ctx, { role, runner, state })
  if (!charged.ok) return { blocked: true, reason: charged.reason, result: null }
  let result
  try {
    result = await run()
  } catch (error) {
    try {
      settleBudget(ctx, { charge: charged.charge, result: null, state })
    } catch (settleError) {
      ctx.log('warn', `the budget charge of the failed ${role} run could not be settled: ${settleError?.message ?? settleError}`)
    }
    throw error
  }
  const limit = recognizeRefusal(ctx, { runner, run: result, subject: subject ?? role, state })
  if (limit !== null) {
    // F21.2: a provider that refused the run at once costs nothing; one cut off mid-run is charged its run.
    if ((result.toolCalls ?? 0) === 0) refundBudget(ctx, { charge: charged.charge, state })
    else settleBudget(ctx, { charge: charged.charge, result, state })
    const record = await noteUnavailable(ctx, { runner, role, limit, state, signal })
    return { blocked: true, reason: 'unavailable', result, limit, until: record.until }
  }
  const settled = settleBudget(ctx, { charge: charged.charge, result, state })
  if (result?.started !== false) noteAvailable(ctx, { runner, role, state })
  return { blocked: false, reason: null, result, usd: settled.settled ? settled.usd : null }
}

/**
 * The `frontier: true` runners whose stream format cannot report a cost. They are charged by run time
 * only; `doctor` lists them as unmetered.
 * @param {{ runners: Record<string, { frontier: boolean, format: string }> }} config
 * @returns {string[]} runner names, sorted
 */
export function unmeteredRunners(config) {
  return Object.keys(config.runners)
    .filter((name) => config.runners[name].frontier === true && !formatReportsCost(config.runners[name].format))
    .sort()
}
