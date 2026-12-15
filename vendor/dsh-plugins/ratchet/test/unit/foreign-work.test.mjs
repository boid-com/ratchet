/**
 * FL-15, parts 1 and 2 (FLOW.md F15.1, F15.2): work no task made on the integration branch. The live run's
 * sequence: an operator commits a failing test onto the branch by hand and accepts it with `trust`, a task is
 * merged on top, the batched suite fails. Before, the bisect saw only Ratchet's own points, blamed the task,
 * and its revert took the hand commit out with it. Now the hand commit is a point of its own (`trust` records
 * it), so the bisect lands on it; and where no record exists the range check finds it: nothing is reverted, no
 * task is blamed, the owner is asked with the commit's id, author and subject, and dispatch holds until the
 * suite passes again.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { batchOf, foreignCommits } from '../../src/batch.mjs'
import { contractFromRef } from '../../src/contract.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

/** The full suite: every seeded test under test/seeded/ must pass. */
const SUITE = `for f in src/*.txt; do echo "ok - $f is readable"; done
for t in test/seeded/*.sh; do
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

function batchedProject() {
  return startProject({
    files: FILES,
    agents: { w: WORKER },
    config: { project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', schedule: 'batched', batch: { minutes: 60, accepted: 1 } } }, tick: { maxAttempts: 1 } },
  })
}

const tip = (p) => p.rev(p.ctx.config.integrationBranch)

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

/** The operator's edit of state.json by hand (unsealed), then `ratchet trust`. */
function editStateAndTrust(p, integration) {
  const file = p.state('state.json')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, `${JSON.stringify({ ...state, integration }, null, 2)}\n`)
  const trusted = p.run(['trust'])
  assert.equal(trusted.code, 0, trusted.stderr)
}

describe('foreign work on the integration branch (FL-15)', () => {
  test('the live sequence with trust: the hand commit is a point of its own, the bisect lands on it, nothing is reverted and the report names it', async () => {
    const p = await batchedProject()
    await tickOk(p)
    const green = tip(p)
    const hand = await handCommit(p, TRUSTED_SEED, 'seed camera tests')
    editStateAndTrust(p, hand)

    // trust recorded what it accepted: the field, from and to, the ref's move, and the commit as a point.
    const action = p.events('human.action').filter((event) => event.action === 'trust').at(-1)
    const field = action.changes.find((change) => change.path === 'state.json').fields.find((entry) => entry.field === 'integration')
    assert.deepEqual([field.from, field.to], [green, hand])
    assert.deepEqual(action.refs, [{ ref: integrationRef(p.ctx.config), from: green, to: hand }])
    const [accepted] = p.events('integration.accepted')
    assert.deepEqual([accepted.from, accepted.to, accepted.commits, accepted.by], [green, hand, [hand], 'trust'])

    // A task is merged on top; the batched suite fails.
    await p.addTask(own('a'))
    await tickOk(p)
    assert.equal(p.task('a').status, 'accepted')
    const run = p.events('batch.result').at(-1)
    assert.deepEqual([run.result, run.culprit, run.commit, run.reverted, run.revert, run.reason], ['fail', null, hand, [], null, 'no-task'])
    assert.match(run.summary, new RegExp(`${hand.slice(0, 8)} by contributor: "seed camera tests"`))
    assert.equal(p.task('a').status, 'accepted', 'the task is not blamed')
    assert.equal(p.show(tip(p), 'test/seeded/camera.sh'), 'test -f src/camera.txt', 'the hand commit is still on the branch')
    const [question] = p.openEscalations('infra')
    assert.match(question.question, /accepted onto the branch by "ratchet trust"/)
    assert.deepEqual(question.context.foreign, [{ commit: hand, author: 'contributor', subject: 'seed camera tests' }])
  })

  test('the live sequence without a record: the range check finds the hand commit; nothing reverted, nobody blamed; dispatch holds; the owner\'s repair on main releases it', async () => {
    const p = await batchedProject()
    await tickOk(p)
    const hand = await handCommit(p, SEEDED, 'seed camera tests')
    // History from before FL-15: the move was accepted without any record of the commit.
    saveState(p.ctx, { ...loadState(p.ctx), integration: hand })

    await p.addTask(own('a'))
    await tickOk(p)
    const aCommit = p.task('a').accepted.commit
    const run = p.events('batch.result').at(-1)
    assert.deepEqual([run.result, run.culprit, run.commit, run.reverted, run.revert, run.reason], ['fail', null, aCommit, [], null, 'foreign'])
    assert.deepEqual(run.foreign, [{ commit: hand, author: 'contributor', subject: 'seed camera tests' }])
    assert.match(run.summary, /lies among work that is not a task's \(\w{8} by contributor: "seed camera tests"\); nothing was taken out/)
    assert.equal(p.task('a').status, 'accepted', 'a is not blamed for work that is not its own')
    assert.equal(p.events('task.reverted').length, 0)
    const [question] = p.openEscalations('infra')
    assert.match(question.question, /holds work no task made: \w{8} by contributor: "seed camera tests"/)
    assert.match(question.recommendation, /ratchet task contract <task> --contract-ref <commit>/)
    assert.deepEqual(question.context.foreign, run.foreign)

    // While the question is open the line is red: the baseline hold keeps the next task from starting.
    await p.addTask(own('c'))
    await tickOk(p)
    assert.ok(loadState(p.ctx).holds.some((hold) => hold.kind === 'baseline'))
    assert.equal(p.task('c').status, 'ready')

    // The owner's answer: build what the seeded test asks for on the main branch, and sync.
    p.write('src/camera.txt', 'built\n')
    p.commit('build the camera')
    const synced = p.run(['sync'])
    assert.equal(synced.code, 0, synced.stderr)
    await tickOk(p)
    assert.equal(p.task('c').status, 'accepted', 'the hold is released and work goes on')
    assert.equal(batchOf(loadState(p.ctx)).failing, null)
  })

  test('run 43: the culprit does not come out alone, and a hand commit lies in the culprit-to-tip range; nothing is taken out', async () => {
    // a breaks the suite; b, later, edits the same lines, so a cannot be reverted alone and everything from a to
    // the tip would come out: before FL-15, the hand commit in between went with it, unnamed.
    const worker = "write('src/x.txt', TASK_ID === 'a' ? 'a\\nbad\\n' : 'a\\nbad\\nb\\n')"
    const suite = 'if grep -l bad src/*.txt >/dev/null 2>&1; then echo "not ok - no source file says bad"; exit 1; fi\necho "ok - no source file says bad"\n'
    const p = await startProject({
      files: { 'src/x.txt': 'line\n', 'test/keep.txt': 'kept\n', 'test/suite.sh': suite },
      agents: { w: worker },
      config: { project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', schedule: 'batched', batch: { minutes: 60, accepted: 2 } } }, tick: { maxAttempts: 1 } },
    })
    await tickOk(p)
    await p.addTask({ id: 'a', check: { cmd: 'grep -qx a src/x.txt', timeoutSec: 30 } })
    await tickOk(p)
    const hand = await handCommit(p, { 'docs/hand.md': 'notes\n' }, 'notes by hand')
    saveState(p.ctx, { ...loadState(p.ctx), integration: hand })
    await p.addTask({ id: 'b', check: { cmd: 'grep -qx b src/x.txt', timeoutSec: 30 } })
    await tickOk(p)

    const run = p.events('batch.result').at(-1)
    assert.deepEqual([run.result, run.culprit, run.reverted, run.revert, run.reason], ['fail', null, [], null, 'foreign'], run.summary)
    assert.deepEqual(run.foreign.map((entry) => [entry.commit, entry.author, entry.subject]), [[hand, 'contributor', 'notes by hand']])
    assert.deepEqual(['a', 'b'].map((id) => p.task(id).status), ['accepted', 'accepted'], 'nothing taken out')
    assert.equal(p.show(tip(p), 'docs/hand.md'), 'notes')
  })

  test('a commit counts as the culprit\'s contract base only when it adds exactly its contract files, blob for blob and mode for mode', async () => {
    const p = await batchedProject()
    const base = tip(p)
    const check = 'test -f src/t.txt\n'
    const side = await p.ctx.git.buildCommit({ base, parents: [base], files: { 'test/t.check.sh': check }, message: 'the test files' })
    await p.addTask({ id: 't', check: { cmd: 'sh test/t.check.sh', timeoutSec: 30 }, contract: await contractFromRef(p.ctx, { ref: side.commit }) })
    const build = (parent, files, message) => p.ctx.git.buildCommit({ base: parent, parents: [parent], files, message }).then((built) => built.commit)
    const judge = async (contractBase) => {
      const candidate = await build(contractBase, { 'src/t.txt': 'built\n' }, 'candidate of t')
      const known = { taskOf: new Map([[candidate, 't']]), others: new Set(), acceptedBy: new Map() }
      return (await foreignCommits(p.ctx, { from: base, to: candidate, known })).map((entry) => entry.commit)
    }
    const exact = await build(base, { 'test/t.check.sh': check }, 'ratchet: contract base of t')
    assert.deepEqual(await judge(exact), [])
    const more = await build(base, { 'test/t.check.sh': check, 'src/other.txt': 'more\n' }, 'contract base and more')
    assert.deepEqual(await judge(more), [more])
    const mode = await build(base, { 'test/t.check.sh': { content: check, mode: '100755' } }, 'the contract file, executable')
    assert.deepEqual(await judge(mode), [mode])
    const blob = await build(base, { 'test/t.check.sh': 'exit 0\n' }, 'the contract file, changed')
    assert.deepEqual(await judge(blob), [blob])
    // A merge in the range is judged on the first-parent chain like any commit: not a point, so foreign.
    const other = await build(base, { 'src/elsewhere.txt': 'x\n' }, 'elsewhere')
    const { tree } = await p.ctx.git.buildCommit({ base: exact, parents: [exact], files: {}, message: 'merge' })
    const merge = await p.ctx.git.commitTree({ tree, parents: [exact, other], message: 'a merge' })
    const candidate = await build(merge, { 'src/t.txt': 'built\n' }, 'candidate of t')
    const known = { taskOf: new Map([[candidate, 't']]), others: new Set(), acceptedBy: new Map() }
    assert.deepEqual((await foreignCommits(p.ctx, { from: base, to: candidate, known })).map((entry) => entry.commit), [exact, merge])
  })

  test('a fast-forward sync records the main branch\'s commits it brought as accepted points', async () => {
    const p = await batchedProject()
    await tickOk(p)
    const from = tip(p)
    p.write('src/one.txt', 'one\n')
    const one = p.commit('one')
    p.write('src/two.txt', 'two\n')
    const two = p.commit('two')
    assert.equal(p.run(['sync']).code, 0)
    const [accepted] = p.events('integration.accepted')
    assert.deepEqual([accepted.from, accepted.to, accepted.commits, accepted.by], [from, two, [one, two], 'sync'])
  })

  test('the halt over a hand-moved branch names --contract-ref when the commit only adds protected files', async () => {
    const p = await batchedProject()
    await tickOk(p)
    const green = tip(p)
    const hand = await handCommit(p, SEEDED, 'seed camera tests')
    await p.tick()
    const [halt] = p.openEscalations('integrity')
    // FLOW.md F19: putting the branch back is a ratchet command, no longer git by hand.
    assert.match(halt.recommendation, new RegExp(`only adds protected files \\(test/seeded/camera.sh\\): to give tasks their test files, run "ratchet restore" \\(it puts the branch back at ${green}\\), "ratchet unhalt", and "ratchet task contract <task> --contract-ref ${hand}"`))
  })
})
