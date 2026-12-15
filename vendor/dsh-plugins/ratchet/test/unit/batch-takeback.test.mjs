// RR-8: a batched run takes back out only the accepted tasks it has to. From a previous run (29 Nov, batch
// 79): the suite was rightly bisected to T0272, but taking its change out alone conflicted in docs/stage-status.md,
// which T0273 had appended to right after it; so the run took out everything from T0272 to the tip, and nine tasks
// that had passed review, eight of which touched none of T0272's files, were redone (one failed for good).
//
// Here the culprit `b` breaks the suite and appends to docs/status.md; a later task appends to it too (the conflict);
// other later tasks touch only their own files and must stay accepted.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { checkInvariant, checkRefs } from '../../src/integrate.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet-batch-takeback-')))
after(() => {
  cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

let projects = 0
/**
 * A TAP suite: each source file is readable, no source file says bad, "c works with b" (a src/c.txt that says it uses
 * b needs src/b.txt fixed: a dependency that no file of the two shares), and "timing holds" and "audio keeps up",
 * which fail on the runs numbered in `flakyRuns` and `audioRuns` whatever the code. The runs are counted in `counter`,
 * outside the repository. `first`: shell
 * lines run before the tests; `slowFrom`: from that run on, each takes a second longer.
 */
function suite(counter, { flakyRuns = [], audioRuns = [], first = '', slowFrom = 0 } = {}) {
  return `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}
${slowFrom > 0 ? `if [ $n -ge ${slowFrom} ]; then sleep 1; fi` : ''}
${first}
status=0
echo "TAP version 13"
i=0
for f in src/*.txt; do i=$((i+1)); echo "ok $i - $f is readable"; done
i=$((i+1))
if grep -l bad src/*.txt >/dev/null 2>&1; then echo "not ok $i - no source file says bad"; status=1; else echo "ok $i - no source file says bad"; fi
i=$((i+1))
if grep -qx 'uses b' src/c.txt && ! grep -qx fixed src/b.txt; then echo "not ok $i - c works with b"; status=1; else echo "ok $i - c works with b"; fi
i=$((i+1))
case " ${flakyRuns.join(' ')} " in *" $n "*) echo "not ok $i - timing holds"; status=1;; *) echo "ok $i - timing holds";; esac
i=$((i+1))
case " ${audioRuns.join(' ')} " in *" $n "*) echo "not ok $i - audio keeps up"; status=1;; *) echo "ok $i - audio keeps up";; esac
echo "1..$i"
exit $status
`
}
const IDS = ['a', 'b', 'c', 'd', 'e']
const files = (counter, options) => ({ ...Object.fromEntries(IDS.map((id) => [`src/${id}.txt`, 'broken\n'])), 'docs/status.md': '# status\n', 'test/suite.sh': suite(counter, options) })

/**
 * Each task fixes its own file. By `plan[id]`: `log` appends "<id> done" to docs/status.md and `notes` to docs/notes.md
 * (made when missing); `uses` adds the line "uses <task>" to its file; `breaks` adds a file that breaks the suite, on
 * the first attempt only; `afterRun` waits until the suite has started that run (`counter`).
 */
const worker = (plan, counter) => `const plan = ${JSON.stringify(plan)}[TASK_ID] ?? {}
const runs = () => Number(fs.existsSync(${JSON.stringify(counter)}) ? fs.readFileSync(${JSON.stringify(counter)}, 'utf8') : 0)
while (plan.afterRun && runs() < plan.afterRun) await sleep(50)
const append = (file) => write(file, (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '') + TASK_ID + ' done\\n')
write('src/' + TASK_ID + '.txt', 'fixed\\n' + (plan.uses ? 'uses ' + plan.uses + '\\n' : ''))
if (plan.log) append('docs/status.md')
if (plan.notes) append('docs/notes.md')
if (plan.breaks && bump(TASK_ID) === 1) write('src/bad.txt', 'bad\\n')`

const own = (id, priority, extra = {}) => ({ id, priority, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 }, ...extra })
const tip = (project) => project.rev(project.ctx.config.integrationBranch)

async function tickOk(project) {
  assert.equal(await project.tick(), 0, project.logs.join('\n'))
}

/** A batched project whose first tick (suite run 1) makes the starting point green. */
async function batched({ plan, accepted, suite: options = {}, config = {} }) {
  projects += 1
  const counter = join(scratch, `runs-${projects}`)
  const project = await startProject({
    files: files(counter, options),
    agents: { w: worker(plan, counter) },
    config: {
      project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', format: 'tap', schedule: 'batched', batch: { minutes: 60, accepted } } },
      tick: { maxAttempts: 5 },
      ...config,
    },
  })
  await tickOk(project)
  assert.deepEqual(project.events('batch.result').map((event) => event.result), ['pass'])
  return project
}

/** The tasks, accepted in this order in one tick, and that tick's batched run. */
async function acceptAll(project, tasks) {
  for (const [i, [id, extra]] of tasks.entries()) await project.addTask(own(id, i + 1, extra))
  await tickOk(project)
  const accepted = Object.fromEntries(project.events('integrate.result').map((event) => [event.taskId, event.to]))
  for (const [id] of tasks) assert.ok(accepted[id] !== undefined, `${id} was accepted`)
  return { accepted, run: project.events('batch.result').at(-1) }
}

async function holdsTogether(project) {
  assert.deepEqual(await checkInvariant(project.ctx), { ok: true, violations: [] })
  assert.equal((await checkRefs(project.ctx)).ok, true)
}

test('RR-8 the incident: the culprit and the one later task whose change conflicts with it come out; the unrelated later tasks stay accepted', async () => {
  const project = await batched({ plan: { b: { breaks: true, log: true }, c: { log: true } }, accepted: 5 })
  const { accepted, run } = await acceptAll(project, [['a'], ['b'], ['c'], ['d'], ['e']])

  assert.deepEqual([run.result, run.culprit, run.commit], ['fail', 'b', accepted.b])
  assert.deepEqual(run.reverted, ['b', 'c'], 'before RR-8: b, c, d and e')
  assert.deepEqual(run.takeBack, { scope: 'smallest', because: [{ task: 'c', why: 'overlap', of: 'b', paths: ['docs/status.md'] }], kept: ['d', 'e'] })
  assert.equal(run.summary, 'The full test suite failed after b (fix b); it and 1 later change (c), which could not stay without it, were taken back out and will be redone. The 2 other later changes stay.')

  // The revert is one commit on the tip: b's and c's changes are gone, a's, d's and e's are there.
  const revert = run.revert
  assert.equal(tip(project), revert)
  assert.equal(project.git('rev-parse', `${revert}^`), accepted.e)
  assert.equal(project.show(revert, 'src/bad.txt'), null)
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map((id) => project.show(revert, `src/${id}.txt`)), ['fixed', 'broken', 'broken', 'fixed', 'fixed'])
  assert.equal(project.show(revert, 'docs/status.md'), '# status')

  for (const id of ['b', 'c']) {
    const task = project.task(id)
    assert.deepEqual([task.status, task.statusReason, task.accepted], ['ready', 'regression-batch', null], id)
    assert.equal(project.rev(`ratchet/task/${id}`), null, id)
  }
  for (const id of ['a', 'd', 'e']) {
    assert.equal(project.task(id).status, 'accepted', id)
    assert.equal(project.rev(`ratchet/task/${id}`), accepted[id], id)
  }
  // Each brief says why: the culprit's names the lost test; c's names the file it shares with b.
  assert.match(project.task('b').attempts.at(-1).feedback, /failed from your change on[\s\S]*no source file says bad/)
  assert.match(project.task('c').attempts.at(-1).feedback, /failed from an earlier change \(b\) on; your change and that change both change docs\/status\.md, so it could not be taken out without yours\./)

  // The receipt records the same; the revert's suite run passed, and it is green.
  const receipt = project.readState('batches', String(run.n), 'receipt.json')
  assert.deepEqual([receipt.kind, receipt.result, receipt.candidate, receipt.reverted], ['revert', 'pass', revert, ['b', 'c']])
  assert.deepEqual(receipt.takeBack, run.takeBack)
  assert.equal(receipt.regression.same, undefined, 'a tree never measured before is measured')
  assert.ok(run.measured.some((entry) => entry.commit === revert && entry.state === 'pass'))
  assert.equal(loadState(project.ctx).batch.green, revert)
  await holdsTogether(project)

  // The next tick redoes b and c on top of the revert; the suite passes.
  await tickOk(project)
  for (const id of IDS) assert.equal(project.task(id).status, 'accepted', id)
  await holdsTogether(project)
})

test('RR-10 with the file append-only, later tasks that added to it after the culprit stay accepted, and their additions stay in it', async () => {
  // The incident above, with docs/status.md in parallel.appendOnlyPaths: c and e added their lines after b's. Taking b's
  // line out from under theirs is no overlap (live run, 30 Nov: T0294 was taken back for sharing docs/stage-status.md).
  const project = await batched({ plan: { b: { breaks: true, log: true }, c: { log: true }, e: { log: true } }, accepted: 5, config: { parallel: { appendOnlyPaths: ['docs/status.md'] } } })
  const { accepted, run } = await acceptAll(project, [['a'], ['b'], ['c'], ['d'], ['e']])

  assert.deepEqual([run.result, run.culprit, run.commit], ['fail', 'b', accepted.b])
  assert.deepEqual(run.reverted, ['b'], 'before RR-10: b and c')
  assert.deepEqual(run.takeBack, { scope: 'smallest', because: [], kept: ['c', 'd', 'e'] })
  assert.equal(project.show(accepted.e, 'docs/status.md'), '# status\nb done\nc done\ne done')
  assert.equal(project.show(run.revert, 'docs/status.md'), '# status\nc done\ne done', "b's line is gone, the later ones are kept in order")
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map((id) => project.show(run.revert, `src/${id}.txt`)), ['fixed', 'broken', 'fixed', 'fixed', 'fixed'])
  assert.equal(project.show(run.revert, 'src/bad.txt'), null)
  for (const id of ['a', 'c', 'd', 'e']) assert.equal(project.task(id).status, 'accepted', id)
  // The revert was measured before it landed, as any take-back is.
  assert.ok(run.measured.some((entry) => entry.commit === run.revert && entry.state === 'pass'))
  await holdsTogether(project)

  // b is redone on the revert and adds its line again, after the others.
  await tickOk(project)
  assert.equal(project.task('b').status, 'accepted')
  assert.equal(project.show(tip(project), 'docs/status.md'), '# status\nc done\ne done\nb done')
  await holdsTogether(project)
})

test('RR-8 a later task that names one taken out in its deps is taken out with it, though their files differ, and so on', async () => {
  const project = await batched({ plan: { b: { breaks: true } }, accepted: 5 })
  const { run } = await acceptAll(project, [['a'], ['b'], ['c', { deps: ['b'] }], ['d', { deps: ['c'] }], ['e']])

  assert.equal(run.culprit, 'b')
  assert.deepEqual(run.reverted, ['b', 'c', 'd'], 'before RR-8: b alone, and c and d stayed accepted without the code they need')
  assert.deepEqual(run.takeBack, { scope: 'smallest', because: [{ task: 'c', why: 'deps', of: 'b' }, { task: 'd', why: 'deps', of: 'c' }], kept: ['e'] })
  assert.match(project.task('c').attempts.at(-1).feedback, /your task needs b, which was taken out, so yours was taken out too\./)
  assert.match(project.task('d').attempts.at(-1).feedback, /your task needs c, which was taken out with it, so yours was taken out too\./)
  assert.match(run.summary, /it and 2 later changes \(c, d\), which could not stay without it, were taken back out and will be redone\. The other later change stays\.$/)
  assert.equal(project.task('e').status, 'accepted')
  await holdsTogether(project)
})

test('RR-8 overlaps cascade: a task taken out with the culprit takes out the later task whose change conflicts with its own', async () => {
  // c conflicts with b in docs/status.md and makes docs/notes.md; d appends to docs/notes.md right after c.
  const project = await batched({ plan: { b: { breaks: true, log: true }, c: { log: true, notes: true }, d: { notes: true } }, accepted: 4 })
  const { run } = await acceptAll(project, [['b'], ['c'], ['d'], ['e']])

  assert.deepEqual(run.reverted, ['b', 'c', 'd'], JSON.stringify(run))
  assert.deepEqual(run.takeBack.because, [
    { task: 'c', why: 'overlap', of: 'b', paths: ['docs/status.md'] },
    { task: 'd', why: 'overlap', of: 'c', paths: ['docs/notes.md'] },
  ])
  assert.deepEqual(run.takeBack.kept, ['e'])
  assert.match(project.task('d').attempts.at(-1).feedback, /your change and c, which was taken out with it, both change docs\/notes\.md/)
  assert.equal(project.show(run.revert, 'docs/notes.md'), null)
  assert.equal(project.show(run.revert, 'src/e.txt'), 'fixed')
  await holdsTogether(project)
})

test('RR-8 a smaller take-back that does not repair the suite gives way to everything from the culprit on, whose tree passed before', async () => {
  // c uses b without sharing a file and without saying so: taking b out alone comes out cleanly, but "c works with b"
  // then fails on two runs. Before RR-8 nothing was taken out and a person was asked.
  const project = await batched({ plan: { b: { breaks: true }, c: { uses: 'b' } }, accepted: 4 })
  const { accepted, run } = await acceptAll(project, [['a'], ['b'], ['c'], ['d']])

  assert.equal(run.culprit, 'b', JSON.stringify(run))
  assert.deepEqual(run.reverted, ['b', 'c', 'd'])
  const { tried, ...takeBack } = run.takeBack
  assert.deepEqual(takeBack, { scope: 'range', because: [{ task: 'c', why: 'range' }, { task: 'd', why: 'range' }], kept: [] })
  assert.deepEqual(tried.reverted, ['b'])
  assert.match(tried.detail, /^the suite does not pass with only b taken out \(.*c works with b fails on two runs\)$/)
  assert.equal(run.summary, 'The full test suite failed after b (fix b); taking out only b did not repair it, so it and 2 later changes (c, d) were taken back out and will be redone.')
  assert.match(project.task('d').attempts.at(-1).feedback, /taking out only the changes that had to come out with it did not repair the suite, so every change after it was taken out, yours too\./)

  // The smaller revert was measured twice; the range has a's tree, which passed in the search: it is not run again.
  assert.equal(run.measured.filter((entry) => entry.commit === tried.revert).length, 2)
  assert.equal(run.measured.some((entry) => entry.commit === run.revert), false)
  assert.equal(project.git('rev-parse', `${run.revert}^{tree}`), project.git('rev-parse', `${accepted.a}^{tree}`))
  const receipt = project.readState('batches', String(run.n), 'receipt.json')
  assert.equal(receipt.regression.same, accepted.a)
  assert.deepEqual(receipt.takeBack, run.takeBack)
  assert.equal(tip(project), run.revert)
  assert.equal(loadState(project.ctx).baselines[run.revert].state, 'pass', 'green is judged by the passing run of the same code')
  assert.deepEqual(project.openEscalations(), [])
  await holdsTogether(project)
})

/** What an operator does: a commit by hand onto the integration branch, accepted with `trust` (FLOW.md F15.2). */
async function trustedHandCommit(project, files) {
  const parent = tip(project)
  const { tree } = await project.ctx.git.buildCommit({ base: parent, parents: [parent], files, message: 'by hand' })
  const env = { ...process.env, GIT_AUTHOR_NAME: 'contributor', GIT_AUTHOR_EMAIL: 'contributor@example.invalid', GIT_COMMITTER_NAME: 'contributor', GIT_COMMITTER_EMAIL: 'contributor@example.invalid' }
  const commit = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', 'by hand'], { cwd: project.dir, env, encoding: 'utf8' }).trim()
  project.git('update-ref', integrationRef(project.ctx.config), commit, parent)
  const file = project.state('state.json')
  writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), integration: commit }, null, 2)}\n`)
  const trusted = project.run(['trust'])
  assert.equal(trusted.code, 0, trusted.stderr)
  return commit
}

/** b, then a commit by hand, then c (which conflicts with b in docs/status.md) and d. */
async function withHandCommit(handFiles) {
  const project = await batched({ plan: { b: { breaks: true, log: true }, c: { log: true } }, accepted: 3 })
  await project.addTask(own('b', 1))
  await tickOk(project)
  assert.equal(project.task('b').status, 'accepted')
  const hand = await trustedHandCommit(project, handFiles(project))
  const { accepted, run } = await acceptAll(project, [['c'], ['d']])
  return { project, hand, accepted, run }
}

test('RR-8 later work that is not a task\'s stays when it does not overlap: the smaller take-back goes ahead (before, the range refused it)', async () => {
  const { project, hand, run } = await withHandCommit(() => ({ 'docs/notes.md': 'a note by hand\n' }))
  assert.equal(run.culprit, 'b', JSON.stringify(run))
  assert.deepEqual(run.reverted, ['b', 'c'])
  assert.deepEqual(run.takeBack.kept, ['d'])
  assert.equal(project.tryGit('merge-base', '--is-ancestor', hand, run.revert).code, 0, 'the commit by hand stays')
  assert.equal(project.show(run.revert, 'docs/notes.md'), 'a note by hand')
  assert.equal(project.task('d').status, 'accepted')
  await holdsTogether(project)
})

test('RR-8 later work that is not a task\'s and changes the culprit\'s file: nothing is taken out, the branch is left as it was', async () => {
  // The hand commit appends to docs/status.md right after b: no task's change explains that conflict.
  const { project, run } = await withHandCommit((p) => ({ 'docs/status.md': `${p.show(tip(p), 'docs/status.md')}\nby hand\n` }))
  assert.equal(run.culprit, 'b', JSON.stringify(run))
  assert.deepEqual([run.result, run.reverted, run.revert, run.reason], ['fail', [], null, 'revert'])
  assert.equal(tip(project), run.tip, 'no revert landed, and no part of one')
  for (const id of ['b', 'c', 'd']) assert.equal(project.task(id).status, 'accepted', id)
  const [question] = project.openEscalations('infra')
  assert.match(question.context.detail, /^the change of b conflicts with later work, which includes [0-9a-f]{40}, not the work of a task$/)
  await holdsTogether(project)
})

test('RR-8 a smaller take-back whose run is undetermined decides nothing: nothing is taken out, the range is not tried', async () => {
  // The suite cannot run on the tree with b's change out and c's in, which only the smaller take-back has.
  const first = 'if grep -qx broken src/b.txt && grep -qx fixed src/c.txt; then echo "Killed"; exit 137; fi'
  const project = await batched({ plan: { b: { breaks: true } }, accepted: 4, suite: { first } })
  const { run } = await acceptAll(project, [['a'], ['b'], ['c'], ['d']])

  assert.deepEqual([run.result, run.culprit, run.reverted, run.revert, run.reason], ['fail', 'b', [], null, 'revert'], JSON.stringify(run))
  for (const id of ['a', 'b', 'c', 'd']) assert.equal(project.task(id).status, 'accepted', id)
  const [question] = project.openEscalations('infra')
  assert.match(question.context.detail, /^the suite does not pass without that change either \(undetermined: /)
  await holdsTogether(project)
})

test('RR-8 a smaller take-back losing one of the tip\'s tests once is measured again; when that does not hold it lands, and the range is not taken', async () => {
  // Runs: 1 green; 2 the tip (bad, and timing: both are the tip's tests); 3 green again; 4 b; 5 a; 6 b again; 7 the
  // revert of b alone (timing); 8 the revert again (nothing lost).
  const project = await batched({ plan: { b: { breaks: true } }, accepted: 4, suite: { flakyRuns: [2, 7] } })
  const { run } = await acceptAll(project, [['a'], ['b'], ['c'], ['d']])

  assert.equal(run.culprit, 'b', JSON.stringify(run))
  assert.deepEqual(run.reverted, ['b'], 'before the review: b, c and d, on one flaky run')
  assert.deepEqual(run.takeBack, { scope: 'smallest', because: [], kept: ['c', 'd'] })
  assert.equal(run.measured.filter((entry) => entry.commit === run.revert).length, 2)
  assert.ok(run.flakes.some((flake) => flake.test === 'timing holds' && flake.commit === run.revert && flake.how === 'rerun'), JSON.stringify(run.flakes))
  const receipt = project.readState('batches', String(run.n), 'receipt.json')
  assert.deepEqual([receipt.regression.state, receipt.regression.measured, receipt.regression.flaky], ['pass', 'fail', ['timing holds']])
  assert.equal(loadState(project.ctx).baselines[run.revert].state, 'pass', 'green is judged by the run that lost nothing')
  for (const id of ['c', 'd']) assert.equal(project.task(id).status, 'accepted', id)
  await holdsTogether(project)
})

test('RR-8 two runs of a smaller take-back that each lose a different test hold nothing: nothing is taken out, the range is not tried', async () => {
  // Runs as above, but the second run of the revert (8) loses another test: neither failure holds, and no run lost nothing.
  const project = await batched({ plan: { b: { breaks: true } }, accepted: 4, suite: { flakyRuns: [2, 7], audioRuns: [8] } })
  const { run } = await acceptAll(project, [['a'], ['b'], ['c'], ['d']])

  assert.equal(run.culprit, 'b', JSON.stringify(run))
  assert.deepEqual([run.result, run.reverted, run.revert, run.reason], ['fail', [], null, 'revert'], 'before the second review: b, c and d')
  assert.match(run.summary, /whether taking that change back out repairs it could not be told/)
  for (const id of ['a', 'b', 'c', 'd']) assert.equal(project.task(id).status, 'accepted', id)
  const [question] = project.openEscalations('infra')
  assert.match(question.context.detail, /each lost a different test \(timing holds; audio keeps up\); no run of it lost nothing/)
  await holdsTogether(project)
})

test('RR-8 under the pipeline a task integrated while the suite ran is known to the take-back: one that needs the culprit comes out with it', async () => {
  // The batched run is due at the start of the third tick and runs beside d's attempt. Runs: 2 the tip, 3 green again,
  // then the search, from which the run's records were read: d finishes once run 4 has started, and runs 4 (a), 5 (b)
  // and 6 (b again) take a second each, so d is integrated before the revert is built on the tip.
  const project = await batched({ plan: { b: { breaks: true }, d: { afterRun: 4 } }, accepted: 3, suite: { slowFrom: 4 }, config: { parallel: { pipeline: true } } })
  await acceptAll(project, [['a'], ['b'], ['c']])
  assert.equal(project.events('batch.result').length, 1, 'not due at the start of that tick')
  await project.addTask(own('d', 4, { deps: ['b'] }))
  await tickOk(project)

  const run = project.events('batch.result').at(-1)
  const [dIntegrated] = project.events('integrate.result', 'd')
  assert.ok(dIntegrated.seq < run.seq, 'd was integrated while the suite ran')
  assert.notEqual(run.tip, dIntegrated.to, 'the run measured the tip before d')
  assert.equal(project.git('rev-parse', `${run.revert}^`), dIntegrated.to, 'the revert is built on the tip with d')
  assert.deepEqual(run.reverted, ['b', 'd'], 'before the review: d stayed accepted, unknown to the take-back')
  // Under the pipeline a, b and c may be accepted in any order: the later ones are those integrated after b.
  const order = project.events('integrate.result').map((event) => event.taskId)
  const later = order.slice(order.indexOf('b') + 1).filter((id) => id !== 'd')
  assert.deepEqual(run.takeBack, { scope: 'smallest', because: [{ task: 'd', why: 'deps', of: 'b' }], kept: later })
  assert.equal(project.task('d').status, 'ready')
  await holdsTogether(project)
})

test('RR-8 a later task whose own change holds work no task made cannot be taken out: it stays, and the culprit alone comes out, as before', async () => {
  const project = await batched({ plan: { b: { breaks: true } }, accepted: 2 })
  await project.addTask(own('b', 1))
  await tickOk(project)
  // A commit by hand onto the branch, with no record of it (history from before FL-15), then c, which needs b.
  const parent = tip(project)
  const { commit: hand } = await project.ctx.git.buildCommit({ base: parent, parents: [parent], files: { 'docs/hand.md': 'by hand\n' }, message: 'by hand' })
  project.git('update-ref', integrationRef(project.ctx.config), hand, parent)
  saveState(project.ctx, { ...loadState(project.ctx), integration: hand })
  const { run } = await acceptAll(project, [['c', { deps: ['b'] }]])

  assert.equal(run.culprit, 'b', JSON.stringify(run))
  assert.deepEqual(run.reverted, ['b'], 'before the review: nothing, and a question about foreign work after the culprit')
  assert.deepEqual(run.takeBack, { scope: 'smallest', because: [], kept: ['c'] })
  assert.equal(project.task('c').status, 'accepted')
  assert.equal(project.show(run.revert, 'docs/hand.md'), 'by hand')
  await holdsTogether(project)
})
