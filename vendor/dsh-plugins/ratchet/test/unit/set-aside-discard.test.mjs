/**
 * FL-20 (FLOW.md F20): set-aside work has a recorded "no". `ratchet integration discard <branch>` records that
 * work kept on a `ratchet/foreign/` branch is not wanted, with who and when; the branch stays unless
 * `--delete`. It works for both forms: work kept when the integration branch was put back (F17.1, F19), and
 * work the batched suite took out (F17.5), whose question then closes by itself, as it does once the work is
 * adopted or given to a task. `status` says of each piece whether it waits, was adopted, or was dismissed.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { integrationRef } from '../../src/ledger.mjs'
import { loadRequest, newRequestId, queueRequest } from '../../src/requests.mjs'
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

/** A project at the defaults, its suite run in each gate. */
function plainProject(more = {}) {
  return startProject({ files: FILES, agents: { w: WORKER }, config: { project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh' } }, tick: { maxAttempts: 1 }, ...more } })
}
/** A batched project that takes work no task made out of a failing suite (F17.5). */
function batchedProject() {
  return startProject({
    files: FILES,
    agents: { w: WORKER },
    config: { project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', schedule: 'batched', batch: { minutes: 60, accepted: 1 }, onForeign: 'set-aside' } }, tick: { maxAttempts: 1 } },
  })
}

const tip = (p) => p.rev(p.ctx.config.integrationBranch)
async function tickOk(p) {
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
}
/** A commit by "contributor" on top of the integration tip, made outside ratchet; `move` puts the branch on it. */
async function handCommit(p, files, subject, { move = true } = {}) {
  const parent = tip(p)
  const { tree } = await p.ctx.git.buildCommit({ base: parent, parents: [parent], files, message: subject })
  const env = { ...process.env, GIT_AUTHOR_NAME: 'contributor', GIT_AUTHOR_EMAIL: 'contributor@example.invalid', GIT_COMMITTER_NAME: 'contributor', GIT_COMMITTER_EMAIL: 'contributor@example.invalid' }
  const commit = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', subject], { cwd: p.dir, env, encoding: 'utf8' }).trim()
  if (move) p.git('update-ref', integrationRef(p.ctx.config), commit, parent)
  return commit
}
/** The operator's edit of state.json by hand, then `ratchet trust` (FL-15's live sequence). */
function editStateAndTrust(p, integration) {
  const file = p.state('state.json')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, `${JSON.stringify({ ...state, integration }, null, 2)}\n`)
  assert.equal(p.run(['trust']).code, 0)
}
const json = (result) => JSON.parse(result.stdout)
const aside = (p) => json(p.run(['status', '--json'])).foreign ?? []
const short = (ref) => ref.slice('refs/heads/'.length)

/** A hand move the branch was put back from (FL-19's restore): the commit is kept, set aside. */
async function restoredAside(p, files = { 'src/hand.txt': 'by hand\n' }, subject = 'by hand') {
  const hand = await handCommit(p, files, subject)
  await p.tick()
  const restored = p.run(['restore'])
  assert.equal(restored.code, 0, restored.stderr)
  assert.equal(p.run(['unhalt']).code, 0)
  return { hand, ref: p.events('integration.restored').at(-1).kept, words: restored.stdout }
}

describe('set-aside work has a recorded "no" (FL-20, F20)', () => {
  test('the restore form: kept, waiting; discarded with who and when, the branch stays; --delete removes it; adopted work cannot be discarded', async () => {
    const p = await plainProject()
    await p.addTask(own('a'))
    await tickOk(p)
    const { hand, ref, words } = await restoredAside(p)
    assert.match(words, new RegExp(`If they are not wanted, "ratchet integration discard ${short(ref)}" records that \\(the branch stays, and the work can still be adopted, unless you add --delete\\)`))
    assert.deepEqual(aside(p).map((entry) => [entry.ref, entry.commit, entry.form, entry.state, entry.question]), [[ref, hand, 'restore', 'waiting', null]])
    assert.match(p.run(['status']).stdout, new RegExp(`^set aside, waiting for a person \\(FLOW\\.md F20\\): ${short(ref)} at ${hand.slice(0, 12)}; "ratchet integration adopt <commit>" brings one in through the gate, "ratchet integration discard <branch>" records that it is not wanted$`, 'm'))
    assert.match(p.run(['--help']).stdout, /^ {2}integration discard <branch> \[--delete\]$/m)
    assert.ok(json(p.run(['version', '--json'])).capabilities.includes('integration.discard'))

    const discarded = p.run(['integration', 'discard', short(ref), '--json', '--by', 'ui:owner'])
    assert.equal(discarded.code, 0, discarded.stderr)
    assert.deepEqual([json(discarded).state, json(discarded).deleted, json(discarded).changed], ['dismissed', false, true])
    assert.equal(p.rev(ref), hand, 'nothing is destroyed without the word: the branch and its commit stay')
    const [event] = p.events('integration.discarded')
    assert.deepEqual([event.ref, event.commit, event.deleted, event.form, event.by], [ref, hand, false, 'restore', 'ui:owner'])
    assert.equal(p.events('human.action').at(-1).action, 'integration.discard')
    const [entry] = aside(p)
    assert.deepEqual([entry.state, entry.settled.how, entry.settled.by], ['dismissed', 'discard', 'ui:owner'])
    assert.match(p.run(['status']).stdout, /^set aside earlier, all settled: 1 dismissed$/m)

    const again = p.run(['integration', 'discard', ref])
    assert.equal(again.code, 0)
    assert.match(again.stdout, /was already recorded as not wanted \([^)]+, ui:owner\); nothing changed/)
    assert.equal(p.events('integration.discarded').length, 1)
    const deleted = p.run(['integration', 'discard', ref, '--delete', '--json'])
    assert.deepEqual([deleted.code, json(deleted).deleted], [0, true])
    assert.equal(p.rev(ref), null, 'removed on the explicit word')
    assert.deepEqual(aside(p), [])

    // Work that was adopted is settled the other way: there is nothing to discard.
    const second = await restoredAside(p, { 'src/good.txt': 'good\n' }, 'a good change')
    assert.equal(p.run(['integration', 'adopt', second.hand]).code, 0)
    assert.deepEqual(aside(p).map((item) => [item.state, item.settled.how]), [['adopted', 'adopt']])
    const refused = p.run(['integration', 'discard', second.ref])
    assert.equal(refused.code, 4)
    assert.match(refused.stdout, /was adopted \([^)]+\); there is nothing to discard/)
    assert.equal(p.run(['integration', 'discard', 'ratchet/foreign/nothing-here']).code, 3)

    // What a person reads after a discard without --delete: it is not final.
    const third = await restoredAside(p, { 'src/unwanted.txt': 'no\n' }, 'not wanted')
    const plain = p.run(['integration', 'discard', third.ref])
    assert.equal(plain.code, 0, plain.stderr)
    assert.match(plain.stdout, new RegExp(`${short(third.ref)} is recorded as not wanted; the branch stays, so its commit is still there and can still be adopted \\("--delete" removes the branch\\)`))
  })

  test('the batch form: the question names both ways out, decide does not answer it, and discard closes it with why', async () => {
    const p = await batchedProject()
    await tickOk(p)
    const hand = await handCommit(p, TRUSTED_SEED, 'seed camera tests')
    editStateAndTrust(p, hand)
    await p.addTask(own('a'))
    await tickOk(p)
    const [question] = p.openEscalations('foreign-set-aside')
    const { ref } = p.events('batch.result').at(-1).setAside[0]
    assert.match(question.recommendation, new RegExp(`If it is not wanted, say so with "ratchet integration discard <branch>" \\(${short(ref)}\\)\\. This question closes by itself once each is adopted, given to a task or discarded\\.`))
    assert.deepEqual(aside(p).map((entry) => [entry.ref, entry.form, entry.state, entry.question]), [[ref, 'batch', 'waiting', question.id]])

    const decided = p.run(['decide', question.id, 'not needed'])
    assert.equal(decided.code, 3, 'one way to answer it, not two that disagree')
    assert.match(decided.stderr, new RegExp(`asks about set-aside work, and it is answered by what happens to that work: for each of ${short(ref)}, "ratchet integration adopt <commit>"[^]*"ratchet integration discard <branch>" if it is not wanted`))
    assert.equal(p.openEscalations('foreign-set-aside').length, 1)

    const discarded = p.run(['integration', 'discard', ref, '--json', '--by', 'ui:owner'])
    assert.equal(discarded.code, 0, discarded.stderr)
    assert.deepEqual(json(discarded).settled, [question.id])
    const closed = p.escalations().find((entry) => entry.id === question.id)
    assert.deepEqual([closed.status, closed.resolvedBy], ['resolved', 'ratchet'])
    assert.equal(closed.answer, `Settled by what happened to the work: ${short(ref)} not wanted (ui:owner).`)
    assert.deepEqual(aside(p).map((entry) => [entry.state, entry.question]), [['dismissed', question.id]])
    assert.equal(p.events('integration.discarded')[0].form, 'batch')
  })

  test('the batch form settled the other ways: adopted after the repair, or given to a task, closes the question too', async () => {
    const p = await batchedProject()
    await tickOk(p)
    const hand = await handCommit(p, TRUSTED_SEED, 'seed camera tests')
    editStateAndTrust(p, hand)
    await p.addTask(own('a'))
    await tickOk(p)
    const [question] = p.openEscalations('foreign-set-aside')
    p.write('src/camera.txt', 'built\n')
    p.commit('build the camera')
    assert.equal(p.run(['sync']).code, 0)
    const adopted = p.run(['integration', 'adopt', hand, '--json'])
    assert.equal(adopted.code, 0, adopted.stderr)
    assert.deepEqual(json(adopted).settled, [question.id])
    assert.match(p.escalations().find((entry) => entry.id === question.id).answer, /^Settled by what happened to the work: ratchet\/foreign\/\S+ adopted\.$/)

    // Given to a task instead: the test files become a task's contract, and the question closes.
    const q = await batchedProject()
    await tickOk(q)
    const seeded = await handCommit(q, TRUSTED_SEED, 'seed camera tests')
    editStateAndTrust(q, seeded)
    await q.addTask(own('a'))
    await tickOk(q)
    const [asked] = q.openEscalations('foreign-set-aside')
    // A task whose check file exists nowhere yet: held until it is given its test files (F15.3, F15.4).
    const added = q.run(['task', 'add', '--id', 'cam', '--title', 'the camera', '--goal', 'build the camera', '--check', 'sh test/seeded/camera.sh'])
    assert.equal(added.code, 0, added.stdout + added.stderr)
    const given = q.run(['task', 'contract', 'cam', '--contract-ref', seeded, '--json'])
    assert.equal(given.code, 0, given.stdout + given.stderr)
    assert.deepEqual(json(given).settled, [asked.id])
    assert.match(q.escalations().find((entry) => entry.id === asked.id).answer, /given to a task\.$/)
    assert.deepEqual(aside(q).map((entry) => [entry.state, entry.settled.how]), [['adopted', 'contract']])
  })

  test('it goes through the command queue: queued for the cycle, applied by it', async () => {
    const p = await plainProject({ commands: { inbox: 'on' } })
    await p.addTask(own('a'))
    await tickOk(p)
    const { ref } = await restoredAside(p)
    const id = newRequestId(p.ctx)
    queueRequest(p.ctx, { id, command: 'integration discard', args: [ref], options: {}, json: true, by: 'ui:owner' })
    await tickOk(p)
    assert.equal(loadRequest(p.ctx, id).state, 'applied')
    assert.deepEqual(aside(p).map((entry) => [entry.state, entry.settled.by]), [['dismissed', 'ui:owner']])
  })

  test('with nobody running it, set-aside work just waits: status tells the three states apart, and nothing else changes', async () => {
    const p = await plainProject()
    await p.addTask(own('a'))
    await tickOk(p)
    const { hand, ref } = await restoredAside(p)
    for (let n = 0; n < 2; n += 1) await tickOk(p)
    assert.equal(p.rev(ref), hand)
    assert.deepEqual(aside(p).map((entry) => entry.state), ['waiting'])
    assert.deepEqual(p.events('integration.discarded'), [])
  })
})
