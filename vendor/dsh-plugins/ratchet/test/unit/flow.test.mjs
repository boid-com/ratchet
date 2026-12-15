/**
 * Flow measures (FLOW.md F2): computed from the journal with known answers, on a generated journal against
 * a fixed calendar, from the fields a cycle and a command now journal, and fast on a large journal.
 */
import assert from 'node:assert/strict'
import { sampleJournal } from '../fixtures/synthetic.mjs'
import { after, describe, test } from 'node:test'
import { FLOW_VERSION, cyclesOf, flowHeadline, flowLines, flowMeasures, parseSince, quantile } from '../../src/flow.mjs'
import { createTask, transitionTask } from '../../src/ledger.mjs'
import { ratchet, ratchetAsync, waitFor } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const T0 = Date.parse('2026-11-19T00:00:00.000Z')
const MIN = 60_000
/** An event `minutes` after T0. */
const at = (minutes, type, fields = {}) => ({ ts: new Date(T0 + minutes * MIN).toISOString(), type, ...fields })

/**
 * A two-hour journal with a known answer for every measure:
 * - cycle 1 works 0-30 (phases recorded), cycle 2 is idle 40-41, cycle 3 works 60-100 and never closes (a
 *   crash: it ends at its last event, 100), cycle 4 works 110-115 and is stopped;
 * - task A: ready at 0, attempt 1 starts at 1 and runs 2-12 (ranAt/ranTo), fails at 14; attempt 2 starts at
 *   20, runs 21-25, integrated at 27 (replayed), accepted at 28;
 * - task B: ready at 59, attempt 1 starts at 61, no ranAt (ms 8 min: 61-69 estimated), integration conflict
 *   at 75; ready again at 76, attempt 2 starts at 80, runs 81-90, integrated at 95, accepted at 96;
 * - commands: decide waited 5 min, decide waited 1 min, review.ack waited 0, task.hold waited 20 min;
 * - the batched suite: one pass, one failure that reverts B.
 */
function journal() {
  return [
    at(0, 'tick.start', { tick: 1 }),
    at(0, 'task.status', { taskId: 'A', from: 'proposed', to: 'ready' }),
    at(1, 'attempt.start', { taskId: 'A', attempt: 1 }),
    at(1, 'task.status', { taskId: 'A', from: 'ready', to: 'running' }),
    at(14, 'attempt.end', { taskId: 'A', attempt: 1, outcome: 'verify-fail', ms: 10 * MIN, ranAt: new Date(T0 + 2 * MIN).toISOString(), ranTo: new Date(T0 + 12 * MIN).toISOString() }),
    at(14, 'task.status', { taskId: 'A', from: 'running', to: 'ready' }),
    at(15, 'human.action', { action: 'decide', waitedMs: 5 * MIN }),
    at(20, 'attempt.start', { taskId: 'A', attempt: 2 }),
    at(27, 'integrate.result', { taskId: 'A', attempt: 2, replayed: true }),
    at(28, 'attempt.end', { taskId: 'A', attempt: 2, outcome: 'accepted', ms: 4 * MIN, ranAt: new Date(T0 + 21 * MIN).toISOString(), ranTo: new Date(T0 + 25 * MIN).toISOString() }),
    at(29, 'batch.result', { result: 'pass', reverted: [] }),
    at(30, 'tick.end', { tick: 1, phases: { recover: 2 * MIN, dispatch: 25 * MIN, close: 3 * MIN } }),
    at(31, 'human.action', { action: 'review.ack' }),
    at(40, 'tick.start', { tick: 2 }),
    at(41, 'tick.idle', { tick: 2 }),
    at(59, 'task.status', { taskId: 'B', from: 'proposed', to: 'ready' }),
    at(60, 'tick.start', { tick: 3 }),
    at(61, 'attempt.start', { taskId: 'B', attempt: 1 }),
    at(70, 'human.action', { action: 'decide', waitedMs: MIN }),
    at(75, 'attempt.end', { taskId: 'B', attempt: 1, outcome: 'integration-conflict', ms: 8 * MIN }),
    at(76, 'task.status', { taskId: 'B', from: 'running', to: 'ready' }),
    at(80, 'attempt.start', { taskId: 'B', attempt: 2 }),
    at(95, 'integrate.result', { taskId: 'B', attempt: 2, replayed: false }),
    at(96, 'attempt.end', { taskId: 'B', attempt: 2, outcome: 'accepted', ms: 9 * MIN, ranAt: new Date(T0 + 81 * MIN).toISOString(), ranTo: new Date(T0 + 90 * MIN).toISOString() }),
    at(100, 'batch.result', { result: 'fail', reverted: ['B'] }),
    at(110, 'tick.start', { tick: 4 }),
    at(112, 'human.action', { action: 'task.hold', waitedMs: 20 * MIN }),
    at(115, 'tick.stopped', { tick: 4, reason: 'halt', phases: { dispatch: 5 * MIN } }),
  ]
}

describe('F2 flow measures from a journal with known answers', () => {
  const flow = flowMeasures(journal(), { now: T0 + 120 * MIN, slots: 1 })

  test('the window, the lock and the cycles', () => {
    assert.equal(flow.version, FLOW_VERSION)
    assert.deepEqual(flow.window, { from: new Date(T0).toISOString(), to: new Date(T0 + 120 * MIN).toISOString(), ms: 120 * MIN })
    // 30 + 1 + 40 + 5 minutes of 120.
    assert.deepEqual(flow.lock, { cycles: 4, working: 3, heldMs: 76 * MIN, share: 0.633 })
    assert.deepEqual([flow.cycles.working, flow.cycles.medianMs, flow.cycles.p90Ms, flow.cycles.longestMs], [3, 30 * MIN, 40 * MIN, 40 * MIN])
    assert.equal(flow.cycles.phased, 2)
    assert.deepEqual(flow.cycles.phases, [
      { step: 'dispatch', totalMs: 30 * MIN, share: 0.857, medianMs: 5 * MIN },
      { step: 'close', totalMs: 3 * MIN, share: 0.086, medianMs: 3 * MIN },
      { step: 'recover', totalMs: 2 * MIN, share: 0.057, medianMs: 2 * MIN },
    ])
  })

  test('a cycle that never closed ends at its last event', () => {
    const cycles = cyclesOf(journal())
    assert.deepEqual(cycles.map((cycle) => [cycle.tick, (cycle.to - cycle.from) / MIN, cycle.working]), [[1, 30, true], [2, 1, false], [3, 40, true], [4, 5, true]])
  })

  test('operator commands: every human action, by action; the wait is of those that waited', () => {
    // Waits 5, 1, 20 min and one command that found the lock free: the median of those that waited is 5 min.
    assert.deepEqual({ ...flow.commands, byAction: undefined }, { count: 4, waited: 3, medianMs: 5 * MIN, p95Ms: 20 * MIN, worstMs: 20 * MIN, byAction: undefined })
    assert.deepEqual(flow.commands.byAction, [
      { action: 'task.hold', count: 1, waited: 1, medianMs: 20 * MIN, p95Ms: 20 * MIN, worstMs: 20 * MIN },
      { action: 'decide', count: 2, waited: 2, medianMs: MIN, p95Ms: 5 * MIN, worstMs: 5 * MIN },
      { action: 'review.ack', count: 1, waited: 0, medianMs: null, p95Ms: null, worstMs: null },
    ])
    assert.match(flowHeadline(flow), /3 of 4 commands waited, median 5 min, worst 20 min/)
  })

  test('a cycle still running when flow is asked for ends now and is not a working cycle\'s length', () => {
    // A 10-min cycle, a cycle started at 20 with an attempt at 21, asked at 60: the lock was held 50 of 60 min.
    const running = [at(0, 'tick.start', { tick: 1 }), at(10, 'tick.end', { tick: 1 }), at(20, 'tick.start', { tick: 2 }), at(21, 'attempt.start', { taskId: 'A', attempt: 1 })]
    const probe = flowMeasures(running, { now: T0 + 60 * MIN })
    assert.equal(probe.lock.share, 0.833)
    assert.deepEqual([probe.cycles.working, probe.cycles.running, probe.cycles.medianMs], [1, 1, 10 * MIN])
    assert.equal(cyclesOf(running).at(-1).to, T0 + 21 * MIN, 'without now, at its last event')
    assert.equal(cyclesOf(running, { now: T0 + 60 * MIN }).at(-1).running, true)
  })

  test('a late verification\'s second attempt.end keeps the outcome; the run is the first end\'s', () => {
    const late = [
      at(0, 'tick.start', { tick: 1 }),
      at(1, 'attempt.start', { taskId: 'A', attempt: 1 }),
      at(9, 'attempt.end', { taskId: 'A', attempt: 1, outcome: 'gated', ms: 8 * MIN, ranAt: new Date(T0 + 3 * MIN).toISOString(), ranTo: new Date(T0 + 7 * MIN).toISOString() }),
      at(10, 'tick.end', { tick: 1 }),
      at(20, 'tick.start', { tick: 2 }),
      at(25, 'integrate.result', { taskId: 'A', attempt: 1, replayed: false }),
      at(25, 'attempt.end', { taskId: 'A', attempt: 1, outcome: 'accepted', resumed: true }),
      at(26, 'tick.end', { tick: 2 }),
    ]
    const measured = flowMeasures(late, { now: T0 + 30 * MIN })
    assert.equal(measured.tries.accepted, 1, 'the outcome is the last end\'s')
    assert.deepEqual([measured.toIntegrated.count, measured.toIntegrated.medianMs], [1, 18 * MIN], 'from the run\'s end at 7 to 25')
    assert.deepEqual([measured.slotWait.count, measured.slotWait.medianMs], [1, 2 * MIN], 'started at 1, ran from 3')
    assert.equal(measured.slots.usedMs, 4 * MIN)
  })

  test('flows in flight and worker slots: measured runs and one run estimated from its length', () => {
    // A in flight 1-14 and 20-28, B 61-75 and 80-96: 51 minutes at one, never two.
    assert.equal(flow.flows.maxInFlight, 1)
    assert.deepEqual(flow.flows.msAt, { 0: 69 * MIN, 1: 51 * MIN })
    assert.equal(flow.flows.meanInFlight, 0.425)
    // Runs: 10 + 4 + 8 (estimated, 61-69) + 9 = 31 minutes of 120.
    assert.deepEqual(flow.slots, { available: 1, usedMs: 31 * MIN, share: 0.258, measuredRuns: 3, estimatedRuns: 1 })
  })

  test('a ready task waited for a slot from ready to its next start', () => {
    // A: 0 -> 1 and 14 -> 20; B: 59 -> 61 and 76 -> 80.
    assert.deepEqual(flow.readyWait, { count: 4, medianMs: 2 * MIN, p95Ms: 6 * MIN, worstMs: 6 * MIN })
  })

  test('tries, integration, finished to integrated, the batched suite', () => {
    assert.deepEqual(flow.tries, { attempts: 4, accepted: 2, perAccepted: 2, medianPerAccepted: 2 })
    assert.deepEqual(flow.integration, { integrated: 2, replayed: 1, conflicts: 1, replayedPerAccepted: 0.5, conflictsPerAccepted: 0.5 })
    // A: ran to 25, integrated 27; B: ran to 90, integrated 95.
    assert.deepEqual(flow.toIntegrated, { count: 2, medianMs: 2 * MIN, p90Ms: 5 * MIN, worstMs: 5 * MIN })
    assert.deepEqual(flow.suite, { runs: 2, failed: 1, reverts: 1, reverted: ['B'] })
  })

  test('the window hour by hour', () => {
    assert.deepEqual(flow.hours, [
      { from: new Date(T0).toISOString(), lockShare: 0.517, started: 2, accepted: 1, meanInFlight: 0.35 },
      { from: new Date(T0 + 60 * MIN).toISOString(), lockShare: 0.75, started: 2, accepted: 1, meanInFlight: 0.5 },
    ])
  })

  test('--since cuts the window: only what happened after it counts', () => {
    const late = flowMeasures(journal(), { since: T0 + 60 * MIN, now: T0 + 120 * MIN, slots: 1 })
    assert.deepEqual([late.lock.cycles, late.lock.heldMs, late.cycles.working], [2, 45 * MIN, 2])
    assert.deepEqual([late.commands.count, late.tries.accepted, late.suite.runs], [2, 1, 1])
  })

  test('an empty journal gives zeros and nulls, not errors', () => {
    const empty = flowMeasures([], { now: T0 })
    assert.equal(empty.lock.share, null)
    assert.deepEqual([empty.cycles.working, empty.commands.count, empty.tries.perAccepted, empty.hours.length], [0, 0, null, 0])
    assert.match(flowHeadline(empty), /no working cycle; 0 commands, none waited/)
  })

  test('the document has a stable shape', () => {
    const shape = (value) => (value === null || typeof value !== 'object' ? typeof value : Array.isArray(value) ? [value.length === 0 ? 'empty' : shape(value[0])] : Object.fromEntries(Object.keys(value).sort().map((key) => [key, key === 'msAt' ? 'levels' : shape(value[key])])))
    assert.deepEqual(shape(flow), {
      commands: { byAction: [{ action: 'string', count: 'number', medianMs: 'number', p95Ms: 'number', waited: 'number', worstMs: 'number' }], count: 'number', medianMs: 'number', p95Ms: 'number', waited: 'number', worstMs: 'number' },
      cycles: { longestMs: 'number', medianMs: 'number', p90Ms: 'number', phased: 'number', phases: [{ medianMs: 'number', share: 'number', step: 'string', totalMs: 'number' }], running: 'number', working: 'number' },
      flows: { maxInFlight: 'number', meanInFlight: 'number', msAt: 'levels' },
      hours: [{ accepted: 'number', from: 'string', lockShare: 'number', meanInFlight: 'number', started: 'number' }],
      integration: { conflicts: 'number', conflictsPerAccepted: 'number', integrated: 'number', replayed: 'number', replayedPerAccepted: 'number' },
      lock: { cycles: 'number', heldMs: 'number', share: 'number', working: 'number' },
      readyWait: { count: 'number', medianMs: 'number', p95Ms: 'number', worstMs: 'number' },
      slotWait: { count: 'number', medianMs: 'number', p95Ms: 'number', worstMs: 'number' },
      slots: { available: 'number', estimatedRuns: 'number', measuredRuns: 'number', share: 'number', usedMs: 'number' },
      suite: { failed: 'number', reverted: ['string'], reverts: 'number', runs: 'number' },
      tests: { inTries: { checksMs: 'number', gates: 'number', ms: 'number', suiteMs: 'number' }, onTips: { ms: 'number', runs: 'number' }, perAccepted: { inTriesMs: 'number', onTipsMs: 'number' }, selectionMisses: 'number', share: 'number' },
      toIntegrated: { count: 'number', medianMs: 'number', p90Ms: 'number', worstMs: 'number' },
      tries: { accepted: 'number', attempts: 'number', medianPerAccepted: 'number', perAccepted: 'number' },
      version: 'number',
      window: { from: 'string', ms: 'number', to: 'string' },
    })
    const lines = flowLines(flow).join('\n')
    assert.match(lines, /lock: cycles held it 63% of the time/)
    assert.match(lines, /task\.hold: 1 of 1 waited; median 20 min/)
  })

  test('FLOW.md F11.8: what testing cost, in tries and on tips, per accepted task', () => {
    const testing = [
      at(13, 'gate.result', { taskId: 'A', attempt: 1, result: 'fail', tree: 't1', testMs: { checks: 30_000, suite: 0 } }),
      at(26, 'gate.result', { taskId: 'A', attempt: 2, result: 'pass', tree: 't2', testMs: { checks: 20_000, suite: 90_000 } }),
      at(29, 'suite.measured', { commit: 'c1', state: 'pass', ms: 5 * MIN, passCount: 10 }),
      at(94, 'gate.result', { taskId: 'B', attempt: 2, result: 'pass', tree: 't3', testMs: { checks: 10_000, suite: 50_000 } }),
      at(99, 'suite.measured', { commit: 'c2', state: 'fail', ms: 7 * MIN, passCount: 9 }),
      at(99, 'selection.miss', { taskId: 'B', tests: ['test/x'], count: 1 }),
      at(99, 'gate.result', { taskId: 'B', attempt: 1, result: 'fail', tree: 't0' }),
    ]
    const events = [...journal(), ...testing].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
    const { tests } = flowMeasures(events, { now: T0 + 120 * MIN, slots: 1 })
    assert.deepEqual(tests, {
      inTries: { ms: 200_000, checksMs: 60_000, suiteMs: 140_000, gates: 3 },
      onTips: { ms: 12 * MIN, runs: 2 },
      perAccepted: { inTriesMs: 100_000, onTipsMs: 6 * MIN },
      share: Math.round((920_000 / (120 * MIN)) * 1000) / 1000,
      selectionMisses: 1,
    })
    assert.match(flowLines(flowMeasures(events, { now: T0 + 120 * MIN })).join('\n'), /testing: 3\.3 min in 3 done gates \(checks 1 min, suite 2\.3 min\), 12 min in 2 runs of the suite on tips; per accepted task 1\.7 min in tries, 6 min on tips; 13% of the window; 1 selection misses/)
    assert.equal(flowMeasures([], { now: T0 }).tests.perAccepted, null)
  })

  test('parseSince takes an ISO time or a duration back from now', () => {
    assert.equal(parseSince('90m', T0), T0 - 90 * MIN)
    assert.equal(parseSince('6h', T0), T0 - 360 * MIN)
    assert.equal(parseSince('3d', T0), T0 - 3 * 24 * 60 * MIN)
    assert.equal(parseSince('2026-11-18T12:00:00Z', T0), Date.parse('2026-11-18T12:00:00Z'))
    assert.throws(() => parseSince('yesterday', T0), /ISO time or a duration/)
    // Date.parse would take these for 1990 and June 2001.
    assert.throws(() => parseSince('90', T0), /ISO time or a duration/)
    assert.throws(() => parseSince('6', T0), /ISO time or a duration/)
    assert.throws(() => parseSince('2026-11-18', T0), /ISO time or a duration/)
    // A window cannot start before the journal: an absurd --since is cut at the first event, not an error.
    const far = flowMeasures(journal(), { since: parseSince('999999999d', T0 + 120 * MIN), now: T0 + 120 * MIN })
    assert.deepEqual([far.window.from, far.hours.length], [new Date(T0).toISOString(), 2])
    assert.deepEqual([quantile([], 0.5), quantile([1, 2, 3, 4], 0.5), quantile([1, 2, 3, 4], 0.95)], [null, 2, 4])
  })
})

describe('flow across a full day of generated project activity', () => {
  const { events, since, now } = sampleJournal()
  const flow = flowMeasures(events, { since, now, slots: 1 })

  test('the lock share and the cycle lengths match the generated cycle lengths', () => {
    assert.equal(flow.lock.share, 0.943, 'about 94%, 26.7 of 28.4 h')
    assert.equal(Math.round(flow.lock.heldMs / 360_000) / 10, 26.8)
    assert.equal(Math.round(flow.cycles.medianMs / 6000) / 10, 19.6, 'median 19.6 min')
    assert.equal(Math.round(flow.cycles.p90Ms / 60_000), 45, '90th 45 min')
    assert.equal(Math.round(flow.cycles.longestMs / 1000), 3993, 'longest 3,993 s')
    assert.equal(flow.cycles.working, 74)
  })

  test('the slot use matches the expected total and outcomes', () => {
    assert.equal(flow.slots.share, 0.596, 'a worker generated for 16.9 of 28.4 h (60%)')
    assert.equal(flow.tries.accepted, 50, '50 accepted')
    assert.deepEqual(flow.suite.reverted, ['T0043', 'T0044'], 'T0043 and T0044 rolled back')
  })

  test('command waits are not in this journal: these command records omit the wait field', () => {
    assert.equal(flow.commands.waited, 0)
    assert.ok(flow.commands.count > 100)
  })
})

test('F2 computes the measures of a 100,000-event journal in under two seconds', () => {
  const events = []
  let minute = 0
  for (let tick = 1; events.length < 100_000; tick += 1) {
    events.push(at(minute, 'tick.start', { tick }))
    if (tick % 5 === 0) {
      const taskId = `T${tick}`
      events.push(at(minute, 'task.status', { taskId, from: 'proposed', to: 'ready' }))
      events.push(at(minute + 1, 'attempt.start', { taskId, attempt: 1 }))
      events.push(at(minute + 2, 'human.action', { action: 'decide', waitedMs: 30_000 }))
      events.push(at(minute + 3, 'integrate.result', { taskId, attempt: 1, replayed: false }))
      events.push(at(minute + 4, 'attempt.end', { taskId, attempt: 1, outcome: 'accepted', ms: 2 * MIN, ranAt: new Date(T0 + (minute + 1) * MIN).toISOString(), ranTo: new Date(T0 + (minute + 3) * MIN).toISOString() }))
      events.push(at(minute + 5, 'tick.end', { tick, phases: { dispatch: 4 * MIN, close: MIN } }))
      minute += 6
    } else {
      events.push(at(minute, 'tick.idle', { tick }))
      minute += 1
    }
  }
  const started = performance.now()
  const flow = flowMeasures(events, { now: T0 + minute * MIN, slots: 1 })
  const ms = performance.now() - started
  assert.ok(flow.tries.accepted > 5000)
  assert.ok(ms < 2000, `took ${Math.round(ms)} ms`)
})

describe('F2 the fields a cycle and a command journal', () => {
  /** `slow` sleeps three seconds; `other` and `third` are never started (one try per cycle). */
  const WORKER = `note('started', TASK_ID)
await sleep(3000)
write('src/' + TASK_ID + '/out.txt', 'made\\n')`

  test('the lock step starts once the lock is held: a cycle that waited for a command does not count the wait', async () => {
    const project = await startProject({ agents: { w: WORKER }, config: { tick: { maxAttempts: 1 } } })
    createTask(project.ctx, { id: 'slow', title: 'slow', goal: 'make slow', check: { cmd: 'test -f src/slow/out.txt', timeoutSec: 30 }, scope: ['src/slow/**'] })
    transitionTask(project.ctx, 'slow', 'ready', { reason: 'test' })
    const command = await project.holdLock({ mode: 'cli' })
    const released = new Promise((resolve) => setTimeout(() => resolve(command.lock.release()), 2000))
    assert.equal(await project.tick(), 0)
    await released
    const [end] = project.events('tick.end')
    const [start] = project.events('tick.start')
    const total = Object.values(end.phases).reduce((sum, ms) => sum + ms, 0)
    const span = Date.parse(end.ts) - Date.parse(start.ts)
    assert.ok(end.phases.lock < 1000, `lock ${end.phases.lock} ms: the two seconds of waiting are in no step`)
    assert.ok(total <= span + 500, `the steps (${total} ms) fit in the cycle (${span} ms)`)
  })

  test('tick.end carries the time of each step, attempt.end the run, a command that waited its wait; ratchet flow reads them', async () => {
    const project = await startProject({ agents: { w: WORKER }, config: { tick: { maxAttempts: 1 }, monitor: { pollSeconds: 0.2 } } })
    for (const [id, priority] of [['slow', 10], ['other', 20], ['third', 30]]) {
      createTask(project.ctx, { id, title: id, goal: `make ${id}`, check: { cmd: `test -f src/${id}/out.txt`, timeoutSec: 30 }, scope: [`src/${id}/**`], priority })
      transitionTask(project.ctx, id, 'ready', { reason: 'test' })
    }
    const tick = project.tick()
    await waitFor(() => project.notes('w', 'started').length === 1, { timeoutMs: 30_000 })
    const held = ratchetAsync(project, ['task', 'hold', 'other', 'waits for the cycle', '--json'])
    await tick
    const done = await held.done
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stderr, /waiting for the supervisor lock/)

    const [end] = project.events('tick.end')
    const [start] = project.events('tick.start')
    const steps = Object.keys(end.phases)
    for (const step of ['lock', 'integrity', 'recover', 'pre-check', 'dispatch', 'close']) assert.ok(steps.includes(step), `${step} in ${steps}`)
    assert.ok(Object.values(end.phases).every((ms) => Number.isInteger(ms) && ms >= 0))
    assert.ok(end.phases.dispatch >= 2500, `dispatch ${end.phases.dispatch} ms holds the three-second run`)
    const total = Object.values(end.phases).reduce((sum, ms) => sum + ms, 0)
    const span = Date.parse(end.ts) - Date.parse(start.ts)
    assert.ok(total <= span + 1000 && total >= span * 0.8, `the steps (${total} ms) account for the cycle (${span} ms)`)

    const [attempt] = project.events('attempt.end', 'slow')
    assert.ok(Date.parse(attempt.ranTo) - Date.parse(attempt.ranAt) >= 2500, JSON.stringify(attempt))
    assert.ok(Math.abs(Date.parse(attempt.ranTo) - Date.parse(attempt.ranAt) - attempt.ms) < 1500)

    const [hold] = project.events('human.action').filter((event) => event.action === 'task.hold')
    assert.ok(hold.waitedMs >= 500, `waited ${hold.waitedMs} ms`)
    // Outside a cycle nothing waits, and the event is as it was.
    const free = ratchet(project, ['task', 'hold', 'third', 'later'])
    assert.equal(free.code, 0, free.stderr)
    const [, again] = project.events('human.action').filter((event) => event.action === 'task.hold')
    assert.equal(Object.hasOwn(again, 'waitedMs'), false)

    const read = ratchet(project, ['flow', '--json'])
    assert.equal(read.code, 0, read.stderr)
    const flow = JSON.parse(read.stdout)
    assert.equal(flow.cycles.working, 1)
    assert.ok(flow.cycles.phases.some((phase) => phase.step === 'dispatch'))
    assert.deepEqual(flow.commands.byAction.find((entry) => entry.action === 'task.hold'), { action: 'task.hold', count: 2, waited: 1, medianMs: hold.waitedMs, p95Ms: hold.waitedMs, worstMs: hold.waitedMs })
    assert.deepEqual([flow.slots.measuredRuns, flow.slots.estimatedRuns], [1, 0])
    assert.equal(ratchet(project, ['flow', '--since', 'later']).code, 3)
    assert.match(ratchet(project, ['flow', '--since', '2h']).stdout, /lock: cycles held it/)
    assert.match(ratchet(project, ['digest']).stdout, /Flow \(last 24 h\): cycles held the lock \d+% of the time; 1 working/)
    assert.ok(JSON.parse(ratchet(project, ['version', '--json']).stdout).capabilities.includes('flow.measures'))
  })
})

test('a large journal is scanned for cycles and indexed once for every other measure', () => {
  let reads = 0
  const rows = journal().map((event) => ({
    ...event,
    get ts() { reads += 1; return event.ts },
  }))
  const options = { since: T0 + 15 * MIN, now: T0 + 120 * MIN, slots: 2 }
  const measured = flowMeasures(rows, options)
  assert.deepEqual(measured, flowMeasures(journal(), options))
  assert.ok(reads <= 2 * rows.length + 2, `read ${reads} timestamps for ${rows.length} events`)
})
