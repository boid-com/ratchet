// Section 7.10: batched regression. The done gate defers the full suite; a batched run measures the
// accepted work, bisects a failure to the task that caused it, reverts that task on the integration
// branch and returns it to ready with the failing tests in its feedback; the invariant of section 7.5
// keeps holding. Also the pieces: due, judging, receipts, the reserved transition, reconciliation.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { batchDue, batchOf } from '../../src/batch.mjs'
import { DEFAULTS, validateConfig } from '../../src/config.mjs'
import { receiptCovers } from '../../src/gate.mjs'
import { checkInvariant, checkRefs } from '../../src/integrate.mjs'
import { canTransition, integrationRef, transitionTask } from '../../src/ledger.mjs'
import { computeMetrics } from '../../src/metrics.mjs'
import { baselineKey, changeState, judgeSuite } from '../../src/regression.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet-batch-test-')))
after(() => {
  cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

const EXIT_OK = 0

/** The project's full suite: one test per source file, and one that no source file says "bad". */
const SUITE = `for f in src/*.txt; do echo "ok - $f is readable"; done
if grep -l bad src/*.txt >/dev/null 2>&1; then
  echo "not ok - no source file says bad: $(grep -l bad src/*.txt | tr '\\n' ' ')"
  exit 1
fi
echo "ok - no source file says bad"
`
const FILES = {
  'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'src/c.txt': 'broken\n', 'src/d.txt': 'broken\n', 'test/keep.txt': 'kept\n', 'test/suite.sh': SUITE,
}
const own = (id, priority) => ({ id, priority, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })

/** Fixes its task; task b's first attempt also adds a file that breaks the full suite. */
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')\nif (TASK_ID === 'b' && bump('b') === 1) write('src/bad.txt', 'bad\\n')"

function batchedProject({ batch = { minutes: 60, accepted: 3 }, config = {}, cmd = 'sh test/suite.sh' } = {}) {
  return startProject({
    files: FILES,
    agents: { w: WORKER },
    config: {
      project: { protected: ['test/**'], regression: { cmd, schedule: 'batched', batch } },
      tick: { maxAttempts: 3 },
      ...config,
    },
  })
}

const tip = (project) => project.rev(project.ctx.config.integrationBranch)

async function tickOk(project) {
  const code = await project.tick()
  assert.equal(code, EXIT_OK, project.logs.join('\n'))
}

test('7.10 end to end: three tasks accepted without the suite; the batched run bisects to the one that broke it, reverts it and returns it to ready', async () => {
  const project = await batchedProject()
  const { ctx } = project

  // The first run measures the suite on the starting point: green.
  await tickOk(project)
  assert.equal(batchOf(loadState(ctx)).green, project.head)
  assert.deepEqual(project.events('batch.result').map((event) => event.result), ['pass'])

  await project.addTask(own('a', 1))
  await project.addTask(own('b', 2))
  await project.addTask(own('c', 3))
  await tickOk(project)

  // The done gate did not run the suite.
  const accepted = Object.fromEntries(project.events('integrate.result').map((event) => [event.taskId, event.to]))
  assert.deepEqual(Object.keys(accepted), ['a', 'b', 'c'])
  for (const id of ['a', 'b', 'c']) {
    const receipt = project.readState('evidence', id, '1', 'gate.json')
    assert.deepEqual([receipt.result, receipt.regression.state], ['pass', 'deferred'], id)
  }

  // The batched run of that tick: the suite fails on c's commit; b broke it.
  const [, run] = project.events('batch.result')
  assert.equal(run.result, 'fail')
  assert.equal(run.culprit, 'b')
  assert.equal(run.commit, accepted.b)
  assert.deepEqual(run.reverted, ['b'])
  assert.equal(run.tip, accepted.c)
  assert.equal(run.green, project.head)
  assert.match(run.summary, /^The full test suite failed after b \(fix b\); that change was taken back out/)
  // RR-6: the culprit's failure is measured a second time before it is blamed (b appears twice).
  assert.ok(run.measured.length <= 6, `a few measurements: ${JSON.stringify(run.measured)}`)
  assert.equal(run.measured.filter((entry) => entry.commit === accepted.b && entry.state === 'fail').length, 2, 'the culprit failed twice')
  const revert = run.revert
  assert.equal(tip(project), revert)
  assert.equal(project.git('rev-parse', `${revert}^`), accepted.c, 'the revert is a commit on the tip')
  assert.equal(project.show(revert, 'src/bad.txt'), null)
  assert.equal(project.show(revert, 'src/b.txt'), 'broken')
  assert.equal(project.show(revert, 'src/a.txt'), 'fixed')
  assert.equal(project.show(revert, 'src/c.txt'), 'fixed')

  // b is ready again with feedback naming the failing test; a and c stay accepted.
  const b = project.task('b')
  assert.equal(b.status, 'ready')
  assert.equal(b.statusReason, 'regression-batch')
  assert.equal(b.accepted, null)
  const last = b.attempts.at(-1)
  assert.equal(last.outcome, 'accepted')
  assert.deepEqual([last.reverted.batch, last.reverted.revert], [2, revert])
  assert.match(last.feedback, /^regression-batch: your change was accepted, then taken back out/)
  assert.match(last.feedback, /not ok - no source file says bad: src\/bad\.txt/)
  assert.equal(project.rev('ratchet/task/b'), null, 'its task ref is deleted')
  for (const id of ['a', 'c']) {
    assert.equal(project.task(id).status, 'accepted', id)
    assert.equal(project.rev(`ratchet/task/${id}`), project.task(id).accepted.commit)
  }
  assert.ok(project.events('task.status', 'b').some((event) => event.from === 'accepted' && event.to === 'ready' && event.reason === 'regression-batch'))

  // The revert has its own passing receipt; the invariant and the ref check hold.
  const receipt = project.readState('batches', '2', 'receipt.json')
  assert.deepEqual([receipt.kind, receipt.result, receipt.candidate, receipt.from, receipt.culprit], ['revert', 'pass', revert, accepted.c, 'b'])
  assert.equal(receipt.tree, project.git('rev-parse', `${revert}^{tree}`))
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
  assert.equal((await checkRefs(ctx)).ok, true)
  const state = loadState(ctx)
  assert.equal(state.integration, revert)
  assert.equal(state.integrating, null)
  assert.deepEqual({ ...batchOf(state), at: null }, { green: revert, at: null, acceptedSince: 0, failing: null, runs: 2 })
  assert.deepEqual(state.holds, [])
  assert.deepEqual(project.openEscalations(), [])
  const metrics = await computeMetrics(ctx)
  assert.equal(metrics.suite.lastPassCommit, revert)
  assert.equal(metrics.suite.failingSince, null)
  assert.equal(metrics.suite.lastRun.result, 'fail')

  // The next tick redoes b; its brief carries the feedback, and this time it does not break the suite.
  await tickOk(project)
  assert.equal(project.task('b').status, 'accepted')
  const brief = project.prompts('w').find((given) => given.task === 'b' && given.attempt === 2)
  assert.ok(brief !== undefined, 'b ran a second attempt')
  assert.match(brief.prompt, /not ok - no source file says bad/)
  assert.match(brief.prompt, /taken back out/)
  assert.equal(batchOf(loadState(ctx)).acceptedSince, 1)
  assert.equal(project.events('batch.result').length, 2, 'one accepted task is not enough for another run')
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
})

test('7.10 under the pipeline the batched run runs beside the attempts: work goes on while the suite runs', async () => {
  const slow = `sleep 0.4\n${SUITE}`
  const project = await startProject({
    files: { ...FILES, 'test/suite.sh': slow },
    agents: { w: WORKER },
    config: {
      project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', schedule: 'batched', batch: { minutes: 60, accepted: 3 } } },
      tick: { maxAttempts: 3 },
      parallel: { pipeline: true },
    },
  })
  const { ctx } = project
  await tickOk(project)
  await project.addTask(own('a', 1))
  await project.addTask(own('b', 2))
  await project.addTask(own('c', 3))
  await tickOk(project)
  assert.equal(project.events('batch.result').length, 1, 'not due at the start of that tick')
  await project.addTask(own('d', 4))
  await tickOk(project)

  const run = project.events('batch.result').at(-1)
  assert.deepEqual([run.result, run.culprit, run.reverted], ['fail', 'b', ['b']])
  const startD = project.events('attempt.start', 'd')[0]
  assert.ok(startD.seq < run.seq, 'd started while the suite ran')
  for (const id of ['a', 'c', 'd']) assert.equal(project.task(id).status, 'accepted', id)
  assert.equal(project.task('b').status, 'ready')
  // d was integrated before the revert (built on it) or after it (replayed onto it): either way both are in.
  assert.equal(project.tryGit('merge-base', '--is-ancestor', run.revert, tip(project)).code, 0)
  assert.equal(project.show(tip(project), 'src/bad.txt'), null)
  assert.equal(project.show(tip(project), 'src/d.txt'), 'fixed')
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
  assert.equal((await checkRefs(ctx)).ok, true)
})

test('7.10 a culprit that is already merged is not reverted: a note, one infra escalation with the output, and the baseline hold', async () => {
  const project = await batchedProject({ config: { tick: { maxAttempts: 2 } } })
  const { ctx } = project
  await tickOk(project)
  await project.addTask(own('a', 1))
  await project.addTask(own('b', 2))
  await project.addTask(own('c', 3))
  await tickOk(project)
  assert.deepEqual(['a', 'b', 'c'].map((id) => project.task(id).status), ['accepted', 'accepted', 'ready'])
  transitionTask(ctx, 'b', 'merged', { reason: 'acked', change: (task) => { task.review = { ackedAt: ctx.clock.iso() } } })
  await tickOk(project)

  const run = project.events('batch.result').at(-1)
  assert.deepEqual([run.result, run.culprit, run.reverted, run.revert, run.reason], ['fail', 'b', [], null, 'merged'])
  assert.match(run.summary, /already merged/)
  assert.equal(project.task('b').status, 'merged')
  assert.equal(project.task('c').status, 'accepted')
  assert.match(readFileSync(project.state('NOTES.md'), 'utf8'), /fix b\), which you have already merged/)
  const failing = batchOf(loadState(ctx)).failing
  assert.equal(failing.tip, tip(project))
  const [escalation] = project.openEscalations('infra')
  assert.equal(escalation.context.hold, 'baseline')
  assert.equal(escalation.context.reason, 'merged')
  assert.match(escalation.context.output, /no source file says bad/)

  // The next tick holds new work on the failing tip, without a second question.
  await project.addTask(own('d', 4))
  await tickOk(project)
  assert.ok(loadState(ctx).holds.some((hold) => hold.kind === 'baseline'))
  assert.equal(project.task('d').status, 'ready')
  assert.equal(project.openEscalations('infra').length, 1)
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
})

test('7.10 a suite the environment cannot pass: nothing is reverted, the hold rules apply, and it all clears by itself once the suite passes', async () => {
  // The environment is a file outside the repository that the test removes once it is "repaired".
  const flag = join(scratch, 'environment-broken')
  writeFileSync(flag, 'broken\n')
  const cmd = `if [ -f "${flag}" ]; then echo "not ok - the test database is not running"; exit 1; fi; sh test/suite.sh`
  const project = await batchedProject({ cmd, config: { tick: { maxAttempts: 1 } } })
  const { ctx } = project

  await project.addTask(own('a', 1))
  await tickOk(project)
  assert.equal(project.task('a').status, 'accepted', 'work runs: nothing measured the suite before the attempt')
  let run = project.events('batch.result').at(-1)
  assert.deepEqual([run.result, run.culprit, run.reverted, run.reason], ['fail', null, [], 'no-green'])
  const [escalation] = project.openEscalations('infra')
  assert.match(escalation.context.output, /the test database is not running/)
  assert.equal(escalation.context.batch, run.n)

  // The suite still fails: the baseline hold stops new work; no second question.
  await project.addTask(own('c', 2))
  await tickOk(project)
  assert.ok(loadState(ctx).holds.some((hold) => hold.kind === 'baseline'))
  assert.equal(project.task('c').status, 'ready')
  assert.equal(project.openEscalations('infra').length, 1)

  // Repaired: the hold clears, the question is resolved, work goes on, the suite is green again.
  rmSync(flag)
  await tickOk(project)
  assert.deepEqual(loadState(ctx).holds, [])
  assert.equal(project.task('c').status, 'accepted')
  assert.deepEqual(project.openEscalations(), [])
  assert.equal(project.escalations().filter((entry) => entry.kind === 'infra').length, 1, 'one question in all')
  run = project.events('batch.result').at(-1)
  assert.equal(run.result, 'pass')
  const batch = batchOf(loadState(ctx))
  assert.deepEqual([batch.green, batch.failing], [tip(project), null])
})

test('7.10 a revert interrupted after the ref moved is completed by reconciliation on the next tick', async () => {
  const project = await batchedProject({ batch: { minutes: 0, accepted: 9 } })
  const { ctx } = project
  await tickOk(project)
  await project.addTask(own('a', 1))
  await project.addTask(own('b', 2))
  await project.addTask(own('c', 3))
  await tickOk(project)
  const from = tip(project)
  const a = project.task('a').accepted.commit
  const b = project.task('b').accepted.commit

  // What a run does up to the compare-and-swap, then a crash.
  const merged = await ctx.git.mergeTree({ base: b, ours: from, theirs: a })
  const revert = await ctx.git.commitTree({ tree: merged.tree, parents: [from], message: 'revert b' })
  ctx.integrity.writeJson(join(ctx.stateDir, 'batches', '2', 'receipt.json'), { batch: 2, kind: 'revert', candidate: revert, tree: merged.tree, result: 'pass' })
  changeState(ctx, null, (state) => {
    state.batch = { ...batchOf(state), runs: 1 }
    state.integrating = {
      taskId: null, attempt: null, from, to: revert, receipt: 'batches/2/receipt.json', replayed: false, batch: 2, reverted: ['b'],
      feedback: { b: 'regression-batch: FEEDBACK-MARKER' }, report: { tip: from, green: project.head, culprit: 'b', commit: b, measured: [], summary: 'x' },
    }
  })
  await ctx.git.updateRef(integrationRef(ctx.config), revert, from)
  // Halfway through finishing: the task is back to ready, its ref not yet deleted. The ref check agrees.
  transitionTask(ctx, 'b', 'ready', { reason: 'regression-batch', by: 'regression-batch', change: (task) => { task.accepted = null } })
  assert.equal((await checkRefs(ctx)).ok, true)

  await tickOk(project)
  const [event] = project.events('batch.result').filter((entry) => entry.n === 2)
  assert.deepEqual([event.reconciled, event.revert, event.reverted, event.culprit], [true, revert, ['b'], 'b'])
  const kinds = project.journal().map((entry) => (entry.type === 'batch.result' ? 'batch.result' : entry.type === 'attempt.start' ? `attempt.start:${entry.taskId}` : null)).filter(Boolean)
  assert.deepEqual(kinds.slice(-2), ['batch.result', 'attempt.start:b'], 'completed at the start of the tick, before b was dispatched again')
  // The tick then redid b on top of the revert: a new accepted commit, and its ref.
  const b2 = project.task('b')
  assert.equal(b2.status, 'accepted')
  assert.notEqual(b2.accepted.commit, b)
  assert.equal(project.rev('ratchet/task/b'), b2.accepted.commit)
  const state = loadState(ctx)
  assert.equal(state.integrating, null)
  assert.equal(project.git('rev-parse', `${b2.accepted.commit}^`), revert)
  assert.deepEqual([batchOf(state).green, batchOf(state).acceptedSince], [revert, 1])
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
})

test('7.10 batchDue: green, the two triggers, and a failing tip measured again', () => {
  const now = Date.parse('2026-11-16T12:00:00.000Z')
  const config = (regression = {}) => ({ project: { setup: { cmd: '' }, regression: { ...DEFAULTS.project.regression, cmd: 'npm test', schedule: 'batched', ...regression } } })
  const ctx = (regression) => ({ config: config(regression), clock: { now: () => new Date(now) } })
  const minutesAgo = (m) => new Date(now - m * 60000).toISOString()
  const state = (batch, integration = 'T') => ({ integration, baselines: {}, holds: [], ...(batch === undefined ? {} : { batch }) })
  assert.equal(batchDue(ctx(), { state: state(undefined) }), true, 'no green yet')
  assert.equal(batchDue(ctx({ schedule: 'every-attempt' }), { state: state(undefined) }), false)
  assert.equal(batchDue(ctx({ cmd: '' }), { state: state(undefined) }), false, 'no suite')
  const green = (over) => ({ green: 'G', at: minutesAgo(10), acceptedSince: 1, failing: null, runs: 1, ...over })
  assert.equal(batchDue(ctx(), { state: state(green()) }), false)
  assert.equal(batchDue(ctx(), { state: state(green(), 'G') }), false, 'nothing new since green')
  assert.equal(batchDue(ctx(), { state: state(green({ acceptedSince: 5 })) }), true)
  assert.equal(batchDue(ctx(), { state: state(green({ at: minutesAgo(60) })) }), true)
  assert.equal(batchDue(ctx({ batch: { minutes: 0, accepted: 5 } }), { state: state(green({ at: minutesAgo(600) })) }), false, 'minutes 0 is off')
  const failing = green({ failing: { tip: 'T', at: minutesAgo(5) } })
  assert.equal(batchDue(ctx(), { state: state(failing) }), false, 'the failing tip, not measured again')
  assert.equal(batchDue(ctx(), { state: state(failing, 'U') }), true, 'another tip')
  const measured = (minutes, key = baselineKey(ctx().config)) => ({ ...state(failing), baselines: { T: { state: 'fail', at: minutesAgo(minutes), key } } })
  assert.equal(batchDue(ctx(), { state: measured(1) }), true, 'the failing tip measured again since')
  assert.equal(batchDue(ctx(), { state: measured(10) }), false, 'measured before the run that left it failing')
  assert.equal(batchDue(ctx(), { state: measured(1, 'another configuration') }), false, 'a measurement of another configuration counts for nothing')
})

test('7.10 judgeSuite: acceptable and nothing lost against green, by format', () => {
  const entry = (over) => ({ state: 'pass', run: 'pass', exitCode: 0, passCount: null, passed: null, failed: null, format: 'exit', detail: '', ...over })
  assert.equal(judgeSuite(entry(), null).state, 'pass')
  assert.equal(judgeSuite(entry({ state: 'fail', run: 'fail', exitCode: 1 }), entry()).state, 'fail')
  assert.equal(judgeSuite(entry({ state: 'undetermined', run: 'undetermined' }), entry()).state, 'undetermined')
  assert.equal(judgeSuite(null, entry()).state, 'undetermined')
  const count = (n) => entry({ format: 'count', passCount: n })
  assert.equal(judgeSuite(count(10), count(10)).state, 'pass')
  assert.equal(judgeSuite(count(9), count(10)).state, 'fail')
  const tap = (passed, failed = {}, run = 'pass') => entry({ format: 'tap', state: run, run, passed, failed, passCount: Object.values(passed).reduce((a, b) => a + b, 0) })
  assert.equal(judgeSuite(tap({ x: 1, y: 1 }), tap({ x: 1, y: 1 })).state, 'pass')
  const lost = judgeSuite(tap({ x: 1 }, { y: 1 }, 'fail'), tap({ x: 1, y: 1 }))
  assert.deepEqual([lost.state, lost.lost], ['fail', ['y']])
  assert.equal(judgeSuite(tap({ x: 1 }, { y: 1 }, 'fail'), tap({ x: 1 }, { y: 1 }, 'fail')).state, 'pass', 'a test that already failed on green is not lost')
  assert.equal(judgeSuite(tap({ x: 1 }, { y: 1 }, 'fail'), null).state, 'pass', 'without green, acceptable is enough')
})

test('7.10 receipts: a deferred regression passes; any other step that did not pass does not', () => {
  const receipt = (over) => ({ result: 'pass', tree: 't', setup: { state: 'pass' }, check: { state: 'pass' }, extraChecks: [], regression: { state: 'deferred' }, ...over })
  assert.equal(receiptCovers(receipt(), 't'), true)
  assert.equal(receiptCovers(receipt({ regression: { state: 'skipped' } }), 't'), true)
  assert.equal(receiptCovers(receipt(), 'other'), false)
  assert.equal(receiptCovers(receipt({ regression: { state: 'fail' } }), 't'), false)
  assert.equal(receiptCovers(receipt({ check: { state: 'deferred' } }), 't'), false, 'only the regression step can be deferred')
  assert.equal(receiptCovers(receipt({ extraChecks: [{ id: 'X', state: 'undetermined' }] }), 't'), false)
  assert.equal(receiptCovers({ result: 'pass', tree: 't' }, 't'), true, 'a receipt with no step entries')
})

test('7.10 the reserved transition: only a batched run takes accepted back to ready', () => {
  assert.equal(canTransition('accepted', 'ready', { by: 'regression-batch' }), true)
  assert.equal(canTransition('accepted', 'ready'), false)
  assert.equal(canTransition('accepted', 'ready', { by: 'human' }), false)
  assert.equal(canTransition('merged', 'ready', { by: 'regression-batch' }), false)
  assert.equal(canTransition('accepted', 'merged', { by: 'regression-batch' }), false)
  assert.equal(canTransition('accepted', 'merged'), true)
})

test('4 config: project.regression.schedule and batch', () => {
  const config = validateConfig({ version: 1, verification: { mode: 'off' } })
  assert.deepEqual([config.project.regression.schedule, config.project.regression.batch], ['every-attempt', { minutes: 60, accepted: 5 }])
  const off = { mode: 'off' }
  const batched = validateConfig({ version: 1, verification: off, project: { regression: { schedule: 'batched', batch: { accepted: 0 } } } }).project.regression
  assert.deepEqual(batched.batch, { minutes: 60, accepted: 0 })
  const refused = (regression, pattern) => assert.throws(() => validateConfig({ version: 1, verification: off, project: { regression } }), (error) => error.code === 'E_CONFIG' && pattern.test(error.message))
  refused({ schedule: 'hourly' }, /project\.regression\.schedule/)
  refused({ schedule: 'batched', batch: { minutes: 0, accepted: 0 } }, /project\.regression\.batch: minutes and accepted are both 0/)
  refused({ batch: { minutes: -1 } }, /project\.regression\.batch\.minutes/)
  assert.equal(validateConfig({ version: 1, verification: off, project: { regression: { batch: { minutes: 0, accepted: 0 } } } }).project.regression.schedule, 'every-attempt', 'both 0 is fine while not batched')
})

test('7.10 every-attempt (the default) is unchanged: the gate runs the suite and no batched run is due', async () => {
  const project = await startProject({ files: FILES, agents: { w: WORKER }, config: { project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh' } } } })
  await project.addTask(own('a', 1))
  await tickOk(project)
  const receipt = project.readState('evidence', 'a', '1', 'gate.json')
  assert.equal(receipt.regression.state, 'pass')
  assert.deepEqual(project.events('batch.result'), [])
  assert.equal(loadState(project.ctx).batch, undefined)
  assert.equal((await computeMetrics(project.ctx)).suite, undefined)
  assert.ok(!existsSync(project.state('batches')))
})
