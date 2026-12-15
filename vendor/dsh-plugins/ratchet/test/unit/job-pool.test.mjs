// RR-12 and RR-13 (DESIGN.md section 6.4, "The job pool"): the pool of job slots that `execution.key` names.
//
// RR-13, from a previous run of 1 Dec (T0334 attempt 1): under the pipeline the batched suite held one of
// `execution.slots` 2 and the worker the other; the next flow's `project.setup` waited its own 300 s for a slot and the
// attempt ended `infra` ("resource capacity wait expired"), counting toward the `infra` hold.
//
// RR-12, same day (tick 24249): `config set execution.slots 3` on a running project. The pool kept its first settings in
// policy.json and refused every later job with others: every attempt, the coach and the manager's review failed within
// seconds ("resource pool settings differ") and the `infra` hold opened.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { runProjectCommand } from '../../src/exec.mjs'
import { OVERDUE_GRACE_MS, acquireResourceLease } from '../../src/resources.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup as cleanupProjects, makeProject } from '../helpers/unit-project.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => {
  cleanup()
  cleanupProjects()
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const poolDir = (cfg) => join(cfg.leaseRoot, createHash('sha256').update(cfg.key).digest('hex'))
const policy = (cfg) => JSON.parse(readFileSync(join(poolDir(cfg), 'policy.json'), 'utf8'))
/** Make the holder of slot 0 one that took it `ago` seconds ago and said it may hold it for `holdSeconds`. */
function backdate(cfg, { ago, holdSeconds }) {
  const file = join(poolDir(cfg), '0', 'owner.json')
  const owner = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...owner, since: Date.now() - ago * 1000, holdSeconds }))
}
const command = (p, cfg, timeoutSec) => runProjectCommand({ config: { ...p.ctx.config, execution: cfg }, env: process.env }, { cmd: 'true', cwd: p.repo, timeoutSec })

test('RR-13 a job waits for a busy slot beyond its own time limit, and runs when the slot is given up', async () => {
  const p = await makeProject()
  const cfg = { ...p.ctx.config.execution, key: 'busy', leaseRoot: p.root, slots: 1 }
  const release = await acquireResourceLease(cfg, { timeoutSec: 30 })
  const started = Date.now()
  setTimeout(release, 700)
  const result = await command(p, cfg, 0.2)
  assert.equal(result.state, 'pass', `before RR-13: undetermined (resource) after 0.2 s; ${result.detail}`)
  assert.ok(Date.now() - started >= 650, 'it ran only once the slot was free')
})

test('RR-13 a pool that is stuck is still a fault: a holder past its own time limit ends the wait', async () => {
  const p = await makeProject()
  const cfg = { ...p.ctx.config.execution, key: 'stuck', leaseRoot: p.root, slots: 1 }
  const release = await acquireResourceLease(cfg, { timeoutSec: 30 })
  try {
    backdate(cfg, { ago: 3600, holdSeconds: 30 })
    const result = await command(p, cfg, 0.2)
    assert.deepEqual([result.state, result.reason], ['undetermined', 'resource'])
    assert.match(result.detail, /^resource capacity wait expired: no slot of 1 became free in 0 s, and a job holds one past its own time limit$/)
    // Within its grace a holder is not yet stuck; a record that says nothing about its time (an older release's) is.
    backdate(cfg, { ago: 30 + OVERDUE_GRACE_MS / 1000 - 5, holdSeconds: 30 })
    const waiting = command(p, cfg, 0.2)
    assert.equal(await Promise.race([waiting, sleep(600).then(() => 'still waiting')]), 'still waiting')
    const file = join(poolDir(cfg), '0', 'owner.json')
    const { since, holdSeconds, ...old } = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify(old))
    assert.equal((await waiting).reason, 'resource')
  } finally { release() }
})

test('RR-12 a pool takes other settings when no slot is held, and never while one is', async () => {
  const p = await makeProject()
  const two = { key: 'pool', leaseRoot: p.root, slots: 2, memoryMiB: 0, memoryBudgetMiB: 0, backend: 'process', leaseSeconds: 30 }
  const three = { ...two, slots: 3 }
  ;(await acquireResourceLease(two))()
  assert.equal(policy(two).slots, 2)

  // Nothing is held: a job with other settings is admitted, and the pool is theirs. Before RR-12: "settings differ".
  const first = await acquireResourceLease(three, { timeoutSec: 30 })
  assert.equal(policy(two).slots, 3)
  const second = await acquireResourceLease(three, { timeoutSec: 30 })
  const third = await acquireResourceLease(three, { timeoutSec: 30 })

  // Jobs hold slots under those settings: a job with the old ones waits for them all, then the pool is its again.
  let admitted = null
  const back = acquireResourceLease(two, { timeoutSec: 0.1 }).then((release) => { admitted = release })
  await sleep(300)
  assert.equal(admitted, null, 'it waits past its own time limit while the holders are within theirs')
  first()
  second()
  await sleep(200)
  assert.deepEqual([admitted, policy(two).slots], [null, 3], 'one job under the other settings is still running')
  third()
  await back
  assert.equal(policy(two).slots, 2)
  assert.deepEqual(['0', '1', '2'].map((slot) => existsSync(join(poolDir(two), slot))), [true, false, false])
  admitted()
})

test('RR-12 other settings behind a holder that is stuck are said as such', async () => {
  const p = await makeProject()
  const two = { key: 'pool', leaseRoot: p.root, slots: 2, memoryMiB: 0, memoryBudgetMiB: 0, backend: 'process', leaseSeconds: 30 }
  const release = await acquireResourceLease(two, { timeoutSec: 30 })
  try {
    backdate(two, { ago: 3600, holdSeconds: 30 })
    await assert.rejects(acquireResourceLease({ ...two, slots: 3 }, { timeoutSec: 0.1 }), /^Error: resource pool settings differ: after 0 s jobs still hold slots under \{"slots":2,.*one of them past its own time limit, and this job has \{"slots":3,.*the pool takes new settings once no slot is held/)
    assert.equal(policy(two).slots, 2, 'nothing was changed')
  } finally { release() }
})

test('RR-12 review: jobs under the old settings that keep overlapping do not starve a change; they take no new slot meanwhile', async () => {
  const p = await makeProject()
  const two = { key: 'pool', leaseRoot: p.root, slots: 2, memoryMiB: 0, memoryBudgetMiB: 0, backend: 'process', leaseSeconds: 30 }
  // Two independent jobs under the old settings, each taken again as soon as it ends, staggered so that one of them
  // always holds a slot (no job holds one slot while it asks for another: that is never done).
  let stop = false
  const job = async (delay) => {
    await sleep(delay)
    while (!stop) {
      const release = await acquireResourceLease(two, { timeoutSec: 30 })
      await sleep(100)
      release()
    }
  }
  const relay = Promise.all([job(0), job(50)])
  await sleep(150)
  const started = Date.now()
  // Before the fix this waited for as long as the relay ran (forever, across two projects), and said nothing.
  const changed = await Promise.race([acquireResourceLease({ ...two, slots: 3 }, { timeoutSec: 0.2 }), sleep(5000).then(() => null)])
  stop = true
  assert.notEqual(changed, null, 'the change got the pool while the relay was still running')
  assert.ok(Date.now() - started < 4000)
  assert.equal(policy(two).slots, 3)
  changed()
  await relay
})

test('RR-12 a job that stops waiting to change the settings withdraws its notice; the jobs under the pool\'s settings go on', async () => {
  const p = await makeProject()
  const two = { key: 'pool', leaseRoot: p.root, slots: 2, memoryMiB: 0, memoryBudgetMiB: 0, backend: 'process', leaseSeconds: 30 }
  const held = await acquireResourceLease(two, { timeoutSec: 30 })
  const stop = new AbortController()
  const change = acquireResourceLease({ ...two, slots: 3 }, { timeoutSec: 30, signal: stop.signal })
  await sleep(200)
  assert.ok(existsSync(join(poolDir(two), 'change.json')), 'the waiting change is said')
  const yielding = await Promise.race([acquireResourceLease(two, { timeoutSec: 30 }), sleep(400).then(() => null)])
  assert.equal(yielding, null, 'a job under the old settings takes no free slot while the change waits')
  stop.abort()
  await assert.rejects(change, /cancelled/)
  assert.equal(existsSync(join(poolDir(two), 'change.json')), false)
  const next = await acquireResourceLease(two, { timeoutSec: 1 })
  next()
  held()
})

test('RR-12 review: slots held while no settings are recorded are waited for; the pool is not taken over under them', async () => {
  const p = await makeProject()
  const two = { key: 'pool', leaseRoot: p.root, slots: 2, memoryMiB: 0, memoryBudgetMiB: 0, backend: 'process', leaseSeconds: 30 }
  const held = await acquireResourceLease(two, { timeoutSec: 30 })
  rmSync(join(poolDir(two), 'policy.json'))
  let admitted = null
  const other = acquireResourceLease({ ...two, slots: 3 }, { timeoutSec: 0.1 }).then((release) => { admitted = release })
  await sleep(300)
  assert.equal(admitted, null)
  held()
  await other
  assert.equal(policy(two).slots, 3)
  admitted()
})

test('RR-12 second review: behind a holder that is stuck no change is said; the pool\'s own jobs keep its free slots', async () => {
  const p = await makeProject()
  const two = { key: 'pool', leaseRoot: p.root, slots: 2, memoryMiB: 0, memoryBudgetMiB: 0, backend: 'process', leaseSeconds: 30 }
  const held = await acquireResourceLease(two, { timeoutSec: 30 })
  // As an older release writes it: no time the holder said it needs. It ends nobody knows when.
  const file = join(poolDir(two), '0', 'owner.json')
  const { since, holdSeconds, ...old } = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify(old))
  const change = acquireResourceLease({ ...two, slots: 3 }, { timeoutSec: 1.5 })
  await sleep(200)
  assert.equal(existsSync(join(poolDir(two), 'change.json')), false, 'no notice behind a stuck holder')
  // Before this fix: the job yielded to the notice and failed "no slot of 2 became free" after its 0.5 s.
  const same = await acquireResourceLease(two, { timeoutSec: 0.5 })
  same()
  await assert.rejects(change, /resource pool settings differ: after \d+ s jobs still hold slots under \{"slots":2,.*one of them past its own time limit/)
  assert.equal(policy(two).slots, 2)
  held()
})

const FILES = { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const own = (id) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })
const pooled = (execution, extra = {}) => startProject({
  files: FILES,
  agents: { w: WORKER },
  config: (repo) => ({ execution: { key: `pool-${repo.dir}`, leaseRoot: join(repo.aux, 'leases'), ...execution }, ...extra }),
})

test('RR-13 the incident: an attempt whose setup finds every job slot taken waits; it is no infra attempt and counts toward no hold', async () => {
  const project = await pooled({ slots: 1 }, { project: { protected: ['test/**'], setup: { cmd: 'true', timeoutSec: 1 } } })
  await project.addTask(own('a'))
  // Another job (on a running project, the batched suite beside the pipeline) holds the only slot for longer than setup's limit.
  const release = await acquireResourceLease(project.ctx.config.execution, { timeoutSec: 60 })
  setTimeout(release, 2500)
  assert.equal(await project.tick(), 0, project.logs.join('\n'))
  const task = project.task('a')
  assert.deepEqual(task.attempts.map((attempt) => [attempt.outcome, attempt.cause]), [['accepted', null]], 'before RR-13: infra (setup), "resource capacity wait expired"')
  assert.equal(loadState(project.ctx).consecutiveInfra, 0)
  assert.deepEqual(project.openEscalations(), [])
})

/** Run the CLI in this process. */
async function cli(p, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', p.dir], { env: cleanEnv(), cwd: p.dir, stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } } })
  return { code, stdout, stderr }
}

test('RR-12 the incident: config set execution.slots on a run whose pool has other settings; the next tick works', async () => {
  const project = await pooled({ slots: 2 })
  const execution = project.ctx.config.execution
  await project.addTask(own('a'))
  assert.equal((await cli(project, ['tick'])).code, 0)
  assert.equal(project.task('a').status, 'accepted')
  assert.equal(policy(execution).slots, 2)

  const set = await cli(project, ['config', 'set', 'execution.slots', '3'])
  assert.equal(set.code, 0, set.stderr)
  assert.match(set.stdout, /The job pool "pool-[^"]+" takes this setting once no job holds a slot under the old one/)
  await project.addTask(own('b'))
  const tick = await cli(project, ['tick'])
  assert.equal(tick.code, 0, tick.stderr)
  const task = project.task('b')
  assert.deepEqual(task.attempts.map((attempt) => [attempt.outcome, attempt.cause]), [['accepted', null]], 'before RR-12: infra, "resource pool settings differ", and the infra hold')
  assert.equal(policy(execution).slots, 3)
  assert.deepEqual(project.openEscalations(), [])
  assert.deepEqual(loadState(project.ctx).holds, [])
})
