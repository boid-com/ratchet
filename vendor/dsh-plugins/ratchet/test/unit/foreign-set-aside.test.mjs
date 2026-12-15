/**
 * FL-17, step c (FLOW.md F17.5): the baseline hold of FL-15 made smaller. With
 * `project.regression.onForeign: "set-aside"`, work no task made that breaks the batched suite is taken out
 * alone, on top of the tip, when the suite passes without it: the tasks' work stays, the commit is kept on a
 * `ratchet/foreign/` branch, the owner is asked whether it belongs, and no try waits for the answer.
 * `ratchet integration adopt <commit>` brings it back through the gate. A merge, a commit of the main branch,
 * and work whose removal does not make the suite pass hold as before (FL-15's tests, default "hold").
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { batchOf } from '../../src/batch.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

/** The full suite: every seeded test under test/seeded/ must pass. */
const SUITE = `for t in test/seeded/*.sh; do
  [ -f "$t" ] || continue
  if sh "$t"; then echo "ok - $t"; else echo "not ok - $t"; exit 1; fi
done
echo "ok - all"
`
const FILES = { 'src/a.txt': 'broken\n', 'src/c.txt': 'broken\n', 'test/keep.txt': 'kept\n', 'test/suite.sh': SUITE }
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const own = (id) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })
/** A test for a feature not built yet: red until src/camera.txt exists. */
const SEEDED = { 'test/seeded/camera.sh': 'test -f src/camera.txt\n' }
/**
 * The operator's hand commit as `trust` still accepts it: the seeded test and a note. Since NX-22 `trust` refuses a
 * move whose commits only add protected files (FLOW.md F15.4); a running project's commit of the test alone was accepted
 * by the release before it. The test still breaks the suite, which is what these tests are about.
 */
const TRUSTED_SEED = { ...SEEDED, 'docs/camera.md': 'the camera, by hand\n' }

function batchedProject({ onForeign = 'set-aside', files = FILES, worker = WORKER, accepted = 1 } = {}) {
  return startProject({
    files,
    agents: { w: worker },
    config: { project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', schedule: 'batched', batch: { minutes: 60, accepted }, onForeign } }, tick: { maxAttempts: 1 } },
  })
}

const tip = (p) => p.rev(p.ctx.config.integrationBranch)
const has = (p, commit, path) => p.git('ls-tree', '--name-only', commit, path).trim() === path
async function tickOk(p) {
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
}

/** What the operator did: a commit by "contributor" onto the integration branch, made outside ratchet. */
async function handCommit(p, files, subject) {
  const parent = tip(p)
  const { tree } = await p.ctx.git.buildCommit({ base: parent, parents: [parent], files, message: subject })
  const env = { ...process.env, GIT_AUTHOR_NAME: 'contributor', GIT_AUTHOR_EMAIL: 'contributor@example.invalid', GIT_COMMITTER_NAME: 'contributor', GIT_COMMITTER_EMAIL: 'contributor@example.invalid' }
  const commit = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', subject], { cwd: p.dir, env, encoding: 'utf8' }).trim()
  p.git('update-ref', integrationRef(p.ctx.config), commit, parent)
  return commit
}

/** The operator's edit of state.json by hand, then `ratchet trust`. */
function editStateAndTrust(p, integration) {
  const file = p.state('state.json')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, `${JSON.stringify({ ...state, integration }, null, 2)}\n`)
  const trusted = p.run(['trust'])
  assert.equal(trusted.code, 0, trusted.stderr)
}

const holds = (p) => (loadState(p.ctx).holds ?? []).map((hold) => hold.kind)

describe('work no task made is taken out alone (FL-17, F17.5)', () => {
  test('FL-15\'s live sequence: the hand commit accepted by trust breaks the suite; it alone is taken out and kept, the task is not touched, nothing holds; adopt brings it back after the repair', async () => {
    const p = await batchedProject()
    await tickOk(p)
    const hand = await handCommit(p, TRUSTED_SEED, 'seed camera tests')
    editStateAndTrust(p, hand)
    await p.addTask(own('a'))
    await tickOk(p)

    const run = p.events('batch.result').at(-1)
    assert.deepEqual([run.result, run.reason, run.culprit, run.commit, run.reverted], ['fail', 'foreign', null, hand, []])
    const [kept] = run.setAside
    assert.deepEqual([run.setAside.length, kept.commit, kept.author, kept.subject], [1, hand, 'contributor', 'seed camera tests'])
    assert.match(kept.ref, /^refs\/heads\/ratchet\/foreign\//)
    assert.equal(p.rev(kept.ref), hand, 'the hand commit is kept')
    assert.equal(tip(p), run.revert)
    assert.equal(has(p, run.revert, 'test/seeded/camera.sh'), false, 'its change is out')
    assert.equal(p.show(run.revert, 'src/a.txt'), 'fixed', 'the task\'s work stays')
    assert.equal(p.task('a').status, 'accepted', 'the task is not blamed')
    assert.equal(batchOf(loadState(p.ctx)).green, run.revert)
    const receipt = JSON.parse(readFileSync(p.state('batches', String(run.n), 'receipt.json'), 'utf8'))
    assert.deepEqual([receipt.kind, receipt.result, receipt.setAside], ['set-aside', 'pass', [hand]])

    // The question is open; nothing waits for it.
    const [question] = p.openEscalations('foreign-set-aside')
    assert.match(question.question, new RegExp(`work no task made: ${hand.slice(0, 8)} by contributor: "seed camera tests"\\. Ratchet took it out`))
    assert.match(question.recommendation, /ratchet integration adopt <commit>/)
    assert.deepEqual(p.openEscalations('infra'), [])
    await p.addTask(own('c'))
    await tickOk(p)
    assert.equal(p.task('c').status, 'accepted', 'the next task ran')
    assert.deepEqual(holds(p).filter((kind) => kind === 'baseline'), [])
    assert.ok(JSON.parse(p.run(['status', '--json']).stdout).foreign.some((entry) => entry.commit === hand && entry.ref === kept.ref))

    // The owner builds what the test asks for on the main branch, syncs, and brings the test back.
    p.write('src/camera.txt', 'built\n')
    p.commit('build the camera')
    assert.equal(p.run(['sync']).code, 0)
    const adopted = p.run(['integration', 'adopt', hand, '--json'])
    assert.equal(adopted.code, 0, adopted.stderr)
    assert.equal(JSON.parse(adopted.stdout).result, 'advanced')
    assert.equal(p.show(tip(p), 'test/seeded/camera.sh'), 'test -f src/camera.txt', 'the change is made again on the tip')
    assert.ok(p.events('human.action').some((event) => event.action === 'integration.adopt' && event.commit === hand && typeof event.again === 'string'))
  })

  test('without a record of the move, the range check finds the hand commit; it alone is taken out, and the task above it stays', async () => {
    const p = await batchedProject()
    await tickOk(p)
    const hand = await handCommit(p, SEEDED, 'seed camera tests')
    saveState(p.ctx, { ...loadState(p.ctx), integration: hand })
    await p.addTask(own('a'))
    await tickOk(p)
    const aCommit = p.task('a').accepted.commit
    const run = p.events('batch.result').at(-1)
    assert.deepEqual([run.result, run.reason, run.commit, run.reverted, run.setAside.map((entry) => entry.commit)], ['fail', 'foreign', aCommit, [], [hand]])
    assert.equal(tip(p), run.revert)
    assert.equal(p.task('a').status, 'accepted')
    assert.equal(p.show(tip(p), 'src/a.txt'), 'fixed')
  })

  test('work no task made that is not the cause: taking it out alone does not make the suite pass, so nothing is taken out and the hold stands, as before; the report says why', async () => {
    const worker = "write('src/x.txt', TASK_ID === 'a' ? 'a\\nbad\\n' : 'a\\nbad\\nb\\n')"
    const suite = 'if grep -l bad src/*.txt >/dev/null 2>&1; then echo "not ok - no source file says bad"; exit 1; fi\necho "ok - no source file says bad"\n'
    const p = await batchedProject({ files: { 'src/x.txt': 'line\n', 'test/keep.txt': 'kept\n', 'test/suite.sh': suite }, worker, accepted: 2 })
    await tickOk(p)
    await p.addTask({ id: 'a', check: { cmd: 'grep -qx a src/x.txt', timeoutSec: 30 } })
    await tickOk(p)
    const hand = await handCommit(p, { 'docs/hand.md': 'notes\n' }, 'notes by hand')
    saveState(p.ctx, { ...loadState(p.ctx), integration: hand })
    await p.addTask({ id: 'b', check: { cmd: 'grep -qx b src/x.txt', timeoutSec: 30 } })
    await tickOk(p)

    const run = p.events('batch.result').at(-1)
    assert.deepEqual([run.result, run.reason, run.revert, run.setAside], ['fail', 'foreign', null, undefined], run.summary)
    assert.equal(p.show(tip(p), 'docs/hand.md'), 'notes')
    const [question] = p.openEscalations('infra')
    assert.match(question.context.detail, /it was not taken out alone either: the suite does not pass without it either/)
    assert.equal(p.events('batch.result').filter((event) => Array.isArray(event.setAside)).length, 0)
  })

  test('a merge is never taken out alone: the hold stands, and the report says why', async () => {
    const p = await batchedProject()
    await tickOk(p)
    const base = tip(p)
    const side = await p.ctx.git.buildCommit({ base, parents: [base], files: TRUSTED_SEED, message: 'seed camera tests' })
    const { tree } = await p.ctx.git.buildCommit({ base: side.commit, parents: [side.commit], files: {}, message: 'merge' })
    const merge = await p.ctx.git.commitTree({ tree, parents: [base, side.commit], message: 'merge the seeded tests by hand' })
    p.git('update-ref', integrationRef(p.ctx.config), merge, base)
    editStateAndTrust(p, merge)
    await p.addTask(own('a'))
    await tickOk(p)

    const run = p.events('batch.result').at(-1)
    assert.deepEqual([run.result, run.reason, run.commit, run.revert], ['fail', 'no-task', merge, null])
    const [question] = p.openEscalations('infra')
    assert.match(question.context.detail, new RegExp(`it was not taken out alone: ${merge.slice(0, 8)} is a merge`))
    assert.ok(has(p, tip(p), 'test/seeded/camera.sh'))
  })

  test('a commit of the main branch is never taken out: the hold stands, and the report says why', async () => {
    const p = await batchedProject()
    await tickOk(p)
    // The operator moves the integration branch onto a main commit by hand, and trusts it.
    for (const [path, text] of Object.entries(TRUSTED_SEED)) p.write(path, text)
    const onMain = p.commit('seed camera tests on main')
    p.git('update-ref', integrationRef(p.ctx.config), onMain)
    editStateAndTrust(p, onMain)
    await p.addTask(own('a'))
    await tickOk(p)

    const run = p.events('batch.result').at(-1)
    assert.deepEqual([run.result, run.reason, run.commit, run.revert], ['fail', 'no-task', onMain, null])
    const [question] = p.openEscalations('infra')
    assert.match(question.context.detail, new RegExp(`it was not taken out alone: ${onMain.slice(0, 8)} is on ${p.ctx.config.mainBranch}`))
    assert.ok(has(p, tip(p), 'test/seeded/camera.sh'), 'the main branch\'s work is not touched')
  })
})
