/**
 * FL-17, step c (FLOW.md F17.6). A supervisor stopped by SIGTERM at any step of its cycle, with hand edits and
 * queued commands pending, is started again, and the run goes on with no command from a person. The live
 * night of 20 November is one of these tests: hand edits of config.json, of task priorities and of
 * state.json, a hand commit the integration branch was moved to, commands waiting at the lock, and the
 * power-off while the cycle was dispatching. With `limits.onOutsideEdit` off it halts as it did that night.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { EXIT } from '../../src/errors.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { releaseLock } from '../../src/lock.mjs'
import { listRequests } from '../../src/requests.mjs'
import { loadState } from '../../src/state.mjs'
import { ratchetAsync, waitFor } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FIX = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
// The night: task a's first try works until it is stopped (the cycle the power-off ended was dispatching);
// task e is not done by its first two tries, so it fails and the operator retries it. Every other try fixes
// its task.
const NIGHT = String.raw`if (TASK_ID === 'a' && ATTEMPT === 1) { note('started', String(process.pid)); for (let i = 0; i < 600; i++) { say('working'); await sleep(100) } }
if (TASK_ID === 'e' && ATTEMPT <= 2) say('no luck')
else write('src/' + TASK_ID + '.txt', 'fixed\n')`
const own = (id) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })
const addArgs = (id) => ['task', 'add', '--id', id, '--title', `make ${id}`, '--goal', `src/${id}.txt says fixed`, '--check', `grep -qx fixed src/${id}.txt`]

function project({ restore = true, worker = FIX } = {}) {
  return startProject({
    files: { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n' },
    agents: { w: worker },
    config: { limits: restore ? { onOutsideEdit: 'restore' } : {}, commands: { inbox: 'on' }, tick: { maxAttempts: 2 }, parallel: { inFlight: 1 } },
  })
}

const tip = (p) => p.rev(p.ctx.config.integrationBranch)
/** Edit a sealed JSON file by hand, as the operator's Python one-liner did. */
function editJson(p, rel, change) {
  const file = p.state(...rel.split('/'))
  const value = JSON.parse(readFileSync(file, 'utf8'))
  change(value)
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}
/** A test file committed on top of the integration tip by hand, the branch moved to it and state.json too. */
async function handCommit(p) {
  const parent = tip(p)
  const { tree } = await p.ctx.git.buildCommit({ base: parent, parents: [parent], files: { 'test/seeded.test.mjs': 'x\n' }, message: 're-seed' })
  const env = { ...process.env, GIT_AUTHOR_NAME: 'contributor', GIT_AUTHOR_EMAIL: 'contributor@example.invalid', GIT_COMMITTER_NAME: 'contributor', GIT_COMMITTER_EMAIL: 'contributor@example.invalid' }
  const hand = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', 're-seed display-1080p contract check'], { cwd: p.dir, env, encoding: 'utf8' }).trim()
  p.git('update-ref', integrationRef(p.ctx.config), hand)
  editJson(p, 'state.json', (state) => { state.integration = hand })
  return hand
}
/** Queue a command as one run while a cycle holds the lock would: through the inbox, with --no-wait. */
async function queued(p, args) {
  const cycle = await p.holdLock()
  try {
    const result = p.run([...args, '--no-wait'])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /queued as request/)
  } finally {
    releaseLock(cycle)
  }
}
const statusOf = (p, id) => (existsSync(p.state('tasks', `${id}.json`)) ? p.task(id).status : null)
async function until(p, ids, max) {
  for (let n = 0; n < max && !ids.every((id) => statusOf(p, id) === 'accepted'); n += 1) assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
  assert.deepEqual(ids.map((id) => [id, statusOf(p, id)]), ids.map((id) => [id, 'accepted']), p.logs.join('\n'))
}
const notes = (p) => (existsSync(p.state('NOTES.md')) ? readFileSync(p.state('NOTES.md'), 'utf8') : '')
/** The run went on by itself: no halt, no new question, every request applied once. */
function wentOn(p, { asked = [] } = {}) {
  assert.equal(p.events('halt').length, 0, 'nothing halted')
  assert.equal(existsSync(p.state('HALT')), false)
  assert.deepEqual(p.openEscalations().map((entry) => entry.id).filter((id) => !asked.includes(id)), [], 'nobody is asked anything new')
  assert.deepEqual(listRequests(p.ctx).map((request) => request.state).filter((state) => state !== 'applied'), [], 'every queued command was applied')
}

/**
 * The night of 20 November, up to the power-off: a cycle dispatching task a; meanwhile, by hand, config.json
 * (`parallel.inFlight`), the priority of tasks c and d, a commit on the integration branch with state.json
 * pointing at it; `ratchet trust` waiting at the lock and `ratchet task retry e` queued; then SIGTERM to
 * every process, as the shutdown sends it.
 */
async function theNight(p) {
  await p.addTask(own('e'))
  assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
  assert.equal(p.task('e').status, 'failed', p.logs.join('\n'))
  for (const id of ['a', 'b', 'c', 'd']) await p.addTask(own(id))
  const sealedTip = tip(p)

  const cycle = p.startChildTick()
  await waitFor(() => p.notes('w', 'started').length > 0, { timeoutMs: 30_000 })
  editJson(p, 'config.json', (config) => { config.parallel.inFlight = 3 })
  for (const id of ['c', 'd']) editJson(p, `tasks/${id}.json`, (task) => { task.priority = 1 })
  const trust = ratchetAsync(p, ['trust'])
  const retry = ratchetAsync(p, ['task', 'retry', 'e'])
  // The waiter says it queued the request in the same synchronous step that takes its signals; the record
  // alone appears a moment earlier, and a SIGTERM in between would find the default handler.
  let said = ''
  retry.child.stderr.on('data', (chunk) => { said += chunk })
  await waitFor(() => listRequests(p.ctx).length === 1 && said.includes('queued as request'), { timeoutMs: 30_000 })
  const hand = await handCommit(p)

  for (const { child } of [cycle, trust, retry]) child.kill('SIGTERM')
  const [stopped, , waiting] = await Promise.all([cycle.done, trust.done, retry.done])
  assert.match(waiting.stderr, /request R\S+ stays queued/)
  return { hand, sealedTip, stopped }
}

describe('a supervisor stopped and started again goes on by itself (FL-17, F17.6)', () => {
  test('the live night: hand edits, a hand commit, commands at the lock, SIGTERM during dispatch; started again, the run goes on with no command from a person', async () => {
    const p = await project({ worker: NIGHT })
    const { hand, sealedTip, stopped } = await theNight(p)
    // The stopped try's worker ended, so the cycle looked at its seals once more before it went: it put the
    // records back and ended (FLOW.md F17.1). Where nothing looks again, the boot does (the tests below).
    assert.equal(stopped.code, EXIT.OK, stopped.stderr)
    assert.deepEqual(p.events('tick.stopped').map((event) => [event.reason, event.step]), [['operator-edit', 'dispatch']])
    assert.deepEqual(p.events('operator.restored').map((event) => event.path).sort(), ['config.json', 'state.json', 'tasks/c.json', 'tasks/d.json'])

    // The boot: the timer starts a supervisor. The branch is put back from the sealed record.
    const asked = p.openEscalations().map((entry) => entry.id)
    const boot = await p.childTick()
    assert.equal(boot.code, EXIT.OK, boot.stderr)
    const [restored] = p.events('integration.restored')
    assert.deepEqual([restored.from, restored.to, p.rev(restored.kept)], [hand, sealedTip, hand], 'the hand commit is kept on its own ref')
    assert.equal(JSON.parse(readFileSync(p.state('config.json'), 'utf8')).parallel.inFlight, 1)
    assert.deepEqual(['c', 'd'].map((id) => p.task(id).priority), [100, 100])
    const text = notes(p)
    for (const command of ['ratchet config set --file', 'ratchet task priority c 1', 'ratchet task priority d 1', `ratchet integration adopt ${hand}`]) assert.ok(text.includes(command), command)

    // The rest of the work is done; task a's stopped try counts as infra (section 9.6), not against the task.
    await until(p, ['a', 'b', 'c', 'd', 'e'], 6)
    assert.deepEqual(p.task('a').attempts.map((entry) => entry.outcome), ['infra', 'accepted'])
    assert.equal(p.events('human.action').filter((event) => event.action === 'task.retry').length, 1, 'the queued retry was applied once')
    assert.equal(loadState(p.ctx).integration, tip(p))
    wentOn(p, { asked })
  })

  test('off (the default): the same night halts, and the queued retry waits for the halt to end', async () => {
    const p = await project({ restore: false, worker: NIGHT })
    const { stopped } = await theNight(p)
    assert.equal(stopped.code, EXIT.STOPPED, stopped.stderr)
    await p.childTick()
    const [halt] = p.events('halt')
    assert.match(halt.reason, /^integrity: /)
    assert.deepEqual(listRequests(p.ctx).map((request) => request.state), ['queued'])
    assert.match(p.run(['status']).stdout.split('\n')[0], /^HALTED: integrity: /)
  })
})

// Every step of a cycle, in order (tick.mjs, `locked`). Under `parallel.pipeline` off the batch step follows
// dispatch.
const STEPS = ['lock', 'sentinels', 'integrity', 'recover', 'housekeeping', 'pre-check', 'baseline', 'goal-check', 'holds', 'canary', 'verify', 'dispatch', 'batch', 'audit', 'testfix', 'split', 'plan', 'steward', 'close']

describe('SIGTERM at each step of a cycle (FL-17, F17.6)', () => {
  for (const step of STEPS) {
    test(`stopped at step ${step} with hand edits and queued commands pending: started again, the run goes on`, async () => {
      const p = await project()
      await p.addTask(own('a'))
      await p.addTask(own('b'))
      // Pending when the cycle starts: a hand edit of a task and a command queued at the lock.
      editJson(p, 'tasks/b.json', (task) => { task.priority = 1 })
      await queued(p, addArgs('c'))

      const stopped = await p.childTick({ RATCHET_TEST: '1', RATCHET_FAULT: `step:${step}:sigterm` })
      assert.equal(stopped.code, EXIT.INTERRUPTED, stopped.stderr)
      assert.deepEqual(p.events('tick.stopped').map((event) => [event.reason, event.step]), [['signal:SIGTERM', step]])

      // Pending when it starts again: state.json and the branch edited by hand, and another queued command.
      const hand = await handCommit(p)
      await queued(p, addArgs('d'))

      await until(p, ['a', 'b', 'c', 'd'], 6)
      assert.equal(p.task('b').priority, 100, 'the hand edit was put back')
      assert.ok(p.events('integration.restored').some((event) => event.from === hand))
      assert.equal(p.tasks().filter((task) => ['c', 'd'].includes(task.id)).length, 2, 'each queued task once')
      wentOn(p)
    })
  }
})

describe('killed at a step, as a power loss with no SIGTERM (FL-17, F17.6)', () => {
  for (const step of ['integrity', 'dispatch', 'close']) {
    test(`killed at step ${step}: the lock it left is taken over, and the run goes on`, async () => {
      const p = await project()
      await p.addTask(own('a'))
      await queued(p, addArgs('c'))
      const killed = await p.childTick({ RATCHET_TEST: '1', RATCHET_FAULT: `step:${step}` })
      assert.equal(killed.signal, 'SIGKILL', killed.stderr)
      assert.ok(p.hasLock(), 'the dead supervisor\'s lock is left behind')
      const hand = await handCommit(p)

      assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
      await until(p, ['a', 'c'], 4)
      assert.ok(p.events('integration.restored').some((event) => event.from === hand))
      wentOn(p)
    })
  }
})

describe('a crash loop holds the task that was running, not the run (FL-17, F17.5)', () => {
  /** A project with tasks x (first) and y, and `limits.onCrashLoop` as given. */
  async function crashing(onCrashLoop) {
    const p = await startProject({ files: { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n' }, agents: { w: FIX }, config: { limits: { onCrashLoop }, tick: { maxAttempts: 4 } } })
    await p.addTask({ ...own('x'), priority: 1 })
    await p.addTask(own('y'))
    return p
  }
  /** One supervisor killed right after it leased a try (a power loss, or the kernel's OOM killer). */
  async function killedDuringTry(p, first) {
    if (first !== undefined) assert.equal(p.run(['task', 'priority', first, '0']).code, 0)
    const killed = await p.childTick({ RATCHET_TEST: '1', RATCHET_FAULT: 'after-lease' })
    assert.equal(killed.signal, 'SIGKILL', killed.stderr)
  }

  test('killed three times while x ran: x is held with one question, y is done in the same cycle, nothing halts', async () => {
    const p = await crashing('hold-task')
    for (let n = 0; n < 3; n += 1) await killedDuringTry(p)
    assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
    assert.deepEqual(p.events('recover.crash').map((event) => event.taskId), ['x', 'x', 'x'])
    assert.deepEqual([p.task('x').status, p.task('x').statusReason], ['blocked', 'crash-loop'])
    assert.equal(p.task('y').status, 'accepted', p.logs.join('\n'))
    assert.equal(existsSync(p.state('HALT')), false)
    const [question] = p.openEscalations('crash-loop')
    assert.deepEqual([question.taskId, question.context.held], ['x', ['x']])
    assert.match(question.recommendation, /ratchet task retry x/)
    assert.equal(loadState(p.ctx).consecutiveCrashes, 0)

    // The person found the cause: x runs again.
    assert.equal(p.run(['task', 'retry', 'x']).code, 0)
    assert.equal(await p.tick(), EXIT.OK)
    assert.equal(p.task('x').status, 'accepted')
  })

  test('killed three times while a different task ran each time: no one task is the cause, so the run halts as before', async () => {
    const p = await crashing('hold-task')
    await killedDuringTry(p)
    await killedDuringTry(p, 'y')
    await killedDuringTry(p, 'x')
    await p.tick()
    assert.deepEqual(p.events('recover.crash').map((event) => event.taskId), ['x', 'y', 'x'])
    assert.equal(p.events('halt').at(-1)?.reason, 'crash-loop')
    assert.deepEqual(['x', 'y'].map((id) => p.task(id).status), ['ready', 'ready'])
  })

  test('off (the default): three crashes while x ran halt the run, as before', async () => {
    const p = await crashing('halt')
    for (let n = 0; n < 3; n += 1) await killedDuringTry(p)
    await p.tick()
    assert.equal(p.events('halt').at(-1)?.reason, 'crash-loop')
    assert.equal(p.task('x').status, 'ready')
  })
})
