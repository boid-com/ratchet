/**
 * Affected tests in the done gate (FLOW.md F11.7, FL-11b): under the batched schedule a gate runs the targets
 * the project's selector names for the change, the batch runs everything and bisects, and a test the
 * selector missed is noticed, counted, and after three misses repaired by a task.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { batchOf, suitePending } from '../../src/batch.mjs'
import { validateConfig } from '../../src/config.mjs'
import { readReceipt } from '../../src/gate.mjs'
import { isSource, mapTargets, parseTargets, selectTargets } from '../../src/selection.mjs'
import { covers, parseArgs } from '../../bin/selector-check.mjs'
import { loadState } from '../../src/state.mjs'
import { readStats } from '../../src/test-runs.mjs'
import { gateRanIds } from '../../src/tests-brief.mjs'
import { ratchet } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const CHECK = fileURLToPath(new URL('../../bin/selector-check.mjs', import.meta.url))

/**
 * The project's suite: two TAP tests. `test/main` always passes; `test/other` fails while `src/break.txt`
 * exists. It runs the targets in RATCHET_TEST_TARGETS when given, and logs what it was given.
 */
const SUITE = `import fs from 'node:fs'
const targets = process.env.RATCHET_TEST_TARGETS === undefined ? null : process.env.RATCHET_TEST_TARGETS.split('\\n')
fs.appendFileSync(process.argv[2], JSON.stringify({ targets, jobs: process.env.RATCHET_JOBS ?? null }) + '\\n')
console.log('TAP version 13')
let bad = false
for (const name of ['test/main', 'test/other']) {
  if (targets !== null && !targets.includes(name)) continue
  const ok = name === 'test/main' || !(fs.existsSync('src/break.txt') || fs.existsSync('docs/break.txt'))
  if (!ok) bad = true
  console.log((ok ? 'ok' : 'not ok') + ' - ' + name)
}
process.exit(bad ? 1 : 0)
`
/** The project's selector: every source change is guarded by test/main only (so it misses test/other). */
const SELECT = `import fs from 'node:fs'
const changed = fs.readFileSync(process.env.RATCHET_CHANGED_FILES, 'utf8').split('\\n').filter(Boolean)
if (process.env.SELECT_MODE === 'nothing') process.exit(0)
if (process.env.SELECT_MODE === 'fail') { console.error('the selector broke'); process.exit(2) }
if (changed.some((path) => path.startsWith('src/'))) console.log('test/main')
`
const FILES = { 'src/fix.txt': 'broken\n', 'docs/readme.md': 'read me\n', 'test/keep.txt': 'kept\n', 'test/suite.mjs': SUITE, 'tools/select.mjs': SELECT }
/** Fixes src/fix.txt; a task named `breaks` also adds src/break.txt; `docs` touches only the docs. */
const WORKER = "if (TASK_ID === 'docs' || TASK_ID === 'docsbreak') write('docs/readme.md', 'better\\n')\nelse write('src/fix.txt', 'fixed\\n')\nif (TASK_ID === 'breaks') write('src/break.txt', 'x\\n')\nif (TASK_ID === 'docsbreak') write('docs/break.txt', 'x\\n')"

/** WORKER, and on the selector's repair: the selector names test/other too for a source change. */
const REPAIRING = `if (prompt.includes('Make the test selector name the tests')) {
  const file = 'tools/select.mjs'
  write(file, fs.readFileSync(file, 'utf8').replace("console.log('test/main')", "{ console.log('test/main'); console.log('test/other') }"))
} else {
${WORKER}
}`

async function selecting({ select = { cmd: 'node tools/select.mjs', script: 'tools/select.mjs', runner: ['test/suite.mjs'] }, env = {}, jobs = 3, format = 'tap', batch = { minutes: 0, accepted: 1 }, more = {}, worker = WORKER } = {}) {
  const project = await startProject({
    files: FILES,
    agents: { w: worker },
    env,
    config: (repo) => ({
      project: { protected: ['test/**', 'tools/**'], regression: { cmd: `node test/suite.mjs ${join(repo.aux, 'suite.log')}`, format, schedule: 'batched', batch, select, jobs } },
      ...more,
      tick: { maxAttempts: 1 },
      health: { include: ['src/**'] },
    }),
  })
  const runs = () => readFileSync(join(project.aux, 'suite.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  // The first cycle measures the suite on the starting point: green.
  assert.equal(await project.tick(), 0)
  assert.equal(batchOf(loadState(project.ctx)).green, project.head)
  return { project, runs }
}

const task = (id) => ({ id, priority: 1, check: { cmd: id === 'docs' ? 'grep -qx better docs/readme.md' : 'grep -qx fixed src/fix.txt', timeoutSec: 30 } })
const receiptOf = (project, id) => readReceipt(project.ctx, project.task(id).accepted?.receipt ?? project.task(id).attempts.at(-1).evidence + '/receipt.json')

describe('F11.7 selection (pure)', () => {
  const config = { health: { include: ['src/**'], exclude: [] }, project: { protected: ['test/**'] } }
  test('a map: the union of the entries a change matches; a source path no entry covers means all', () => {
    const map = [{ paths: ['src/a/**'], targets: ['test/a'] }, { paths: ['src/b/**', 'src/shared.js'], targets: ['test/b', 'test/a'] }]
    const source = (path) => isSource(config, path)
    assert.deepEqual(mapTargets(map, ['src/a/x.js', 'src/shared.js'], source), { all: false, targets: ['test/a', 'test/b'], reason: '' })
    assert.equal(mapTargets(map, ['src/c.js'], source).all, true)
    assert.deepEqual(mapTargets(map, ['docs/x.md'], source), { all: false, targets: [], reason: '' }, 'a change that is not source needs nothing')
    assert.equal(isSource(config, 'src/data.json'), true, 'a data file can break a test: it counts')
    assert.equal(isSource(config, 'test/a.test.mjs'), false, 'the protected tests are not the change')
    assert.deepEqual(parseTargets('test/b\n\n# a comment\ntest/a\ntest/b\n'), ['test/a', 'test/b'])
  })

  test('the selector check: a target names a test it equals or leads', () => {
    assert.deepEqual([covers(['test/a.mjs'], 'test/a.mjs'), covers(['test/a.mjs'], 'test/a.mjs > adds'), covers(['test/'], 'test/b.mjs'), covers(['test/a'], 'test/ab.mjs')], [true, true, true, false])
    assert.deepEqual(parseArgs(['--select', 'node s.mjs', '--case', 'src/a,src/b=test/x,test/y']), { select: 'node s.mjs', cases: [{ changed: ['src/a', 'src/b'], expect: ['test/x', 'test/y'] }] })
    for (const bad of [[], ['--select', 'x'], ['--case', 'a=b'], ['--select', 'x', '--case', '=b'], ['--select', 'x', '--case', 'a='], ['--what', 'x']]) assert.equal(parseArgs(bad), null, JSON.stringify(bad))
  })

  test('the selector check as a task runs it: 0 once the selector names the test, 1 with the violation before, 126 for a broken call', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-selector-check-test-'))
    try {
      writeFileSync(join(dir, 'select.mjs'), "import fs from 'node:fs'\nconst changed = fs.readFileSync(process.env.RATCHET_CHANGED_FILES, 'utf8')\nif (changed.includes('src/a')) console.log('test/a.test.mjs')\n")
      const run = (args) => spawnSync(process.execPath, [CHECK, ...args], { cwd: dir, encoding: 'utf8' })
      const covered = run(['--select', 'node select.mjs', '--case', 'src/a.js=test/a.test.mjs > adds'])
      assert.equal(covered.status, 0, covered.stdout + covered.stderr)
      const missed = run(['--select', 'node select.mjs', '--case', 'src/b.js=test/b.test.mjs'])
      assert.equal(missed.status, 1)
      assert.match(missed.stdout, /^RATCHET-VIOLATION: for a change to src\/b\.js the selector names nothing; it must name test\/b\.test\.mjs$/m)
      assert.equal(run(['--select', 'node select.mjs']).status, 126)
      assert.equal(run(['--select', 'exit 3', '--case', 'src/a.js=test/a.test.mjs']).status, 1, 'a selector that fails names nothing')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the configuration: null, a command, or a map; not both, not neither', () => {
    const with_ = (select, guarded = ['tools/**']) => validateConfig({ version: 1, verification: { mode: 'off' }, project: { protected: guarded, regression: { select } } }).project.regression.select
    assert.equal(with_(null), null)
    const runner = ['tools/run.mjs']
    assert.deepEqual(with_({ cmd: 'node tools/s.mjs', script: 'tools/s.mjs', runner }), { cmd: 'node tools/s.mjs', script: 'tools/s.mjs', runner, timeoutSec: 120 })
    // The script decides what a done gate runs: it must be named, run by the command, and protected.
    assert.throws(() => with_({ cmd: 'node tools/s.mjs', runner }), /select\.script: is required with cmd/)
    assert.throws(() => with_({ cmd: 'node other.mjs', script: 'tools/s.mjs', runner }), /select\.cmd: must run its script/)
    assert.throws(() => with_({ cmd: 'node narrow.mjs # tools/s.mjs', script: 'tools/s.mjs', runner }), /select\.cmd: must run its script/, 'a comment does not run it')
    assert.throws(() => with_({ cmd: 'node tools/s.mjs.bak', script: 'tools/s.mjs', runner }), /select\.cmd: must run its script/, 'a longer word is not the script')
    assert.throws(() => with_({ cmd: 'node s.mjs', script: 's.mjs', runner }), /must lie under project\.protected/)
    assert.throws(() => with_({ cmd: 'node ../s.mjs', script: '../s.mjs', runner }, ['**']), /inside the repository/)
    // The runner's own files too: a worker who could change them could make a selected run test nothing.
    assert.throws(() => with_({ map: [{ paths: ['src/**'], targets: ['test/a'] }] }), /select\.runner: is required/)
    assert.throws(() => with_({ map: [{ paths: ['src/**'], targets: ['test/a'] }], runner: ['package.json'] }), /select\.runner\[0\].*must lie under project\.protected/)
    assert.deepEqual(with_({ map: [{ paths: ['src/**'], targets: ['test/a'] }], runner }), { map: [{ paths: ['src/**'], targets: ['test/a'] }], runner })
    for (const bad of [{}, { cmd: 'x', map: [] }, { cmd: '' }, { map: [] }, { map: [{ paths: [], targets: ['t'] }] }, 'node s.mjs']) assert.throws(() => with_(bad), /select/, JSON.stringify(bad))
  })
})

describe('F11.7 a stray RATCHET_TEST_TARGETS', () => {
  test('in the supervisor\'s own environment it never narrows a whole run of the suite', async () => {
    const { runs } = await selecting({ env: { RATCHET_TEST_TARGETS: 'test/main' } })
    assert.deepEqual(runs()[0].targets, null, 'the first measurement of the suite ran everything')
  })
})

describe('F11.7 a worker cannot narrow its own gate', () => {
  test('the selector runs as the base commit has its script; a change to a protected file runs everything', async () => {
    const { project } = await selecting()
    const io = mkdtempSync(join(tmpdir(), 'ratchet-select-'))
    const checkout = mkdtempSync(join(tmpdir(), 'ratchet-checkout-'))
    try {
      // The candidate's copy of the selector would name nothing useful; the base's names test/main.
      mkdirSync(join(checkout, 'tools'))
      writeFileSync(join(checkout, 'tools', 'select.mjs'), "console.log('test/none')\n")
      const base = project.head
      const chosen = await selectTargets(project.ctx, { cwd: checkout, changed: ['src/fix.txt'], io, base })
      assert.deepEqual([chosen.all, chosen.targets], [false, ['test/main']])
      const touched = await selectTargets(project.ctx, { cwd: checkout, changed: ['src/fix.txt', 'tools/select.mjs'], io, base })
      assert.deepEqual([touched.all, touched.reason], [true, 'the change touches tools/select.mjs, which is protected: the whole suite runs'])
      const contract = await selectTargets(project.ctx, { cwd: checkout, changed: ['checks/c.sh'], io, base, protectedGlobs: ['checks/**'] })
      assert.equal(contract.all, true, 'the task\'s own protected files count too')
    } finally {
      rmSync(io, { recursive: true, force: true })
      rmSync(checkout, { recursive: true, force: true })
    }
  })
})

describe('F11.7 a done gate that selects', () => {
  test('runs only the targets the selector names, with RATCHET_JOBS; the receipt lists them; the batch runs everything', async () => {
    const { project, runs } = await selecting()
    await project.addTask(task('fix'))
    assert.equal(await project.tick(), 0)
    assert.equal(project.task('fix').status, 'accepted')
    const [baseline, gate, batch] = runs()
    assert.deepEqual(baseline, { targets: null, jobs: '3' }, 'the first batched run: the whole suite')
    assert.deepEqual(gate, { targets: ['test/main'], jobs: '3' }, 'the gate: the selected target only')
    assert.deepEqual(batch, { targets: null, jobs: '3' }, 'the batch after the acceptance: everything')
    assert.deepEqual(receiptOf(project, 'fix').regression.selection, { by: 'cmd', all: false, targets: ['test/main'], reason: '' })
    assert.equal(receiptOf(project, 'fix').regression.state, 'pass')
  })

  test('a selector that names nothing for a change to source, or fails, runs everything; a change to no source runs nothing', async () => {
    const nothing = await selecting({ env: { SELECT_MODE: 'nothing' } })
    await nothing.project.addTask(task('fix'))
    assert.equal(await nothing.project.tick(), 0)
    assert.deepEqual(nothing.runs()[1].targets, null)
    assert.equal(receiptOf(nothing.project, 'fix').regression.selection.all, true)

    const broken = await selecting({ env: { SELECT_MODE: 'fail' } })
    await broken.project.addTask(task('fix'))
    assert.equal(await broken.project.tick(), 0)
    assert.deepEqual(broken.runs()[1].targets, null)
    assert.match(broken.project.events('selection.failed')[0].detail, /the selector failed/)

    const docs = await selecting()
    await docs.project.addTask(task('docs'))
    assert.equal(await docs.project.tick(), 0)
    assert.equal(docs.project.task('docs').status, 'accepted')
    assert.equal(receiptOf(docs.project, 'docs').regression.state, 'deferred')
    assert.deepEqual(receiptOf(docs.project, 'docs').regression.selection.targets, [])
  })

  test('status --json says what waits for the suite and where it last passed', async () => {
    const { project } = await selecting()
    const status = JSON.parse(ratchet(project, ['status', '--json']).stdout)
    assert.deepEqual(status.suite, { pending: [], lastGreen: { commit: project.head, at: batchOf(loadState(project.ctx)).at } })
    assert.deepEqual([...await suitePending(project.ctx)], [])
    // Merged work the batch never passed is pending too (FL-5's cap), not only accepted work.
    const tasks = [
      { id: 'A', status: 'accepted', accepted: { commit: project.head } },
      { id: 'M', status: 'merged', accepted: { commit: project.head } },
      { id: 'R', status: 'ready', accepted: null },
    ]
    assert.deepEqual([...await suitePending(project.ctx, { state: { batch: { green: null } }, tasks })].sort(), ['A', 'M'])
  })

  test('a commit the repository does not have is pending, not an error: status and progress still answer', async () => {
    const { project } = await selecting()
    const missing = '01a7fec4b129beb56b7d421866417f99e2ffd434'
    const tasks = [
      { id: 'kept', status: 'accepted', accepted: { commit: project.head } },
      { id: 'gone', status: 'accepted', accepted: { commit: missing } },
    ]
    assert.deepEqual([...await suitePending(project.ctx, { tasks })], ['gone'])
    // A last green run on a commit that is gone covers nothing.
    assert.deepEqual([...await suitePending(project.ctx, { state: { batch: { green: missing } }, tasks })].sort(), ['gone', 'kept'])
  })

  test('NX-8: what a try\'s gate ran, for the reviewer\'s slice, is read from its gate.json: the checks and the targets it selected', async () => {
    const { project } = await selecting()
    await project.addTask(task('fix'))
    assert.equal(await project.tick(), 0)
    const done = project.task('fix')
    assert.equal(done.status, 'accepted', project.logs.join('\n'))
    assert.deepEqual(receiptOf(project, 'fix').regression.selection.targets, ['test/main'])
    assert.deepEqual(gateRanIds(project.ctx, done, done.attempts.at(-1).n), ['check:fix:main', 'suite:regression:test/main'])
  })

  test('a selected run is not a full run for the statistics: a target it did not run is not counted unseen', async () => {
    const { project } = await selecting({ batch: { minutes: 0, accepted: 9 }, more: { tests: { catalogue: 'on' } } })
    const before = readStats(project.ctx).tests['suite:regression:test/main'].runs
    await project.addTask(task('fix'))
    assert.equal(await project.tick(), 0)
    assert.equal(project.task('fix').status, 'accepted')
    const stats = readStats(project.ctx).tests
    assert.equal(stats['suite:regression:test/main'].runs, before + 1, 'the selected target was recorded')
    assert.equal(stats['suite:regression:test/other'].unseenFullRuns ?? 0, 0, 'the unselected one is not counted as unseen by a full run')
  })
})

describe('F11.7 a test the selector missed', () => {
  test('the try is accepted on its selected test, the batch reverts it with the failing test, selection.miss is journaled; the third miss makes one repair task', async () => {
    const { project } = await selecting()
    await project.addTask(task('breaks'))
    for (let round = 1; round <= 3; round += 1) {
      assert.equal(await project.tick(), 0)
      const batch = project.events('batch.result').at(-1)
      assert.equal(batch.culprit, 'breaks', `round ${round}`)
      assert.deepEqual(batch.reverted, ['breaks'])
      assert.equal(project.task('breaks').status, 'ready')
      assert.match(project.task('breaks').attempts.at(-1).feedback ?? '', /test\/other/)
      const miss = project.events('selection.miss').at(-1)
      assert.deepEqual([miss.taskId, miss.tests, miss.count, miss.changed], ['breaks', ['test/other'], round, ['src/break.txt', 'src/fix.txt']])
    }
    const repairs = project.ctx.journal.read().filter((event) => event.type === 'task.created' && event.origin === 'steward')
    assert.equal(repairs.length, 1, 'one task, not three')
    assert.ok(repairs[0].seq > project.events('batch.result').at(-1).seq, 'asked for after the revert, on a green line')
    const repair = project.task(repairs[0].taskId)
    assert.equal(repair.finding.kind, 'selector')
    // Admitted (its check fails today); steward tasks follow plan.approval, "human" by default.
    assert.equal(repair.status, 'proposed')
    assert.match(repair.check.cmd, /selector-check\.mjs --select 'node tools\/select\.mjs' --case src\/break\.txt,src\/fix\.txt=test\/other$/, 'one case per distinct miss')
  })

  test('the repair rewrites the selector, not a test: no reviewer and no kill set are asked of it, and its own check accepts it', async () => {
    const { project } = await selecting({ worker: REPAIRING })
    await project.addTask(task('breaks'))
    for (let round = 1; round <= 3; round += 1) assert.equal(await project.tick(), 0)
    const [created] = project.ctx.journal.read().filter((event) => event.type === 'task.created' && event.origin === 'steward')
    const id = created.taskId
    assert.equal(project.task(id).status, 'proposed', 'admitted with no verifier and no kill set')
    assert.deepEqual(project.task(id).preserve ?? [], [])
    // The broken task waits, so that the next try is the repair's.
    assert.equal(ratchet(project, ['task', 'hold', 'breaks', 'the selector first']).code, 0)
    assert.equal(ratchet(project, ['task', 'approve', id]).code, 0)
    assert.equal(await project.tick(), 0)
    const repaired = project.task(id)
    assert.equal(repaired.status, 'accepted', JSON.stringify(repaired.attempts.at(-1)))
    const receipt = receiptOf(project, id)
    assert.equal(receipt.regression.state, 'pass')
    assert.equal(receipt.preservation, undefined, 'the selector catches no planted bug: there is nothing to preserve')
    assert.match((await project.ctx.git.readFile(repaired.accepted.commit, 'tools/select.mjs')).data.toString('utf8'), /console\.log\('test\/other'\)/)
  })

  test('NX-7: more misses while the repair task is open make no second repair task; a note says why', async () => {
    const { project } = await selecting()
    await project.addTask(task('breaks'))
    for (let round = 1; round <= 6; round += 1) assert.equal(await project.tick(), 0, `round ${round}`)
    assert.equal(project.events('selection.miss').at(-1).count, 6, 'the sixth miss asked for a repair again')
    const repairs = project.ctx.journal.read().filter((event) => event.type === 'task.created' && event.origin === 'steward')
    assert.equal(repairs.length, 1, 'one repair task for one selector')
    assert.equal(project.task(repairs[0].taskId).status, 'proposed', 'still open')
    assert.match(ratchet(project, ['notes', '--json']).stdout, new RegExp(`no repair task[^"]*${repairs[0].taskId}`))
  })

  test('a change to no source that the gate deferred, and the batch then blames, is a miss too', async () => {
    const { project } = await selecting()
    await project.addTask({ id: 'docsbreak', priority: 1, check: { cmd: 'test -f docs/break.txt', timeoutSec: 30 } })
    assert.equal(await project.tick(), 0)
    assert.equal(project.events('batch.result').at(-1).culprit, 'docsbreak')
    const [miss] = project.events('selection.miss')
    assert.deepEqual([miss.taskId, miss.tests, miss.targets], ['docsbreak', ['test/other'], []])
  })

  test('a suite that names no tests (format exit): three misses leave a note, not a repair task it could not check', async () => {
    const { project } = await selecting({ format: 'exit' })
    await project.addTask(task('breaks'))
    for (let round = 1; round <= 3; round += 1) assert.equal(await project.tick(), 0)
    assert.deepEqual(project.events('selection.miss').map((event) => event.tests), [[], [], []])
    assert.equal(project.ctx.journal.read().filter((event) => event.type === 'task.created' && event.origin === 'steward').length, 0)
    assert.match(ratchet(project, ['notes', '--json']).stdout, /The suite names no tests/)
  })

  test('a map selector is the operator\'s file: three misses leave a note, not a task', async () => {
    const { project } = await selecting({ select: { map: [{ paths: ['src/**'], targets: ['test/main'] }], runner: ['test/suite.mjs'] } })
    await project.addTask(task('breaks'))
    for (let round = 1; round <= 3; round += 1) assert.equal(await project.tick(), 0)
    assert.equal(project.events('selection.miss').length, 3)
    assert.equal(project.ctx.journal.read().filter((event) => event.type === 'task.created' && event.origin === 'steward').length, 0)
    assert.match(ratchet(project, ['notes', '--json']).stdout, /selection map of project\.regression\.select missed tests 3 times/)
  })
})
