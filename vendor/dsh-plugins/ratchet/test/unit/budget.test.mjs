import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import {
  budgetDay, budgetOn, budgetStatus, chargeBudget, invocationCost, journalBudgetBlock, refundBudget, rollBudgetDay, settleBudget,
  settleOrphanCharges, unmeteredRunners, withBudget,
} from '../../src/budget.mjs'
import { createManualClock } from '../../src/clock.mjs'
import { initConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import { RatchetError } from '../../src/errors.mjs'
import { loadState, saveState } from '../../src/state.mjs'

const created = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet budget test ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const RUNNERS = {
  frontier: { preset: 'claude', model: 'claude-test-1', frontier: true },
  dshFrontier: { preset: 'dsh', profile: 'headless', frontier: true },
  textFrontier: { preset: 'command', format: 'text', argv: ['/bin/agent'], frontier: true },
  local: { preset: 'command', format: 'dsh-json', argv: ['/bin/agent'] },
}

/** A project context on a manual clock; `frontier` overrides `budget.frontier`. */
function makeCtx({ frontier = {}, now = '2026-07-08T12:00:00.000Z' } = {}) {
  const root = tmp()
  const repo = join(root, 'my repo')
  mkdirSync(join(repo, '.ratchet'), { recursive: true })
  const clock = createManualClock({ now })
  const logs = []
  const ctx = createContext({
    repo,
    stateDir: join(repo, '.ratchet'),
    config: { ...initConfig(), worktreeRoot: join(root, 'work'), runners: RUNNERS, budget: { frontier } },
    env: {},
    clock,
    log: (level, message) => logs.push([level, message]),
  })
  return { ctx, clock, logs }
}

/** state.json as it is on disk right now. */
const onDisk = (ctx) => JSON.parse(readFileSync(ctx.paths.state(), 'utf8')).budget
const blocks = (ctx) => ctx.journal.read().filter((event) => event.type === 'budget.block')
const approx = (actual, expected, label = '') => assert.ok(Math.abs(actual - expected) < 1e-9, `${label} expected ${expected}, got ${actual}`)

describe('charging before the start', () => {
  test('a frontier invocation is charged one call and assumeUsdPerCall, durably, before chargeBudget returns', () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.3 } })
    assert.equal(existsSync(ctx.paths.state()), false)
    const charged = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    assert.equal(charged.ok, true)
    assert.equal(charged.frontier, true)
    assert.equal(charged.reason, null)
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.3 }, 'state.json holds the charge before any runner starts')
    assert.deepEqual(charged.budget, { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.3 })
    assert.deepEqual(
      (({ role, runner, day, calls, usd, settled }) => ({ role, runner, day, calls, usd, settled }))(charged.charge),
      { role: 'verifier', runner: 'frontier', day: '2026-07-08', calls: 1, usd: 0.3, settled: false },
    )
    assert.equal(ctx.integrity.verify().ok, true, 'the write went through the sealed-write helper')
    assert.deepEqual(blocks(ctx), [])
  })

  test('every role and every frontier runner is charged the same way', () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.5, maxCallsPerDay: 40, maxUsdPerDay: 20 } })
    for (const [role, runner] of [['worker', 'frontier'], ['planner', 'dshFrontier'], ['verifier', 'textFrontier'], ['auditor', 'frontier']]) {
      assert.equal(chargeBudget(ctx, { role, runner }).ok, true)
    }
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 4, frontierUsd: 2 })
  })

  test('a runner that is not frontier costs nothing and writes nothing', () => {
    const { ctx } = makeCtx({ frontier: { maxCallsPerDay: 0, maxUsdPerDay: 0 } })
    const charged = chargeBudget(ctx, { role: 'worker', runner: 'local' })
    assert.deepEqual(charged, { ok: true, frontier: false, reason: null, charge: null, budget: null })
    assert.equal(existsSync(ctx.paths.state()), false)
    assert.deepEqual(settleBudget(ctx, { charge: charged.charge, result: { usage: { usd: 9 }, ms: 1 } }), { settled: false, usd: 0, basis: null, applied: false, budget: null })
    assert.equal(existsSync(ctx.paths.state()), false)
    assert.deepEqual(blocks(ctx), [])
  })

  test('an unknown runner is refused', () => {
    const { ctx } = makeCtx()
    assert.throws(() => chargeBudget(ctx, { role: 'worker', runner: 'nope' }), (error) => error instanceof RatchetError && error.code === 'E_NOT_FOUND_RUNNER')
    assert.throws(() => budgetStatus(ctx, { runner: 'nope' }), (error) => error.code === 'E_NOT_FOUND_RUNNER')
  })

  test("the caller's in-memory state is kept equal to what was written, and the rest of state.json is untouched", () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.5 } })
    const state = loadState(ctx)
    state.tick = 7
    state.consecutiveInfra = 1
    saveState(ctx, state)
    const charged = chargeBudget(ctx, { role: 'worker', runner: 'frontier', state })
    assert.deepEqual(state.budget, { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.5 })
    settleBudget(ctx, { charge: charged.charge, result: { usage: { usd: 0.11 }, ms: 1000 }, state })
    assert.deepEqual(state.budget, { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.11 })
    const disk = JSON.parse(readFileSync(ctx.paths.state(), 'utf8'))
    assert.equal(disk.tick, 7)
    assert.equal(disk.consecutiveInfra, 1)
    assert.deepEqual(disk.budget, state.budget)
  })
})

describe('replacing the charge when the run has ended', () => {
  test('a readable cost replaces the assumed charge', () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.5 } })
    const { charge } = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    const settled = settleBudget(ctx, { charge, result: { ended: 'normal', usage: { usd: 0.07 }, ms: 9000 } })
    assert.deepEqual(settled, { settled: true, usd: 0.07, basis: 'reported', applied: true, budget: { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.07 } })
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.07 })
    assert.equal(charge.settled, true)
  })

  test('a reported cost above the assumption raises the total', () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.5 } })
    const first = chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    const second = chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    settleBudget(ctx, { charge: first.charge, result: { usage: { usd: 3.25 }, ms: 1 } })
    approx(onDisk(ctx).frontierUsd, 3.75, 'one settled at 3.25, one still assumed at 0.5:')
    settleBudget(ctx, { charge: second.charge, result: { usage: { usd: 0 }, ms: 1 } })
    approx(onDisk(ctx).frontierUsd, 3.25, 'a reported cost of 0 is a readable cost:')
    assert.equal(onDisk(ctx).frontierCalls, 2)
  })

  test('without a readable cost a short run stays charged assumeUsdPerCall', () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.3, assumeUsdPerMinute: 0.001 } })
    const { charge } = chargeBudget(ctx, { role: 'verifier', runner: 'dshFrontier' })
    const settled = settleBudget(ctx, { charge, result: { ended: 'normal', usage: { tokens: { total: 9000 } }, ms: 2500 } })
    assert.equal(settled.basis, 'run-time')
    approx(settled.usd, 0.3)
    approx(onDisk(ctx).frontierUsd, 0.3)
  })

  test('without a readable cost a long run is charged its run time in minutes times assumeUsdPerMinute', () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.5, assumeUsdPerMinute: 0.5, maxUsdPerDay: 1000 } })
    for (const [result, expected] of [
      [{ ended: 'killed', killReason: 'timeout', usage: {}, ms: 45 * 60 * 1000 }, 22.5],
      [{ ended: 'abnormal', usage: {}, ms: 2 * 60 * 1000 }, 1],
      [{ ended: 'normal', usage: {}, ms: 60 * 1000 }, 0.5],
      [{ ended: 'normal', usage: { usd: Number.NaN }, ms: 4 * 60 * 1000 }, 2],
      [{ ended: 'normal', usage: { usd: -1 }, ms: 4 * 60 * 1000 }, 2],
      [{ ended: 'normal', usage: { usd: '0.01' }, ms: 4 * 60 * 1000 }, 2],
    ]) {
      const before = onDiskOrZero(ctx)
      const { charge } = chargeBudget(ctx, { role: 'worker', runner: 'textFrontier' })
      const settled = settleBudget(ctx, { charge, result })
      assert.equal(settled.basis, 'run-time')
      approx(settled.usd, expected)
      approx(onDisk(ctx).frontierUsd - before, expected, JSON.stringify(result))
    }
  })

  test('with the defaults one 45-minute run without a cost exceeds the daily dollar limit', () => {
    const { ctx } = makeCtx()
    const { charge } = chargeBudget(ctx, { role: 'worker', runner: 'dshFrontier' })
    settleBudget(ctx, { charge, result: { ended: 'killed', usage: {}, ms: 45 * 60 * 1000 } })
    approx(onDisk(ctx).frontierUsd, 22.5)
    assert.equal(budgetStatus(ctx, { runner: 'dshFrontier' }).available, false)
  })

  test('a run that produced no result is charged by the time since the charge', () => {
    const { ctx, clock } = makeCtx({ frontier: { assumeUsdPerCall: 0.01, assumeUsdPerMinute: 60, maxUsdPerDay: 100000 } })
    const { charge } = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    clock.advance(2000)
    const settled = settleBudget(ctx, { charge, result: null })
    approx(settled.usd, 2, 'one dollar per second for two seconds:')
    approx(onDisk(ctx).frontierUsd, 2)
  })

  test('a charge is settled once; settling it again changes nothing', () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.5 } })
    const { charge } = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    settleBudget(ctx, { charge, result: { usage: { usd: 0.2 }, ms: 1 } })
    const again = settleBudget(ctx, { charge, result: { usage: { usd: 5 }, ms: 1 } })
    assert.equal(again.settled, false)
    approx(onDisk(ctx).frontierUsd, 0.2)
  })

  test('invocationCost: the reported cost when readable, else the larger of the per-call and the per-minute charge', () => {
    const limits = { assumeUsdPerCall: 0.5, assumeUsdPerMinute: 0.5 }
    assert.deepEqual(invocationCost(limits, { usage: { usd: 0.07 }, ms: 3_600_000 }), { usd: 0.07, basis: 'reported' })
    assert.deepEqual(invocationCost(limits, { usage: { usd: 0 }, ms: 1 }), { usd: 0, basis: 'reported' })
    assert.deepEqual(invocationCost(limits, { usage: {}, ms: 30_000 }), { usd: 0.5, basis: 'run-time' })
    assert.deepEqual(invocationCost(limits, { usage: {}, ms: 600_000 }), { usd: 5, basis: 'run-time' })
    assert.deepEqual(invocationCost(limits, null, 120_000), { usd: 1, basis: 'run-time' })
    assert.deepEqual(invocationCost(limits, undefined), { usd: 0.5, basis: 'run-time' })
    assert.deepEqual(invocationCost({ assumeUsdPerCall: 0, assumeUsdPerMinute: 0 }, { ms: 600_000 }), { usd: 0, basis: 'run-time' })
  })

  test('refundBudget undoes the charge of an invocation that never started', () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.5 } })
    chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    const state = loadState(ctx)
    const { charge } = chargeBudget(ctx, { role: 'worker', runner: 'frontier', state })
    assert.deepEqual(refundBudget(ctx, { charge, state }), { refunded: true, budget: { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.5 } })
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.5 })
    assert.deepEqual(state.budget, onDisk(ctx))
    assert.equal(refundBudget(ctx, { charge }).refunded, false, 'only once')
    assert.equal(settleBudget(ctx, { charge, result: { usage: { usd: 9 } } }).settled, false, 'a refunded charge cannot be settled')
    assert.equal(refundBudget(ctx, { charge: null }).refunded, false)
  })
})

function onDiskOrZero(ctx) {
  return existsSync(ctx.paths.state()) ? onDisk(ctx).frontierUsd : 0
}

describe('the daily limits', () => {
  test('once maxCallsPerDay is used the next invocation does not start and budget.block is journaled', () => {
    const { ctx } = makeCtx({ frontier: { maxCallsPerDay: 2, assumeUsdPerCall: 0.1 } })
    assert.equal(chargeBudget(ctx, { role: 'verifier', runner: 'frontier' }).ok, true)
    assert.equal(chargeBudget(ctx, { role: 'verifier', runner: 'frontier' }).ok, true)
    assert.deepEqual(blocks(ctx), [])
    const blocked = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.reason, 'calls')
    assert.equal(blocked.charge, null)
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 2, frontierUsd: 0.2 }, 'a blocked invocation is not charged')
    const events = blocks(ctx)
    assert.equal(events.length, 1)
    assert.equal(events[0].role, 'verifier')
    assert.equal(events[0].runner, 'frontier')
    for (const key of ['ts', 'seq', 'type']) assert.ok(key in events[0])
    chargeBudget(ctx, { role: 'worker', runner: 'dshFrontier' })
    assert.deepEqual(blocks(ctx).map((e) => [e.role, e.runner]), [['verifier', 'frontier'], ['worker', 'dshFrontier']], 'one event per invocation that did not start')
  })

  test('a call whose assumed charge would exceed maxUsdPerDay does not start', () => {
    const { ctx } = makeCtx({ frontier: { maxUsdPerDay: 0.75, assumeUsdPerCall: 0.5 } })
    assert.equal(chargeBudget(ctx, { role: 'verifier', runner: 'frontier' }).ok, true)
    const blocked = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    assert.equal(blocked.ok, false, 'a second call would bring the day to 1.00 dollars')
    assert.equal(blocked.reason, 'usd')
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.5 })
    assert.deepEqual(blocks(ctx).map((e) => [e.role, e.runner]), [['verifier', 'frontier']])
  })

  test('no call fits when one assumed charge is already above the limit', () => {
    const { ctx } = makeCtx({ frontier: { maxUsdPerDay: 0.25, assumeUsdPerCall: 0.5 } })
    assert.equal(chargeBudget(ctx, { role: 'worker', runner: 'frontier' }).ok, false)
    assert.equal(onDisk(ctx).frontierCalls, 0)
    assert.equal(budgetStatus(ctx, { runner: 'frontier' }).available, false)
  })

  test('reaching a limit exactly is allowed; exceeding it is not, and rounding does not block early', () => {
    const exact = makeCtx({ frontier: { maxUsdPerDay: 1, assumeUsdPerCall: 0.5 } }).ctx
    assert.equal(chargeBudget(exact, { role: 'worker', runner: 'frontier' }).ok, true)
    assert.equal(chargeBudget(exact, { role: 'worker', runner: 'frontier' }).ok, true, '0.5 + 0.5 does not exceed 1')
    assert.equal(chargeBudget(exact, { role: 'worker', runner: 'frontier' }).ok, false)

    const tenths = makeCtx({ frontier: { maxUsdPerDay: 0.3, assumeUsdPerCall: 0.1 } }).ctx
    for (let i = 0; i < 3; i += 1) assert.equal(chargeBudget(tenths, { role: 'worker', runner: 'frontier' }).ok, true, `call ${i + 1} of three at 0.1`)
    assert.equal(chargeBudget(tenths, { role: 'worker', runner: 'frontier' }).ok, false)
    approx(onDisk(tenths).frontierUsd, 0.3)
  })

  test('the reported cost is what counts against the limit afterwards', () => {
    const { ctx } = makeCtx({ frontier: { maxUsdPerDay: 1, assumeUsdPerCall: 0.6 } })
    const first = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    assert.equal(budgetStatus(ctx, { runner: 'frontier' }).available, false, '0.6 assumed + 0.6 would exceed 1')
    settleBudget(ctx, { charge: first.charge, result: { usage: { usd: 0.05 }, ms: 1 } })
    assert.equal(budgetStatus(ctx, { runner: 'frontier' }).available, true, '0.05 spent + 0.6 fits')
    const second = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    settleBudget(ctx, { charge: second.charge, result: { usage: { usd: 0.99 }, ms: 1 } })
    assert.equal(chargeBudget(ctx, { role: 'verifier', runner: 'frontier' }).ok, false, '1.04 spent')
  })

  test('limits of zero block every frontier call', () => {
    const noCalls = makeCtx({ frontier: { maxCallsPerDay: 0 } }).ctx
    assert.equal(chargeBudget(noCalls, { role: 'auditor', runner: 'frontier' }).reason, 'calls')
    const noDollars = makeCtx({ frontier: { maxUsdPerDay: 0, assumeUsdPerCall: 0.5 } }).ctx
    assert.equal(chargeBudget(noDollars, { role: 'auditor', runner: 'frontier' }).reason, 'usd')
  })
})

describe('the budget day', () => {
  test('the day is the UTC date', () => {
    const { ctx, clock } = makeCtx({ now: '2026-07-08T23:59:30.000Z' })
    assert.equal(budgetDay(ctx), '2026-07-08')
    clock.setNow('2026-07-09T00:00:00.000+02:00')
    assert.equal(budgetDay(ctx), '2026-07-08', 'still the 8th in UTC')
    clock.setNow('2026-07-08T23:00:00.000-02:00')
    assert.equal(budgetDay(ctx), '2026-07-09')
  })

  test('a new UTC day starts from zero: a role that was out of budget is available again', () => {
    const { ctx, clock } = makeCtx({ frontier: { maxCallsPerDay: 1, assumeUsdPerCall: 0.5 }, now: '2026-07-08T23:59:30.000Z' })
    assert.equal(chargeBudget(ctx, { role: 'verifier', runner: 'frontier' }).ok, true)
    assert.equal(chargeBudget(ctx, { role: 'verifier', runner: 'frontier' }).ok, false)
    assert.equal(budgetStatus(ctx, { runner: 'frontier' }).available, false)
    clock.advance(60_000)
    const status = budgetStatus(ctx, { runner: 'frontier' })
    assert.equal(status.available, true)
    assert.deepEqual([status.day, status.frontierCalls, status.frontierUsd], ['2026-07-09', 0, 0])
    assert.equal(onDisk(ctx).day, '2026-07-08', 'a query writes nothing')
    const charged = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    assert.equal(charged.ok, true)
    assert.deepEqual(onDisk(ctx), { day: '2026-07-09', frontierCalls: 1, frontierUsd: 0.5 }, 'the new day counts only its own call')
  })

  test('rollBudgetDay resets the counters when the stored day is another day, and writes nothing otherwise', () => {
    const { ctx, clock } = makeCtx({ frontier: { assumeUsdPerCall: 0.5 }, now: '2026-07-08T10:00:00.000Z' })
    chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    const state = loadState(ctx)
    const before = readFileSync(ctx.paths.integrity(), 'utf8')
    assert.deepEqual(rollBudgetDay(ctx, { state }), { rolled: false, budget: { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.5 } })
    assert.equal(readFileSync(ctx.paths.integrity(), 'utf8'), before, 'nothing was written')
    clock.setNow('2026-07-09T00:00:01.000Z')
    assert.deepEqual(rollBudgetDay(ctx, { state }), { rolled: true, budget: { day: '2026-07-09', frontierCalls: 0, frontierUsd: 0 } })
    assert.deepEqual(onDisk(ctx), { day: '2026-07-09', frontierCalls: 0, frontierUsd: 0 })
    assert.deepEqual(state.budget, onDisk(ctx))
    assert.equal(ctx.integrity.verify().ok, true)
  })

  test('a blocked charge on a new day still records the new day', () => {
    const { ctx, clock } = makeCtx({ frontier: { maxCallsPerDay: 0 }, now: '2026-07-08T10:00:00.000Z' })
    const state = loadState(ctx)
    state.budget = { day: '2026-07-01', frontierCalls: 9, frontierUsd: 4 }
    saveState(ctx, state)
    clock.setNow('2026-07-08T10:00:00.000Z')
    assert.equal(chargeBudget(ctx, { role: 'worker', runner: 'frontier' }).ok, false)
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 0, frontierUsd: 0 })
  })

  test('a run that ends after the day rolled leaves the new day alone', () => {
    const { ctx, clock } = makeCtx({ frontier: { assumeUsdPerCall: 0.5 }, now: '2026-07-08T23:50:00.000Z' })
    const overnight = chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    clock.advance(20 * 60 * 1000)
    const today = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    assert.deepEqual(onDisk(ctx), { day: '2026-07-09', frontierCalls: 1, frontierUsd: 0.5 })
    const settled = settleBudget(ctx, { charge: overnight.charge, result: { usage: { usd: 7 }, ms: 20 * 60 * 1000 } })
    assert.equal(settled.settled, true)
    assert.equal(settled.applied, false)
    assert.equal(settled.usd, 7)
    assert.deepEqual(onDisk(ctx), { day: '2026-07-09', frontierCalls: 1, frontierUsd: 0.5 }, "yesterday's call does not change today's total")
    settleBudget(ctx, { charge: today.charge, result: { usage: { usd: 0.2 }, ms: 1 } })
    assert.deepEqual(onDisk(ctx), { day: '2026-07-09', frontierCalls: 1, frontierUsd: 0.2 })
    assert.equal(refundBudget(ctx, { charge: chargeOn(ctx, clock, '2026-07-09T23:59:59.000Z', '2026-07-10T00:00:01.000Z') }).refunded, false, 'nor does a refund')
  })

  test('budgetOn gives the stored counters for their day and zero for any other', () => {
    const stored = { day: '2026-07-08', frontierCalls: 3, frontierUsd: 1.5 }
    assert.deepEqual(budgetOn(stored, '2026-07-08'), stored)
    assert.notEqual(budgetOn(stored, '2026-07-08'), stored, 'a copy')
    assert.deepEqual(budgetOn(stored, '2026-07-09'), { day: '2026-07-09', frontierCalls: 0, frontierUsd: 0 })
    assert.deepEqual(budgetOn(stored, '2026-07-07'), { day: '2026-07-07', frontierCalls: 0, frontierUsd: 0 })
  })
})

/** Charge at one instant and return the charge after moving the clock to another. */
function chargeOn(ctx, clock, at, then) {
  clock.setNow(at)
  const { charge } = chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
  clock.setNow(then)
  chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
  return charge
}

describe('availability queries', () => {
  test('budgetStatus says whether one more call fits, without charging, writing or journaling', () => {
    const { ctx } = makeCtx({ frontier: { maxCallsPerDay: 1, maxUsdPerDay: 20, assumeUsdPerCall: 0.5 } })
    assert.deepEqual(budgetStatus(ctx, { runner: 'frontier' }), {
      frontier: true, available: true, reason: null, day: '2026-07-08', frontierCalls: 0, frontierUsd: 0, maxCallsPerDay: 1, maxUsdPerDay: 20,
    })
    assert.equal(existsSync(ctx.paths.state()), false)
    chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    const before = readFileSync(ctx.paths.state(), 'utf8')
    for (let i = 0; i < 3; i += 1) {
      const status = budgetStatus(ctx, { runner: 'frontier' })
      assert.equal(status.available, false)
      assert.equal(status.reason, 'calls')
      assert.equal(status.frontierCalls, 1)
    }
    assert.equal(readFileSync(ctx.paths.state(), 'utf8'), before)
    assert.deepEqual(blocks(ctx), [], 'a query journals nothing')
  })

  test('a runner that is not frontier is always available', () => {
    const { ctx } = makeCtx({ frontier: { maxCallsPerDay: 0, maxUsdPerDay: 0 } })
    const status = budgetStatus(ctx, { runner: 'local' })
    assert.equal(status.frontier, false)
    assert.equal(status.available, true)
    assert.equal(status.reason, null)
  })

  test('budgetStatus judges by the state it is given', () => {
    const { ctx } = makeCtx({ frontier: { maxCallsPerDay: 5 } })
    const state = loadState(ctx)
    state.budget = { day: '2026-07-08', frontierCalls: 5, frontierUsd: 0 }
    assert.equal(budgetStatus(ctx, { runner: 'frontier', state }).available, false)
    state.budget = { day: '2026-07-07', frontierCalls: 5, frontierUsd: 0 }
    assert.equal(budgetStatus(ctx, { runner: 'frontier', state }).available, true, "yesterday's calls do not count")
    assert.equal(budgetStatus(ctx, { runner: 'frontier' }).available, true, 'by default: the state on disk')
  })

  test('journalBudgetBlock writes the event for a caller that gave up after a query', () => {
    const { ctx } = makeCtx()
    const event = journalBudgetBlock(ctx, { role: 'worker', runner: 'frontier', reason: 'usd' })
    assert.equal(event.type, 'budget.block')
    assert.deepEqual(blocks(ctx).map((e) => [e.role, e.runner, e.reason]), [['worker', 'frontier', 'usd']])
  })

  test('unmeteredRunners lists the frontier runners whose format cannot report a cost', () => {
    const { ctx } = makeCtx()
    assert.deepEqual(unmeteredRunners(ctx.config), ['dshFrontier', 'textFrontier'])
  })
})

describe('withBudget', () => {
  test('charge, run, settle: the charge is on disk while the runner runs', async () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.3 } })
    const state = loadState(ctx)
    let during = null
    const outcome = await withBudget(ctx, { role: 'verifier', runner: 'frontier', state }, async () => {
      during = onDisk(ctx)
      return { ended: 'normal', usage: { usd: 0.07 }, ms: 4000 }
    })
    assert.deepEqual(during, { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.3 })
    assert.equal(outcome.blocked, false)
    assert.equal(outcome.usd, 0.07)
    assert.equal(outcome.result.ended, 'normal')
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.07 })
    assert.deepEqual(state.budget, onDisk(ctx))
  })

  test('a blocked invocation is not run', async () => {
    const { ctx } = makeCtx({ frontier: { maxCallsPerDay: 0 } })
    let ran = false
    const outcome = await withBudget(ctx, { role: 'verifier', runner: 'frontier' }, async () => {
      ran = true
      return {}
    })
    assert.deepEqual(outcome, { blocked: true, reason: 'calls', result: null })
    assert.equal(ran, false)
    assert.deepEqual(blocks(ctx).map((e) => [e.role, e.runner]), [['verifier', 'frontier']])
  })

  test('a runner that is not frontier runs uncharged', async () => {
    const { ctx } = makeCtx({ frontier: { maxCallsPerDay: 0 } })
    const outcome = await withBudget(ctx, { role: 'worker', runner: 'local' }, async () => ({ ended: 'normal', usage: {}, ms: 5 }))
    assert.equal(outcome.blocked, false)
    assert.equal(outcome.usd, null)
    assert.equal(existsSync(ctx.paths.state()), false)
  })

  test('when the run throws, the charge is settled by run time and the error is rethrown', async () => {
    const { ctx, clock } = makeCtx({ frontier: { assumeUsdPerCall: 0.01, assumeUsdPerMinute: 6, maxUsdPerDay: 1000 } })
    await assert.rejects(
      withBudget(ctx, { role: 'planner', runner: 'frontier' }, async () => {
        clock.advance(30_000)
        throw new Error('the runner module failed')
      }),
      /the runner module failed/,
    )
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 1, frontierUsd: 3 }, 'half a minute at 6 dollars per minute')
  })
})

describe('integrity', () => {
  test('a state.json changed outside ratchet is not charged over', () => {
    const { ctx } = makeCtx()
    chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    const tampered = JSON.parse(readFileSync(ctx.paths.state(), 'utf8'))
    tampered.budget.frontierCalls = 0
    writeFileSync(ctx.paths.state(), JSON.stringify(tampered))
    assert.throws(() => chargeBudget(ctx, { role: 'worker', runner: 'frontier' }), (error) => error instanceof RatchetError && error.code === 'E_INTEGRITY_VIOLATION')
  })
})

describe('open charges and a supervisor that died (section 9.5 with 6.1 step 4)', () => {
  const open = (ctx) => loadState(ctx).openCharges ?? []
  /** A context that holds a lock with the given token, as a supervisor does (the token, and a confirm that passes). */
  const holding = (ctx, token) => {
    ctx.lock = { token, confirm() {} }
    return ctx
  }

  test('a charge is listed as open in the same write, and settling or refunding it takes it off the list', () => {
    const { ctx } = makeCtx({ frontier: { assumeUsdPerCall: 0.5 } })
    holding(ctx, 'tok-a')
    const first = chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    const second = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })
    assert.deepEqual(open(ctx).map((entry) => [entry.id, entry.role, entry.runner, entry.day, entry.usd, entry.lockToken]), [
      [first.charge.id, 'worker', 'frontier', '2026-07-08', 0.5, 'tok-a'],
      [second.charge.id, 'verifier', 'frontier', '2026-07-08', 0.5, 'tok-a'],
    ])
    assert.equal(typeof open(ctx)[0].startedAt, 'string')
    settleBudget(ctx, { charge: first.charge, result: { usage: { usd: 0.1 }, ms: 1 } })
    assert.deepEqual(open(ctx).map((entry) => entry.id), [second.charge.id])
    refundBudget(ctx, { charge: second.charge })
    assert.deepEqual(open(ctx), [])
    assert.deepEqual(onDisk(ctx), { day: '2026-07-08', frontierCalls: 1, frontierUsd: 0.1 }, 'state.budget keeps its three keys')
    assert.equal(chargeBudget(ctx, { role: 'worker', runner: 'local' }).charge, null, 'a runner that is not frontier opens nothing')
    assert.deepEqual(open(ctx), [])
  })

  test('the open charges of a replaced lock are charged by run time: until now when the dead lock still had children, else until its last heartbeat', () => {
    const { ctx, clock } = makeCtx({ frontier: { assumeUsdPerCall: 0.5, assumeUsdPerMinute: 6, maxUsdPerDay: 1000 } })
    holding(ctx, 'dead')
    const running = chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    const quiet = chargeBudget(ctx, { role: 'auditor', runner: 'frontier' })
    assert.equal(running.ok && quiet.ok, true)
    clock.advance(10 * 60 * 1000)
    holding(ctx, 'alive')
    const mine = chargeBudget(ctx, { role: 'verifier', runner: 'frontier' })

    // The dead lock listed a child: its runs went on until this tick replaced the lock (now, 10 minutes).
    const withChildren = settleOrphanCharges(ctx, { replaced: { token: 'dead', heartbeatAt: '2026-07-08T12:01:00.000Z', children: [4242] } })
    assert.deepEqual(withChildren.settled.map((entry) => [entry.role, entry.ms, entry.usd, entry.applied]), [['worker', 600000, 60, true], ['auditor', 600000, 60, true]])
    assert.deepEqual(open(ctx).map((entry) => entry.id), [mine.charge.id], 'the current supervisor\'s own charge stays open')
    approx(onDisk(ctx).frontierUsd, 60 + 60 + 0.5)
    assert.equal(onDisk(ctx).frontierCalls, 3, 'calls are not changed')
    assert.deepEqual(settleOrphanCharges(ctx, { replaced: null }).settled, [], 'nothing is settled twice')
    assert.equal(ctx.integrity.verify().ok, true)
  })

  test('without children the run is charged until the dead lock\'s last heartbeat, at least assumeUsdPerCall; a charge of another day leaves today alone', () => {
    const { ctx, clock } = makeCtx({ frontier: { assumeUsdPerCall: 0.5, assumeUsdPerMinute: 6, maxUsdPerDay: 1000 }, now: '2026-07-08T23:50:00.000Z' })
    holding(ctx, 'dead')
    chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    clock.advance(5 * 60 * 1000)
    holding(ctx, 'alive')
    const settled = settleOrphanCharges(ctx, { replaced: { token: 'dead', heartbeatAt: '2026-07-08T23:52:00.000Z', children: [] } })
    assert.deepEqual(settled.settled.map((entry) => [entry.ms, entry.usd, entry.applied]), [[120000, 12, true]])
    approx(onDisk(ctx).frontierUsd, 12)

    holding(ctx, 'dead-2')
    chargeBudget(ctx, { role: 'worker', runner: 'frontier' })
    clock.advance(20 * 60 * 1000) // the next UTC day
    rollBudgetDay(ctx)
    holding(ctx, 'alive-2')
    const overnight = settleOrphanCharges(ctx, { replaced: { token: 'dead-2', heartbeatAt: null, children: [1] } })
    assert.deepEqual(overnight.settled.map((entry) => [entry.day, entry.applied]), [['2026-07-08', false]])
    assert.deepEqual(onDisk(ctx), { day: '2026-07-09', frontierCalls: 0, frontierUsd: 0 }, "yesterday's run does not change today's total")
    assert.deepEqual(open(ctx), [])
  })
})
