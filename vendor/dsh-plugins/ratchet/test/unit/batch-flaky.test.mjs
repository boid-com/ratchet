// RR-6: a batched run tells a flaky test from a change that broke the suite. From a previous run
// (28-29 Nov): a test whose time limit was tight under load failed on the tip and on one point of the search, so the
// run blamed a task that changed two documentation files; taking it out "did not repair the suite" because another
// load-sensitive test failed on code identical to code that had passed; and a day later a cached failure of that
// flake made the next run blame the same innocent, already merged task for a real regression elsewhere.
//
// The suite here counts its runs in a file outside the repository and fails "timing holds under load" on the runs
// it is told to, whatever the code: a flake on demand.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { batchOf } from '../../src/batch.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet-batch-flaky-')))
after(() => {
  cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

let projects = 0
/** A TAP suite that fails "timing holds under load" on its runs numbered in `flakyRuns`, and fails for any file saying bad. */
function suite(flakyRuns, audioRuns = []) {
  projects += 1
  const counter = join(scratch, `runs-${projects}`)
  return `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}
status=0
echo "TAP version 13"
i=0
for f in src/*.txt; do i=$((i+1)); echo "ok $i - $f is readable"; done
i=$((i+1))
case " ${flakyRuns.join(' ')} " in *" $n "*) echo "not ok $i - timing holds under load"; status=1;; *) echo "ok $i - timing holds under load";; esac
i=$((i+1))
case " ${audioRuns.join(' ')} " in *" $n "*) echo "not ok $i - audio keeps up under load"; status=1;; *) echo "ok $i - audio keeps up under load";; esac
i=$((i+1))
if grep -l bad src/*.txt >/dev/null 2>&1; then echo "not ok $i - no source file says bad"; status=1; else echo "ok $i - no source file says bad"; fi
echo "1..$i"
exit $status
`
}

const own = (id, priority) => ({ id, priority, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })
/** Fixes its task; the task named `breaker` also adds a file that breaks the suite, on its first attempt only. */
const worker = (breaker) => `write('src/' + TASK_ID + '.txt', 'fixed\\n')\nif (TASK_ID === ${JSON.stringify(breaker)} && bump(TASK_ID) === 1) write('src/bad.txt', 'bad\\n')`

async function batched({ flakyRuns, audioRuns = [], breaker = null, tasks = ['a', 'b', 'c'], redGreen = false }) {
  const project = await startProject({
    files: { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'src/c.txt': 'broken\n', 'test/suite.sh': suite(flakyRuns, audioRuns) },
    agents: { w: worker(breaker) },
    config: {
      project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', format: 'tap', schedule: 'batched', batch: { minutes: 60, accepted: tasks.length } } },
      tick: { maxAttempts: 3 },
    },
  })
  assert.equal(await project.tick(), 0, project.logs.join('\n')) // suite run 1: the starting point is green
  if (redGreen) {
    const state = loadState(project.ctx)
    const entry = state.baselines[state.batch.green]
    entry.state = 'fail'
    entry.run = 'fail'
    entry.exitCode = 1
    delete entry.passed['audio keeps up under load']
    entry.failed['audio keeps up under load'] = 1
    saveState(project.ctx, state)
  }
  for (const [i, id] of tasks.entries()) await project.addTask(own(id, i + 1))
  assert.equal(await project.tick(), 0, project.logs.join('\n'))
  const accepted = Object.fromEntries(project.events('integrate.result').map((event) => [event.taskId, event.to]))
  return { project, accepted, run: project.events('batch.result').at(-1) }
}

test('RR-6: a flaky test that fails on the tip and on a point of the search blames nobody; the tip is green on a second run', async () => {
  // Runs: 2 the tip (flaky), 3 the last green again, 4 a (flaky), 5 a again (passes), 6 b, 7 the tip again (passes).
  const { project, run } = await batched({ flakyRuns: [2, 4] })
  assert.equal(run.result, 'pass', JSON.stringify(run))
  assert.equal(run.culprit, null)
  assert.deepEqual(run.reverted, [])
  assert.match(run.summary, /when it was run again\. timing holds under load failed on one run and not on another of the same code/)
  assert.deepEqual([...new Set(run.flakes.map((flake) => flake.test))], ['timing holds under load'])
  for (const id of ['a', 'b', 'c']) assert.equal(project.task(id).status, 'accepted', id)
  assert.deepEqual(project.openEscalations(), [], 'no question for a person')
  assert.equal(batchOf(loadState(project.ctx)).green, run.tip)
  assert.ok(project.events('suite.flaky').length >= 1)
})

test('RR-6: a point of the search that loses only another test does not show the tip\'s failure (a stale or new flake there blames no one)', async () => {
  // c breaks the suite. Runs: 2 the tip (bad), 3 green again, 4 a (timing only: not the tip's failure), 5 b, 6 c again.
  const { project, accepted, run } = await batched({ flakyRuns: [4], breaker: 'c' })
  assert.equal(run.result, 'fail', JSON.stringify(run))
  assert.equal(run.culprit, 'c', 'the change that broke the suite, not the point where a flake struck')
  assert.equal(run.commit, accepted.c)
  assert.deepEqual(run.reverted, ['c'])
  assert.deepEqual(project.openEscalations(), [])
  assert.equal(project.task('b').status, 'accepted')
  assert.ok(run.flakes === undefined || run.flakes.every((flake) => flake.test === 'timing holds under load'))
})

test('RR-6: a culprit is blamed only when its failure shows twice; the second measurement is in the run', async () => {
  const { accepted, run } = await batched({ flakyRuns: [], breaker: 'b' })
  assert.equal(run.culprit, 'b')
  assert.equal(run.measured.filter((entry) => entry.commit === accepted.b && entry.state === 'fail').length, 2)
})

test('RR-6: the revert losing another test once is a flake when a second run does not lose it; the revert goes ahead', async () => {
  // b breaks the suite. Runs: 2 the tip, 3 green, 4 a, 5 b, 6 b again, 7 the revert (timing), 8 the revert again.
  const { project, run } = await batched({ flakyRuns: [7], breaker: 'b' })
  assert.equal(run.culprit, 'b', JSON.stringify(run))
  assert.deepEqual(run.reverted, ['b'])
  assert.equal(project.task('b').status, 'ready')
  assert.deepEqual(project.openEscalations(), [], 'no "taking it out did not repair the suite" question')
  assert.deepEqual(run.flakes.map((flake) => [flake.test, flake.how]), [['timing holds under load', 'rerun']])
  const green = loadState(project.ctx).baselines[run.revert]
  assert.equal(green.state, 'pass', 'green is judged by a run that lost nothing, not by the flaky one')
})

test('RR-6, RR-8: a revert whose tree the suite already passed on is not run again; that passing measurement is its own', async () => {
  // Two tasks; b, the tip, breaks the suite. Taking b out of the tip gives a's files exactly. Runs: 2 the tip, 3 green,
  // 4 a, 5 b again. Before RR-8 the revert was run too (6, here flaky) and then judged by a's passing measurement.
  const { project, accepted, run } = await batched({ flakyRuns: [6], breaker: 'b', tasks: ['a', 'b'] })
  assert.equal(run.culprit, 'b', JSON.stringify(run))
  assert.deepEqual(run.reverted, ['b'])
  assert.equal(project.git('rev-parse', `${run.revert}^{tree}`), project.git('rev-parse', `${accepted.a}^{tree}`))
  assert.equal(run.measured.length, 4, JSON.stringify(run.measured))
  assert.equal(run.measured.some((entry) => entry.commit === run.revert), false, 'the revert is not measured')
  assert.equal(run.flakes, undefined)
  assert.deepEqual(project.openEscalations(), [])
  const green = loadState(project.ctx).baselines[run.revert]
  assert.equal(green.state, 'pass', 'the passing measurement of the same code stands for the revert, and so for green')
  assert.deepEqual(Object.keys(green.failed ?? {}), [])
  const receipt = project.readState('batches', String(run.n), 'receipt.json')
  assert.deepEqual([receipt.regression.state, receipt.regression.same, receipt.regression.flaky], ['pass', accepted.a, undefined])
})

test('RR-6 (review): a tip whose two runs each lost a different test is not made green: no run of it lost nothing', async () => {
  // Runs: 2 the tip (timing), 3 green again, 4 a, 5 b, 6 the tip again (audio).
  const { project, run } = await batched({ flakyRuns: [2], audioRuns: [6] })
  assert.equal(run.result, 'fail', JSON.stringify(run))
  assert.equal(run.reason, 'flaky')
  assert.equal(run.culprit, null)
  assert.deepEqual(run.reverted, [])
  assert.match(run.summary, /different failures on two runs/)
  assert.notEqual(batchOf(loadState(project.ctx)).green, run.tip, 'green stays where the suite last passed cleanly')
  for (const id of ['a', 'b', 'c']) assert.equal(project.task(id).status, 'accepted', id)
})


test('a red TAP green cannot make a rollback with a persistent unrelated failure green', async () => {
  // The recorded green itself failed audio. The tip adds a second regression.
  // Removing the culprit cannot repair audio, so neither a rollback nor a green receipt is valid.
  const { project, run } = await batched({
    flakyRuns: [],
    audioRuns: Array.from({ length: 30 }, (_, index) => index + 2),
    breaker: 'b',
    redGreen: true,
  })
  assert.equal(run.result, 'fail', JSON.stringify(run))
  assert.equal(run.culprit, 'b', JSON.stringify(run))
  assert.deepEqual(run.reverted, [], JSON.stringify(run))
  assert.equal(run.revert, null)
  assert.ok(run.measured.some((measurement) => measurement.state === 'fail'), JSON.stringify(run))
  assert.notEqual(batchOf(loadState(project.ctx)).green, run.tip)
  assert.equal(project.task('b').status, 'accepted')
  assert.ok(project.openEscalations().length > 0)
})

test('a red TAP baseline is never promoted as a green batch', async () => {
  const { project, run } = await batched({
    flakyRuns: [],
    audioRuns: Array.from({ length: 30 }, (_, index) => index + 2),
    redGreen: true,
  })
  assert.notEqual(run.result, 'pass', JSON.stringify(run))
  assert.notEqual(batchOf(loadState(project.ctx)).green, run.tip)
  assert.deepEqual(run.reverted, [])
})
