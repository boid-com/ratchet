// FLOW.md F22 (NX-18): the manager's park defers a ready task to its next review; it never blocks it.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { monoNow } from '../../src/clock.mjs'
import { createContext } from '../../src/context.mjs'
import { HUMAN_HOLD, dispatchCandidates, loadTasks, transitionTask } from '../../src/ledger.mjs'
import { applyManagerAction } from '../../src/manager.mjs'
import { loadState } from '../../src/state.mjs'
import { runTick } from '../../src/tick.mjs'
import { agent, waitFor } from '../helpers/kit.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FILES = { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const own = (id, extra = {}) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 }, ...extra })
const PARK = { kind: 'park', taskId: 'a', observation: 'b changes the same screen and starts next.', reason: 'Run a after b has landed.' }
/** A manager that parks `a` in its first review and changes nothing in the others. */
const MANAGER = (repo) => agent(repo, 'm', `out('manager', bump() === 1
  ? ${JSON.stringify({ summary: 'a should wait for b.', actions: [PARK] })}
  : { summary: 'Nothing to change.', actions: [] })`, { frontier: true })
const HOUR = 60 * 60_000

/** The system clock with its wall time moved forward by `advance(ms)`; the monotonic clock runs as usual. */
function movableClock() {
  let offset = 0
  const now = () => new Date(Date.now() + offset)
  return { now, iso: () => now().toISOString(), mono: monoNow, advance: (ms) => { offset += ms } }
}

/**
 * Tasks `a` (first in line) and `b`, the manager above, and cycles run on a movable clock.
 * @returns {Promise<{ p: object, clock: ReturnType<typeof movableClock>, tick: () => Promise<number> }>}
 */
async function parkingProject({ pipeline, worker = WORKER }) {
  const p = await startProject({ files: FILES, agents: { w: worker, m: MANAGER },
    config: { roles: { worker: ['w'], manager: 'm' }, parallel: { pipeline }, tick: { maxAttempts: 4 } } })
  await p.addTask(own('a', { priority: 1 }))
  await p.addTask(own('b', { priority: 2 }))
  const clock = movableClock()
  const ctx = createContext({ repo: p.dir, stateDir: join(p.dir, '.ratchet'), config: p.ctx.config, env: cleanEnv(), clock,
    log: (level, message) => p.logs.push(`${level}: ${message}`) })
  return { p, clock, tick: () => runTick(ctx, { handleSignals: false }) }
}

const startedTasks = (p) => p.events('attempt.start').map((event) => event.taskId)

for (const pipeline of [false, true]) {
  const loop = pipeline ? 'pipelined' : 'serial'

  test(`a parked task waits for the next review, then a free slot runs it with no question (${loop} dispatch)`, async () => {
    const { p, clock, tick } = await parkingProject({ pipeline })

    // The review parks a, first in line; it stays ready, and the free slot runs b instead.
    assert.equal(await tick(), 0, p.logs.join('\n'))
    const until = new Date(Date.parse(loadState(p.ctx).manager.lastAt) + HOUR).toISOString()
    assert.equal(p.task('a').status, 'ready')
    assert.equal(p.task('a').parkedUntil, until, 'parked until the next review is due')
    assert.deepEqual(p.events('task.parked').map(({ taskId, until: at, reason }) => ({ taskId, until: at, reason })), [{ taskId: 'a', until, reason: PARK.reason }])
    assert.deepEqual(p.events('manager.action').map(({ action, applied, until: at }) => ({ action, applied, until: at })), [{ action: 'park', applied: true, until }])
    assert.deepEqual(startedTasks(p), ['b'])
    assert.equal(p.task('b').status, 'accepted')

    // Just before the next review is due, it still waits; nobody is asked.
    clock.advance(HOUR - 60_000)
    assert.equal(await tick(), 0, p.logs.join('\n'))
    assert.deepEqual(startedTasks(p), ['b'])
    assert.equal(p.events('task.unparked').length, 0)
    assert.deepEqual(p.escalations(), [])

    // Once it is due, the park ends, the review runs, and a free slot runs a: no question, no person.
    clock.advance(2 * 60_000)
    assert.equal(await tick(), 0, p.logs.join('\n'))
    assert.equal(p.counter('m'), 2, 'the next review ran')
    assert.equal(p.task('a').status, 'accepted')
    assert.equal(p.task('a').parkedUntil, undefined)
    assert.deepEqual(p.events('task.unparked').map(({ taskId }) => taskId), ['a'])
    assert.deepEqual(startedTasks(p), ['b', 'a'])
    assert.ok(p.events('task.unparked')[0].seq < p.events('attempt.start', 'a')[0].seq, 'the park ended before the try began')
    assert.ok(!p.events('task.status', 'a').some((event) => event.to === 'blocked'), 'a park never blocks the task')
    assert.deepEqual(p.escalations(), [])
    assert.deepEqual(p.events('human.action'), [])
  })

  test(`a park whose time comes during a cycle ends in it, and the task runs in that cycle (${loop} dispatch)`, async () => {
    const slowB = `if (TASK_ID === 'b') await sleep(1500)\n${WORKER}`
    const { p, clock, tick } = await parkingProject({ pipeline, worker: slowB })
    const cycle = tick()
    await waitFor(() => p.events('attempt.start', 'b').length > 0)
    assert.equal(p.task('a').status, 'ready')
    assert.ok(p.task('a').parkedUntil !== undefined, 'a is parked while b runs')
    clock.advance(HOUR + 60_000)
    assert.equal(await cycle, 0, p.logs.join('\n'))
    assert.deepEqual(startedTasks(p), ['b', 'a'])
    assert.deepEqual(['a', 'b'].map((id) => p.task(id).status), ['accepted', 'accepted'])
    assert.ok(p.events('task.unparked')[0].seq < p.events('attempt.start', 'a')[0].seq)
    assert.deepEqual(p.escalations(), [])
  })
}

test('a park lives on a ready task only: any change of status ends it', async () => {
  const p = await startProject({ files: FILES, agents: { w: WORKER } })
  await p.addTask(own('a'))
  const receipt = await applyManagerAction(p.ctx, PARK, { state: loadState(p.ctx) })
  assert.equal(receipt.applied, true, receipt.reason)
  assert.equal(p.task('a').status, 'ready')
  assert.ok(Date.parse(p.task('a').parkedUntil) > Date.now())
  assert.deepEqual(dispatchCandidates(loadTasks(p.ctx), p.ctx), [])

  transitionTask(p.ctx, 'a', 'blocked', { reason: HUMAN_HOLD, by: 'human' })
  assert.equal(p.task('a').parkedUntil, undefined)
  transitionTask(p.ctx, 'a', 'ready', { reason: 'human-retry', by: 'human' })
  assert.deepEqual(dispatchCandidates(loadTasks(p.ctx), p.ctx).map((task) => task.id), ['a'])
})
