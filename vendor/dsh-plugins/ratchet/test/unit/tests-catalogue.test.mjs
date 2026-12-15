/**
 * The test catalogue (FLOW.md F11, FL-11a): records, tags, files, statistics, ranking, the `tests` commands;
 * derived, never deciding, hidden checks never reaching a worker.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { CATALOGUE_SCHEMA, costClass, kindOf, loadCatalogue, parseTestId, rank, stabilityClass, strengthClass, testId } from '../../src/tests.mjs'
import { checkOutcome, foldOutcome, pruneResults, readStats, recordRun, suiteOutcomes } from '../../src/test-runs.mjs'
import { main } from '../../src/cli.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { FIX, cleanup as cleanupTicks, startProject } from '../helpers/unit-tick.mjs'
import { changeState } from '../../src/regression.mjs'

after(() => {
  cleanup()
  cleanupTicks()
})

const ON = { tests: { catalogue: 'on', kinds: [{ match: 'suite:regression:test/ui/**', kind: 'browser', needs: ['browser'] }, { match: 'suite:regression:**', kind: 'unit' }] } }

/** The project's context as the lock holder sees it: only it records. */
const holding = (ctx) => ({ ...ctx, lock: { token: 'test' } })

async function cli(project, args, env = {}) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', project.repo], { env: { ...project.ctx.env, ...env }, cwd: project.repo, stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } } })
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    value = undefined
  }
  return { code, stdout, stderr, value }
}

const TAP_SIX = ['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs', 'test/ui/page.test.mjs', 'test/ui/menu.test.mjs', 'test/d.test.mjs']

/**
 * Three tasks (one with two extra checks, one of them held out), one requirement with one check, and a TAP
 * suite of six targets recorded once.
 */
async function fixture({ config = {} } = {}) {
  const project = await makeProject({ config: { ...ON, ...config, mission: { enforce: false, minimumHours: 0, requirements: { R1: { source: 'R1', disposition: 'required', acceptance: ['it works'], checks: ['node test/r1.mjs'], terms: [] } } }, project: { regression: { cmd: 'node --test', format: 'tap', schedule: 'batched' } } } })
  project.task({ id: 'T1', requirements: ['R1'], check: { cmd: 'node test/t1.mjs', timeoutSec: 30 }, acceptance: ['one', 'two'], extraChecks: [{ id: 'x1', acceptance: 0, cmd: 'node test/x1.mjs', origin: 'planner' }, { id: 'v1', acceptance: 1, cmd: 'node .ratchet-held/v1.mjs', origin: 'verifier' }] })
  project.task({ id: 'T2', check: { cmd: 'node test/t2.mjs', timeoutSec: 30 } })
  project.task({ id: 'T3', check: { cmd: 'node test/t3.mjs', timeoutSec: 30 } })
  // What `ratchet init` writes, for the commands.
  project.ctx.integrity.writeJson(project.ctx.paths.config(), project.ctx.config)
  recordRun(holding(project.ctx), { by: 'batch', commit: project.head, suite: 'regression', full: true, ms: 9000, outcomes: TAP_SIX.map((target, n) => ({ id: testId.suite('regression', target), state: 'pass', ms: 1000 * (n + 1) })) })
  return project
}

describe('F11 records', () => {
  test('a project with three tasks, a held-out check, a requirement and a TAP suite yields exactly these records', async () => {
    const project = await fixture()
    const catalogue = await loadCatalogue(project.ctx)
    assert.equal(catalogue.schema, CATALOGUE_SCHEMA)
    assert.deepEqual(Object.keys(catalogue.tests), [
      'check:T1:main', 'check:T1:v1', 'check:T1:x1', 'check:T2:main', 'check:T3:main', 'mission:R1:0',
      ...TAP_SIX.map((target) => `suite:regression:${target}`).sort(),
    ])
    const v1 = catalogue.tests['check:T1:v1']
    assert.deepEqual([v1.what, v1.hidden, v1.tier, v1.origin, v1.proves], ['extra-check', true, 'try', { by: 'verifier', task: 'T1' }, [{ requirement: 'R1', statement: null }]])
    assert.deepEqual(catalogue.tests['mission:R1:0'], { ...catalogue.tests['mission:R1:0'], what: 'mission-check', command: 'node test/r1.mjs', tier: 'batch', proves: [{ requirement: 'R1', statement: null }], hidden: false })
    const page = catalogue.tests['suite:regression:test/ui/page.test.mjs']
    assert.deepEqual([page.suite, page.target, page.command, page.tier, page.kind, page.needs, page.cost], ['regression', 'test/ui/page.test.mjs', 'node --test', 'batch', 'browser', ['browser'], { class: 'fast', ms: 4000, runs: 1 }])
    assert.equal(catalogue.tests['suite:regression:test/a.test.mjs'].kind, 'unit')
    assert.equal(catalogue.tests['check:T2:main'].kind, 'unknown')
    assert.deepEqual(catalogue.tests['check:T2:main'].cost, { class: 'unknown', ms: null, runs: 0 })
  })

  test('without a recorded run a suite is one test, "*"; ids split on their first two colons', async () => {
    const project = await makeProject({ config: { ...ON, project: { regression: { cmd: 'npm test', format: 'exit' } } } })
    const catalogue = await loadCatalogue(project.ctx)
    assert.deepEqual(Object.keys(catalogue.tests), ['suite:regression:*'])
    assert.equal(catalogue.tests['suite:regression:*'].tier, 'try')
    assert.deepEqual(parseTestId('suite:unit:a:b::c'), { what: 'suite', owner: 'unit', name: 'a:b::c' })
    assert.equal(parseTestId('nonsense'), null)
  })
})

describe('F11 tags (a table of cases; no command sets one)', () => {
  test('kind and needs: the first matching rule, over id, target and command; else unknown', () => {
    const kinds = [{ match: '**/*.e2e.*', kind: 'browser', needs: ['display', 'browser'] }, { match: 'check:**', kind: 'integration' }]
    assert.deepEqual(kindOf(kinds, { id: 'suite:s:x', target: 'e2e/login.e2e.ts', command: 'npx playwright test' }), { kind: 'browser', needs: ['browser', 'display'] })
    assert.deepEqual(kindOf(kinds, { id: 'check:T1:main', command: 'node t.mjs' }), { kind: 'integration', needs: [] })
    assert.deepEqual(kindOf(kinds, { id: 'mission:R:0', command: 'npx playwright test e2e/x.e2e.ts' }), { kind: 'browser', needs: ['browser', 'display'] })
    assert.deepEqual(kindOf([], { id: 'check:T1:main' }), { kind: 'unknown', needs: [] })
  })

  test('cost, stability and strength classes, the unknowns included', () => {
    const cost = { fastSec: 5, slowSec: 60 }
    assert.deepEqual([null, 0, 5000, 5001, 59_999, 60_000].map((ms) => costClass(ms, cost)), ['unknown', 'fast', 'fast', 'medium', 'medium', 'slow'])
    const window = { window: 3 }
    assert.equal(stabilityClass(undefined, window), 'unknown')
    assert.equal(stabilityClass({ runs: 4, recent: 'pppp' }, window), 'unknown')
    assert.equal(stabilityClass({ runs: 5, recent: 'ppppp' }, window), 'stable')
    assert.equal(stabilityClass({ runs: 6, recent: 'fppppp' }, window), 'stable', 'outside the window')
    assert.equal(stabilityClass({ runs: 6, recent: 'pppfpp' }, window), 'flaky')
    assert.equal(stabilityClass({ runs: 6, recent: 'pppxpp' }, window), 'stable', 'a plain failure is not flakiness')
    assert.equal(stabilityClass({ runs: 1, recent: 'p' }, window, true), 'flaky', 'the flaky ledger says so')
    assert.deepEqual([null, 0, 0.49, 0.5, 0.79, 0.8, 1].map(strengthClass), ['unknown', 'weak', 'weak', 'fair', 'fair', 'strong', 'strong'])
  })
})

describe('F11 statistics and results', () => {
  test('a check accepted on FL-8\'s rerun is one flaky run, not a pass; without a rerun its state stands', () => {
    const rerun = (first, second) => ({ state: second, rerun: { first: { state: first }, second: { state: second } } })
    assert.equal(checkOutcome(rerun('fail', 'pass')), 'flaky')
    assert.equal(checkOutcome(rerun('fail', 'fail')), 'fail')
    assert.equal(checkOutcome({ ...rerun('undetermined', 'pass'), state: 'undetermined' }), 'undetermined')
    assert.equal(checkOutcome({ state: 'pass' }), 'pass')
    assert.equal(checkOutcome({ state: 'fail', rerun: null }), 'fail')
  })

  test('a passing run of 5,000 targets adds one results line under 2 KB; a fail-then-pass is one flaky; a worker run changes no stability', async () => {
    const project = await fixture()
    const ctx = holding(project.ctx)
    const many = Array.from({ length: 5000 }, (_, n) => ({ id: testId.suite('regression', `test/many/t${n}.test.mjs`), state: 'pass', ms: n % 97 }))
    assert.equal(recordRun(ctx, { by: 'batch', commit: project.head, suite: 'regression', full: true, ms: 60_000, outcomes: many }), true)
    const day = ctx.clock.iso().slice(0, 10)
    const lines = readFileSync(ctx.paths.testsResults(day), 'utf8').trim().split('\n')
    assert.equal(lines.length, 2)
    assert.ok(Buffer.byteLength(lines[1]) < 2048, `${Buffer.byteLength(lines[1])} bytes`)
    assert.deepEqual(JSON.parse(lines[1]).counts, { pass: 5000, fail: 0, flaky: 0, other: 0 })

    const [first] = suiteOutcomes('regression', { state: 'fail', present: ['a', 'b'], passed: { b: 1 }, failed: { a: 1 } }, { state: 'pass', present: ['a', 'b'], passed: { a: 1, b: 1 }, failed: {} })
    assert.deepEqual(first, { id: 'suite:regression:a', state: 'flaky' })
    recordRun(ctx, { by: 'gate', commit: project.head, suite: 'regression', outcomes: [first] })
    assert.equal(readStats(ctx).tests['suite:regression:a'].flaky, 1)

    const before = readStats(ctx).tests['check:T2:main'] ?? null
    recordRun(ctx, { by: 'worker', task: 'T2', outcomes: [{ id: 'check:T2:main', state: 'fail', ms: 10 }] })
    const after = readStats(ctx).tests['check:T2:main']
    assert.deepEqual([after.workerRuns, after.runs, after.fails, after.recent], [1, before?.runs ?? 0, 0, ''])
  })

  test('only the lock holder records, and nothing at all with the catalogue off', async () => {
    const project = await fixture()
    assert.equal(recordRun(project.ctx, { by: 'gate', outcomes: [{ id: 'check:T2:main', state: 'pass' }] }), false, 'a process without the lock')
    const off = await makeProject()
    assert.equal(recordRun(holding(off.ctx), { by: 'gate', outcomes: [{ id: 'check:T1:main', state: 'pass' }] }), false)
    assert.equal(existsSync(join(off.ctx.stateDir, 'tests')), false)
    assert.equal(existsSync(join(off.ctx.stateDir, 'cache')), false)
  })

  test('statistics: three runs bring the cost back; five, the stability; a deleted file is learned again', async () => {
    const project = await fixture()
    const ctx = holding(project.ctx)
    rmSync(ctx.paths.testsStats())
    let catalogue = await loadCatalogue(ctx)
    // The suite's targets were learned from its runs: without them it is one test again, of unknown cost.
    assert.deepEqual(Object.keys(catalogue.tests).filter((id) => id.startsWith('suite:')), ['suite:regression:*'])
    assert.deepEqual([catalogue.tests['suite:regression:*'].cost.class, catalogue.tests['suite:regression:*'].stability.class], ['unknown', 'unknown'])
    assert.deepEqual(catalogue.tests['check:T1:main'].cost, { class: 'unknown', ms: null, runs: 0 }, 'nothing fails')
    for (let n = 0; n < 3; n += 1) recordRun(ctx, { by: 'batch', suite: 'regression', outcomes: [{ id: 'suite:regression:test/a.test.mjs', state: 'pass', ms: 70_000 }] })
    catalogue = await loadCatalogue(ctx)
    assert.deepEqual([catalogue.tests['suite:regression:test/a.test.mjs'].cost.class, catalogue.tests['suite:regression:test/a.test.mjs'].stability.class], ['slow', 'unknown'])
    for (let n = 0; n < 2; n += 1) recordRun(ctx, { by: 'batch', suite: 'regression', outcomes: [{ id: 'suite:regression:test/a.test.mjs', state: 'pass', ms: 70_000 }] })
    catalogue = await loadCatalogue(ctx)
    assert.equal(catalogue.tests['suite:regression:test/a.test.mjs'].stability.class, 'stable')
    assert.deepEqual(foldOutcome(undefined, { state: 'undetermined' }, { at: 't', commit: null, by: 'gate' }).runs, 0, 'an undetermined result is not a run')
  })

  test('results older than keepDays go; a target unseen for forgetAfterRuns full runs leaves the catalogue', async () => {
    const project = await fixture({ config: { tests: { ...ON.tests, results: { record: 'on', keepDays: 2, forgetAfterRuns: 2 } } } })
    const ctx = holding(project.ctx)
    writeFileSync(ctx.paths.testsResults('2020-01-01'), '{}\n')
    assert.equal(pruneResults(ctx), 1)
    assert.equal(existsSync(ctx.paths.testsResults('2020-01-01')), false)
    const others = TAP_SIX.filter((target) => target !== 'test/d.test.mjs').map((target) => ({ id: testId.suite('regression', target), state: 'pass' }))
    for (let n = 0; n < 2; n += 1) recordRun(ctx, { by: 'batch', suite: 'regression', full: true, outcomes: others })
    const catalogue = await loadCatalogue(ctx)
    assert.equal(Object.hasOwn(catalogue.tests, 'suite:regression:test/d.test.mjs'), false)
    assert.equal(Object.hasOwn(catalogue.tests, 'suite:regression:test/a.test.mjs'), true)
  })
})

describe('F11 the cache is derived', () => {
  test('deleted or corrupted, it comes back byte for byte; it is rebuilt when the ledger changes', async () => {
    const project = await fixture()
    await loadCatalogue(project.ctx)
    const file = project.ctx.paths.testsCatalogue()
    const bytes = readFileSync(file)
    rmSync(file)
    await loadCatalogue(project.ctx)
    assert.ok(readFileSync(file).equals(bytes), 'deleted: the same bytes')
    writeFileSync(file, '{ "schema": 1, "builtFrom": "x"')
    await loadCatalogue(project.ctx)
    assert.ok(readFileSync(file).equals(bytes), 'corrupted: the same bytes')
    const mtime = statSync(file).mtimeMs
    await loadCatalogue(project.ctx)
    assert.equal(statSync(file).mtimeMs, mtime, 'a current cache is not written again')
    project.task({ id: 'T4', check: { cmd: 'node test/t4.mjs', timeoutSec: 30 } })
    assert.ok(Object.hasOwn((await loadCatalogue(project.ctx)).tests, 'check:T4:main'))
  })
})

describe('F11 rank', () => {
  const test0 = (id, { protects = [], proves = [], ms = 1000, stability = 'stable', needs = [], tier = 'try', hidden = false } = {}) => ({
    id, command: `run ${id}`, tier, kind: 'unit', needs, cost: { class: 'fast', ms, runs: 9 }, stability: { class: stability, flaky: 0, lastFailAt: null }, strength: 'unknown', protects, proves, hidden,
  })
  const catalogueOf = (tests) => {
    const byPath = {}
    for (const test of tests) for (const { path } of test.protects) (byPath[path] ??= []).push(test.id)
    return { tests: Object.fromEntries(tests.map((test) => [test.id, test])), byPath }
  }
  const p = (path, by, strength = null) => ({ path, by, strength, measuredAt: null })

  test('the documented order, the same every time', () => {
    const catalogue = catalogueOf([
      test0('a-task-scope', { protects: [p('src/x.mjs', 'task-scope')] }),
      test0('b-measured-weak', { protects: [p('src/x.mjs', 'measured', 0.3)] }),
      test0('c-measured-strong', { protects: [p('src/x.mjs', 'measured', 0.9)] }),
      test0('d-measured-strong-dear', { protects: [p('src/x.mjs', 'measured', 0.9)], ms: 9000 }),
      test0('e-measured-strong-flaky', { protects: [p('src/x.mjs', 'measured', 0.9)], stability: 'flaky' }),
      test0('f-proves', { proves: [{ requirement: 'R1', statement: null }] }),
      test0('g-in-the-directory', { protects: [p('src/sub/y.mjs', 'measured', 1)] }),
      test0('h-elsewhere', { protects: [p('lib/z.mjs', 'measured', 1)] }),
      test0('i-measured-unknown', { protects: [p('src/x.mjs', 'measured', null)] }),
      test0('j-measured-fair', { protects: [p('src/x.mjs', 'measured', 0.6)] }),
    ])
    const order = () => rank(catalogue, { paths: ['src/x.mjs', 'src/sub/'], requirements: ['R1'] }).map((entry) => entry.id)
    assert.deepEqual(order(), ['f-proves', 'c-measured-strong', 'e-measured-strong-flaky', 'd-measured-strong-dear', 'j-measured-fair', 'i-measured-unknown', 'b-measured-weak', 'a-task-scope', 'g-in-the-directory'])
    assert.deepEqual(order(), order())
  })

  test('a worker never sees a hidden test; a runner without a browser leaves a browser test to the gate; later tiers are later', () => {
    const catalogue = catalogueOf([
      test0('hidden', { protects: [p('src/x.mjs', 'task-scope')], hidden: true }),
      test0('browser', { protects: [p('src/x.mjs', 'task-scope')], needs: ['browser'] }),
      test0('hourly', { protects: [p('src/x.mjs', 'task-scope')], tier: 'batch' }),
    ])
    assert.deepEqual(rank(catalogue, { paths: ['src/x.mjs'], role: 'worker', runnerHas: [] }).map((entry) => [entry.id, entry.group]), [['browser', 'gate'], ['hourly', 'later']])
    assert.deepEqual(rank(catalogue, { paths: ['src/x.mjs'], role: 'reviewer' }).map((entry) => [entry.id, entry.hidden]), [['browser', false], ['hidden', true], ['hourly', false]])
    assert.match(rank(catalogue, { paths: ['src/x.mjs'] })[0].why, /^protects src\/x\.mjs$/)
  })
})

describe('F11 the tests commands', () => {
  test('list, show, for, rebuild; a worker gets no hidden test by any of them; refused while the catalogue is off', async () => {
    const project = await fixture()
    const list = await cli(project, ['tests', 'list', '--json'])
    assert.equal(list.code, 0, list.stderr)
    assert.ok(list.value.tests.some((test) => test.id === 'check:T1:v1'))
    const asWorker = { RATCHET_TASK_FILE: '/work/io/T1.a1/task.json' }
    for (const args of [['tests', 'list', '--json'], ['tests', 'for', 'src/x.mjs', '--task', 'T1', '--json', '--role', 'operator'], ['tests', 'list', '--json', '--role', 'worker']]) {
      const seen = await cli(project, args, args.includes('worker') ? {} : asWorker)
      assert.equal(seen.code, 0, seen.stderr)
      for (const needle of ['v1', '.ratchet-held', 'hidden": true']) assert.equal(seen.stdout.includes(needle), false, `${args.join(' ')}: ${needle}`)
    }
    assert.equal((await cli(project, ['tests', 'show', 'check:T1:v1', '--json'], asWorker)).code, 3)
    assert.equal((await cli(project, ['tests', 'show', 'check:T1:v1', '--json'])).value.hidden, true)
    const proving = await cli(project, ['tests', 'for', 'src/nothing.mjs', '--task', 'T1', '--json'])
    assert.deepEqual(proving.value.tests.map((test) => test.id), ['check:T1:main', 'check:T1:v1', 'check:T1:x1', 'mission:R1:0'])
    assert.equal((await cli(project, ['tests', 'rebuild', '--json'])).value.tests, 12)
    const off = await makeProject()
    off.ctx.integrity.writeJson(off.ctx.paths.config(), off.ctx.config)
    const refused = await cli(off, ['tests', 'list', '--json'])
    assert.equal(refused.code, 3)
    assert.equal(refused.value.error.code, 'E_PRECONDITION_CATALOGUE')
    assert.equal(existsSync(join(off.ctx.stateDir, 'cache')), false)
  })
})

test('F11 size and speed: 5,000 suite targets, 400 task checks, 2,000 source paths', async () => {
  const project = await makeProject({ config: { ...ON, project: { regression: { cmd: 'node --test', format: 'tap', schedule: 'batched' } } } })
  for (let n = 0; n < 400; n += 1) project.task({ id: `T${n}`, check: { cmd: `node test/t${n}.mjs`, timeoutSec: 30 } })
  const ctx = holding(project.ctx)
  recordRun(ctx, { by: 'batch', suite: 'regression', full: true, outcomes: Array.from({ length: 5000 }, (_, n) => ({ id: testId.suite('regression', `test/s${n}.test.mjs`), state: 'pass', ms: n % 300 })) })
  // Each of 2,000 files measured against the checks of two tasks.
  const protection = Object.fromEntries(Array.from({ length: 2000 }, (_, n) => [`src/m${n}.mjs`, { path: `src/m${n}.mjs`, commit: project.head, state: 'measured', score: (n % 10) / 10, checks: [`node test/t${n % 400}.mjs`, `node test/t${(n * 7) % 400}.mjs`] }]))
  changeState(ctx, null, (state) => { state.protection = protection })
  const started = performance.now()
  const catalogue = await loadCatalogue(ctx, { rebuild: true })
  const buildMs = performance.now() - started
  assert.equal(Object.keys(catalogue.tests).length, 5400)
  assert.ok(buildMs < 1000, `rebuilt in ${Math.round(buildMs)} ms`)
  const warm = performance.now()
  const ranked = rank(await loadCatalogue(ctx), { paths: Array.from({ length: 10 }, (_, n) => `src/m${n * 3}.mjs`) })
  const rankMs = performance.now() - warm
  assert.ok(ranked.length > 0)
  assert.ok(rankMs < 100, `ranked ten paths in ${Math.round(rankMs)} ms with a warm cache`)
  assert.ok(statSync(ctx.paths.testsCatalogue()).size < 5_000_000, 'catalogue.json under 5 MB')
  assert.ok(statSync(ctx.paths.testsStats()).size < 2_000_000, 'stats.json under 2 MB')
})

describe('F11 recording in a real cycle', () => {
  /** A suite of three TAP tests; on the fixed code `test/c` fails the first time in a directory and passes the next (a flaky test). */
  const SUITE = `node -e "const fs=require('fs');const bad=fs.readFileSync('src/fix.txt','utf8').trim()==='fixed'&&!fs.existsSync('.ran');fs.writeFileSync('.ran','');console.log('TAP version 13');console.log('ok 1 - test/a');console.log('ok 2 - test/b');console.log((bad?'not ':'')+'ok 3 - test/c');process.exit(bad?1:0)"`
  const twoTasks = async (project) => {
    await project.addTask({ id: 'one', priority: 1, check: { cmd: 'grep -qx fixed src/fix.txt', timeoutSec: 30 } })
  }

  test('the gate records the task\'s check and the suite per target, with a fail-then-pass as flaky; housekeeping removes old days', async () => {
    const project = await startProject({ agents: { w: FIX }, config: { ...ON, project: { regression: { cmd: SUITE, format: 'tap', timeoutSec: 60 } } } })
    mkdirSync(project.ctx.paths.testsResultsDir(), { recursive: true })
    writeFileSync(project.ctx.paths.testsResults('2020-01-01'), '{}\n')
    await twoTasks(project)
    assert.equal(await project.tick(), 0)
    // Today's rule, unchanged: a suite that fails and then passes in the gate makes the try `infra` (FL-8's subject).
    assert.equal(project.events('attempt.end', 'one')[0].outcome, 'infra')
    const stats = readStats(project.ctx).tests
    assert.ok(stats['check:one:main'].passes >= 1)
    assert.ok(stats['suite:regression:test/a'].runs >= 1)
    assert.equal(stats['suite:regression:test/c'].flaky, project.events('gate.flaky', 'one').length, 'one flaky per gate whose re-run passed it')
    assert.ok(stats['suite:regression:test/c'].flaky >= 1)
    assert.equal(stats['suite:regression:test/a'].flaky, 0)
    const lines = readFileSync(project.ctx.paths.testsResults(project.ctx.clock.iso().slice(0, 10)), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(lines.some((line) => line.by === 'gate' && line.task === 'one' && line.suite === null))
    assert.ok(lines.some((line) => line.by === 'gate' && line.suite === 'regression' && line.flaky.includes('suite:regression:test/c')))
    assert.ok(lines.some((line) => line.by === 'batch' && line.suite === 'regression'), 'the baseline measurement')
    assert.equal(existsSync(project.ctx.paths.testsResults('2020-01-01')), false, 'housekeeping removed the old day')
  })

  test('with the catalogue off a cycle writes none of its files', async () => {
    const project = await startProject({ agents: { w: FIX }, config: { project: { regression: { cmd: SUITE, format: 'tap', timeoutSec: 60 } } } })
    await twoTasks(project)
    assert.equal(await project.tick(), 0)
    assert.ok(project.events('gate.result', 'one').length > 0, 'the gate ran')
    assert.equal(existsSync(join(project.ctx.stateDir, 'tests')), false)
    assert.equal(existsSync(join(project.ctx.stateDir, 'cache')), false)
  })

  test('deleting every file of the catalogue between two identical runs changes no outcome, receipt or journal event', async () => {
    const run = async (deleteBetween) => {
      const project = await startProject({ agents: { w: FIX }, config: { ...ON, tick: { maxAttempts: 1 }, project: { regression: { cmd: SUITE, format: 'tap', timeoutSec: 60 } } } })
      await project.addTask({ id: 'one', priority: 1, check: { cmd: 'grep -qx fixed src/fix.txt', timeoutSec: 30 } })
      await project.addTask({ id: 'two', priority: 2, check: { cmd: 'test -f src/two.txt', timeoutSec: 30 } })
      assert.equal(await project.tick(), 0)
      await loadCatalogue(project.ctx)
      if (deleteBetween) for (const dir of ['tests', 'cache']) rmSync(join(project.ctx.stateDir, dir), { recursive: true, force: true })
      assert.equal(await project.tick(), 0)
      return {
        outcomes: project.journal().filter((event) => event.type === 'attempt.end').map((event) => [event.taskId, event.attempt, event.outcome]),
        receipts: project.journal().filter((event) => event.type === 'gate.result').map((event) => [event.taskId, event.result]),
        types: project.journal().map((event) => event.type),
      }
    }
    assert.deepEqual(await run(true), await run(false))
  })
})

describe('F11 the JSON documents', () => {
  test('every tests command\'s --json validates against docs/schemas/tests.schema.json', async () => {
    const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/tests.schema.json', import.meta.url), 'utf8'))
    const project = await fixture()
    for (const [args, def] of [[['tests', 'list'], 'list'], [['tests', 'list', '--unprotected-paths'], 'paths'], [['tests', 'show', 'check:T1:main'], 'record'], [['tests', 'for', 'src/x.mjs', '--task', 'T1'], 'for'], [['tests', 'rebuild'], 'rebuild']]) {
      const out = await cli(project, [...args, '--json'])
      assert.equal(out.code, 0, out.stderr)
      assert.deepEqual(validate(schema, { $ref: `#/$defs/${def}` }, out.value), [], args.join(' '))
    }
    assert.notDeepEqual(validate(schema, { $ref: '#/$defs/record' }, { id: 'x' }), [], 'the validator does refuse')
  })
})

/**
 * A validator for the subset of JSON Schema the schema uses: $ref, type (with arrays of types), properties,
 * required, additionalProperties false, items, enum. Returns the problems.
 */
function validate(root, schema, value, path = '$') {
  if (schema.$ref) return validate(root, root.$defs[schema.$ref.replace('#/$defs/', '')], value, path)
  const problems = []
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v)
  if (schema.type !== undefined) {
    const types = [schema.type].flat()
    const actual = typeOf(value)
    if (!types.includes(actual) && !(actual === 'integer' && types.includes('number'))) return [`${path}: ${actual} is not ${types.join('|')}`]
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) problems.push(`${path}: ${JSON.stringify(value)} not in enum`)
  if (typeOf(value) === 'object') {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) problems.push(`${path}.${key}: missing`)
    for (const [key, sub] of Object.entries(value)) {
      if (schema.properties?.[key] !== undefined) problems.push(...validate(root, schema.properties[key], sub, `${path}.${key}`))
      else if (schema.additionalProperties === false) problems.push(`${path}.${key}: not allowed`)
      else if (typeof schema.additionalProperties === 'object') problems.push(...validate(root, schema.additionalProperties, sub, `${path}.${key}`))
    }
  }
  if (typeOf(value) === 'array' && schema.items !== undefined) value.forEach((item, n) => problems.push(...validate(root, schema.items, item, `${path}[${n}]`)))
  return problems
}
