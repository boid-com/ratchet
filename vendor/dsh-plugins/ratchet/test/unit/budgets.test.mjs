/**
 * FLOW.md F8.5: budgets. A budget is a job of kind `budget` (FL-9) under the exclusive `measure` lease, never in
 * the done gate; it measures only when no try runs, and while it measures no try starts; its measurements
 * are recorded per run; a measurement over its bound in `budgets.overRuns` consecutive results makes one
 * task, not one per result. No lease is ever taken under the home directory. Off by default.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { fileURLToPath } from 'node:url'
import { actOnBudgets, measurementsIn, measuring } from '../../src/budgets.mjs'
import { CAPABILITIES } from '../../src/cli.mjs'
import { declaredJobs, runJob } from '../../src/jobs.mjs'
import { integrationRef, loadTasks } from '../../src/ledger.mjs'
import { jobLease, LEASE_MEASURE } from '../../src/resources.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { FIX, cleanup, startProject, waitForScheduledJob } from '../helpers/unit-tick.mjs'

const BIN = (name) => fileURLToPath(new URL(`../../bin/${name}`, import.meta.url))
const made = []
after(() => {
  cleanup()
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})
const tmp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}

const collected = []
const test = (name, fn) => collected.push([name, fn])

/** A measuring command that writes `frame` (and nothing else) into RATCHET_JOB_OUT; the value from a file. */
const measure = (valueFile) =>
  `node -e "const fs=require('fs'); const v=Number(fs.readFileSync('${valueFile}','utf8')); fs.writeFileSync(require('path').join(process.env.RATCHET_JOB_OUT,'result.json'), JSON.stringify({ measurements: [{ name: 'frame', value: v, unit: 'ms' }, { name: 'x', value: 'not a number' }] }))"`

// Unconfined: a unit test's project lives under the system's temporary directory, which a confined job does not
// see (it gets a private /tmp). Confinement is FL-9's, and tested there.
const budget = (valueFile, extra = {}) => ({ id: 'map', cmd: measure(valueFile), timeoutSec: 60, on: [{ every: '60m' }], confine: false, measurements: [{ name: 'frame', bound: 18, unit: 'ms', worse: 'above' }], ...extra })

/** A project with one budget (or those `more` makes with the value file) and a lease root of its own (never under the home directory). */
async function budgeted({ more = () => [], config = {} } = {}) {
  const valueFile = join(tmp('ratchet-budget-value-'), 'value')
  writeFileSync(valueFile, '30')
  const cache = tmp('ratchet-budget-cache-')
  const p = await startProject({ files: { 'src/fix.txt': 'broken\n', 'test/keep.txt': 'kept\n' }, agents: { w: FIX }, config: { project: { budgets: [budget(valueFile), ...more(valueFile)] }, ...config }, env: { XDG_CACHE_HOME: cache } })
  // An integration commit for the job to run on, as an acceptance would leave.
  const head = p.rev('HEAD')
  await p.ctx.git.updateRef(integrationRef(p.ctx.config), head, null)
  saveState(p.ctx, { ...loadState(p.ctx), integration: head })
  return { p, valueFile, cache }
}

test('off by default: no budget, no budget job; the capability is announced', async () => {
  assert.ok(CAPABILITIES.includes('budgets'))
  const p = await startProject({ agents: { w: FIX } })
  assert.deepEqual(p.ctx.config.project.budgets, [])
  assert.deepEqual(Object.values(declaredJobs(p.ctx.config)).filter((job) => job.kind === 'budget'), [])
  assert.equal(measuring(p.ctx), false)
})

test('a budget is a job of kind budget under the measure lease, its command the wrapper that waits for tries', async () => {
  const { p } = await budgeted()
  const job = declaredJobs(p.ctx.config)['budget-map']
  assert.deepEqual([job.kind, job.lease, job.timeoutSec, job.on], ['budget', 'measure', 60, [{ every: '60m' }]])
  assert.match(job.cmd, /budget-run\.mjs --cmd /)
  assert.equal(job.confine, false, 'as declared')
  assert.equal(declaredJobs({ ...p.ctx.config, project: { ...p.ctx.config.project, budgets: [{ ...p.ctx.config.project.budgets[0], confine: undefined }] } })['budget-map'].confine, true, 'confined like any job unless it says otherwise')
})

test('a run records its measurements in job.end: numbers kept, anything else left out', async () => {
  const { p, cache } = await budgeted()
  const end = await runJob(p.ctx, { id: 'budget-map' })
  assert.equal(end.result, 'ok', JSON.stringify(end))
  assert.deepEqual(end.measurements, [{ name: 'frame', value: 30, unit: 'ms' }])
  assert.ok(existsSync(join(cache, 'ratchet', 'leases')), 'the lease lived under XDG_CACHE_HOME')
  assert.equal(measuring(p.ctx), false, 'released after the run')
})

test('result.json is read the way FL-9 reads a job output: a link to it is not followed', () => {
  const dir = tmp('ratchet-budget-out-')
  const elsewhere = join(tmp('ratchet-budget-elsewhere-'), 'result.json')
  writeFileSync(elsewhere, JSON.stringify({ measurements: [{ name: 'frame', value: 1 }] }))
  symlinkSync(elsewhere, join(dir, 'result.json'))
  assert.deepEqual(measurementsIn(dir), [])
})

test('three results over the bound make one task, citing the values; a fourth makes none while it is open', async () => {
  const { p } = await budgeted()
  for (let n = 0; n < 3; n++) await runJob(p.ctx, { id: 'budget-map' })
  const acted = await actOnBudgets(p.ctx, { tasks: loadTasks(p.ctx) })
  assert.equal(acted.results, 3)
  assert.deepEqual(p.events('budget.result').map((e) => [e.budget, e.measurement, e.value, e.bound, e.over]), [
    ['map', 'frame', 30, 18, true], ['map', 'frame', 30, 18, true], ['map', 'frame', 30, 18, true],
  ])
  const [asked] = p.events('budget.task')
  assert.notEqual(asked.taskId, null, JSON.stringify(asked))
  const task = loadTasks(p.ctx).find((t) => t.id === asked.taskId)
  assert.equal(task.origin, 'steward')
  assert.match(task.title, /Bring frame back within 18 ms/)
  assert.match(task.goal, /run 1: 30 ms/)
  assert.match(task.goal, /To measure, run this task's check/, 'the worker is told how to measure without writing into the repository')
  assert.match(task.check.cmd, /budget-check\.mjs/)
  // Each run is acted on once; one more over result makes no second task while the first is open.
  await runJob(p.ctx, { id: 'budget-map' })
  await actOnBudgets(p.ctx, { tasks: loadTasks(p.ctx) })
  assert.equal(p.events('budget.result').length, 4)
  assert.equal(p.events('budget.task').length, 1)
})

test('an otherwise idle cycle acts on the runs: three over the bound, one task (budget runs are due work)', async (t) => {
  const { p } = await budgeted()
  t.after(async () => {
    // Three earlier demand runs have already ended. Wait specifically for the fourth, scheduled one.
    const end = await waitForScheduledJob(p, 'budget-map')
    assert.equal(end.result, 'ok', JSON.stringify(end))
  })
  for (let n = 0; n < 3; n++) await runJob(p.ctx, { id: 'budget-map' })
  assert.equal(await p.tick(), 0)
  assert.equal(p.events('budget.result').length, 3, 'the cycle read the runs, though nothing else was due')
  const [asked] = p.events('budget.task')
  assert.notEqual(asked?.taskId ?? null, null, JSON.stringify(asked))
  // Each run is acted on once (the cycle also starts the budget when its schedule is due, a fourth run), and no
  // second task while the first is open.
  await p.tick()
  const runs = p.events('budget.result').map((e) => e.run)
  assert.equal(new Set(runs).size, runs.length, 'no run is read twice')
  assert.equal(p.events('budget.task').length, 1)
})

test('a result within the bound starts the count again', async () => {
  const { p, valueFile } = await budgeted()
  for (const value of ['30', '30', '10', '30', '30']) {
    writeFileSync(valueFile, value)
    await runJob(p.ctx, { id: 'budget-map' })
  }
  await actOnBudgets(p.ctx, { tasks: loadTasks(p.ctx) })
  assert.deepEqual(p.events('budget.result').map((e) => e.over), [true, true, false, true, true])
  assert.deepEqual(p.events('budget.task'), [])
})

test('NX-7: a budget task is maintenance: while stewardship.maxPending of them wait, another budget over its bound waits for room', async () => {
  const { p } = await budgeted({ more: (valueFile) => [budget(valueFile, { id: 'disk' })], config: { stewardship: { maxPending: 1 } } })
  for (let n = 0; n < 3; n++) {
    await runJob(p.ctx, { id: 'budget-map' })
    await runJob(p.ctx, { id: 'budget-disk' })
  }
  const acted = await actOnBudgets(p.ctx, { tasks: loadTasks(p.ctx) })
  assert.deepEqual(acted.tasks.map((asked) => asked.budget), ['map'], 'one task; the second budget waits')
  assert.deepEqual(p.events('budget.task').map((e) => e.budget), ['map'], 'and is not counted as asked: its results still count')
  // The first is withdrawn: there is room, and the waiting budget is asked for from the same results.
  assert.equal(p.run(['task', 'reject', acted.tasks[0].taskId]).code, 0)
  const later = await actOnBudgets(p.ctx, { tasks: loadTasks(p.ctx) })
  assert.deepEqual(later.tasks.map((asked) => [asked.budget, asked.taskId !== null]), [['disk', true]])
})

test('NX-7: a budget whose tasks ended twice without a fix is given up: no third task, one note, the refusal journaled', async () => {
  const { p } = await budgeted()
  const round = async () => {
    for (let n = 0; n < 3; n++) await runJob(p.ctx, { id: 'budget-map' })
    return (await actOnBudgets(p.ctx, { tasks: loadTasks(p.ctx) })).tasks
  }
  for (let n = 0; n < 2; n++) {
    const [asked] = await round()
    assert.notEqual(asked.taskId, null, `task ${n + 1}`)
    assert.equal(p.run(['task', 'reject', asked.taskId]).code, 0)
  }
  assert.deepEqual(await round(), [{ budget: 'map', measurement: 'frame', taskId: null }])
  assert.deepEqual(p.events('budget.task').map((e) => e.refused ?? 'admitted'), ['admitted', 'admitted', 'given-up'])
  assert.equal(loadTasks(p.ctx).filter((t) => t.finding?.key === 'budget:map:frame').length, 2, 'no third task')
  const notes = () => p.run(['notes', '--json']).stdout
  assert.match(notes(), /frame[^"]*makes no more tasks/)
  // Still over its bound: refused again, and the person is not told twice.
  await round()
  assert.deepEqual(p.events('budget.task').map((e) => e.refused ?? 'admitted'), ['admitted', 'admitted', 'given-up', 'given-up'])
  assert.equal(notes().match(/makes no more tasks/g).length, 1)
})

test('while a measurement holds the measure lease no try starts (measuring); without budgets it never holds', async () => {
  const { p } = await budgeted()
  assert.equal(measuring(p.ctx), false)
  const lease = jobLease(p.ctx.config, LEASE_MEASURE, p.ctx.env)
  const { createHash } = await import('node:crypto')
  const dir = join(lease.leaseRoot, createHash('sha256').update(lease.key).digest('hex'), '0')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid }))
  assert.equal(measuring(p.ctx), true)
  rmSync(dir, { recursive: true, force: true })
})

test('with no lease root a budget does not run, and nothing is written under the home directory', async () => {
  const home = tmp('ratchet-budget-home-')
  const valueFile = join(home, 'value-elsewhere')
  writeFileSync(valueFile, '30')
  const p = await startProject({ agents: { w: FIX }, config: { project: { budgets: [budget(valueFile)] } }, env: { HOME: home, XDG_CACHE_HOME: '' } })
  const head = p.rev('HEAD')
  await p.ctx.git.updateRef(integrationRef(p.ctx.config), head, null)
  saveState(p.ctx, { ...loadState(p.ctx), integration: head })
  const end = await runJob(p.ctx, { id: 'budget-map' })
  assert.deepEqual([end.result, end.reason], ['failed', 'lease'])
  assert.equal(existsSync(join(home, '.cache')), false)
})

test('the wrapper measures only when no try runs: it waits, and gives up after its limit', () => {
  const state = tmp('ratchet-budget-state-')
  mkdirSync(join(state, 'tasks'))
  writeFileSync(join(state, 'tasks', 'T1.json'), JSON.stringify({ id: 'T1', status: 'running' }))
  const cmd = Buffer.from('echo measured').toString('base64')
  const run = () => spawnSync(process.execPath, [BIN('budget-run.mjs'), '--cmd', cmd, '--wait-sec', '1'], { env: { ...process.env, RATCHET_STATE_DIR: state }, encoding: 'utf8' })
  const busy = run()
  assert.equal(busy.status, 75)
  assert.match(busy.stderr, /tries still running after 1 s \(T1\.json\); not measuring/)
  assert.doesNotMatch(busy.stdout, /measured/)
  writeFileSync(join(state, 'tasks', 'T1.json'), JSON.stringify({ id: 'T1', status: 'accepted' }))
  const free = run()
  assert.equal(free.status, 0)
  assert.match(free.stdout, /measured/)
  // A state it cannot see is not "no try running".
  const blind = spawnSync(process.execPath, [BIN('budget-run.mjs'), '--cmd', cmd, '--wait-sec', '1'], { env: { ...process.env, RATCHET_STATE_DIR: join(state, 'missing') }, encoding: 'utf8' })
  assert.equal(blind.status, 75)
  assert.match(blind.stderr, /cannot read which tries run/)
})

test("the budget task's check passes only within the bound, and is undetermined when nothing was measured", () => {
  const check = (value, worse = 'above') => {
    const cmd = value === null ? 'true' : `echo '{"measurements":[{"name":"frame","value":${value}}]}' > "$RATCHET_JOB_OUT/result.json"`
    return spawnSync(process.execPath, [BIN('budget-check.mjs'), '--cmd', Buffer.from(cmd).toString('base64'), '--name', 'frame', '--bound', '18', '--worse', worse], { encoding: 'utf8' }).status
  }
  assert.deepEqual([check(10), check(30), check(null), check(10, 'below'), check(30, 'below')], [0, 1, 126, 1, 0])
})

describe('budgets (FLOW.md F8.5)', { concurrency: 4 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
