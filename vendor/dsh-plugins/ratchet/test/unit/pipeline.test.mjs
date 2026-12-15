// Section 6.4 (the pipeline), 9.10 (what is running now) and the localBusy metric of section 10.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { beginActivity, clearActivity, endActivity, whereForRunner } from '../../src/activity.mjs'
import { localBusyTime } from '../../src/metrics.mjs'
import { createSemaphore, serialized, sharedCall } from '../../src/pipeline.mjs'
import { loadState } from '../../src/state.mjs'
import { agent } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const EXIT_OK = 0
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('6.4 createSemaphore: at most capacity holders; waiters go in order; an aborted wait holds nothing', async () => {
  const slot = createSemaphore(1)
  assert.equal(await slot.acquire(), true)
  const order = []
  const second = slot.acquire().then((ok) => order.push(['second', ok]))
  const stop = new AbortController()
  const third = slot.acquire(stop.signal).then((ok) => order.push(['third', ok]))
  const fourth = slot.acquire().then((ok) => order.push(['fourth', ok]))
  assert.equal(slot.waiting, 3)
  stop.abort()
  await third
  slot.release()
  await second
  slot.release()
  await fourth
  assert.deepEqual(order, [['third', false], ['second', true], ['fourth', true]])
  assert.equal(slot.busy, 1)
  slot.release()
  assert.equal(slot.busy, 0)
})

test('6.4 serialized runs calls with the same key one at a time, in order; sharedCall shares one running call', async () => {
  const ctx = {}
  const log = []
  const job = (name, ms) => async () => {
    log.push(`${name}+`)
    await sleep(ms)
    log.push(`${name}-`)
    return name
  }
  const results = await Promise.all([serialized(ctx, 'k', job('a', 30)), serialized(ctx, 'k', job('b', 5)), serialized(ctx, 'other', job('c', 5))])
  assert.deepEqual(results, ['a', 'b', 'c'])
  assert.ok(log.indexOf('a-') < log.indexOf('b+'), `a finished before b started: ${log}`)
  let calls = 0
  const measure = () => sharedCall(ctx, 'base:1', async () => {
    calls += 1
    await sleep(20)
    return calls
  })
  assert.deepEqual(await Promise.all([measure(), measure()]), [1, 1])
  assert.equal(await measure(), 2, 'not kept after it ended')
})

test('9.10 activity file: activities are listed while they run, and cleared by the process that wrote them', async () => {
  const project = await startProject({ agents: { w: '' } })
  const { ctx } = project
  const id = beginActivity(ctx, { kind: 'regression', taskId: 'x', attempt: 1, where: 'build server', detail: 'the full test suite' })
  const doc = JSON.parse(readFileSync(ctx.paths.activity(), 'utf8'))
  assert.equal(doc.pid, process.pid)
  assert.deepEqual(doc.activities.map((a) => [a.kind, a.taskId, a.where]), [['regression', 'x', 'build server']])
  endActivity(ctx, id)
  assert.deepEqual(JSON.parse(readFileSync(ctx.paths.activity(), 'utf8')).activities, [])
  clearActivity(ctx)
  assert.equal(whereForRunner(ctx, null), "the supervisor's machine")
  assert.equal(whereForRunner(ctx, 'w'), "the supervisor's machine")
  const config = { runners: { remote: { frontier: true, where: '  build server  ' }, hosted: { frontier: true } } }
  assert.equal(whereForRunner({ config }, 'remote'), 'build server')
  assert.equal(whereForRunner({ config }, 'hosted'), 'frontier')
  const command = beginActivity(ctx, { kind: 'setup' })
  assert.equal(JSON.parse(readFileSync(ctx.paths.activity(), 'utf8')).activities[0].where, "the supervisor's machine")
  endActivity(ctx, command)
  assert.throws(() => beginActivity(ctx, { kind: 'dancing' }), TypeError)
})

test('10 localBusyTime: run time minus tool waits of non-frontier workers, clipped to the window', () => {
  const at = (minutes) => new Date(Date.UTC(2026, 10, 16, 0, minutes)).toISOString()
  const events = [
    { ts: at(0), type: 'tick.start' },
    { ts: at(30), type: 'attempt.end', runner: 'local', ms: 20 * 60000, toolWaitMs: 5 * 60000 },
    { ts: at(50), type: 'attempt.end', runner: 'judge', ms: 10 * 60000 },
    { ts: at(60), type: 'attempt.end', runner: 'local', ms: 20 * 60000 },
    { ts: at(61), type: 'attempt.end', runner: 'local', ms: 0, resumed: true },
  ]
  const isFrontier = (runner) => runner === 'judge'
  const all = localBusyTime(events, { now: Date.parse(at(100)), isFrontier })
  assert.equal(all.ms, (15 + 20) * 60000)
  assert.equal(all.share, 0.35)
  const window = localBusyTime(events, { since: Date.parse(at(20)), now: Date.parse(at(100)), isFrontier })
  assert.equal(window.ms, Math.round(15 * 60000 * 0.5 + 20 * 60000), 'a run straddling the start counts in proportion')
})

/** A worker that notes when it runs, takes a while, waits on one tool call, and fixes its own task. */
const SLOW_WORKER = `note('runs', JSON.stringify({ task: TASK_ID, from: Date.now() }))
emit({ type: 'tool_call', callId: 'wait1', tool: 'bash', input: { command: 'sleep' } })
await sleep(400)
emit({ type: 'tool_result', callId: 'wait1', status: 'completed', result: 'ok' })
await sleep(500)
write('src/' + TASK_ID + '.txt', 'fixed\\n')
let seen = []
try { seen = JSON.parse(fs.readFileSync(ACTIVITY, 'utf8')).activities.map((a) => a.kind + ':' + a.taskId) } catch {}
note('runs', JSON.stringify({ task: TASK_ID, to: Date.now(), seen }))`

/** A verifier that takes a while and passes. */
const SLOW_VERIFIER = `note('reviews', JSON.stringify({ task: TASK_ID, from: Date.now() }))
await sleep(2000)
out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })
note('reviews', JSON.stringify({ task: TASK_ID, to: Date.now() }))`

const FILES = { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'src/c.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const own = (id, extra = {}) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 }, ...extra })

function intervals(project, runner, key) {
  const byTask = new Map()
  for (const line of project.notes(runner, key)) {
    const entry = JSON.parse(line)
    byTask.set(entry.task, { ...byTask.get(entry.task), ...entry })
  }
  return byTask
}

test('6.4 pipeline: the next worker runs while the previous task is reviewed; one worker at a time; everything is integrated', async () => {
  const project = await startProject({
    files: FILES,
    agents: {
      w: (repo) => agent(repo, 'w', `const ACTIVITY = ${JSON.stringify(`${repo.dir}/.ratchet/activity.json`)}\n${SLOW_WORKER}`),
      v: (repo) => agent(repo, 'v', SLOW_VERIFIER, { frontier: true }),
    },
    config: { roles: { worker: ['w'], verifier: 'v' }, verification: { mode: 'required', canary: { required: false } }, parallel: { pipeline: true }, tick: { maxAttempts: 4 } },
  })
  await project.addTask(own('a', { priority: 1 }))
  await project.addTask(own('b', { priority: 2 }))
  await project.addTask(own('c', { priority: 3 }))
  assert.equal(await project.tick(), EXIT_OK, project.logs.join('\n'))
  for (const id of ['a', 'b', 'c']) assert.equal(project.task(id).status, 'accepted', `${id}: ${JSON.stringify(project.task(id).attempts.map((x) => x.outcome))}`)

  const runs = intervals(project, 'w', 'runs')
  const reviews = intervals(project, 'v', 'reviews')
  const ordered = [...runs.values()].sort((x, y) => x.from - y.from)
  for (let i = 1; i < ordered.length; i += 1) assert.ok(ordered[i].from >= ordered[i - 1].to, 'one worker at a time')
  assert.ok(runs.get('b').from < reviews.get('a').to, 'b was written while a was still being reviewed')
  assert.ok([...runs.values()].some((run) => run.seen.some((entry) => entry.startsWith('verify:'))), 'a worker saw a review in progress in activity.json')

  const ends = project.events('attempt.end')
  assert.ok(ends.every((event) => event.toolWaitMs >= 300), `the tool wait is measured: ${JSON.stringify(ends.map((e) => e.toolWaitMs))}`)
  assert.ok(project.events('integrate.result').some((event) => event.replayed === true), 'work built on an older tip was replayed')
  assert.deepEqual(JSON.parse(readFileSync(project.ctx.paths.activity(), 'utf8')).activities, [], 'nothing is listed after the tick')
  assert.equal(loadState(project.ctx).holds.length, 0)
})

test('pipeline reserves configured shared paths through integration and admits independent work', async () => {
  const project = await startProject({
    files: FILES,
    agents: {
      w: "write('src/' + TASK_ID + '.txt', 'fixed\\n')",
      v: (repo) => agent(repo, 'v', SLOW_VERIFIER, { frontier: true }),
    },
    config: { roles: { worker: ['w'], verifier: 'v' }, verification: { mode: 'required', canary: { required: false } },
      parallel: { pipeline: true, inFlight: 2, serializePaths: ['docs/runtime.md'] } },
  })
  await project.addTask(own('a', { priority: 1, scope: ['src/a.txt','docs/**'] }))
  await project.addTask(own('b', { priority: 2, scope: ['src/b.txt','docs/runtime.md'] }))
  await project.addTask(own('c', { priority: 3, scope: ['src/c.txt'] }))
  assert.equal(await project.tick(), EXIT_OK)
  const start = Object.fromEntries(project.events('attempt.start').map((e) => [e.taskId, e.seq]))
  const doneA = project.events('integrate.result').find((e) => e.taskId === 'a')
  assert.ok(start.c < doneA.seq && start.b > doneA.seq)
  assert.ok(['a','b','c'].every((id) => project.task(id).status === 'accepted'))
})

test('6.4 pipeline: a task that depends on one in progress waits for it, then runs in the same tick', async () => {
  const project = await startProject({
    files: FILES,
    agents: { w: "write('src/' + TASK_ID + '.txt', 'fixed\\n')" },
    config: { parallel: { pipeline: true }, tick: { maxAttempts: 4 } },
  })
  await project.addTask(own('a', { priority: 1 }))
  await project.addTask(own('b', { priority: 2, deps: ['a'] }))
  assert.equal(await project.tick(), EXIT_OK, project.logs.join('\n'))
  assert.equal(project.task('a').status, 'accepted')
  assert.equal(project.task('b').status, 'accepted')
  const starts = project.events('attempt.start').map((event) => event.taskId)
  const ends = project.events('integrate.result').map((event) => event.taskId)
  assert.deepEqual(starts, ['a', 'b'])
  assert.deepEqual(ends, ['a', 'b'])
  const integratedA = project.events('integrate.result')[0].seq
  assert.ok(project.events('attempt.start').find((event) => event.taskId === 'b').seq > integratedA, 'b started after a was integrated')
  assert.ok(existsSync(project.ctx.paths.activity()))
})

test('6.4 without parallel.pipeline the order of events is the sequential one', async () => {
  const project = await startProject({ files: FILES, agents: { w: "write('src/' + TASK_ID + '.txt', 'fixed\\n')" }, config: { tick: { maxAttempts: 4 } } })
  await project.addTask(own('a', { priority: 1 }))
  await project.addTask(own('b', { priority: 2 }))
  assert.equal(await project.tick(), EXIT_OK)
  const kinds = project.journal().filter((event) => ['attempt.start', 'integrate.result'].includes(event.type)).map((event) => `${event.type}:${event.taskId}`)
  assert.deepEqual(kinds, ['attempt.start:a', 'integrate.result:a', 'attempt.start:b', 'integrate.result:b'])
})
