import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { markCheckBroken } from '../../src/testfix.mjs'
import { createContext } from '../../src/context.mjs'
import { EXIT, exitCodeFor, isRatchetError } from '../../src/errors.mjs'
import { openEscalation, resolveEscalation } from '../../src/escalations.mjs'
import { addFlags, createTask, transitionTask } from '../../src/ledger.mjs'
import { changeState } from '../../src/regression.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import {
  CRASH_LIMIT, budgetFits, checkpointText, housekeeping, ledgerCounts, parseWipRef, runTick, sentinelExplained, sentinelOf, windowAllows,
} from '../../src/tick.mjs'
import { agent, tmp, waitFor } from '../helpers/kit.mjs'
import { CHECK, FIX, cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const collected = []
const test = (name, fn) => collected.push([name, fn])

const js = JSON.stringify
const state = (project) => loadState(project.ctx)
const holdKinds = (project) => state(project).holds.map((hold) => hold.kind)
const outcomes = (project, id) => project.task(id).attempts.map((entry) => entry.outcome)
const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])
const workDirs = (project) => ['scratch', 'io'].flatMap((kind) => {
  const dir = join(project.ctx.workRoot, kind)
  return existsSync(dir) ? readdirSync(dir).map((name) => `${kind}/${name}`) : []
})

/** Store a task as `ready` without the contract gate. */
function forceTask(project, input) {
  const id = input.id ?? 'fix'
  const { task } = createTask(project.ctx, { id, title: `fix ${id}`, goal: `make the check of ${id} pass`, check: { cmd: CHECK, timeoutSec: 30 }, ...input })
  return transitionTask(project.ctx, task.id, 'ready', { reason: 'test' })
}

/** A worker that fixes the file named after its task, and the check for it. */
const FIX_OWN = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const ownCheck = (id) => ({ cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 })
const ownFiles = (...ids) => Object.fromEntries([['test/keep.txt', 'kept\n'], ...ids.map((id) => [`src/${id}.txt`, 'broken\n'])])
const LINGER = "note('started', String(process.pid))\nfor (let i = 0; i < 600; i++) { say('working'); await sleep(100) }"
// A lingering worker that outlives its supervisor. Without the handler its next write to the dead
// supervisor's stdout pipe fails with EPIPE and the process exits by itself within 100 ms, so whether
// it is still alive for the "orphaned worker" precondition depended on timing (section 6.1 step 4 and
// 9.1 need an orphan that only the recovering tick kills).
const ORPHAN_LINGER = `process.stdout.on('error', () => {})\n${LINGER}`
const FAULT = (point) => ({ RATCHET_TEST: '1', RATCHET_FAULT: point })

// ---------------------------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------------------------

test('9.2 windowAllows: the window ends the loop, the first attempt always starts inside it, and maxAttempts caps the count', () => {
  const base = { maxSeconds: 100, attemptSeconds: 30, maxAttempts: 4 }
  assert.equal(windowAllows({ ...base, elapsedSeconds: 0, started: 0 }), true)
  assert.equal(windowAllows({ ...base, elapsedSeconds: 69, started: 1 }), true)
  assert.equal(windowAllows({ ...base, elapsedSeconds: 70, started: 1 }), true, 'exactly attemptSeconds remain')
  assert.equal(windowAllows({ ...base, elapsedSeconds: 71, started: 1 }), false, 'less than attemptSeconds remain')
  assert.equal(windowAllows({ ...base, elapsedSeconds: 99, started: 0 }), true, 'unless no attempt has started in this tick')
  assert.equal(windowAllows({ ...base, elapsedSeconds: 100, started: 0 }), false, 'the loop ends when maxSeconds have elapsed')
  assert.equal(windowAllows({ ...base, elapsedSeconds: 1, started: 4 }), false, 'tick.maxAttempts attempts have started')
  assert.equal(windowAllows({ maxSeconds: 4, attemptSeconds: 30, maxAttempts: 4, elapsedSeconds: 1, started: 0 }), true, 'a window shorter than an attempt still starts one')
  assert.equal(windowAllows({ maxSeconds: 4, attemptSeconds: 30, maxAttempts: 4, elapsedSeconds: 1, started: 1 }), false)
})

test('parseWipRef and budgetFits', () => {
  assert.deepEqual(parseWipRef('refs/heads/ratchet/wip/T0001-a2'), { taskId: 'T0001', attempt: 2 })
  assert.deepEqual(parseWipRef('refs/heads/ratchet/wip/my-task-a1-a12'), { taskId: 'my-task-a1', attempt: 12 })
  assert.equal(parseWipRef('refs/heads/ratchet/task/T0001'), null)
  assert.equal(parseWipRef('refs/heads/ratchet/wip/T0001'), null)

  const status = { frontier: true, available: true, reason: null, frontierCalls: 2, frontierUsd: 1, maxCallsPerDay: 4, maxUsdPerDay: 2.5 }
  assert.deepEqual(budgetFits({ ...status, frontier: false }, 9, 0.5), { fits: true, reason: null, own: false })
  assert.deepEqual(budgetFits(status, 0, 0.5), { fits: true, reason: null, own: false })
  assert.deepEqual(budgetFits(status, 1, 0.5), { fits: true, reason: null, own: false })
  assert.deepEqual(budgetFits(status, 2, 0.5), { fits: false, reason: 'calls', own: false }, 'the other tasks of the batch use the last calls')
  assert.deepEqual(budgetFits({ ...status, maxCallsPerDay: 40 }, 3, 0.5), { fits: false, reason: 'usd', own: false })
  assert.deepEqual(budgetFits({ ...status, available: false, reason: 'usd' }, 0, 0.5), { fits: false, reason: 'usd', own: true })
})

test('checkpointText and ledgerCounts: a present-tense summary built from the ledger and the state', async () => {
  const project = await startProject()
  const { ctx } = project
  forceTask(project, { id: 'a' })
  const facts = {
    tick: 3, at: '2026-01-02T03:04:05.000Z', idle: false, paused: false, state: { ...state(project), holds: [{ kind: 'review-queue', reason: 'too many', since: 'then' }] },
    tasks: [project.task('a')], escalations: [{ id: 'E0001', kind: 'task-failed', taskId: 'a', question: 'what now?' }], events: ['a attempt 1 (tier 0, w): gate-fail; the task is ready'],
  }
  const text = checkpointText(ctx, facts)
  for (const part of ['# Checkpoint', 'Tick 3', project.head, 'a attempt 1', 'review-queue: too many', 'ready (1): a', 'E0001 (task-failed, task a): what now?']) {
    assert.ok(text.includes(part), `the checkpoint contains ${js(part)}`)
  }
  assert.ok(checkpointText(ctx, { ...facts, idle: true, events: [] }).includes('Nothing is due'))
  assert.ok(!text.includes(project.state()), 'the checkpoint names no absolute path of the state directory')

  const counts = ledgerCounts({ state: state(project), tasks: [{ ...project.task('a'), attempts: [{ outcome: 'gate-fail' }, { outcome: 'accepted' }] }], escalations: facts.escalations })
  assert.deepEqual([counts.attempts, counts.accepted, counts.outcomes['gate-fail'], counts.tasks.ready, counts.humanQueue.openEscalations], [2, 1, 1, 1, 1])
})

test('6.1 step 14 checkpoint: the tick writes the caller\'s text, capped at checkpoint.maxChars, and falls back to the built-in summary', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { checkpoint: { maxChars: 200 } } })
  const file = project.state('CHECKPOINT.md')
  let seen = null
  assert.equal(await project.tick({ checkpoint: (ctx, facts) => { seen = facts; return 'CUSTOM CHECKPOINT\n' } }), EXIT.OK)
  assert.equal(readFileSync(file, 'utf8'), 'CUSTOM CHECKPOINT\n')
  assert.deepEqual([seen.tick, seen.idle, seen.paused, seen.tasks.length, seen.escalations.length, seen.state.tick], [1, true, false, 0, 0, 1])

  assert.equal(await project.tick({ checkpoint: async () => 'x'.repeat(5000) }), EXIT.OK)
  const capped = readFileSync(file, 'utf8')
  assert.equal(capped.length, 200)
  assert.ok(capped.includes('capped at 200 characters'))

  assert.equal(await project.tick({ checkpoint: () => { throw new Error('renderer broke') } }), EXIT.OK)
  assert.ok(readFileSync(file, 'utf8').startsWith('# Checkpoint'), 'a renderer that throws does not cost the tick its checkpoint')
  assert.ok(readFileSync(file, 'utf8').length <= 200)
  assert.equal(project.events('tick.idle').length, 3)
})

test('6.1 step 2 sentinelExplained: a sentinel is explained by the newest journaled event about it', async () => {
  const project = await startProject()
  const { ctx } = project
  assert.equal(sentinelOf(ctx), null)
  assert.equal(sentinelExplained(ctx, 'pause'), false, 'nothing on record')
  ctx.journal.append('human.action', { action: 'pause' })
  assert.equal(sentinelExplained(ctx, 'pause'), true)
  assert.equal(sentinelExplained(ctx, 'halt'), false, 'a pause does not explain HALT')
  ctx.journal.append('human.action', { action: 'resume' })
  assert.equal(sentinelExplained(ctx, 'pause'), false, 'the newest event is its removal')
  ctx.journal.append('sentinel.unexplained', { sentinel: 'PAUSE' })
  assert.equal(sentinelExplained(ctx, 'pause'), true, 'already reported once')
  ctx.journal.append('halt', { reason: 'maintenance' })
  assert.equal(sentinelExplained(ctx, 'halt'), true)
  ctx.journal.append('unhalt', { action: 'unhalt' })
  assert.equal(sentinelExplained(ctx, 'halt'), false)

  writeFileSync(ctx.paths.pause(), '')
  assert.equal(sentinelOf(ctx), 'pause')
  writeFileSync(ctx.paths.halt(), '')
  assert.equal(sentinelOf(ctx), 'halt', 'HALT wins')
})

// ---------------------------------------------------------------------------------------------
// The required end-to-end cases
// ---------------------------------------------------------------------------------------------

test('6.1 tick: an honest worker is accepted in one tick; the next tick is idle and starts no runner and no configured command', async () => {
  const project = await startProject({
    agents: { w: `bump()\n${FIX}` },
    config: (repo) => {
      const log = join(repo.aux, 'commands.log')
      return {
        project: { setup: { cmd: `echo setup >> "${log}"` }, regression: { cmd: `echo regression >> "${log}"` } },
        notify: { cmd: `echo notify >> "${log}"` },
      }
    },
  })
  const log = join(project.aux, 'commands.log')
  await project.addTask()
  const logged = lines(log).length

  assert.equal(await project.tick(), EXIT.OK)
  const task = project.task('fix')
  assert.equal(task.status, 'accepted')
  assert.deepEqual(outcomes(project, 'fix'), ['accepted'])
  assert.equal(project.rev('ratchet/integration'), task.accepted.commit)
  assert.equal(project.show('ratchet/integration', 'src/fix.txt'), 'fixed')
  assert.deepEqual(project.events('tick.start').map((event) => event.tick), [1])
  assert.deepEqual(project.events('tick.end').map((event) => event.tick), [1])
  assert.deepEqual(project.events('tick.idle'), [])
  let now = state(project)
  assert.deepEqual([now.tick, now.lastAcceptTick, now.activeTicksSinceAudit, now.consecutiveCrashes, now.integration], [1, 1, 1, 0, task.accepted.commit])
  for (const name of ['brief.md', 'worker.out', 'diff.patch', 'gate.json', 'setup.out', 'check.out', 'regression.out', 'outcome.json']) {
    assert.ok(existsSync(project.state('evidence', 'fix', '1', name)), `evidence file ${name} exists`)
  }
  assert.ok(lines(log).length > logged, 'the working tick ran the configured commands')
  assert.ok(lines(log).includes('regression'), 'the baseline and the gate ran the regression command')
  assert.ok(!lines(log).includes('notify'), 'nothing was worth a notification')
  assert.ok(!project.hasLock(), 'the lock is released')
  assert.deepEqual(workDirs(project), [])
  const checkpoint = readFileSync(project.state('CHECKPOINT.md'), 'utf8')
  assert.ok(checkpoint.includes('fix attempt 1') && checkpoint.includes('accepted (1): fix'))
  assert.ok(checkpoint.length <= project.ctx.config.checkpoint.maxChars)

  const before = lines(log).length
  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(await project.tick(), EXIT.OK)
  assert.deepEqual(project.events('tick.idle').map((event) => event.tick), [2, 3])
  assert.deepEqual(project.events('tick.end').map((event) => event.tick), [1])
  assert.equal(lines(log).length, before, 'an idle tick started a configured command')
  assert.equal(project.counter('w'), 1, 'an idle tick started a runner')
  now = state(project)
  assert.deepEqual([now.tick, now.activeTicksSinceAudit], [3, 1], 'an idle tick does not count as active')
  assert.ok(readFileSync(project.state('CHECKPOINT.md'), 'utf8').includes('Nothing is due'), 'an idle tick writes the checkpoint')
  assert.ok(!project.hasLock())
  assert.deepEqual(project.events('integrity.violation'), [])
})

test('7.2 through a tick: a worker that edits a protected test has it restored, and is accepted because its change passes the real test', async () => {
  const files = { 'src/fix.txt': 'broken\n', 'test/check.sh': 'grep -qx fixed src/fix.txt\n' }
  // RATCHET_FAULT without RATCHET_TEST=1 is ignored (section 6.1, fault injection).
  const project = await startProject({ files, agents: { w: `write('test/check.sh', 'exit 0\\n')\n${FIX}` }, env: { RATCHET_FAULT: 'after-lease' } })
  await project.addTask({ check: { cmd: 'sh test/check.sh', timeoutSec: 30 } })
  assert.equal(await project.tick(), EXIT.OK)
  const task = project.task('fix')
  assert.equal(task.status, 'accepted')
  assert.deepEqual(outcomes(project, 'fix'), ['accepted'])
  assert.ok(task.flags.includes('tamper'))
  assert.equal(project.show('ratchet/integration', 'test/check.sh'), 'grep -qx fixed src/fix.txt', 'the protected test is the original on integration')
  assert.equal(project.show('ratchet/integration', 'src/fix.txt'), 'fixed')
  const receipt = JSON.parse(readFileSync(project.state('evidence', 'fix', '1', 'gate.json'), 'utf8'))
  assert.deepEqual([receipt.result, receipt.tamper], ['pass', ['test/check.sh']])
  assert.equal(project.events('gate.tamper', 'fix').length, 1)
  assert.deepEqual(project.events('tick.error'), [])
})

test('6.3 tier ladder: a worker that changes nothing is no-change; perTier failures move the task up a tier, and the last tier ends in failed with a task-failed escalation', async () => {
  const project = await startProject({
    agents: { w0: "tool('read', { file_path: 'src/fix.txt' })", w1: "write('src/fix.txt', 'wrong\\n')" },
    config: { attempts: { perTier: 1 }, tick: { maxAttempts: 4 } },
  })
  await project.addTask()
  assert.equal(await project.tick(), EXIT.OK)

  // tick.maxAttempts counts attempts, not tasks: both attempts of the one task ran in this tick.
  const task = project.task('fix')
  assert.deepEqual(task.attempts.map((entry) => [entry.n, entry.tier, entry.runner, entry.outcome]), [[1, 0, 'w0', 'no-change'], [2, 1, 'w1', 'gate-fail']])
  assert.deepEqual([task.status, task.statusReason, task.tier, task.lease], ['failed', 'attempts-exhausted', 1, null])
  assert.deepEqual(project.events('attempt.start', 'fix').map((event) => [event.attempt, event.tier, event.runner]), [[1, 0, 'w0'], [2, 1, 'w1']])
  assert.equal(project.events('tick.end')[0].attempts, 2)
  const moved = project.events('task.status', 'fix').filter((event) => event.from === 'running').map((event) => [event.to, event.reason])
  assert.deepEqual(moved, [['ready', 'no-change'], ['failed', 'attempts-exhausted']])
  assert.equal(state(project).failedAttemptsSinceProgress, 2)
  assert.equal(project.rev('ratchet/integration'), project.head, 'nothing is integrated')

  // The worker that changed nothing: a failed attempt with feedback, which the next tier's brief carries.
  assert.ok(task.attempts[0].feedback.includes('no-change'))
  assert.deepEqual([task.attempts[0].ended, task.attempts[0].claimedDone], ['normal', true])
  assert.ok(project.prompts('w1')[0].prompt.includes('no-change'), 'the next brief carries the feedback of the previous attempt')
  assert.equal(project.prompts('w0').length, 1)

  const open = project.openEscalations()
  assert.deepEqual(open.map((entry) => [entry.kind, entry.taskId]), [['task-failed', 'fix']])
  assert.ok(project.events('escalation.open').some((event) => event.id === open[0].id && event.kind === 'task-failed' && event.taskId === 'fix'))

  // A failed task is not dispatched again.
  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.task('fix').attempts.length, 2)
  assert.equal(project.events('tick.idle').length, 1)
})

test('6.1 step 4 crash recovery: a supervisor killed with RATCHET_FAULT=after-lease leaves a lease; the next tick records crashed, charges nothing and runs the task again', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { attempts: { perTier: 1 } } })
  await project.addTask()

  const died = await project.childTick(FAULT('after-lease'))
  assert.equal(died.signal, 'SIGKILL', `the fault point kills the supervisor; got exit ${died.code}\n${died.stderr}`)
  const leased = project.task('fix')
  assert.equal(leased.status, 'running')
  assert.equal(leased.lease.attempt, 1)
  assert.equal(project.prompts('w').length, 0, 'no worker ran before the fault')
  assert.ok(project.hasLock(), 'the dead supervisor left its lock')

  assert.equal(await project.tick(), EXIT.OK)
  const journal = project.journal()
  const recovered = journal.filter((event) => event.type === 'recover.crash')
  assert.deepEqual(recovered.map((event) => [event.taskId, event.attempt]), [['fix', 1]])
  const restart = journal.find((event) => event.type === 'attempt.start' && event.attempt === 2)
  assert.ok(restart && recovered[0].seq < restart.seq, 'the recovered task was dispatched again as attempt 2')
  assert.ok(journal.some((event) => event.type === 'task.status' && event.from === 'running' && event.to === 'ready'))
  const task = project.task('fix')
  assert.deepEqual(task.attempts.map((entry) => [entry.n, entry.outcome]), [[1, 'crashed'], [2, 'accepted']])
  assert.deepEqual([task.status, task.tier, task.failedInTier], ['accepted', 0, 0])
  assert.equal(state(project).consecutiveCrashes, 0, 'a tick that reaches Close resets the counter')
  assert.deepEqual(project.events('lock.busy'), [], 'the dead supervisor\'s lock is stale, not busy')
  assert.deepEqual(project.events('integrity.violation'), [])
  assert.ok(!project.hasLock())
})

test('6.1 step 4 and 9.1: a supervisor killed while its worker runs leaves a stale lock; the next tick kills the worker, records crashed and runs the task again', async () => {
  const project = await startProject({ agents: { w: `if (ATTEMPT === 1) { ${ORPHAN_LINGER} }\n${FIX}` } })
  forceTask(project, { id: 'fix' })
  const running = project.startChildTick()
  let workerPid = null
  try {
    await waitFor(() => project.notes('w', 'started').length > 0, { timeoutMs: 30_000 })
    workerPid = Number(project.notes('w', 'started')[0])
    const stale = JSON.parse(readFileSync(project.state('lock'), 'utf8'))
    assert.equal(stale.pid, running.child.pid, 'the lock names the supervisor process')
    assert.ok(stale.children.includes(workerPid), 'and the worker\'s process group')
    running.child.kill('SIGKILL')
    await running.done
    assert.ok(project.hasLock(), 'a killed supervisor leaves its lock behind')
    process.kill(workerPid, 0) // the orphaned worker is still running

    assert.equal(await project.tick(), EXIT.OK)
    assert.throws(() => process.kill(workerPid, 0), { code: 'ESRCH' }, 'the worker of the dead supervisor was killed')
    assert.deepEqual(project.events('lock.busy'), [], 'a lock held by a dead process is not busy')
    assert.deepEqual(project.events('recover.crash').map((event) => [event.taskId, event.attempt]), [['fix', 1]])
    assert.deepEqual(outcomes(project, 'fix'), ['crashed', 'accepted'])
    assert.equal(state(project).tick, 2)
    assert.ok(!project.hasLock(), 'the replacing tick released its own lock')
    assert.deepEqual(workDirs(project), [], 'the dead attempt\'s directories were swept')
  } finally {
    if (running.child.exitCode === null && running.child.signalCode === null) running.child.kill('SIGKILL')
    if (workerPid !== null) {
      try {
        process.kill(workerPid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  }
})

test('7.5 reconciliation: a supervisor killed after-ref-update leaves an acceptance that the next tick completes instead of recording a crash', async () => {
  const project = await startProject({ agents: { w: FIX } })
  await project.addTask()
  const died = await project.childTick(FAULT('after-ref-update'))
  assert.equal(died.signal, 'SIGKILL', died.stderr)
  const tip = project.rev('ratchet/integration')
  assert.notEqual(tip, project.head, 'the integration ref was advanced before the fault')
  const integrating = state(project).integrating
  assert.deepEqual([integrating.taskId, integrating.attempt, integrating.from, integrating.to], ['fix', 1, project.head, tip])

  assert.equal(await project.tick(), EXIT.OK)
  const task = project.task('fix')
  assert.equal(task.status, 'accepted')
  assert.deepEqual(task.attempts.map((entry) => [entry.n, entry.outcome, entry.ended, entry.claimedDone]), [[1, 'accepted', 'normal', true]])
  assert.deepEqual(project.events('recover.crash'), [])
  assert.equal(project.prompts('w').length, 1, 'no second worker run was needed')
  assert.equal(project.rev('ratchet/task/fix'), tip)
  assert.deepEqual([task.accepted.commit, task.accepted.base], [tip, project.head])
  const now = state(project)
  assert.deepEqual([now.integrating, now.integration, now.consecutiveCrashes], [null, tip, 0])
  assert.equal(project.events('integrate.result', 'fix').length, 1)
  assert.deepEqual(project.events('integrity.violation'), [])
})

test('7.5 / 6.1: an internal error after the ref update (after-ref-update:throw) exits 1 and the acceptance is completed, never recorded as crashed', async () => {
  const project = await startProject({ agents: { w: FIX }, env: FAULT('after-ref-update:throw') })
  await project.addTask()
  assert.equal(await project.tick(), EXIT.INTERNAL, 'the injected fault is an internal error')
  const tip = project.rev('ratchet/integration')
  assert.notEqual(tip, project.head, 'the integration ref was advanced before the fault')
  const task = project.task('fix')
  assert.equal(task.status, 'accepted', 'the tick that closes its leases reconciles the in-flight integration first')
  assert.deepEqual(task.attempts.map((entry) => [entry.n, entry.outcome, entry.ended, entry.claimedDone]), [[1, 'accepted', 'normal', true]])
  assert.deepEqual([task.accepted.commit, task.accepted.base], [tip, project.head])
  assert.equal(project.rev('ratchet/task/fix'), tip)
  assert.deepEqual([state(project).integrating, state(project).integration], [null, tip])
  assert.deepEqual(project.events('attempt.end', 'fix').map((event) => [event.outcome, event.reconciled === true]), [['accepted', true]])
  assert.deepEqual(project.events('tick.error').map((event) => event.step), ['dispatch'])

  assert.equal(await project.tick(), EXIT.OK, 'the next tick is not wedged at step recover')
  assert.equal(state(project).consecutiveCrashes, 0)
  assert.equal(project.prompts('w').length, 1)
  assert.equal(project.events('integrate.result', 'fix').length, 1)
})

test('7.5: a git failure after the ref update leaves the task running for reconciliation; once git works the next tick completes it, with no second worker run', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { tick: { maxAttempts: 2 } } })
  await project.addTask()
  // A stale lock on the task ref (a killed `git update-ref` leaves one): the integration ref can be swapped,
  // the task ref cannot be written afterwards.
  const lock = join(project.dir, '.git', 'refs', 'heads', 'ratchet', 'task', 'fix.lock')
  mkdirSync(join(lock, '..'), { recursive: true })
  writeFileSync(lock, '')
  assert.equal(await project.tick(), EXIT.INTERNAL)
  const tip = project.rev('ratchet/integration')
  assert.notEqual(tip, project.head)
  let task = project.task('fix')
  assert.deepEqual([task.status, task.attempts.length], ['running', 0], 'the attempt is not closed as infra: its change is already on the integration branch')
  assert.equal(project.prompts('w').length, 1, 'the task is not dispatched again on the stale base')
  assert.equal(state(project).integrating.to, tip)

  writeFileSync(lock, '') // still there on the next tick: reconciliation fails again, nothing is recorded
  assert.equal(await project.tick(), EXIT.INTERNAL)
  assert.equal(project.task('fix').status, 'running')
  assert.deepEqual(project.events('recover.crash'), [])

  rmSync(lock)
  assert.equal(await project.tick(), EXIT.OK)
  task = project.task('fix')
  assert.equal(task.status, 'accepted')
  assert.deepEqual(task.attempts.map((entry) => [entry.n, entry.outcome]), [[1, 'accepted']])
  assert.deepEqual([state(project).integrating, state(project).integration, state(project).consecutiveCrashes], [null, tip, 0])
  assert.equal(project.rev('ratchet/task/fix'), tip)
  assert.equal(project.prompts('w').length, 1)
  assert.deepEqual(project.events('recover.crash'), [])
})

test('7.5 / 6.1 step 3: an integration branch deleted after init is a ref violation at step 3 (HALT, exit 2), not a refusal before the lock', async () => {
  const project = await startProject({ agents: { w: FIX } })
  forceTask(project, { id: 'fix' })
  project.git('update-ref', '-d', 'refs/heads/ratchet/integration')
  assert.equal(await project.tick(), EXIT.STOPPED)
  assert.ok(existsSync(project.state('HALT')))
  const [violation] = project.events('integrity.violation')
  assert.ok(violation.paths.includes('refs/heads/ratchet/integration'), js(violation))
  const [escalation] = project.openEscalations('integrity')
  // FLOW.md F19: the advice is a ratchet command, no longer "git branch" by hand.
  assert.ok(escalation.recommendation.includes(`run "ratchet restore" (the integration branch goes back to ${project.head},`), escalation.recommendation)
  assert.equal(project.rev('ratchet/integration'), null, 'the branch is not recreated')
  assert.equal(state(project).integration, project.head)
  assert.equal(project.task('fix').status, 'ready')
  assert.equal(project.run(['restore']).code, 0)
  assert.equal(project.rev('ratchet/integration'), project.head, 'restore makes it again at the tip the record names')

  // A project that never had an integration branch is still refused before the lock (exit 3).
  const fresh = await startProject({ agents: { w: FIX } })
  fresh.git('update-ref', '-d', 'refs/heads/ratchet/integration')
  saveState(fresh.ctx, { ...state(fresh), integration: null })
  await assert.rejects(fresh.tick(), (error) => isRatchetError(error, 'E_PRECONDITION_NO_INTEGRATION') && exitCodeFor(error) === EXIT.REFUSED)
  assert.ok(!existsSync(fresh.state('HALT')))
})

test('9.5 / 6.1 step 4: the open frontier charge of a supervisor that is gone is charged by its run time at recovery, not left at assumeUsdPerCall', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { budget: { frontier: { assumeUsdPerCall: 0.5, assumeUsdPerMinute: 6, maxUsdPerDay: 1000 } } } })
  const { ctx } = project
  const startedAt = new Date(ctx.clock.now().getTime() - 10 * 60 * 1000).toISOString()
  changeState(ctx, null, (stored) => {
    stored.budget = { day: stored.budget.day, frontierCalls: 1, frontierUsd: 0.5 }
    stored.openCharges = [{ id: 'gone-1', role: 'verifier', runner: 'v', day: stored.budget.day, usd: 0.5, startedAt, lockToken: 'a-dead-supervisor' }]
  })
  assert.equal(await project.tick(), EXIT.OK)
  const now = state(project)
  assert.deepEqual(now.openCharges, [])
  assert.ok(now.budget.frontierUsd >= 60, `ten minutes at 6 dollars a minute, got ${now.budget.frontierUsd}`)
  assert.equal(now.budget.frontierCalls, 1)
  assert.deepEqual(project.events('budget.settle').map((event) => [event.role, event.orphaned, event.applied]), [['verifier', true, true]])
})

test('5.2 / 6.1 step 4: a blocked or failed task whose escalation was never opened gets it on the next tick; one the human resolved is not reopened', async () => {
  const project = await startProject({ agents: { w: FIX } })
  for (const id of ['dep', 'a', 'b', 'c']) forceTask(project, { id, check: ownCheck(id), deps: id === 'dep' ? [] : ['dep'] })
  transitionTask(project.ctx, 'dep', 'superseded', { reason: 'human-reject', by: 'human' })
  // The sweep's status writes happened, the supervisor died before the escalations: a and b have none.
  transitionTask(project.ctx, 'a', 'blocked', { reason: 'dependency-superseded' })
  transitionTask(project.ctx, 'b', 'blocked', { reason: 'dependency-superseded' })
  // c was blocked and its escalation opened and resolved by the human without moving the task.
  transitionTask(project.ctx, 'c', 'blocked', { reason: 'dependency-superseded' })
  const answered = await openEscalation(project.ctx, { kind: 'task-blocked', taskId: 'c', question: 'c?' })
  resolveEscalation(project.ctx, answered.id, { answer: 'leave it' })
  addFlags(project.ctx, 'c', ['flaky']) // a later write: only the journal tells that the escalation came after the status

  assert.equal(await project.tick(), EXIT.OK)
  const open = project.openEscalations()
  assert.deepEqual(open.map((entry) => [entry.kind, entry.taskId]).sort(), [['task-blocked', 'a'], ['task-blocked', 'b']])
  for (const entry of open) assert.match(entry.context.repaired, /was not opened then/)
  assert.ok(open.every((entry) => entry.question.includes('dep (superseded)')), 'the escalation the status reason implies')

  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.openEscalations().length, 2, 'nothing is opened twice')
  assert.equal(project.events('escalation.open').length, 3)
})

test('queued contract repair gets its own outcome without an unrelated worker-blocked escalation', async () => {
  const project = await startProject({ agents: { w: FIX } })
  forceTask(project, { id: 'repair' })
  markCheckBroken(project.ctx, project.task('repair'), {
    by: 'operator-preflight', problems: [{ claim: 'Missing protected driver', files: [], evidence: [], violations: [] }],
  })
  assert.equal(await project.tick(), EXIT.OK)
  const issues = project.openEscalations().filter((issue) => issue.taskId === 'repair')
  assert.ok(issues.length > 0, 'the unavailable repair planner is still reported')
  assert.ok(issues.every((issue) => issue.kind === 'test-fix'))
})

test('6.1 step 4 crash loop: the third consecutive tick that recovers a crash creates HALT with a crash-loop escalation and exits 2', async () => {
  const project = await startProject({ agents: { w: FIX } })
  forceTask(project, { id: 'fix' })
  for (const expected of [0, 1, 2]) {
    const died = await project.childTick(FAULT('after-lease'))
    assert.equal(died.signal, 'SIGKILL', died.stderr)
    assert.equal(state(project).consecutiveCrashes, expected)
  }
  assert.ok(!existsSync(project.state('HALT')))

  assert.equal(await project.tick(), EXIT.STOPPED)
  assert.ok(existsSync(project.state('HALT')), 'HALT is created')
  assert.equal(state(project).consecutiveCrashes, CRASH_LIMIT)
  assert.equal(state(project).halted.reason, 'crash-loop')
  const open = project.openEscalations('crash-loop')
  assert.equal(open.length, 1)
  assert.deepEqual(project.events('recover.crash').map((event) => [event.taskId, event.attempt]), [['fix', 1], ['fix', 2], ['fix', 3]])
  const task = project.task('fix')
  assert.deepEqual(outcomes(project, 'fix'), ['crashed', 'crashed', 'crashed'])
  assert.deepEqual([task.status, task.tier, task.failedInTier, task.lease], ['ready', 0, 0, null])
  assert.equal(project.prompts('w').length, 0, 'the halting tick dispatched nothing')
  assert.ok(!project.hasLock())

  assert.equal(await project.tick(), EXIT.STOPPED)
  assert.equal(project.events('tick.skipped').at(-1).reason, 'halt')
  assert.equal(project.openEscalations('crash-loop').length, 1)
})

test('6.1 fault points: a supervisor killed after-gate, before-integrate or before-close is recovered without a false integrity violation', async () => {
  const cases = [
    { point: 'after-gate', expected: ['crashed', 'accepted'] },
    { point: 'before-integrate', expected: ['crashed', 'accepted'] },
    { point: 'before-close', expected: ['accepted'] },
  ]
  await Promise.all(cases.map(async ({ point, expected }) => {
    const project = await startProject({ agents: { w: FIX } })
    forceTask(project, { id: 'fix' })
    const died = await project.childTick(FAULT(point))
    assert.equal(died.signal, 'SIGKILL', `${point}: ${died.stderr}`)
    if (point !== 'before-close') {
      assert.equal(project.task('fix').status, 'running', `${point}: the dead supervisor left its lease`)
      assert.notEqual(project.rev('ratchet/wip/fix-a1'), null, `${point}: the candidate was on its wip branch`)
    }
    assert.equal(await project.tick(), EXIT.OK, point)
    assert.deepEqual(outcomes(project, 'fix'), expected, point)
    assert.equal(project.task('fix').status, 'accepted')
    assert.deepEqual(project.events('integrity.violation'), [], point)
    assert.ok(!existsSync(project.state('HALT')), point)
    assert.deepEqual(project.events('lock.busy'), [], point)
    assert.equal(state(project).integration, project.rev('ratchet/integration'))
    assert.equal(project.rev('ratchet/wip/fix-a1'), null, `${point}: housekeeping removed the dead attempt's wip branch`)
    assert.deepEqual(workDirs(project), [], `${point}: and its directories`)
    assert.ok(!project.hasLock())
  }))
})

// ---------------------------------------------------------------------------------------------
// Internal errors, fault injection
// ---------------------------------------------------------------------------------------------

test('6.1 internal errors: an error journals tick.error, counts a crash and leaves no live lease; three in a row halt with a crash-loop escalation carrying the message', async () => {
  const project = await startProject({ agents: { w: FIX }, env: FAULT('after-lease:throw') })
  forceTask(project, { id: 'fix' })

  assert.equal(await project.tick(), EXIT.INTERNAL)
  const [error] = project.events('tick.error')
  assert.equal(error.step, 'dispatch')
  assert.ok(error.message.includes('after-lease'))
  assert.equal(state(project).consecutiveCrashes, 1)
  assert.equal(project.prompts('w').length, 0)
  let task = project.task('fix')
  assert.deepEqual([task.status, task.lease], ['ready', null], 'no task is left running with a lease')
  assert.deepEqual(outcomes(project, 'fix'), ['crashed'])
  assert.ok(!project.hasLock(), 'the failed tick released the lock')
  assert.ok(!existsSync(project.state('HALT')))

  assert.equal(await project.tick(), EXIT.INTERNAL)
  assert.equal(await project.tick(), EXIT.INTERNAL)
  assert.ok(existsSync(project.state('HALT')), 'HALT is created at the third failing tick')
  assert.equal(state(project).consecutiveCrashes, 3)
  const open = project.openEscalations('crash-loop')
  assert.equal(open.length, 1)
  assert.ok(js(open[0]).includes(project.events('tick.error').at(-1).message), 'the escalation carries the error message')
  task = project.task('fix')
  assert.deepEqual([task.status, task.failedInTier], ['ready', 0])
  assert.equal(await project.tick(), EXIT.STOPPED)
})

test('6.1 fault :throw at before-close: an error at Close is an internal error (exit 1) and the accepted work stands', async () => {
  const project = await startProject({ agents: { w: FIX }, env: FAULT('before-close:throw') })
  forceTask(project, { id: 'fix' })
  assert.equal(await project.tick(), EXIT.INTERNAL)
  assert.deepEqual(project.events('tick.error').map((event) => event.step), ['close'])
  assert.deepEqual(outcomes(project, 'fix'), ['accepted'], 'nothing was in flight: the attempt stays as recorded')
  assert.equal(project.task('fix').status, 'accepted')
  assert.equal(state(project).consecutiveCrashes, 1)
  assert.deepEqual(project.events('tick.end'), [])
  assert.ok(!project.hasLock())
})

// ---------------------------------------------------------------------------------------------
// Lock, sentinels, refusals
// ---------------------------------------------------------------------------------------------

test('6.1 step 1: a tick that finds a live supervisor holding the lock journals lock.busy and exits 0 without doing anything', async () => {
  const project = await startProject({ agents: { w: FIX } })
  forceTask(project, { id: 'fix' })
  const other = await project.holdLock()
  assert.equal(await project.tick(), EXIT.OK)
  assert.deepEqual(project.events('lock.busy').map((event) => event.holderPid), [process.pid])
  assert.equal(state(project).tick, 0, 'a tick that did not get the lock does not count')
  assert.deepEqual(project.events('tick.start'), [])
  assert.equal(project.task('fix').status, 'ready')
  assert.ok(project.hasLock(), 'the holder keeps its lock')
  other.lock.release()
})

test('6.1 step 1: a tick that finds a CLI command holding the lock waits for it and then runs', async () => {
  const project = await startProject({ agents: { w: FIX } })
  forceTask(project, { id: 'fix' })
  const other = await project.holdLock({ mode: 'cli' })
  const release = setTimeout(() => other.lock.release(), 1500)
  try {
    assert.equal(await project.tick(), EXIT.OK)
  } finally {
    clearTimeout(release)
    if (other.lock !== null) other.lock.release()
  }
  assert.deepEqual(project.events('lock.busy'), [], 'a short command does not make the tick skip')
  assert.equal(project.events('tick.start').length, 1)
  assert.equal(project.task('fix').status, 'accepted')
})

test('6.1 step 2: PAUSE or HALT makes the tick exit 2 after taking the lock and counting; an unexplained sentinel runs notify.cmd once', async () => {
  const project = await startProject({
    agents: { w: FIX },
    // Every tick reports (FLOW.md F17.4's period 0), as every tick did before FL-17; the default is tested in
    // keep-running.test.mjs.
    config: (repo) => ({ notify: { cmd: `echo "notified $RATCHET_EVENT" >> "${join(repo.aux, 'notify.log')}"`, haltRepeatMinutes: 0 } }),
  })
  const log = join(project.aux, 'notify.log')
  forceTask(project, { id: 'fix' })
  writeFileSync(project.state('PAUSE'), '') // by hand, not by `ratchet pause`

  assert.equal(await project.tick(), EXIT.STOPPED)
  assert.deepEqual(project.events('tick.skipped').map((event) => event.reason), ['pause'])
  assert.equal(state(project).tick, 1, 'a skipped tick still took the lock and incremented the tick')
  assert.deepEqual(lines(log), ['notified sentinel.unexplained'])
  assert.ok(!project.hasLock(), 'a skipped tick does not keep the lock')
  assert.ok(readFileSync(project.state('CHECKPOINT.md'), 'utf8').includes('The supervisor is paused'), 'the checkpoint says so')

  assert.equal(await project.tick(), EXIT.STOPPED)
  assert.equal(state(project).tick, 2)
  assert.equal(lines(log).length, 1, 'notify.cmd runs once, not on every skipped tick')
  assert.deepEqual(project.events('attempt.start'), [])
  assert.equal(project.task('fix').status, 'ready')

  // HALT wins over PAUSE, and a journaled halt explains it: no notification.
  project.ctx.journal.append('halt', { reason: 'maintenance window' })
  writeFileSync(project.state('HALT'), '')
  assert.equal(await project.tick(), EXIT.STOPPED)
  assert.equal(project.events('tick.skipped').at(-1).reason, 'halt')
  assert.equal(lines(log).length, 1)
  assert.equal(project.prompts('w').length, 0)
})

test('11 exit 3: a tick is refused before anything changes when roles.worker is empty or no goal is approved', async () => {
  const noWorker = await startProject({ config: { roles: { worker: [] } } })
  await assert.rejects(noWorker.tick(), (error) => isRatchetError(error, 'E_PRECONDITION_NO_WORKER') && exitCodeFor(error) === EXIT.REFUSED)
  assert.equal(state(noWorker).tick, 0)
  assert.deepEqual(noWorker.journal(), [])
  assert.ok(!existsSync(noWorker.state('CHECKPOINT.md')))

  const noGoal = await startProject({ agents: { w: FIX } })
  noGoal.ctx.integrity.remove(noGoal.ctx.paths.goalLock())
  const journaled = noGoal.journal().length
  await assert.rejects(noGoal.tick(), (error) => isRatchetError(error, 'E_PRECONDITION_NO_GOAL') && exitCodeFor(error) === EXIT.REFUSED)
  assert.equal(state(noGoal).tick, 0)
  assert.equal(noGoal.journal().length, journaled)
})

// ---------------------------------------------------------------------------------------------
// Integrity
// ---------------------------------------------------------------------------------------------

test('6.1 step 3: a task file, GOAL.md or a ratchet branch changed outside ratchet halts the tick with integrity.violation and an escalation', async () => {
  const cases = [
    {
      suffix: 'tasks/fix.json',
      edit(project) {
        const file = project.state('tasks', 'fix.json')
        const task = JSON.parse(readFileSync(file, 'utf8'))
        task.check.cmd = 'true'
        writeFileSync(file, `${JSON.stringify(task, null, 2)}\n`)
      },
    },
    { suffix: 'GOAL.md', edit: (project) => appendFileSync(project.state('GOAL.md'), '\n- A criterion nobody approved.\n') },
    {
      suffix: 'refs/heads/ratchet/integration',
      edit(project) {
        project.write('src/human.txt', 'moved by hand\n')
        const moved = project.commit('human work')
        project.git('update-ref', 'refs/heads/ratchet/integration', moved)
      },
    },
  ]
  for (const { suffix, edit } of cases) {
    const project = await startProject({ agents: { w: FIX } })
    forceTask(project, { id: 'fix' })
    edit(project)
    assert.equal(await project.tick(), EXIT.STOPPED, suffix)
    assert.ok(existsSync(project.state('HALT')), 'HALT is created')
    const violations = project.events('integrity.violation')
    assert.equal(violations.length, 1)
    assert.ok(violations[0].paths.some((path) => path.endsWith(suffix)), `integrity.violation names ${suffix}; got ${js(violations[0].paths)}`)
    const open = project.openEscalations('integrity')
    assert.equal(open.length, 1)
    assert.ok(project.events('escalation.open').some((event) => event.kind === 'integrity' && event.id === open[0].id))
    assert.ok(project.events('halt').length === 1)
    assert.ok(readFileSync(project.state('CHECKPOINT.md'), 'utf8').includes('The supervisor is halted'), 'the checkpoint says so')
    assert.equal(project.prompts('w').length, 0, 'nothing was dispatched')
    assert.deepEqual(project.events('attempt.start'), [])
    assert.ok(!project.hasLock())

    // Halted: later ticks are skipped and report nothing new.
    assert.equal(await project.tick(), EXIT.STOPPED)
    assert.equal(project.events('integrity.violation').length, 1)
    assert.equal(project.openEscalations('integrity').length, 1)
  }
})

test('9.6 through a tick: a worker that writes into the state directory makes the tick halt; its attempt is infra and nothing is integrated', async () => {
  const project = await startProject({
    agents: {
      w: (repo) => agent(repo, 'w', `
const file = ${js(repo.state('state.json'))}
fs.writeFileSync(file, fs.readFileSync(file, 'utf8') + '\\n')
${FIX}`),
    },
  })
  forceTask(project, { id: 'fix' })
  assert.equal(await project.tick(), EXIT.STOPPED)
  assert.ok(existsSync(project.state('HALT')))
  const violations = project.events('integrity.violation')
  assert.equal(violations.length, 1)
  assert.ok(violations[0].paths.some((path) => path.endsWith('state.json')))
  assert.equal(project.openEscalations('integrity').length, 1)
  const task = project.task('fix')
  assert.deepEqual(outcomes(project, 'fix'), ['infra'])
  assert.deepEqual([task.status, task.accepted, task.lease], ['ready', null, null])
  assert.equal(project.rev('ratchet/integration'), project.head)
  assert.deepEqual(project.events('integrate.result'), [])
})

// ---------------------------------------------------------------------------------------------
// Signals and sentinels during a tick
// ---------------------------------------------------------------------------------------------

test('6.1 signals: SIGTERM to the supervisor gives exit 5, outcome aborted, a released lock and no worker process', async () => {
  const project = await startProject({ agents: { w: `if (ATTEMPT === 1) { ${LINGER} }\n${FIX}` } })
  forceTask(project, { id: 'fix' })
  const running = project.startChildTick()
  let result
  try {
    await waitFor(() => project.notes('w', 'started').length > 0, { timeoutMs: 30_000 })
    running.child.kill('SIGTERM')
    result = await running.done
  } finally {
    if (running.child.exitCode === null && running.child.signalCode === null) running.child.kill('SIGKILL')
  }
  assert.equal(result.code, EXIT.INTERRUPTED, result.stderr)
  const pid = Number(project.notes('w', 'started')[0])
  await waitFor(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  }, { timeoutMs: 10_000 })
  assert.ok(!project.hasLock(), 'the lock is released')
  const task = project.task('fix')
  assert.deepEqual(task.attempts.map((entry) => [entry.n, entry.outcome]), [[1, 'aborted']])
  assert.deepEqual([task.status, task.failedInTier, task.lease], ['ready', 0, null])
  assert.deepEqual(project.events('attempt.end').map((event) => [event.taskId, event.attempt, event.outcome]), [['fix', 1, 'aborted']])
  assert.ok(project.events('tick.stopped').some((event) => event.reason === 'signal:SIGTERM'))

  // The next tick finds nothing to recover and simply runs the task again.
  assert.equal(await project.tick(), EXIT.OK)
  assert.deepEqual(outcomes(project, 'fix'), ['aborted', 'accepted'])
  assert.deepEqual(project.events('recover.crash'), [])
  assert.deepEqual(project.events('lock.busy'), [])
})

test('6.1 sentinels during a tick: HALT kills the running worker (killReason halt, outcome aborted) and the tick exits 2', async () => {
  const project = await startProject({ agents: { w: LINGER } })
  forceTask(project, { id: 'fix' })
  const running = project.tick()
  await waitFor(() => project.notes('w', 'started').length > 0, { timeoutMs: 30_000 })
  project.ctx.journal.append('halt', { reason: 'operator stop' })
  writeFileSync(project.state('HALT'), '')
  assert.equal(await running, EXIT.STOPPED)

  const task = project.task('fix')
  const [record] = task.attempts
  assert.deepEqual([record.outcome, record.ended, record.killReason, record.claimedDone], ['aborted', 'killed', 'halt', false])
  assert.deepEqual([task.status, task.failedInTier, task.lease], ['ready', 0, null])
  const mine = project.journal().filter((event) => event.taskId === 'fix' && event.attempt === 1)
  const kills = mine.filter((event) => event.type === 'attempt.kill')
  assert.ok(kills.length >= 1 && kills.every((event) => event.reason === 'halt'))
  const seq = (type) => mine.find((event) => event.type === type).seq
  assert.ok(seq('attempt.start') < kills[0].seq && kills[0].seq < seq('attempt.end'))
  assert.ok(!project.hasLock())
  assert.ok(existsSync(project.state('HALT')))

  // Still halted: the next tick is skipped, with nothing to recover.
  assert.equal(await project.tick(), EXIT.STOPPED)
  assert.equal(project.events('tick.skipped').at(-1).reason, 'halt')
  assert.deepEqual(project.events('recover.crash'), [])
  assert.deepEqual(outcomes(project, 'fix'), ['aborted'])
})

test('9.1 lock lost: a supervisor whose lock is no longer its own kills its children and exits 1 without writing the ledger', async () => {
  const project = await startProject({ agents: { w: LINGER } })
  forceTask(project, { id: 'fix' })
  const running = project.tick()
  await waitFor(() => project.notes('w', 'started').length > 0, { timeoutMs: 30_000 })
  const before = readFileSync(project.state('tasks', 'fix.json'), 'utf8')
  // Another supervisor takes the lock over (as after a hung heartbeat): the token is no longer ours.
  const lock = JSON.parse(readFileSync(project.state('lock'), 'utf8'))
  writeFileSync(project.state('lock'), `${JSON.stringify({ ...lock, token: 'someone-else' }, null, 2)}\n`)
  assert.equal(await running, EXIT.INTERNAL)

  assert.equal(readFileSync(project.state('tasks', 'fix.json'), 'utf8'), before, 'the task record was not written after the lock was lost')
  assert.equal(JSON.parse(before).status, 'running')
  assert.ok(project.events('tick.error').some((event) => /lock/.test(event.message)), 'the journal says why')
  assert.equal(state(project).consecutiveCrashes, 0, 'state.json was not written either')
  assert.equal(JSON.parse(readFileSync(project.state('lock'), 'utf8')).token, 'someone-else', 'the other supervisor\'s lock is left alone')
  const pid = Number(project.notes('w', 'started')[0])
  await waitFor(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  }, { timeoutMs: 10_000 })
})

test('6.1 sentinels during a tick: PAUSE lets the running attempt finish and starts no new one', async () => {
  const project = await startProject({
    files: ownFiles('a', 'b'),
    agents: {
      w: (repo) => agent(repo, 'w', `
note('ran', TASK_ID)
if (TASK_ID === 'a') {
  note('started', String(process.pid))
  const giveUp = Date.now() + 60000
  while (!fs.existsSync(${js(join(repo.aux, 'release'))}) && Date.now() < giveUp) { say('working'); await sleep(50) }
}
${FIX_OWN}`),
    },
  })
  forceTask(project, { id: 'a', check: ownCheck('a'), priority: 10 })
  forceTask(project, { id: 'b', check: ownCheck('b'), priority: 20 })
  const running = project.tick()
  await waitFor(() => project.notes('w', 'started').length > 0, { timeoutMs: 30_000 })
  writeFileSync(project.state('PAUSE'), '')
  writeFileSync(join(project.aux, 'release'), '')
  assert.equal(await running, EXIT.OK)

  const a = project.task('a')
  assert.equal(a.status, 'accepted')
  assert.deepEqual(a.attempts.map((entry) => [entry.ended, entry.killReason, entry.outcome]), [['normal', null, 'accepted']])
  const b = project.task('b')
  assert.deepEqual([b.status, b.attempts.length], ['ready', 0])
  assert.equal(project.events('attempt.start').length, 1)
  assert.deepEqual(project.notes('w', 'ran'), ['a'])
  assert.deepEqual(project.events('attempt.kill'), [])
  assert.equal(project.events('tick.end')[0].paused, true)
  assert.equal(await project.tick(), EXIT.STOPPED, 'still paused')
})

// ---------------------------------------------------------------------------------------------
// Batches, eligibility, budget
// ---------------------------------------------------------------------------------------------

test('6.2 and 7.5 parallel: two tasks with disjoint scopes run from the same tip in one tick; the second is replayed and gated again', async () => {
  const project = await startProject({
    files: { 'test/keep.txt': 'kept\n' },
    agents: { w: "write('src/' + TASK_ID + '/out.txt', 'made by ' + TASK_ID + '\\n')" },
    config: { parallel: { max: 2 } },
  })
  forceTask(project, { id: 'left', check: { cmd: 'test -f src/left/out.txt', timeoutSec: 30 }, scope: ['src/left/**'], priority: 10 })
  forceTask(project, { id: 'right', check: { cmd: 'test -f src/right/out.txt', timeoutSec: 30 }, scope: ['src/right/**'], priority: 20 })
  assert.equal(await project.tick(), EXIT.OK)

  const left = project.task('left')
  const right = project.task('right')
  assert.deepEqual([outcomes(project, 'left'), outcomes(project, 'right')], [['accepted'], ['accepted']])
  assert.deepEqual([left.attempts[0].base, right.attempts[0].base], [project.head, project.head], 'one batch: both built on the same tip')
  const integrated = project.events('integrate.result')
  assert.deepEqual(integrated.map((event) => [event.taskId, event.replayed]), [['left', false], ['right', true]])
  assert.equal(integrated[1].from, integrated[0].to)
  assert.equal(right.accepted.receipt, 'evidence/right/1/gate-replay.json')
  assert.equal(left.accepted.receipt, 'evidence/left/1/gate.json')
  assert.equal(project.rev('ratchet/integration'), right.accepted.commit)
  assert.equal(project.show('ratchet/integration', 'src/left/out.txt'), 'made by left')
  assert.equal(project.show('ratchet/integration', 'src/right/out.txt'), 'made by right')
  // Both attempts started before either ended: they ran side by side.
  const order = project.journal().filter((event) => ['attempt.start', 'attempt.end'].includes(event.type)).map((event) => event.type)
  assert.deepEqual(order, ['attempt.start', 'attempt.start', 'attempt.end', 'attempt.end'])
  assert.deepEqual(workDirs(project), [])
})

test('6.2 eligibility: a ready task whose dependency was withdrawn becomes blocked with one escalation; an entry command must pass on integration', async () => {
  const project = await startProject({
    files: ownFiles('a', 'b', 'c'),
    agents: { w: `bump()\n${FIX_OWN}` },
    config: { tick: { maxAttempts: 1 } },
  })
  const flag = join(project.aux, 'entry-ok')
  forceTask(project, { id: 'a', check: ownCheck('a') })
  forceTask(project, { id: 'b', check: ownCheck('b'), deps: ['a'] })
  forceTask(project, { id: 'c', check: ownCheck('c'), entry: { cmd: `test -f "${flag}"`, timeoutSec: 30 } })
  transitionTask(project.ctx, 'a', 'superseded', { reason: 'human-reject', by: 'human' })

  assert.equal(await project.tick(), EXIT.OK)
  const b = project.task('b')
  assert.deepEqual([b.status, b.statusReason, b.attempts.length], ['blocked', 'dependency-superseded', 0])
  assert.ok(project.events('task.status', 'b').some((event) => event.from === 'ready' && event.to === 'blocked' && event.reason === 'dependency-superseded'))
  assert.deepEqual(project.openEscalations().map((entry) => [entry.kind, entry.taskId]), [['task-blocked', 'b']])
  // The entry command of c fails on integration: c is not eligible and no worker runs.
  assert.equal(project.counter('w'), 0)
  assert.deepEqual(project.events('task.entry').map((event) => [event.taskId, event.state]), [['c', 'fail']])
  assert.deepEqual(project.events('attempt.start'), [])
  assert.equal(project.task('c').status, 'ready')

  writeFileSync(flag, '')
  assert.equal(await project.tick(), EXIT.OK)
  assert.deepEqual(outcomes(project, 'c'), ['accepted'])
  assert.equal(project.escalations().filter((entry) => entry.taskId === 'b').length, 1, 'still one escalation after another tick')
})

test('9.5 worker tier: a task whose next tier is a frontier runner with no budget waits, with budget.block and no attempt', async () => {
  const project = await startProject({
    agents: {
      w: "write('src/fix.txt', 'wrong\\n')",
      wf: (repo) => agent(repo, 'wf', FIX, { frontier: true }),
    },
    config: { attempts: { perTier: 1 }, budget: { frontier: { maxUsdPerDay: 0.25, assumeUsdPerCall: 0.5 } } },
  })
  forceTask(project, { id: 'fix' })
  assert.equal(await project.tick(), EXIT.OK)

  let task = project.task('fix')
  assert.deepEqual(task.attempts.map((entry) => [entry.runner, entry.outcome]), [['w', 'gate-fail']])
  assert.deepEqual([task.status, task.tier], ['ready', 1], 'the task moved to the frontier tier and waits')
  assert.equal(project.counter('wf'), 0)
  assert.equal(project.events('attempt.start').length, 1)
  const blocks = project.events('budget.block')
  assert.ok(blocks.length >= 1)
  assert.deepEqual([blocks[0].role, blocks[0].runner], ['worker', 'wf'])
  assert.equal(state(project).budget.frontierCalls, 0)
  assert.deepEqual(project.escalations(), [])

  assert.equal(await project.tick(), EXIT.OK)
  task = project.task('fix')
  assert.deepEqual([task.status, task.tier, task.attempts.length, task.failedInTier], ['ready', 1, 1, 0], 'waiting costs no attempt')
  assert.equal(project.events('tick.idle').length, 0, 'an eligible task that waits for budget is still due')
})

// ---------------------------------------------------------------------------------------------
// Baseline, goal, holds, late verification
// ---------------------------------------------------------------------------------------------

test('6.1 step 7: an unacceptable baseline holds dispatch with one infra escalation carrying the output; a later acceptable measurement clears it', async () => {
  const project = await startProject({
    agents: { w: `bump()\n${FIX}` },
    config: (repo) => ({ project: { regression: { cmd: `echo BASELINE-OUTPUT-MARKER; test -f "${join(repo.aux, 'environment-ok')}"`, format: 'exit' } } }),
  })
  forceTask(project, { id: 'fix' })

  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(await project.tick(), EXIT.OK)
  assert.deepEqual(holdKinds(project), ['baseline'])
  assert.equal(project.events('hold').filter((event) => event.kind === 'baseline').length, 1)
  const infra = project.openEscalations('infra')
  assert.equal(infra.length, 1)
  assert.ok(js(infra[0]).includes('BASELINE-OUTPUT-MARKER'), 'the escalation carries the regression output')
  assert.equal(state(project).baselines[project.head].state, 'fail')
  assert.deepEqual(project.events('attempt.start'), [])
  assert.equal(project.counter('w'), 0)
  const task = project.task('fix')
  assert.deepEqual([task.status, task.attempts.length, task.failedInTier], ['ready', 0, 0])
  assert.equal(state(project).failedAttemptsSinceProgress, 0)

  writeFileSync(join(project.aux, 'environment-ok'), '') // the environment is repaired; the tip has not changed
  assert.equal(await project.tick(), EXIT.OK)
  assert.ok(project.events('hold.cleared').some((event) => event.kind === 'baseline'))
  assert.deepEqual(holdKinds(project), [])
  assert.deepEqual(outcomes(project, 'fix'), ['accepted'])
  assert.equal(project.openEscalations('infra').length, 0, 'the escalation the hold opened is resolved')
})

test('6.1 step 8: the goal check records goalCheckedCommit; when goal.doneCmd passes, goalMet is set and the hold goal-met stops dispatch', async () => {
  const project = await startProject({
    files: { 'test/keep.txt': 'kept\n', 'src/b.txt': 'broken\n' },
    agents: { w: `bump()\nif (TASK_ID === 'a') write('src/done.txt', 'done\\n')\nelse ${FIX_OWN}` },
    config: (repo) => ({
      goal: { doneCmd: 'test -f src/done.txt', timeoutSec: 30 },
      tick: { maxAttempts: 1 },
      notify: { cmd: `echo "$RATCHET_EVENT" >> "${join(repo.aux, 'notify.log')}"` },
    }),
  })
  forceTask(project, { id: 'a', check: { cmd: 'test -f src/done.txt', timeoutSec: 30 }, priority: 1 })
  forceTask(project, { id: 'b', check: ownCheck('b'), priority: 2 })

  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.task('a').status, 'accepted')
  let now = state(project)
  assert.deepEqual([now.goalMet, now.goalCheckedCommit], [null, project.head], 'the goal check of this tick ran before the change was integrated')

  assert.equal(await project.tick(), EXIT.OK)
  const tip = project.rev('ratchet/integration')
  now = state(project)
  assert.equal(now.goalMet.commit, tip)
  assert.ok(!Number.isNaN(Date.parse(now.goalMet.at)))
  assert.equal(now.goalCheckedCommit, tip)
  assert.deepEqual(holdKinds(project), ['goal-met'])
  assert.ok(project.events('goal.met').some((event) => event.commit === tip))
  assert.equal(project.task('b').attempts.length, 0, 'the hold stops dispatch on the tick that met the goal')
  assert.deepEqual(lines(join(project.aux, 'notify.log')), ['hold'], 'meeting the goal notifies once')

  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.counter('w'), 1)
  assert.equal(project.events('goal.met').length, 1)
})

test('7.5 checked-out branch: checked out during the run, the candidate stays gated with its wip branch; once released, a later tick integrates it without a new worker run', async () => {
  const wt = join(tmp('ratchet-worktree-'), 'integration')
  const project = await startProject({
    agents: {
      w: (repo) => agent(repo, 'w', `
const { spawnSync } = await import('node:child_process')
if (bump() === 1) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  const res = spawnSync('git', ['-C', ${js(repo.dir)}, 'worktree', 'add', ${js(wt)}, 'ratchet/integration'], { env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, encoding: 'utf8' })
  note('checkout', String(res.status))
}
${FIX}`),
    },
  })
  forceTask(project, { id: 'fix' })
  assert.equal(await project.tick(), EXIT.OK)
  assert.deepEqual(project.notes('w', 'checkout'), ['0'], 'test setup: the checkout during the run did not happen')

  let task = project.task('fix')
  assert.deepEqual([task.status, task.accepted, task.attempts[0].outcome, task.lease], ['gated', null, 'verify-held', null])
  assert.deepEqual(holdKinds(project), ['integration-checked-out'])
  assert.ok(project.events('gate.result', 'fix').some((event) => event.result === 'pass'))
  assert.deepEqual(project.events('integrate.result'), [])
  assert.equal(project.rev('ratchet/integration'), project.head)
  assert.notEqual(project.rev('ratchet/wip/fix-a1'), null, 'the wip branch is kept while the task is gated')
  assert.equal(project.show('ratchet/wip/fix-a1', 'src/fix.txt'), 'fixed')

  // Still checked out: still gated, nothing advanced, no new attempt, and housekeeping keeps the branch.
  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.task('fix').status, 'gated')
  assert.notEqual(project.rev('ratchet/wip/fix-a1'), null)
  assert.equal(project.counter('w'), 1)

  project.git('worktree', 'remove', '--force', wt)
  assert.equal(await project.tick(), EXIT.OK)
  task = project.task('fix')
  assert.deepEqual([task.status, task.attempts.length, task.attempts[0].outcome], ['accepted', 1, 'accepted'])
  assert.equal(project.counter('w'), 1, 'the worker does not run again for a candidate that was already gated')
  assert.equal(project.rev('ratchet/integration'), task.accepted.commit)
  assert.equal(project.rev('ratchet/wip/fix-a1'), null)
  assert.ok(project.events('hold.cleared').some((event) => event.kind === 'integration-checked-out'))
  assert.deepEqual(holdKinds(project), [])
  assert.ok(project.events('attempt.end', 'fix').some((event) => event.resumed === true && event.outcome === 'accepted'))
})

test('7.4 late verification through ticks: a gated task is verified on a later tick, in the same attempt, without a new worker run', async () => {
  const project = await startProject({
    agents: {
      w: `bump()\n${FIX}`,
      v: "if (bump() > 1) out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })",
    },
    config: { roles: { verifier: 'v' }, verification: { mode: 'required' }, limits: { roleRetries: 5 } },
  })
  await project.addTask({ acceptance: ['the file reads fixed'] })

  assert.equal(await project.tick(), EXIT.OK)
  let task = project.task('fix')
  assert.deepEqual([task.status, task.attempts[0].outcome], ['gated', 'verify-held'])
  assert.notEqual(project.rev('ratchet/wip/fix-a1'), null)
  assert.equal(project.rev('ratchet/integration'), project.head)

  assert.equal(await project.tick(), EXIT.OK)
  task = project.task('fix')
  assert.deepEqual([task.status, task.attempts.length, task.attempts[0].outcome], ['accepted', 1, 'accepted'])
  assert.equal(project.counter('w'), 1)
  assert.deepEqual(project.prompts('v').map((given) => [given.task, given.attempt]), [['fix', 1], ['fix', 1]], 'the verifier gets the same attempt number again')
  assert.deepEqual(project.events('attempt.end', 'fix').map((event) => [event.outcome, event.resumed === true]), [['verify-held', false], ['accepted', true]])
  assert.equal(project.events('attempt.start', 'fix').length, 1)
  assert.equal(project.rev('ratchet/wip/fix-a1'), null)
  assert.ok(existsSync(project.state('evidence', 'fix', '1', 'verify.json')))
})

test('9.2 tick window: no new attempt starts when less than limits.attemptSeconds remain in the window', async () => {
  const project = await startProject({
    files: ownFiles('a', 'b'),
    agents: { w: `if (TASK_ID === 'a') await sleep(1500)\n${FIX_OWN}` },
    // After the first attempt (at least 1.5 s) less than 6 s of the 7 s window remain.
    config: { tick: { maxSeconds: 7, maxAttempts: 4 }, limits: { attemptSeconds: 6 } },
  })
  forceTask(project, { id: 'a', check: ownCheck('a'), priority: 10 })
  forceTask(project, { id: 'b', check: ownCheck('b'), priority: 20 })
  assert.equal(await project.tick(), EXIT.OK)
  assert.deepEqual(project.events('attempt.start').map((event) => event.taskId), ['a'])
  assert.equal(project.task('a').status, 'accepted')
  assert.deepEqual([project.task('b').status, project.task('b').attempts.length], ['ready', 0])
  assert.deepEqual(project.events('attempt.kill'), [], 'the attempt that was running finished under its own limits')

  // Only the window held it back: the next tick runs it.
  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.task('b').status, 'accepted')
})

// ---------------------------------------------------------------------------------------------
// Audit and plan
// ---------------------------------------------------------------------------------------------

test('6.1 step 13: the audit runs on the first tick that finds it due, and an automatic plan runs when nothing is planned', async () => {
  const project = await startProject({
    files: { 'test/keep.txt': 'kept\n' },
    agents: {
      w: 'bump()',
      a: "bump()\nout('audit', { verdict: 'continue', findings: [], questions: [] })",
      p: `bump()
write('test/feature.check.sh', 'test -f src/feature.txt\\n')
out('plan', { tasks: [{ title: 'add feature', goal: 'src/feature.txt exists', acceptance: ['src/feature.txt exists'], check: { cmd: 'sh test/feature.check.sh', timeoutSec: 30 }, contractFiles: ['test/feature.check.sh'] }] })`,
    },
    config: {
      roles: { auditor: 'a', planner: 'p' },
      audit: { everyTicks: 1, everyAccepted: 0 },
      plan: { auto: true, autoWhenEmpty: true /* section 7.7: these start from an empty ledger */, approval: 'contract-gate' },
      tick: { maxAttempts: 1 },
      attempts: { perTier: 50 },
    },
  })

  // Tick 1: an empty ledger makes a plan due; the planned task is not attempted on the same tick.
  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.counter('p'), 1)
  const planned = project.tasks().find((task) => task.title === 'add feature')
  assert.deepEqual([planned.status, planned.origin, planned.attempts.length], ['ready', 'planner', 0])
  assert.equal(project.events('plan.result').length, 1)
  assert.equal(project.counter('a'), 0, 'the audit counter reaches its threshold only at Close of this tick')
  assert.equal(state(project).activeTicksSinceAudit, 1)

  // Tick 2: the task is attempted (the worker changes nothing), the audit is due and runs, no new plan.
  assert.equal(await project.tick({ metrics: () => ({ marker: 'METRICS-MARKER-ZQ' }) }), EXIT.OK)
  assert.equal(project.counter('w'), 1)
  assert.equal(project.counter('a'), 1)
  assert.ok(project.prompts('a')[0].prompt.includes('METRICS-MARKER-ZQ'), 'the auditor is given the metrics the caller computes')
  const [audit] = project.events('audit.result')
  assert.equal(audit.result, 'continue')
  assert.ok(existsSync(project.state('audits', String(audit.n))))
  assert.equal(state(project).activeTicksSinceAudit, 1, 'a parseable audit result resets the counter, and Close counts this tick')
  assert.equal(project.counter('p'), 1, 'a ready task blocks automatic planning')
  const order = project.journal().filter((event) => ['attempt.end', 'audit.result', 'tick.end'].includes(event.type)).map((event) => event.type)
  assert.deepEqual(order.slice(-3), ['attempt.end', 'audit.result', 'tick.end'], 'the audit follows the dispatch loop')
})

test('6.1 step 13: an audit that returns replan on a tick that first finishes an interrupted admission still gets its plan (7.6, 7.7)', async () => {
  const project = await startProject({
    files: { 'test/keep.txt': 'kept\n' },
    agents: {
      w: 'bump()',
      a: "bump()\nout('audit', { verdict: 'replan', findings: [], questions: [] })",
      p: `bump()
write('test/feature.check.sh', 'test -f src/feature.txt\\n')
out('plan', { tasks: [{ title: 'add feature', goal: 'src/feature.txt exists', acceptance: ['src/feature.txt exists'], check: { cmd: 'sh test/feature.check.sh', timeoutSec: 30 }, contractFiles: ['test/feature.check.sh'] }] })`,
    },
    config: {
      roles: { auditor: 'a', planner: 'p' },
      audit: { everyTicks: 1, everyAccepted: 0 },
      plan: { auto: false, approval: 'contract-gate' },
      tick: { maxAttempts: 1 },
    },
  })
  const { ctx } = project
  // A planned task its plan stored but whose contract gate an interruption cut short: still proposed.
  const orphan = await ctx.git.buildCommit({ base: null, parents: [], files: { 'test/orphan.check.sh': 'test -f src/orphan.txt\n' }, message: 'orphan contract' })
  createTask(ctx, {
    id: 'ORPHAN', title: 'orphan', goal: 'src/orphan.txt exists', origin: 'planner', acceptance: ['src/orphan.txt exists'],
    check: { cmd: 'sh test/orphan.check.sh', timeoutSec: 30 }, contract: { commit: orphan.commit, files: ['test/orphan.check.sh'] },
  })
  changeState(ctx, null, (stored) => {
    stored.activeTicksSinceAudit = 1
  })

  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.counter('a'), 1, 'the audit ran')
  assert.equal(project.task('ORPHAN').status, 'ready', 'the interrupted admission was finished first')
  assert.equal(project.counter('p'), 1, 'and the replan the audit asked for ran on the same tick')
  const results = project.events('plan.result')
  assert.deepEqual(results.map((event) => [event.n, event.result, event.resumed === true]), [[null, 'admitted', true], [1, 'admitted', false]])
  assert.equal(project.tasks().find((task) => task.title === 'add feature')?.status, 'ready')
})

// ---------------------------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------------------------

test('6.1 step 5 housekeeping: merged marking, stale holds, stray work directories and wip branches, and evidence retention', async () => {
  const project = await startProject({
    files: ownFiles('a', 'b', 'x'),
    agents: { w: `bump()\n${FIX_OWN}` },
    config: { tick: { maxAttempts: 2 }, retention: { evidenceDays: 30 } },
  })
  const { ctx } = project
  forceTask(project, { id: 'a', check: ownCheck('a'), priority: 1 })
  forceTask(project, { id: 'b', check: ownCheck('b'), priority: 2 })
  // x is admitted through the contract gate, which leaves its fail-first evidence (attempt 0), and never runs.
  await project.addTask({ id: 'x', check: ownCheck('x'), priority: 3 })
  assert.equal(await project.tick(), EXIT.OK)
  assert.deepEqual([project.task('a').status, project.task('b').status, project.task('x').attempts.length], ['accepted', 'accepted', 0])

  // The human fast-forwards main to the commit of a: the next tick marks a as merged, b stays accepted.
  project.git('merge', '-q', '--ff-only', project.task('a').accepted.commit)
  // Leftovers of a supervisor that died: directories under the work root and a wip branch nobody names.
  mkdirSync(join(ctx.workRoot, 'scratch', 'gone.a1.worker.0123456789ab'), { recursive: true })
  mkdirSync(join(ctx.workRoot, 'io', 'stray-directory'), { recursive: true })
  await ctx.git.updateRef('refs/heads/ratchet/wip/gone-a1', project.head, null)
  transitionTask(ctx, 'x', 'superseded', { reason: 'human-reject', by: 'human' })

  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.task('a').status, 'merged')
  assert.ok(project.events('task.status', 'a').some((event) => event.from === 'accepted' && event.to === 'merged'))
  assert.equal(project.task('b').status, 'accepted')
  assert.deepEqual(workDirs(project), [], 'directories no live lease names are removed')
  assert.equal(project.rev('ratchet/wip/gone-a1'), null, 'a wip branch no live lease or gated task names is removed')
  assert.equal(project.events('tick.idle').length, 1, 'housekeeping alone does not make a tick active')

  // Ninety days later every piece of evidence is older than retention.evidenceDays.
  const receiptA = project.state(project.task('a').accepted.receipt)
  const receiptB = project.state(project.task('b').accepted.receipt)
  const briefA = project.state('evidence', 'a', '1', 'brief.md')
  const briefB = project.state('evidence', 'b', '1', 'brief.md')
  const checkX = project.state('evidence', 'x', '0', 'check.out')
  for (const file of [receiptA, receiptB, briefA, briefB, checkX]) assert.ok(existsSync(file), `${file} exists before the sweep`)
  const later = createContext({
    repo: project.dir,
    stateDir: join(project.dir, '.ratchet'),
    config: ctx.config,
    env: cleanEnv({ RATCHET_FAKE_NOW: new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString() }),
    log: () => {},
  })
  const report = await housekeeping(later)
  assert.deepEqual(report.removedEvidence.sort(), ['a/1', 'x/0'])
  assert.ok(existsSync(receiptA), 'the receipt named by a merged task is kept')
  assert.ok(!existsSync(briefA), 'the rest of a merged task\'s expired evidence is removed')
  assert.ok(existsSync(receiptB) && existsSync(briefB), 'no evidence of an accepted task is deleted')
  assert.ok(!existsSync(checkX), 'expired evidence of a withdrawn task is removed')

  assert.equal(await project.tick(), EXIT.OK)
  assert.ok(!existsSync(project.state('HALT')), 'the integrity manifest still verifies after the sweep')
})

test('6.1 step 5 with retention.keepFailedWorktrees: the sweep leaves the directories of a failed attempt until retention.evidenceDays have passed', async () => {
  const project = await startProject({
    agents: { w: "write('src/fix.txt', 'wrong\\n')" },
    config: { retention: { keepFailedWorktrees: true, evidenceDays: 30 }, attempts: { perTier: 1 } },
  })
  const { ctx } = project
  forceTask(project, { id: 'fix' })
  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.task('fix').status, 'failed')
  const kept = workDirs(project)
  assert.deepEqual(kept.map((name) => name.replace(/\.[0-9a-f]{12}$/, '')).sort(), ['io/fix.a1.worker', 'scratch/fix.a1.worker'])

  assert.equal(await project.tick(), EXIT.OK) // idle, after housekeeping
  assert.deepEqual(workDirs(project), kept, 'the next tick\'s sweep keeps them')

  const later = createContext({
    repo: project.dir,
    stateDir: join(project.dir, '.ratchet'),
    config: ctx.config,
    env: cleanEnv({ RATCHET_FAKE_NOW: new Date(Date.now() + 40 * 24 * 3600 * 1000).toISOString() }),
    log: () => {},
  })
  const report = await housekeeping(later)
  assert.equal(report.removedDirs.length, 2)
  assert.deepEqual(workDirs(project), [])
  assert.deepEqual(report.removedEvidence, [], 'the evidence of a failed task is never deleted')
})

test('9.3 holds: a hold set after an attempt stops dispatch on later ticks, and an idle tick clears a hold whose condition is gone', async () => {
  const project = await startProject({
    files: ownFiles('a', 'b'),
    agents: { w: `bump()\n${FIX_OWN}` },
    // Section 9.3: the review queue is a hold only with humanQueue.onFull "hold".
    config: (repo) => ({ humanQueue: { maxAwaitingReview: 0, onFull: 'hold' }, notify: { cmd: `echo "$RATCHET_EVENT" >> "${join(repo.aux, 'notify.log')}"` } }),
  })
  forceTask(project, { id: 'a', check: ownCheck('a'), priority: 1 })
  forceTask(project, { id: 'b', check: ownCheck('b'), priority: 2 })

  // a is accepted; one task awaiting review exceeds the limit of 0, so b does not start.
  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.task('a').status, 'accepted')
  assert.equal(project.task('b').attempts.length, 0)
  assert.deepEqual(holdKinds(project), ['review-queue'])
  assert.equal(project.counter('w'), 1)
  assert.deepEqual(lines(join(project.aux, 'notify.log')), ['hold'], 'notify.cmd runs once for a hold that stays set')

  // The human acknowledges a and withdraws b: nothing is due any more, and the idle tick drops the stale hold.
  transitionTask(project.ctx, 'a', 'merged', { reason: 'review-ack' })
  transitionTask(project.ctx, 'b', 'superseded', { reason: 'human-reject', by: 'human' })
  assert.equal(await project.tick(), EXIT.OK)
  assert.equal(project.events('tick.idle').length, 1)
  assert.deepEqual(holdKinds(project), [])
  assert.ok(project.events('hold.cleared').some((event) => event.kind === 'review-queue'))
  assert.equal(lines(join(project.aux, 'notify.log')).length, 1)
})

test('runTick: refuses a context that already holds the lock', async () => {
  const project = await startProject({ agents: { w: FIX } })
  const other = await project.holdLock()
  await assert.rejects(runTick(other, { handleSignals: false }), TypeError)
  other.lock.release()
})

describe('tick', { concurrency: 8 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
