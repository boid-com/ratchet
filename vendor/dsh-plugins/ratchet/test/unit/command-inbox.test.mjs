/**
 * The command inbox (FLOW.md F1): with `commands.inbox: "on"` an operator command that finds a cycle holding
 * the lock is queued, applied by the cycle at its next safe point through the command's own code, and answered
 * with the command's own output; exactly once; sealed; never applied to a try in flight.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { EXIT_IN_HANDS, INBOX_COMMANDS, inboxTurns, placement, queueRequest, settleRequest } from '../../src/requests.mjs'
import { applyRequest, requestArgv } from '../../src/cli.mjs'
import { transitionTask } from '../../src/ledger.mjs'
import { acquireLock, releaseLock } from '../../src/lock.mjs'
import { ratchet, ratchetAsync, waitFor } from '../helpers/kit.mjs'
import { FIX, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

/** `slow…` works for eight seconds; `stuck…` reports that it is blocked; anything else is done at once. */
const WORKER = `note('started', TASK_ID)
if (TASK_ID.startsWith('slow')) await sleep(8000)
if (TASK_ID.startsWith('stuck')) { report({ status: 'blocked', summary: 'stopped', blocker: 'the task leaves the format open', request: 'say which format' }); done() }
write('src/' + TASK_ID + '/out.txt', 'made\\n')`

function addReady(project, id, priority) {
  return project.addTask({ id, priority, check: { cmd: `test -f src/${id}/out.txt`, timeoutSec: 30 }, scope: [`src/${id}/**`] })
}

/** A planner that works for twenty seconds (it is only ever stopped). */
const PLANNER = `note('planning', 'plan')
await sleep(20000)`

/**
 * A project with the inbox on, one try per cycle: `done1` accepted, `stuck1` and `stuck2` blocked with their
 * questions open, `rdy` ready; then `slow` added first in line. With `planner`, `plan` runs `PLANNER`.
 */
async function prepared({ inbox = 'on', pipeline = false, planner = false, more = {} } = {}) {
  const project = await startProject({
    agents: { w: WORKER, ...(planner ? { p: PLANNER } : {}) },
    config: { commands: { inbox }, tick: { maxAttempts: 1 }, monitor: { pollSeconds: 0.2 }, parallel: { pipeline }, ...(planner ? { roles: { planner: 'p' } } : {}), ...more },
  })
  await addReady(project, 'done1', 10)
  await addReady(project, 'stuck1', 20)
  await addReady(project, 'stuck2', 30)
  for (let n = 0; n < 3; n += 1) assert.equal(await project.tick(), 0)
  await addReady(project, 'rdy', 90)
  await addReady(project, 'slow', 1)
  assert.deepEqual(['done1', 'stuck1', 'stuck2', 'rdy'].map((id) => project.task(id).status), ['accepted', 'blocked', 'blocked', 'ready'])
  const question = (taskId) => project.openEscalations().find((entry) => entry.taskId === taskId).id
  return { project, question }
}

/** Start the long try and wait until its worker runs; `tick` is the running cycle (in an object, so awaiting this does not await the cycle). */
async function duringSlowRun(project) {
  const tick = project.tick()
  await waitFor(() => project.notes('w', 'started').includes('slow'), { timeoutMs: 30_000 })
  return { tick }
}

/** The record of request `id` as it is on disk, or null. */
function record(project, id) {
  const file = project.state('requests', `${id}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

/**
 * Start a command that will wait for its queued request. `queued()` is true once it has said it queued it:
 * it says so in the same synchronous step that takes its own signals. Its record appears a moment earlier,
 * and a signal in between is lost when the command swaps its handlers (as in restart.test.mjs's `theNight`).
 */
function startWaiter(project, args) {
  const run = ratchetAsync(project, args)
  let said = ''
  run.child.stderr.on('data', (chunk) => { said += chunk })
  return { ...run, queued: () => said.includes('queued as request') }
}

/** Run a CLI command in a child process; resolves to its result and how long it took. */
async function timed(project, args) {
  const started = Date.now()
  const done = await ratchetAsync(project, [...args, '--json', '--by', 'ui:owner']).done
  return { ...done, ms: Date.now() - started, value: done.stdout.trim() === '' ? null : JSON.parse(done.stdout) }
}

describe('F1 the mid-cycle table (placement)', () => {
  const request = (command, { args = ['T1'], options = {} } = {}) => ({ id: 'R1', command, args, options, state: 'queued' })
  const idle = { during: 'dispatch', inFlight: new Set(), suiteRunning: false }

  test('every command of the inbox: applied when its tasks are not in flight; deferred, with the reason, while one is', () => {
    for (const command of Object.keys(INBOX_COMMANDS)) {
      const atEnd = ['plan', 'manager', 'restore'].includes(command)
      const touched = command === 'task add' || atEnd || command.startsWith('ruling ') ? [] : ['T1']
      const now = placement(request(command), { ...idle, touched })
      const busy = placement(request(command), { ...idle, inFlight: new Set(['T1']), touched })
      if (atEnd) {
        assert.equal(now.act, 'defer', command)
        assert.match(now.reason, /after the cycle has done its own work/, command)
        continue
      }
      assert.deepEqual(now, { act: 'apply', reason: null }, command)
      if (touched.length > 0) {
        assert.equal(busy.act, 'defer', command)
        assert.match(busy.reason, /task T1 is being worked on; this is applied when its try has ended/, command)
      } else {
        assert.deepEqual(busy, { act: 'apply', reason: null }, `${command} touches no task in flight`)
      }
    }
  })

  test('a halted cycle applies "ratchet restore" and nothing else; the rest wait, unrecorded (FLOW.md F19)', () => {
    for (const command of Object.keys(INBOX_COMMANDS)) {
      const halted = placement(request(command), { during: 'halted', touched: [] })
      assert.deepEqual(halted, command === 'restore' ? { act: 'apply', reason: null } : { act: 'wait', reason: null }, command)
    }
  })

  test('the end of the cycle applies everything, the deferred requests included', () => {
    for (const command of Object.keys(INBOX_COMMANDS)) {
      assert.deepEqual(placement(request(command), { during: 'end', inFlight: new Set(['T1']), suiteRunning: true, touched: ['T1'] }), { act: 'apply', reason: null }, command)
    }
  })

  test('decide --apply runs at the end; review ack waits for the batched suite', () => {
    assert.match(placement(request('decide', { options: { apply: true } }), { ...idle, touched: [] }).reason, /runs a test fix/)
    assert.equal(placement(request('decide'), { ...idle, touched: [] }).act, 'apply')
    assert.match(placement(request('review ack'), { ...idle, suiteRunning: true, touched: ['T1'] }).reason, /full test suite is running on the accepted work/)
    assert.equal(placement(request('task hold'), { ...idle, suiteRunning: true, touched: ['T1'] }).act, 'apply', 'only review ack waits for the suite')
  })

  test('turns: no drain while the dispatcher chooses or the holds are recomputed, and they wait for a drain in progress', async () => {
    const turns = inboxTurns()
    const order = []
    const leave = await turns.enter()
    assert.equal(await turns.drain(async () => order.push('drain inside a section')), false)
    leave()
    leave()
    let release
    const drain = turns.drain(async () => {
      order.push('drain starts')
      await new Promise((resolve) => { release = resolve })
      order.push('drain ends')
    })
    assert.equal(turns.wanted, false)
    const section = turns.exclusive(async () => order.push('section'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(turns.draining, true)
    assert.equal(turns.wanted, true, 'a section waits: the drain stops after its current request')
    assert.equal(await turns.drain(async () => order.push('second drain')), false, 'one drain at a time')
    assert.deepEqual(order, ['drain starts'], 'the section waits for the drain')
    release()
    assert.equal(await drain, true)
    await section
    assert.deepEqual(order, ['drain starts', 'drain ends', 'section'])
    assert.equal(turns.wanted, false)
    assert.equal(await turns.drain(async () => order.push('drain')), true, 'a section left (twice) counts once')
  })

  test('a queued command runs again with its own options and arguments', () => {
    const argv = requestArgv({ id: 'R1', command: 'task add', args: [], options: { title: '--looks like an option', accept: ['one', 'two'], unprotected: true }, json: true, by: 'ui:owner' })
    assert.deepEqual(argv, ['task', 'add', '--title=--looks like an option', '--accept=one', '--accept=two', '--unprotected', '--json', '--by=ui:owner', '--request=R1', '--'])
    assert.deepEqual(requestArgv({ id: 'R2', command: 'task hold', args: ['T1', '--why'], options: {}, json: false, by: null }), ['task', 'hold', '--request=R2', '--', 'T1', '--why'])
  })
})

describe('F1 a cycle inside a long worker run', () => {
  test('task add, task hold, task retry, decide and review ack are each applied within 5 s, journaled, and answered with their outcome', async () => {
    const { project, question } = await prepared()
    const asked = question('stuck2')
    const { tick } = await duringSlowRun(project)
    const results = await Promise.all([
      timed(project, ['task', 'add', '--id', 'new1', '--title', 'new one', '--goal', 'make it', '--check', 'test -f src/new1/out.txt', '--unprotected']),
      timed(project, ['task', 'hold', 'rdy', 'not now']),
      timed(project, ['task', 'retry', 'stuck1']),
      timed(project, ['decide', asked, 'Use JSON.']),
      timed(project, ['review', 'ack', 'done1', '--commit', project.task('done1').accepted.commit, '--evidence', 'Inspected the accepted diff and gate receipt']),
    ])
    const endedBefore = project.events('tick.end').length
    assert.equal(project.notes('w', 'started').filter((id) => id === 'slow').length, 1)
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr)
      assert.ok(result.ms < 5000, `answered in ${result.ms} ms`)
      assert.match(result.stderr, /queued as request R/)
    }
    assert.equal(endedBefore, 3, 'every command was answered while the cycle still ran')
    // The outcome is the command's own JSON document.
    assert.deepEqual(results[0].value.tasks.map((task) => [task.taskId, task.admitted, task.status]), [['new1', true, 'ready']])
    assert.equal(results[1].value.task.id, 'rdy')
    assert.equal(results[2].value.task.status, 'ready')
    assert.equal(results[3].value.escalation.id, asked)
    assert.deepEqual(results[4].value.acked, ['done1'])
    assert.equal(await tick, 0)

    assert.equal(project.task('new1').status, 'ready')
    assert.deepEqual([project.task('rdy').status, project.task('rdy').statusReason], ['blocked', 'human-hold'])
    assert.equal(project.task('stuck1').status, 'ready')
    assert.equal(project.task('done1').status, 'merged')
    assert.equal(project.task('done1').review.evidence, 'Inspected the accepted diff and gate receipt')
    assert.equal(project.task('done1').review.commit, project.task('done1').accepted.commit)
    assert.equal(project.task('slow').status, 'accepted', 'the try in flight was not disturbed')
    const queued = project.events('command.queued')
    const applied = project.events('command.applied')
    assert.equal(queued.length, 5)
    const reviewRequest = queued.find((entry) => entry.command === 'review ack')
    assert.equal(record(project, reviewRequest.request).reviewSnapshot[0].accepted.commit, project.task('done1').accepted.commit)
    assert.equal(record(project, reviewRequest.request).reviewSnapshot[0].id, 'done1')
    assert.deepEqual(applied.map((event) => event.request).sort(), queued.map((event) => event.request).sort())
    assert.ok(applied.every((event) => event.by === 'ui:owner' && event.waitedMs < 5000))
    const actions = project.events('human.action').filter((event) => queued.some((entry) => entry.request === event.request))
    assert.deepEqual(actions.map((event) => event.action).sort(), ['decide', 'review.ack', 'task.add', 'task.hold', 'task.retry'])
    assert.ok(actions.every((event) => event.waitedMs > 0 && event.waitedMs < 5000), 'FLOW.md F2 measures the wait of a queued command')
    assert.equal(project.ctx.integrity.verify().ok, true, 'the sealed state holds after the drains')
  })

  test('a ruling added while a worker runs is applied within 5 s (FLOW.md F7)', async () => {
    const { project } = await prepared({ more: { rulings: { scoped: true } } })
    const { tick } = await duringSlowRun(project)
    const result = await timed(project, ['ruling', 'add', 'Dates are ISO 8601.', '--scope', 'task:rdy'])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.ms < 5000, `answered in ${result.ms} ms`)
    assert.match(result.stderr, /queued as request R/)
    assert.equal(project.events('tick.end').length, 3, 'while the cycle still ran')
    assert.equal(await tick, 0)
    assert.equal(project.events('command.applied').length, 1)
    assert.deepEqual(project.events('ruling.adopted').map((event) => event.by), ['ui:owner'])
  })

  test('a command queued while the dispatcher chooses (a sizing review) is applied only once it has chosen', async () => {
    const SIZER = `note('sizing', 'start')
await sleep(3000)
out('sizing', { verdict: 'fits', reason: 'small' })
note('sizing', 'end')`
    const project = await startProject({
      agents: { w: WORKER, p: SIZER },
      config: { commands: { inbox: 'on' }, roles: { planner: 'p' }, sizing: { review: 'first-dispatch' }, tick: { maxAttempts: 1 }, monitor: { pollSeconds: 0.2 } },
    })
    await addReady(project, 'quick', 1)
    const tick = project.tick()
    await waitFor(() => project.notes('p', 'sizing').includes('start'), { timeoutMs: 30_000 })
    const added = timed(project, ['task', 'add', '--id', 'later', '--title', 'later', '--goal', 'make it', '--check', 'test -f src/later/out.txt', '--unprotected'])
    assert.equal(await tick, 0)
    const result = await added
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /queued as request R/)
    const [sized] = project.events('sizing.result')
    const [applied] = project.events('command.applied')
    assert.ok(applied.seq > sized.seq, `applied (seq ${applied.seq}) after the sizing review ended (seq ${sized.seq}), not during it`)
  })

  test('while a gated task is verified late, queued commands are applied, and one on that task waits for its review', async () => {
    // The first review decides nothing (the task stays gated); the second, in the next cycle, takes four seconds.
    const REVIEWER = `if (bump('reviews') > 1) {
  note('review', 'start')
  await sleep(4000)
  out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })
}`
    const project = await startProject({
      agents: { w: FIX, v: REVIEWER },
      config: { commands: { inbox: 'on' }, roles: { verifier: 'v' }, verification: { mode: 'required' }, limits: { roleRetries: 3 }, tick: { maxAttempts: 1 }, monitor: { pollSeconds: 0.2 } },
    })
    await project.addTask({ acceptance: ['the file reads fixed'] })
    assert.equal(await project.tick(), 0)
    assert.equal(project.task('fix').status, 'gated')
    const tick = project.tick()
    await waitFor(() => project.notes('v', 'review').includes('start'), { timeoutMs: 30_000 })
    const [added, held] = await Promise.all([
      timed(project, ['task', 'add', '--id', 'other', '--title', 'other', '--goal', 'make it', '--check', 'test -f src/other.txt', '--unprotected']),
      timed(project, ['task', 'hold', 'fix', 'not now', '--no-wait']),
    ])
    assert.equal(await tick, 0)
    assert.equal(added.code, 0, added.stderr)
    assert.equal(held.code, 0, held.stderr)
    const [late] = project.events('attempt.end', 'fix').filter((event) => event.resumed === true)
    const [applied] = project.events('command.applied').filter((event) => event.command === 'task add')
    assert.ok(applied.seq < late.seq, `task add applied (seq ${applied.seq}) while the review ran (it ended at seq ${late.seq})`)
    assert.ok(added.ms < 3000, `answered in ${added.ms} ms`)
    const [deferred] = project.events('command.deferred')
    assert.match(deferred.reason, /task fix is being worked on/, 'the command on the task under review waits for it')
  })

  test('the same under the pipeline', async () => {
    const { project } = await prepared({ pipeline: true })
    const { tick } = await duringSlowRun(project)
    const result = await timed(project, ['task', 'hold', 'rdy', 'not now'])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.ms < 5000, `answered in ${result.ms} ms`)
    assert.equal(await tick, 0)
    assert.equal(project.task('rdy').status, 'blocked')
  })

  test('a command on the task in flight is deferred with its reason and applied when the try has ended, as it would have run after the cycle', async () => {
    const { project } = await prepared()
    const { tick } = await duringSlowRun(project)
    const held = timed(project, ['task', 'hold', 'slow', 'stop that'])
    await waitFor(() => project.events('command.deferred').length === 1, { timeoutMs: 10_000 })
    assert.match(project.events('command.deferred')[0].reason, /task slow is being worked on/)
    assert.equal(await tick, 0)
    const result = await held
    // The try was accepted meanwhile: the hold is refused exactly as the waiting command would have been.
    assert.equal(result.code, 3)
    assert.match(result.stderr, /task slow is accepted; only a ready task can be held/)
    assert.equal(project.events('command.refused').length, 1)
    assert.equal(project.task('slow').status, 'accepted')
  })

  test('--no-wait returns the receipt at once; status lists the request; command show gives the outcome', async () => {
    const { project } = await prepared()
    const { tick } = await duringSlowRun(project)
    const receipt = await timed(project, ['task', 'hold', 'slow', 'later', '--no-wait'])
    assert.equal(receipt.code, 0, receipt.stderr)
    assert.deepEqual(Object.keys(receipt.value).sort(), ['queuedAt', 'request', 'state'])
    const id = receipt.value.request
    await waitFor(() => JSON.parse(ratchet(project, ['status', '--json']).stdout).inbox?.some((entry) => entry.request === id && entry.state === 'deferred'), { timeoutMs: 10_000 })
    assert.equal(await tick, 0)
    const shown = JSON.parse(ratchet(project, ['command', 'show', id, '--json']).stdout)
    assert.equal(shown.state, 'refused')
    assert.equal(shown.outcome.code, 3)
    assert.deepEqual(JSON.parse(ratchet(project, ['status', '--json']).stdout).inbox, [])
    assert.match(ratchet(project, ['command', 'show', id]).stdout, /state: refused/)
    assert.equal(ratchet(project, ['command', 'show', 'nope']).code, 3)
  })

  test('command withdraw: a queued request nobody applies yet is withdrawn; its waiter exits 5; a settled one is refused', async () => {
    const { project } = await prepared()
    const { tick } = await duringSlowRun(project)
    const waiter = ratchetAsync(project, ['task', 'hold', 'slow', 'stop', '--json', '--request', 'R-wd'])
    await waitFor(() => project.events('command.deferred').length === 1, { timeoutMs: 10_000 })
    const withdrawn = ratchet(project, ['command', 'withdraw', 'R-wd', '--json', '--by', 'ui:owner'])
    assert.equal(withdrawn.code, 0, withdrawn.stderr)
    assert.deepEqual(JSON.parse(withdrawn.stdout), { request: 'R-wd', state: 'refused' })
    const waited = await waiter.done
    assert.equal(waited.code, 5, 'the waiter gives the withdrawal as its outcome')
    assert.match(waited.stderr, /withdrawn by ui:owner/)
    const again = ratchet(project, ['command', 'withdraw', 'R-wd', '--json'])
    assert.equal(again.code, 3)
    assert.deepEqual(JSON.parse(again.stdout).error.details, { request: 'R-wd', state: 'refused' })
    assert.equal(JSON.parse(again.stdout).error.code, 'E_TRANSITION_REQUEST')
    assert.equal(ratchet(project, ['command', 'withdraw', 'R-none']).code, 3)
    assert.equal(await tick, 0)
    const [refused] = project.events('command.refused')
    assert.deepEqual([refused.request, refused.code, refused.reason, refused.by], ['R-wd', 5, 'withdrawn by ui:owner', 'ui:owner'])
    assert.equal(project.events('human.action').filter((event) => event.action === 'task.hold').length, 0, 'nothing was applied')
  })

  test('a waiting command stopped by SIGINT withdraws its request (exit 5); by SIGTERM or SIGHUP it leaves it queued (exit 6), applied once by the cycle; out of --wait it exits 6 too', async () => {
    const { project } = await prepared()
    const { tick } = await duringSlowRun(project)
    const waiters = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => ({ signal, ...startWaiter(project, ['task', 'hold', 'slow', 'stop', '--json', '--request', `R-${signal}`]) }))
    await waitFor(() => waiters.every(({ signal, queued }) => queued() && record(project, `R-${signal}`)?.state === 'deferred'), { timeoutMs: 10_000 })
    const late = await timed(project, ['task', 'hold', 'slow', 'later', '--wait', '1', '--request', 'R-late'])
    for (const { signal, child } of waiters) child.kill(signal)
    for (const { signal, done } of waiters) {
      const result = await done
      if (signal === 'SIGINT') {
        // The person's Ctrl-C withdraws.
        assert.equal(result.code, 5, `${signal}: ${result.stderr}`)
        assert.match(result.stderr, /withdrawn: the waiting command was stopped by a signal; nothing was changed/)
        assert.equal(record(project, `R-${signal}`).state, 'refused')
      } else {
        // FLOW.md F17.2: a shutdown or a closed terminal ends only the waiting; the command stays a record.
        assert.equal(result.code, EXIT_IN_HANDS, `${signal}: ${result.stderr}`)
        assert.match(result.stderr, new RegExp(`stopped \\(${signal}\\); request R-${signal} stays queued and the cycle applies it`))
        assert.equal(record(project, `R-${signal}`).state, 'deferred')
      }
    }
    assert.equal(late.code, EXIT_IN_HANDS, late.stderr)
    assert.deepEqual(Object.keys(late.value).sort(), ['queuedAt', 'request', 'state'])
    assert.equal(late.value.request, 'R-late')
    assert.ok(['queued', 'deferred'].includes(late.value.state), late.value.state)
    assert.match(late.stderr, /gave up waiting after 1 s; request R-late is (queued|deferred) and stays in Ratchet's hands/)
    assert.equal(await tick, 0)
    // The request out of --wait was applied by the cycle at its end: refused, as the command would have been.
    const shown = JSON.parse(ratchet(project, ['command', 'show', 'R-late', '--json']).stdout)
    assert.deepEqual([shown.state, shown.outcome.code], ['refused', 3])
    // SIGTERM's and SIGHUP's requests were applied once each, at the end, as R-late was (the task had moved on).
    assert.deepEqual(project.events('command.refused').map((event) => [event.request, event.code]).sort(), [['R-SIGHUP', 3], ['R-SIGINT', 5], ['R-SIGTERM', 3], ['R-late', 3]])
    assert.equal(project.events('command.applied').filter((event) => ['R-SIGHUP', 'R-SIGTERM'].includes(event.request)).length, 0)
    assert.equal(project.events('human.action').filter((event) => event.action === 'task.hold').length, 0)
  })

  test('a waiting command stopped while the cycle applies its request exits 6; the command is not stopped', async () => {
    const { project } = await prepared()
    const { tick } = await duringSlowRun(project)
    const waiter = startWaiter(project, ['task', 'add', '--id', 'new2', '--title', 'new two', '--goal', 'make it', '--check', 'sleep 3; test -f src/new2/out.txt', '--unprotected', '--json', '--request', 'R-apply'])
    await waitFor(() => waiter.queued() && record(project, 'R-apply')?.state === 'applying', { timeoutMs: 10_000 })
    waiter.child.kill('SIGTERM')
    const result = await waiter.done
    assert.equal(result.code, EXIT_IN_HANDS, result.stderr)
    assert.deepEqual([JSON.parse(result.stdout).request, JSON.parse(result.stdout).state], ['R-apply', 'applying'])
    assert.match(result.stderr, /request R-apply is being applied and is in Ratchet's hands/)
    assert.equal(await tick, 0)
    assert.equal(record(project, 'R-apply').state, 'applied')
    assert.equal(project.task('new2').status, 'ready')
  })

  test('SIGHUP on a waiting command whose request is still queued (a plan, applied at the cycle\'s end): exit 6, applied once', async () => {
    const { project } = await prepared({ planner: true })
    const { tick } = await duringSlowRun(project)
    const waiter = startWaiter(project, ['plan', '--json', '--request', 'R-plan'])
    await waitFor(() => waiter.queued() && ['queued', 'deferred'].includes(record(project, 'R-plan')?.state), { timeoutMs: 10_000 })
    waiter.child.kill('SIGHUP')
    const result = await waiter.done
    assert.equal(result.code, EXIT_IN_HANDS, result.stderr)
    assert.match(result.stderr, /stopped \(SIGHUP\); request R-plan stays queued and the cycle applies it/)
    assert.equal(await tick, 0)
    const settled = [...project.events('command.applied'), ...project.events('command.refused')].filter((event) => event.request === 'R-plan')
    assert.equal(settled.length, 1, 'applied once')
    assert.ok(['applied', 'refused'].includes(record(project, 'R-plan').state))
  })

  test('a waiting command that is called off withdraws its request; nothing is changed', async () => {
    const { project } = await prepared()
    const { tick } = await duringSlowRun(project)
    const { child, done } = ratchetAsync(project, ['task', 'hold', 'slow', 'stop', '--json'])
    await waitFor(() => project.events('command.deferred').length === 1, { timeoutMs: 10_000 })
    child.kill('SIGUSR2')
    const result = await done
    assert.equal(result.code, 5)
    assert.equal(await tick, 0)
    assert.deepEqual(project.events('command.refused').map((event) => event.code), [5])
    assert.equal(project.events('human.action').filter((event) => event.action === 'task.hold').length, 0)
  })
})

describe('F1 exactly once, and sealed', () => {
  test('the command killed after queueing, the cycle killed after applying: started again, one application and the same outcome', async () => {
    const { project } = await prepared()
    const child = project.startChildTick({ RATCHET_TEST: '1', RATCHET_FAULT: 'request-applied' })
    await waitFor(() => project.notes('w', 'started').includes('slow'), { timeoutMs: 30_000 })
    const first = ratchetAsync(project, ['task', 'hold', 'rdy', 'not now', '--json', '--request', 'R-once'])
    await waitFor(() => existsSync(project.state('requests', 'R-once.json')), { timeoutMs: 10_000 })
    first.child.kill('SIGKILL')
    await first.done
    const killed = await child.done
    assert.equal(killed.signal, 'SIGKILL', 'the cycle died after journaling the application')
    const [applied] = project.events('command.applied')
    assert.equal(applied.request, 'R-once')

    const again = await timed(project, ['task', 'hold', 'rdy', 'not now', '--request', 'R-once'])
    assert.equal(again.code, 0, again.stderr)
    assert.equal(again.stdout, applied.stdout, 'the same outcome, from the journal')
    assert.equal(await project.tick(), 0)
    assert.equal(project.events('human.action').filter((event) => event.action === 'task.hold').length, 1, 'applied once')
    assert.equal(project.events('command.applied').length, 1)
    assert.equal(JSON.parse(ratchet(project, ['command', 'show', 'R-once', '--json']).stdout).state, 'applied')
    // The id decides: the same id for another command is refused.
    const other = ratchet(project, ['task', 'hold', 'new', 'x', '--request', 'R-once'])
    assert.notEqual(other.code, 0)
  })

  test('a request whose applier died before any trace of it is interrupted: never refused, never applied again', async () => {
    const { project } = await prepared()
    const child = project.startChildTick({ RATCHET_TEST: '1', RATCHET_FAULT: 'request-claimed' })
    await waitFor(() => project.notes('w', 'started').includes('slow'), { timeoutMs: 30_000 })
    const waiter = ratchetAsync(project, ['task', 'hold', 'rdy', 'not now', '--json', '--request', 'R-claimed'])
    const killed = await child.done
    assert.equal(killed.signal, 'SIGKILL', 'the cycle died right after claiming the request')
    const result = await waiter.done
    assert.equal(result.code, 5, result.stderr)
    assert.match(result.stderr, /may be partly applied/)
    const settled = record(project, 'R-claimed')
    assert.equal(settled.state, 'interrupted')
    assert.equal(Number.isInteger(settled.applyingSeq), true)
    const [event] = project.events('command.interrupted')
    assert.deepEqual([event.request, event.code], ['R-claimed', 5])
    assert.equal(await project.tick(), 0)
    assert.equal(project.events('human.action').filter((entry) => entry.action === 'task.hold').length, 0, 'never applied again')
    assert.deepEqual(project.events('command.refused'), [])
    assert.equal(JSON.parse(ratchet(project, ['command', 'show', 'R-claimed', '--json']).stdout).state, 'interrupted')
  })

  test('a command cut short while the cycle applies it is interrupted, and its waiter gives exit 5', async () => {
    const { project } = await prepared()
    const child = project.startChildTick({ RATCHET_TEST: '1' })
    await waitFor(() => project.notes('w', 'started').includes('slow'), { timeoutMs: 30_000 })
    const waiter = ratchetAsync(project, ['task', 'add', '--id', 'new3', '--title', 'new three', '--goal', 'make it', '--check', 'sleep 20; test -f src/new3/out.txt', '--unprotected', '--json', '--request', 'R-cut'])
    await waitFor(() => record(project, 'R-cut')?.state === 'applying', { timeoutMs: 10_000 })
    child.child.kill('SIGTERM')
    await child.done
    const result = await waiter.done
    assert.equal(result.code, 5, result.stderr)
    assert.equal(record(project, 'R-cut').state, 'interrupted')
    assert.match(record(project, 'R-cut').reason, /may be partly applied/)
    assert.deepEqual(project.events('command.interrupted').map((event) => [event.request, event.code]), [['R-cut', 5]])
    assert.deepEqual(project.events('command.refused'), [])
  })

  test('a signal while the command applies its own request (the cycle died) stops the command through its own path and releases the lock', async () => {
    const { project } = await prepared({ planner: true })
    const child = project.startChildTick({ RATCHET_TEST: '1' })
    await waitFor(() => project.notes('w', 'started').includes('slow'), { timeoutMs: 30_000 })
    const receipt = await timed(project, ['plan', '--no-wait', '--request', 'R-plan'])
    assert.equal(receipt.code, 0, receipt.stderr)
    await waitFor(() => record(project, 'R-plan')?.state === 'deferred', { timeoutMs: 10_000 })
    child.child.kill('SIGKILL')
    await child.done
    const waiter = ratchetAsync(project, ['plan', '--json', '--request', 'R-plan'])
    await waitFor(() => project.notes('p', 'planning').length === 1, { timeoutMs: 15_000 })
    assert.equal(record(project, 'R-plan').state, 'applying')
    waiter.child.kill('SIGTERM')
    const result = await waiter.done
    assert.equal(result.code, 5, result.stderr)
    assert.equal(record(project, 'R-plan').state, 'interrupted')
    assert.equal(existsSync(project.state('lock')), false, 'the lock was released')
    assert.equal(await project.tick(), 0)
    assert.equal(project.events('lock.busy').length, 0)
  })

  test('an agent\'s run (RATCHET_ROLE set) is never queued: it waits for the lock', async () => {
    const { project } = await prepared()
    const { tick } = await duringSlowRun(project)
    const started = Date.now()
    const result = await ratchetAsync(project, ['task', 'hold', 'rdy', 'not now', '--no-wait'], { env: { RATCHET_ROLE: 'worker' } }).done
    assert.equal(await tick, 0)
    assert.equal(result.code, 0, result.stderr)
    assert.ok(Date.now() - started >= 3000, 'it waited for the cycle')
    assert.deepEqual(project.events('command.queued'), [])
  })

  test('a queued command is applied with its own actor, never the applier\'s', async () => {
    const { project } = await prepared()
    const child = project.startChildTick({ RATCHET_TEST: '1', RATCHET_ACTOR: 'timer:cycle' })
    await waitFor(() => project.notes('w', 'started').includes('slow'), { timeoutMs: 30_000 })
    const result = await ratchetAsync(project, ['task', 'hold', 'rdy', 'not now', '--json']).done
    assert.equal(result.code, 0, result.stderr)
    await child.done
    const [action] = project.events('human.action').filter((event) => event.action === 'task.hold')
    assert.equal(typeof action.request, 'string')
    assert.notEqual(action.by, 'timer:cycle')
  })

  test('a request record written outside ratchet halts the supervisor', async () => {
    const { project } = await prepared()
    mkdirSync(project.state('requests'), { recursive: true })
    writeFileSync(project.state('requests', 'R-forged.json'), JSON.stringify({ id: 'R-forged', command: 'task hold', args: ['rdy', 'x'], options: {}, json: false, by: null, queuedAt: new Date().toISOString(), state: 'queued', reason: null }))
    assert.equal(await project.tick(), 2)
    const [violation] = project.events('integrity.violation')
    assert.ok(violation.paths.includes('requests/R-forged.json'), JSON.stringify(violation))
    assert.equal(project.task('rdy').status, 'ready', 'the forged request was not applied')
    // It is never replayed to a client either.
    const shown = ratchet(project, ['command', 'show', 'R-forged', '--json'])
    assert.notEqual(shown.code, 0)
    assert.equal(JSON.parse(shown.stdout).error.code, 'E_INTEGRITY_REQUEST')
  })
})

describe('F1 with the inbox off', () => {
  test('a command during a cycle waits for the lock as before, and nothing is queued', async () => {
    const { project } = await prepared({ inbox: 'off' })
    const { tick } = await duringSlowRun(project)
    const result = await timed(project, ['task', 'hold', 'rdy', 'not now', '--no-wait'])
    assert.equal(await tick, 0)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /waiting for the supervisor lock/)
    assert.ok(result.ms >= 3000, `it waited for the cycle (${result.ms} ms)`)
    assert.equal(existsSync(join(project.ctx.stateDir, 'requests')), false)
    assert.deepEqual(project.events('command.queued'), [])
    assert.equal(Object.hasOwn(JSON.parse(ratchet(project, ['status', '--json']).stdout), 'inbox'), false)
  })

  test('a command started again with the --request of a queued record attaches to it after the inbox was turned off: applied once', async () => {
    const { project } = await prepared()
    const { tick } = await duringSlowRun(project)
    const receipt = await timed(project, ['task', 'hold', 'slow', 'stop', '--no-wait', '--request', 'R-again'])
    assert.equal(receipt.code, 0, receipt.stderr)
    await waitFor(() => record(project, 'R-again')?.state === 'deferred', { timeoutMs: 10_000 })
    assert.equal(ratchet(project, ['config', 'set', 'commands.inbox', '"off"']).code, 0)
    const again = ratchetAsync(project, ['task', 'hold', 'slow', 'stop', '--json', '--request', 'R-again'])
    assert.equal(await tick, 0)
    const result = await again.done
    assert.doesNotMatch(result.stderr, /waiting for the supervisor lock/, 'it attached to the record, it did not take the lock to apply it again')
    assert.equal(result.code, 3, 'the record\'s outcome: refused, the try was accepted meanwhile')
    const settled = [...project.events('command.applied'), ...project.events('command.refused')].filter((event) => event.request === 'R-again')
    assert.equal(settled.length, 1, 'applied once')
  })

  test('a request queued before the inbox was turned off is still listed and applied', async () => {
    const { project } = await prepared()
    const { tick } = await duringSlowRun(project)
    const receipt = await timed(project, ['task', 'hold', 'slow', 'stop', '--no-wait', '--request', 'R-before'])
    assert.equal(receipt.code, 0, receipt.stderr)
    await waitFor(() => record(project, 'R-before')?.state === 'deferred', { timeoutMs: 10_000 })
    assert.equal(ratchet(project, ['config', 'set', 'commands.inbox', '"off"']).code, 0)
    assert.equal(JSON.parse(ratchet(project, ['status', '--json']).stdout).inbox[0].request, 'R-before')
    assert.equal(await tick, 0)
    assert.equal(record(project, 'R-before').state, 'refused', 'applied by the cycle at its end (the try was accepted meanwhile)')
  })
})


describe('queued review acknowledgments bind the accepted work', () => {
  const snapshot = (task) => ({ id: task.id, accepted: structuredClone(task.accepted), attempts: task.attempts.length })
  const queue = (project, id, args, options, reviewSnapshot) => queueRequest(project.ctx, {
    id, command: 'review ack', args, options, json: false, by: 'reviewer', reviewSnapshot,
  })
  const settle = (project, id) => settleRequest(project.ctx, id, (request) => applyRequest(project.ctx, request))

  test('--all acknowledges only tasks in its queued snapshot, leaving newer acceptances', async () => {
    const { project } = await prepared()
    const reviewed = snapshot(project.task('done1'))
    assert.equal(await project.tick(), 0)
    assert.equal(project.task('slow').status, 'accepted')
    queue(project, 'R-snapshot-all', [], { all: true }, [reviewed])
    const outcome = await settle(project, 'R-snapshot-all')
    assert.equal(outcome.state, 'applied', outcome.outcome.stderr)
    assert.equal(project.task('done1').status, 'merged')
    assert.equal(project.task('slow').status, 'accepted')
  })

  test('the real inbox snapshots --all before later work becomes accepted', async () => {
    const { project } = await prepared()
    await acquireLock(project.ctx, { mode: 'tick' })
    let id
    try {
      const result = ratchet(project, ['review', 'ack', '--all', '--no-wait', '--json'])
      assert.equal(result.code, 0, result.stderr)
      id = JSON.parse(result.stdout).request
      assert.deepEqual(record(project, id).reviewSnapshot.map((item) => item.id), ['done1'])
      transitionTask(project.ctx, 'rdy', 'running', { lease: { lockToken: 'test', attempt: 1, startedAt: project.ctx.clock.iso() } })
      transitionTask(project.ctx, 'rdy', 'accepted', { change: (task) => { task.accepted = structuredClone(project.task('done1').accepted) } })
    } finally {
      releaseLock(project.ctx)
    }
    const outcome = await settle(project, id)
    assert.equal(outcome.state, 'applied', outcome.outcome.stderr)
    assert.equal(project.task('done1').status, 'merged')
    assert.equal(project.task('rdy').status, 'accepted')
  })

  test('a reaccepted task with the same commit rejects the entire queued batch', async () => {
    const { project } = await prepared()
    assert.equal(await project.tick(), 0)
    const reviewed = [snapshot(project.task('done1')), snapshot(project.task('slow'))]
    queue(project, 'R-stale-review', [], { all: true }, reviewed)
    const sameCommit = structuredClone(project.task('slow').accepted)
    transitionTask(project.ctx, 'slow', 'ready', { by: 'regression-batch', change: (task) => { task.accepted = null } })
    transitionTask(project.ctx, 'slow', 'running', { lease: { lockToken: 'test', attempt: 2, startedAt: project.ctx.clock.iso() } })
    transitionTask(project.ctx, 'slow', 'accepted', { change: (task) => { task.accepted = { ...sameCommit, at: '2000-01-01T00:00:00.000Z' } } })
    const outcome = await settle(project, 'R-stale-review')
    assert.equal(outcome.state, 'refused')
    assert.match(outcome.outcome.stderr, /different acceptance/)
    assert.equal(project.task('done1').status, 'accepted')
    assert.equal(project.task('slow').status, 'accepted')
  })

  test('duplicate, missing or replaced snapshot IDs reject the whole acknowledgment', async () => {
    const { project } = await prepared()
    const item = snapshot(project.task('done1'))
    const other = { ...item, id: 'rdy' }
    const cases = [[item, item], [], [other], [null], [item, other]]
    for (const [i, items] of cases.entries()) {
      const id = 'R-invalid-snapshot-' + i
      queue(project, id, ['done1'], {}, items)
      const outcome = await settle(project, id)
      assert.equal(outcome.state, 'refused')
      assert.match(outcome.outcome.stderr, /acceptance snapshot is invalid/)
      assert.equal(project.task('done1').status, 'accepted')
    }
  })

  test('legacy queued acknowledgments without snapshots are refused with a durable retry instruction', async () => {
    const { project } = await prepared()
    queue(project, 'R-old-review', ['done1'], {}, null)
    const outcome = await settle(project, 'R-old-review')
    assert.equal(outcome.state, 'refused')
    assert.match(outcome.outcome.stderr, /no acceptance snapshot; submit the acknowledgment again/)
    assert.equal(record(project, 'R-old-review').state, 'refused')
    assert.equal(project.task('done1').status, 'accepted')
  })
})
