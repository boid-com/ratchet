/**
 * FL-19 (FLOW.md F19): `ratchet restore`. With `limits.onOutsideEdit` at its default ("halt"), a run halted
 * because the integration branch was moved by hand, alone or with a hand edit of state.json, is brought back
 * with ratchet commands only: `restore` puts back from the sealed record what was changed (the branch to the
 * tip the record names, its commits kept on ratchet/foreign/), `unhalt` lets the run go on and closes the
 * question the halt opened, and `integration adopt` brings the kept commits in through the gate. It accepts
 * nothing, ends no halt, and never moves the branch back past ratchet's own work; a halted cycle applies a
 * queued `restore`, and nothing else.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { openEscalation } from '../../src/escalations.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { EXIT_IN_HANDS, loadRequest } from '../../src/requests.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { ratchetAsync, waitFor } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

/** `slow` works for four seconds; every task writes its own file. */
const WORKER = "note('started', TASK_ID)\nif (TASK_ID === 'slow') await sleep(4000)\nwrite('src/' + TASK_ID + '.txt', 'fixed\\n')"
const own = (id) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })

/** A project at the default `limits.onOutsideEdit: "halt"`, with a suite `integration adopt` is gated by. */
function project(more = {}) {
  return startProject({
    files: { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n' },
    agents: { w: WORKER },
    config: { tick: { maxAttempts: 2 }, monitor: { pollSeconds: 0.2 }, project: { protected: ['test/**'], regression: { cmd: 'test ! -f src/bad.txt' } }, ...more },
  })
}

const tip = (p) => p.rev(p.ctx.config.integrationBranch)
/** A commit by "contributor" on top of `parent` (the integration tip; null: a commit with no parent), made outside ratchet. */
async function handCommit(p, files, subject, parent = tip(p)) {
  const { tree } = await p.ctx.git.buildCommit({ base: parent ?? tip(p), parents: parent === null ? [] : [parent], files, message: subject })
  const env = { ...process.env, GIT_AUTHOR_NAME: 'contributor', GIT_AUTHOR_EMAIL: 'contributor@example.invalid', GIT_COMMITTER_NAME: 'contributor', GIT_COMMITTER_EMAIL: 'contributor@example.invalid' }
  return execFileSync('git', ['commit-tree', tree, ...(parent === null ? [] : ['-p', parent]), '-m', subject], { cwd: p.dir, env, encoding: 'utf8' }).trim()
}
/** The operator's move: `git branch -f` onto a commit made by hand. */
async function moveByHand(p, files = { 'src/hand.txt': 'by hand\n' }, subject = 'a change made by hand', parent = tip(p)) {
  const hand = await handCommit(p, files, subject, parent)
  p.git('branch', '-f', p.ctx.config.integrationBranch, hand)
  return hand
}
/** Edit a sealed JSON file by hand. */
function editJson(p, rel, change) {
  const file = p.state(...rel.split('/'))
  const value = JSON.parse(readFileSync(file, 'utf8'))
  change(value)
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}
const halted = (p) => existsSync(p.state('HALT'))
const json = (result) => JSON.parse(result.stdout)
const integrityQuestion = (p) => p.escalations().findLast((entry) => entry.kind === 'integrity')

/** Ticks until task `a` is accepted: the starting point of most cases. */
async function accepted(more = {}) {
  const p = await project(more)
  await p.addTask(own('a'))
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.task('a').status, 'accepted')
  return p
}

describe('ratchet restore (FL-19, F19)', () => {
  test('the real sequence: a hand commit, git branch -f, the halt; then only ratchet commands, until the work is in through the gate', async () => {
    const p = await accepted()
    const sealed = tip(p)
    const hand = await moveByHand(p)
    await p.tick()
    assert.ok(halted(p), 'the default halts, as before')
    assert.deepEqual(p.events('integrity.violation').at(-1).paths, [integrationRef(p.ctx.config)])

    // What the operator reads names the command: the question, status, the refusal of adopt, help.
    assert.match(integrityQuestion(p).recommendation, /run "ratchet restore" \(the integration branch goes back to [0-9a-f]{40}, and the commits it was moved to, if any, are kept on a ratchet\/foreign\/ branch; once the run goes on, "ratchet integration adopt <commit>" brings them in through the gate\)/)
    assert.match(p.run(['status']).stdout.split('\n')[0], /^HALTED: integrity: refs\/heads\/\S+ \(since [^)]+\); nothing runs until "ratchet unhalt"; first, "ratchet restore" puts back what was changed outside ratchet$/)
    const refused = p.run(['integration', 'adopt', hand])
    assert.equal(refused.code, 2)
    assert.match(refused.stderr, /the supervisor is halted \(integrity: refs\/heads\/\S+\); "ratchet restore" puts back what was changed outside ratchet, and then "ratchet unhalt" lets it work again/)
    assert.match(p.run(['--help']).stdout, /^ {2}restore {28}the opposite \(FLOW\.md F19\)/m)
    assert.ok(json(p.run(['version', '--json'])).capabilities.includes('records.restore-command'))

    const restored = p.run(['restore', '--json'])
    assert.equal(restored.code, 0, restored.stderr)
    const answer = json(restored)
    assert.deepEqual([answer.files, answer.branch.from, answer.branch.to, answer.remaining], [[], hand, sealed, []])
    assert.match(answer.branch.kept, /^refs\/heads\/ratchet\/foreign\//)
    assert.equal(tip(p), sealed, 'the branch is back at the tip the record names')
    assert.equal(p.rev(answer.branch.kept), hand, 'the hand commit is kept, not lost')
    assert.equal(loadState(p.ctx).integration, sealed, 'nothing was accepted')
    assert.ok(halted(p), 'it ends no halt')
    assert.equal(integrityQuestion(p).status, 'open', 'nor the question, while the halt stands')
    assert.deepEqual(p.events('integration.restored').map((event) => [event.from, event.to, event.kept]), [[hand, sealed, answer.branch.kept]])
    assert.equal(p.events('human.action').at(-1).action, 'restore')

    const unhalted = p.run(['unhalt', '--json'])
    assert.equal(unhalted.code, 0)
    const question = integrityQuestion(p)
    assert.deepEqual(json(unhalted).closed, [question.id])
    assert.deepEqual([question.status, question.resolvedBy], ['resolved', 'ratchet'])
    assert.match(question.answer, /^The halt ended: what was changed outside ratchet is put back or sealed/)
    await p.addTask(own('b'))
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.events('halt').length, 1, 'the run goes on')
    assert.equal(p.task('b').status, 'accepted')

    // The kept work comes in through the gate.
    const adopted = p.run(['integration', 'adopt', hand])
    assert.equal(adopted.code, 0, adopted.stderr)
    assert.equal(p.events('sync.result').at(-1).by, 'adopt')
    assert.equal(loadState(p.ctx).integration, tip(p))
    assert.ok(await p.ctx.git.isAncestor(hand, tip(p)))
  })

  test('the mixed form of 20 Nov: state.json\'s integration edited to the moved branch; restore puts back both, keeps the commit, names task contract, and a trust afterwards accepts nothing', async () => {
    const p = await accepted()
    const sealed = tip(p)
    const hand = await moveByHand(p, { 'test/seeded.test.mjs': 'x\n' }, 're-seed display-1080p contract check')
    editJson(p, 'state.json', (state) => { state.integration = hand })
    await p.tick()
    assert.ok(halted(p))
    assert.deepEqual(p.events('integrity.violation').at(-1).paths, ['state.json'], 'the refs are judged only once the record holds')

    const restored = p.run(['restore'])
    assert.equal(restored.code, 0, restored.stderr)
    assert.match(restored.stdout, /^put back from the sealed record: state\.json \(each edit is kept under set-aside\/;/m)
    assert.match(restored.stdout, new RegExp(`put back from ${hand} to ${sealed}, the tip ratchet recorded; the commits it was moved to are kept on ratchet/foreign/`))
    assert.match(restored.stdout, new RegExp(`They only add test files \\(test/seeded\\.test\\.mjs\\): give them to their tasks with "ratchet task contract <task> --contract-ref ${hand}"`))
    assert.deepEqual(p.events('operator.restored').map((event) => event.path), ['state.json'])
    assert.equal(loadState(p.ctx).integration, sealed, 'state.json is the sealed one again')
    assert.equal(tip(p), sealed)
    const [kept] = p.events('integration.restored').map((event) => event.kept)
    assert.equal(p.rev(kept), hand)
    assert.ok(readdirSync(p.state('set-aside')).some((name) => name.startsWith('state.json.')), 'the edit is set aside')

    // A trust now has nothing to accept: the hand move never becomes ratchet's ungated (review finding).
    const trusted = p.run(['trust'])
    assert.equal(trusted.code, 0, trusted.stderr)
    assert.deepEqual(p.events('human.action').at(-1).accepted, [])
    assert.equal(p.events('integration.accepted').filter((event) => event.by === 'trust').length, 0)
    assert.equal(loadState(p.ctx).integration, sealed)

    assert.equal(p.run(['unhalt']).code, 0)
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.events('halt').length, 1, 'the run goes on')
  })

  test('two steps, limits.onOperatorEdit "halt": state.json, config.json and the branch all changed; the first restore puts back state.json, leaves config.json and names the order; the second puts back the branch', async () => {
    const p = await accepted({ limits: { onOperatorEdit: 'halt' } })
    const sealed = tip(p)
    const hand = await moveByHand(p)
    editJson(p, 'state.json', (state) => { state.integration = hand })
    editJson(p, 'config.json', (config) => { config.tick.maxAttempts = 3 })
    await p.tick()
    assert.ok(halted(p))

    const first = p.run(['restore', '--json'])
    assert.equal(first.code, 4)
    assert.deepEqual([json(first).files, json(first).branch, json(first).remaining], [['state.json'], null, ['config.json']])
    assert.equal(JSON.parse(readFileSync(p.state('config.json'), 'utf8')).tick.maxAttempts, 3, 'a hand edit of config.json is often meant: it is left')
    assert.equal(tip(p), hand, 'the branch is not looked at while the record does not hold')
    const words = p.run(['restore']).stdout
    assert.match(words, /left as edited, since a hand edit of these is often meant: config\.json \(modified\); if it is, "ratchet trust" seals it/)
    assert.match(words, /was not looked at, as it is judged against the record once the record holds: after that, run "ratchet restore" again \(it puts the branch back if it was moved\), then "ratchet unhalt"; "ratchet integration adopt <commit>" brings in what it keeps, through the gate/)

    const trusted = p.run(['trust'])
    assert.equal(trusted.code, 0, trusted.stderr)
    assert.deepEqual(p.events('human.action').at(-1).accepted, ['config.json'], 'trust seals the meant edit, never the hand-edited state.json')
    const second = p.run(['restore', '--json'])
    assert.equal(second.code, 0, second.stderr)
    assert.deepEqual([json(second).files, json(second).branch.from, json(second).branch.to], [[], hand, sealed])
    assert.equal(p.run(['unhalt']).code, 0)
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.events('halt').length, 1)
    assert.equal(p.run(['integration', 'adopt', hand]).code, 0)
  })

  test('two steps, at the defaults (limits.onOperatorEdit "restore"): config.json is put back with state.json, the order is named, and the branch is judged on the next run, by the sealed configuration', async () => {
    const p = await accepted()
    const sealed = tip(p)
    const hand = await moveByHand(p)
    editJson(p, 'state.json', (state) => { state.integration = hand })
    editJson(p, 'config.json', (config) => { config.tick.maxAttempts = 9 })
    await p.tick()
    assert.ok(halted(p))
    const first = p.run(['restore'])
    assert.equal(first.code, 4)
    assert.match(first.stdout, /config\.json was put back, so run "ratchet restore" again for \S+: this run read config\.json as it was edited, and judges no branch by it\. Then "ratchet unhalt", and "ratchet integration adopt <commit>" for what it keeps\. If the edit of config\.json was meant, "ratchet config set" applies it/)
    assert.deepEqual(p.events('operator.restored').map((event) => event.path).sort(), ['config.json', 'state.json'])
    assert.equal(JSON.parse(readFileSync(p.state('config.json'), 'utf8')).tick.maxAttempts, 2, 'the sealed configuration is back')
    assert.equal(tip(p), hand)
    const second = p.run(['restore', '--json'])
    assert.equal(second.code, 0, second.stderr)
    assert.deepEqual([json(second).files, json(second).branch.from, json(second).branch.to], [[], hand, sealed])
    assert.equal(p.run(['unhalt']).code, 0)
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.events('halt').length, 1)
  })

  test('queued while a cycle holds the lock, its waiter stopped by SIGTERM: the cycle halts on the moved branch, and the next, halted, applies the restore and nothing else', async () => {
    const p = await accepted({ commands: { inbox: 'on' } })
    const sealed = tip(p)
    await p.addTask({ ...own('slow'), priority: 1 })
    await p.addTask({ ...own('later'), priority: 9 })
    const running = p.tick()
    await waitFor(() => p.notes('w', 'started').includes('slow'), { timeoutMs: 30_000 })
    const hand = await moveByHand(p)
    const restore = ratchetAsync(p, ['restore', '--json', '--request', 'R-restore'])
    const hold = ratchetAsync(p, ['task', 'hold', 'later', 'not now', '--json', '--request', 'R-hold'])
    await waitFor(() => loadRequest(p.ctx, 'R-restore') !== null && loadRequest(p.ctx, 'R-hold') !== null, { timeoutMs: 10_000 })
    restore.child.kill('SIGTERM')
    hold.child.kill('SIGTERM')
    assert.equal((await restore.done).code, EXIT_IN_HANDS, 'a shutdown ends only the waiting')
    assert.equal((await hold.done).code, EXIT_IN_HANDS)
    await running
    assert.ok(halted(p), 'the cycle found the moved branch and halted')
    assert.equal(tip(p), hand)
    const holdBefore = loadRequest(p.ctx, 'R-hold')

    await p.tick()
    assert.equal(loadRequest(p.ctx, 'R-restore').state, 'applied')
    assert.equal(tip(p), sealed)
    assert.equal(p.rev(p.events('integration.restored').at(-1).kept), hand)
    assert.ok(halted(p), 'still halted: no queued command ends a halt')
    assert.deepEqual(loadRequest(p.ctx, 'R-hold'), holdBefore, 'the rest wait for the halt to end, and nothing is written about them')

    assert.equal(p.run(['unhalt']).code, 0)
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(loadRequest(p.ctx, 'R-hold').state, 'applied', 'applied once the halt has ended')
    assert.deepEqual([p.task('later').status, p.task('later').attempts.length], ['blocked', 0], 'held, so never started')
  })

  test('it never moves the branch back past ratchet\'s own work: an integration in flight goes to the end the branch holds, or is refused; a commit the journal names as ratchet\'s', async () => {
    const p = await accepted()
    const first = tip(p)
    await p.addTask(own('b'))
    assert.equal(await p.tick(), 0)
    const second = tip(p)
    assert.notEqual(first, second)
    const { receipt } = p.task('b').accepted
    const attempt = p.task('b').attempts.findLast((entry) => entry.outcome === 'accepted').n
    // A crash in the middle of b's integration, as the record would hold it: the move from first to second.
    const inFlight = () => saveState(p.ctx, { ...loadState(p.ctx), integration: first, integrating: { taskId: 'b', attempt, from: first, to: second, receipt } })

    // The branch holds the move's end, with a hand commit on top: it goes to that end, and the recovery finishes.
    inFlight()
    const onTop = await moveByHand(p)
    const finished = p.run(['restore'])
    assert.equal(finished.code, 0, finished.stdout + finished.stderr)
    assert.match(finished.stdout, new RegExp(`put back from ${onTop} to ${second}, the end of the integration in flight that it held: the next cycle's recovery finishes or undoes that integration`))
    assert.equal(tip(p), second)
    assert.equal(p.rev(p.events('integration.restored').at(-1).kept), onTop)
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.deepEqual([loadState(p.ctx).integration, loadState(p.ctx).integrating, halted(p)], [second, null, false], 'the recovery finished it')

    // The branch holds only the move's start: the move never reached it, and it goes to that start.
    inFlight()
    const beside = await moveByHand(p, { 'src/beside.txt': 'x\n' }, 'beside', first)
    assert.equal(p.run(['restore']).code, 0)
    assert.equal(tip(p), first)
    assert.equal(p.rev(p.events('integration.restored').at(-1).kept), beside)

    // Neither end: refused, and the refusal names the person's way out.
    const elsewhere = await moveByHand(p, { 'src/elsewhere.txt': 'x\n' }, 'unrelated', null)
    const refused = p.run(['restore', '--json'])
    assert.deepEqual([refused.code, json(refused).refused, tip(p)], [4, 'in-flight', elsewhere])
    assert.match(p.run(['restore']).stdout, new RegExp(`an integration is in flight \\(from ${first} to ${second}\\), and the branch holds neither end of it[^]*put the branch at one of the two by hand \\("git update-ref refs/heads/\\S+ ${first}"\\), then "ratchet unhalt"`))

    // A record behind ratchet's own journal: the commit b was accepted on lies between the tip and the branch.
    p.git('branch', '-f', p.ctx.config.integrationBranch, second)
    const hand = await moveByHand(p)
    saveState(p.ctx, { ...loadState(p.ctx), integrating: null, integration: first })
    const behind = p.run(['restore', '--json'])
    assert.equal(behind.code, 4)
    assert.deepEqual([json(behind).refused, tip(p)], ['ratchets-own', hand])
    assert.match(p.run(['restore']).stdout, new RegExp(`it holds ${second}, which ratchet itself made or accepted after the tip its record names`))
    assert.equal(tip(p), hand)
  })

  test('trust over a hand move that state.json was edited to match says in words what it accepts', async () => {
    const p = await accepted()
    const sealed = tip(p)
    const hand = await moveByHand(p)
    editJson(p, 'state.json', (state) => { state.integration = hand })
    const trusted = p.run(['trust'])
    assert.equal(trusted.code, 0, trusted.stderr)
    assert.ok(trusted.stdout.includes(`accepted the move of ${p.ctx.config.integrationBranch} from ${sealed} to ${hand}: 1 commit that no task made, which no gate checked ("ratchet restore" and "ratchet integration adopt <commit>" are the checked way)`), trusted.stdout)
    assert.equal(p.events('integration.accepted').at(-1).by, 'trust')
  })

  test('what it cannot put back it leaves, and says so: the branch checked out in a worktree, a damaged manifest, a tip that is no commit, a task ref moved', async () => {
    const p = await accepted()
    const sealed = tip(p)
    const hand = await moveByHand(p)
    const worktree = join(p.aux, 'checkout')
    p.git('worktree', 'add', '--quiet', worktree, p.ctx.config.integrationBranch)
    const checkedOut = p.run(['restore', '--json'])
    assert.equal(checkedOut.code, 4)
    assert.equal(json(checkedOut).refused, 'checked-out')
    assert.ok(p.run(['restore']).stdout.includes(`was not put back: it is checked out in ${worktree}, and moving it would leave that working tree showing the difference as staged changes`))
    assert.equal(tip(p), hand, 'that person\'s checkout is left as it is')
    p.git('worktree', 'remove', '--force', worktree)

    // A tip the record names that is no commit.
    const again = hand
    saveState(p.ctx, { ...loadState(p.ctx), integration: '0123456789abcdef0123456789abcdef01234567' })
    const noTip = p.run(['restore', '--json'])
    assert.deepEqual([noTip.code, json(noTip).refused, tip(p)], [4, 'no-tip', again])
    saveState(p.ctx, { ...loadState(p.ctx), integration: sealed })

    // A task's ref is reported, not moved: only the integration branch is put back.
    p.git('update-ref', 'refs/heads/ratchet/task/a', again)
    const partly = p.run(['restore', '--json'])
    assert.equal(partly.code, 4)
    assert.deepEqual([json(partly).branch.to, json(partly).remaining], [sealed, ['refs/heads/ratchet/task/a']])
    assert.equal(tip(p), sealed)
    p.git('update-ref', 'refs/heads/ratchet/task/a', p.task('a').accepted.commit)

    // A damaged manifest vouches for nothing: nothing is put back, and the branch is not looked at.
    const moved = await moveByHand(p)
    editJson(p, 'state.json', (state) => { state.tick = 999 })
    writeFileSync(p.ctx.paths.integrity(), '{ not json')
    const damaged = p.run(['restore', '--json'])
    assert.equal(damaged.code, 4)
    assert.deepEqual([json(damaged).files, json(damaged).branch], [[], null])
    assert.equal(loadState(p.ctx).tick, 999, 'nothing was put back from it')
    assert.equal(tip(p), moved)
  })

  test('the questions a halt opened close when it ends, with why, unless still to be decided: an integrity question stays open while the branch is still moved; a crash-loop question closes', async () => {
    const p = await accepted()
    await moveByHand(p)
    await p.tick()
    const question = integrityQuestion(p)
    const stillMoved = p.run(['unhalt', '--json'])
    assert.deepEqual(json(stillMoved).closed, [])
    assert.match(stillMoved.stderr, /is at [0-9a-f]{40}, not at [0-9a-f]{40}, the tip ratchet recorded: the next tick will halt again\. "ratchet restore" puts it back/)
    assert.equal(integrityQuestion(p).status, 'open', 'still to be decided: the next tick halts on it again')
    await p.tick()
    assert.ok(halted(p))
    assert.equal(integrityQuestion(p).id, question.id, 'the same question, not a second one')

    assert.equal(p.run(['restore']).code, 0)
    assert.deepEqual(json(p.run(['unhalt', '--json'])).closed, [question.id])

    // A crash loop's question: unhalt resets the counter, and nothing in it is left to decide.
    await openEscalation(p.ctx, { kind: 'crash-loop', question: 'The supervisor failed three ticks in a row.', notify: false })
    writeFileSync(p.state('HALT'), JSON.stringify({ reason: 'crash-loop', at: new Date().toISOString() }))
    const crash = p.escalations().findLast((entry) => entry.kind === 'crash-loop')
    assert.deepEqual(json(p.run(['unhalt', '--json'])).closed, [crash.id])
    assert.match(p.escalations().find((entry) => entry.id === crash.id).answer, /^The halt ended: "ratchet unhalt" reset the crash counter/)
  })

  test('with every option at its default, nothing changes until someone runs restore: the run stays halted, the branch where it was moved, and nothing is put back', async () => {
    const p = await accepted()
    const hand = await moveByHand(p)
    for (let n = 0; n < 3; n += 1) await p.tick()
    assert.ok(halted(p))
    assert.equal(tip(p), hand)
    assert.deepEqual([p.events('integration.restored').length, p.events('operator.restored').length], [0, 0])
    assert.equal(integrityQuestion(p).status, 'open')
  })
})
