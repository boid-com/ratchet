/**
 * FL-17, step b (FLOW.md F17.1, F17.3, F17.4). With `limits.onOutsideEdit: "restore"`, state.json, task records
 * and the integration branch changed outside ratchet are put back from the sealed record instead of halting
 * the run. The edit is set aside, the notice names the command that applies it properly, and the work goes on.
 * Ratchet halts as before when it cannot restore: no trustworthy copy, the branch checked out in a worktree,
 * or the same thing changed again and again. `ratchet integration adopt <commit>` brings a commit in behind
 * the sync gate. A stall is said once a period. Off, everything halts as before.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { createManualClock } from '../../src/clock.mjs'
import { createContext } from '../../src/context.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { loadState } from '../../src/state.mjs'
import { runTick } from '../../src/tick.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FIX = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const own = (id, extra = {}) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 }, ...extra })

function project(limits = { onOutsideEdit: 'restore' }, more = {}) {
  return startProject({ files: { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n' }, agents: { w: FIX }, config: { limits, tick: { maxAttempts: 2 }, ...more } })
}

const tip = (p) => p.rev(p.ctx.config.integrationBranch)
/** Edit a sealed JSON file by hand, as the operator's Python one-liner did. */
function editJson(p, rel, change) {
  const file = p.state(...rel.split('/'))
  const value = JSON.parse(readFileSync(file, 'utf8'))
  change(value)
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}
/** A commit by "contributor" on top of the integration tip, made outside ratchet. */
async function handCommit(p, files, subject) {
  const parent = tip(p)
  const { tree } = await p.ctx.git.buildCommit({ base: parent, parents: [parent], files, message: subject })
  const env = { ...process.env, GIT_AUTHOR_NAME: 'contributor', GIT_AUTHOR_EMAIL: 'contributor@example.invalid', GIT_COMMITTER_NAME: 'contributor', GIT_COMMITTER_EMAIL: 'contributor@example.invalid' }
  return execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', subject], { cwd: p.dir, env, encoding: 'utf8' }).trim()
}
const notes = (p) => (existsSync(p.state('NOTES.md')) ? readFileSync(p.state('NOTES.md'), 'utf8') : '')

describe('outside edits put back from the sealed record (FL-17, F17.1)', () => {
  test('a running project\'s night: hand edits of a task\'s priority and of state.json, the branch moved to a hand commit; the run goes on, nothing halts, the notice names each command', async () => {
    const p = await project()
    await p.addTask(own('a'))
    await p.addTask(own('b'))
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    const sealedTip = tip(p)
    // The operator's edits, none through ratchet.
    editJson(p, 'tasks/b.json', (task) => { task.priority = 1 })
    const hand = await handCommit(p, { 'test/seeded.test.mjs': 'x\n' }, 're-seed display-1080p contract check')
    p.git('update-ref', integrationRef(p.ctx.config), hand)
    editJson(p, 'state.json', (state) => { state.integration = hand })

    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.events('halt').length, 0, 'nothing halted')
    assert.equal(p.task('b').priority, 100, 'the hand edit was not applied')
    assert.equal(loadState(p.ctx).integration, tip(p), 'the record and the branch agree')
    assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', hand, tip(p)], { cwd: p.dir }).status, 1, 'the hand commit is not on the branch')
    assert.deepEqual(p.events('operator.restored').map((event) => event.path).sort(), ['state.json', 'tasks/b.json'])
    const [restored] = p.events('integration.restored')
    assert.deepEqual([restored.from, restored.to], [hand, sealedTip])
    assert.match(restored.kept, /^refs\/heads\/ratchet\/foreign\//)
    assert.equal(p.rev(restored.kept), hand, 'the hand commit is kept')
    // (a) the state was put back first: the ref was judged against the sealed tip, not the edited one.
    const order = p.journal().filter((event) => ['operator.restored', 'integration.restored'].includes(event.type)).map((event) => event.type)
    assert.deepEqual(order.at(-1), 'integration.restored')
    const text = notes(p)
    assert.match(text, /ratchet task priority b 1/)
    assert.match(text, new RegExp(`ratchet integration adopt ${hand}`))
    assert.match(text, /They only add test files \(test\/seeded\.test\.mjs\): give them to their tasks with "ratchet task contract <task> --contract-ref/)
    // The work goes on with the sealed record.
    assert.equal(p.task('b').status, 'accepted', p.logs.join('\n'))
    const status = JSON.parse(p.run(['status', '--json']).stdout)
    // FLOW.md F20: each piece of set-aside work says how it was kept and where it stands.
    assert.deepEqual(status.foreign, [{ ref: restored.kept, commit: hand, form: 'restore', question: null, state: 'waiting', settled: null }])
  })

  test('off (the default): the same edits halt the run, as before', async () => {
    const p = await project({})
    await p.addTask(own('a'))
    assert.equal(await p.tick(), 0)
    editJson(p, 'tasks/a.json', (task) => { task.priority = 1 })
    await p.tick()
    assert.equal(p.events('halt').length, 1)
    assert.equal(p.events('operator.restored').length, 0)
    assert.equal(existsSync(p.state('sealed', 'tasks__a.json')), false, 'no task copies are kept when off')
  })

  test('a rewound branch is put forward to the sealed tip; nothing is kept, nothing lost', async () => {
    const p = await project()
    await p.addTask(own('a'))
    assert.equal(await p.tick(), 0)
    const sealedTip = tip(p)
    p.git('update-ref', integrationRef(p.ctx.config), p.head)
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    const [restored] = p.events('integration.restored')
    assert.deepEqual([restored.from, restored.to, restored.kept], [p.head, sealedTip, null])
    assert.equal(tip(p), sealedTip)
    assert.equal(p.events('halt').length, 0)
  })

  test('a deleted integration branch is made again at the sealed tip (FL-17, F17.5); off, the run halts as before', async () => {
    const p = await project()
    await p.addTask(own('a'))
    assert.equal(await p.tick(), 0)
    const sealedTip = tip(p)
    await p.addTask(own('b', { deps: ['a'] }))
    p.git('update-ref', '-d', integrationRef(p.ctx.config))
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    const [restored] = p.events('integration.restored')
    assert.deepEqual([restored.from, restored.to, restored.kept], [null, sealedTip, null])
    assert.equal(p.task('b').status, 'accepted')
    assert.equal(p.events('halt').length, 0)

    const off = await project({})
    assert.equal(await off.tick(), 0)
    off.git('update-ref', '-d', integrationRef(off.ctx.config))
    await off.tick()
    assert.equal(off.events('halt').length, 1)
  })

  test('the branch checked out in a worktree is never moved: the run halts as before', async () => {
    const p = await project()
    await p.addTask(own('a'))
    assert.equal(await p.tick(), 0)
    const hand = await handCommit(p, { 'notes.txt': 'x\n' }, 'by hand')
    p.git('update-ref', integrationRef(p.ctx.config), hand)
    const worktree = join(p.aux, 'checkout')
    p.git('worktree', 'add', '--quiet', worktree, p.ctx.config.integrationBranch)
    await p.tick()
    assert.equal(p.events('integration.restored').length, 0)
    assert.equal(p.events('halt').length, 1)
    assert.equal(tip(p), hand, 'that person\'s checkout is left as it is')
    p.git('worktree', 'remove', '--force', worktree)
  })

  test('the same file changed again and again: after three restores within 30 minutes, the fourth halts', async () => {
    const p = await project()
    await p.addTask(own('a', { entry: { cmd: 'false', timeoutSec: 10 } }))
    for (let n = 1; n <= 3; n += 1) {
      editJson(p, 'tasks/a.json', (task) => { task.priority = n })
      assert.equal(await p.tick(), 0, p.logs.join('\n'))
      assert.equal(p.events('operator.restored').length, n)
    }
    editJson(p, 'tasks/a.json', (task) => { task.priority = 4 })
    await p.tick()
    assert.equal(p.events('operator.restored').length, 3)
    assert.equal(p.events('halt').length, 1)
  })

  test('a copy that does not match its manifest entry is never used: the run halts', async () => {
    const p = await project()
    await p.addTask(own('a', { entry: { cmd: 'false', timeoutSec: 10 } }))
    assert.equal(await p.tick(), 0)
    // A copy that is not what ratchet sealed (a crash between the seal and its copy, or an outside write).
    writeFileSync(p.state('sealed', 'state.json'), '{}\n')
    editJson(p, 'state.json', (state) => { state.tick = 999 })
    await p.tick()
    assert.equal(p.events('operator.restored').length, 0)
    assert.equal(p.events('halt').length, 1)
  })
})

describe('integration adopt (FL-17, F17.3)', () => {
  test('a commit is brought in behind the sync gate and journaled as adopted; the one the branch was moved to by hand, too', async () => {
    const p = await project({}, { project: { protected: ['test/**'], regression: { cmd: 'test ! -f src/bad.txt' } } })
    assert.equal(await p.tick(), 0)
    const from = tip(p)
    const good = await handCommit(p, { 'src/good.txt': 'good\n' }, 'a good change')
    const adopted = p.run(['integration', 'adopt', good, '--json'])
    assert.equal(adopted.code, 0, adopted.stderr)
    assert.equal(tip(p), good)
    const sync = p.events('sync.result').at(-1)
    assert.deepEqual([sync.result, sync.by, sync.from, sync.to], ['advanced', 'adopt', from, good])
    assert.deepEqual(p.events('integration.accepted').at(-1).commits, [good])

    // A change the gate refuses is not adopted.
    const bad = await handCommit(p, { 'src/bad.txt': 'bad\n' }, 'a bad change')
    const refused = p.run(['integration', 'adopt', bad])
    assert.notEqual(refused.code, 0)
    assert.equal(tip(p), good)

    // The branch moved to a commit by hand (restore off): adopt puts it back, then judges the commit.
    const next = await handCommit(p, { 'src/next.txt': 'next\n' }, 'moved by hand')
    p.git('update-ref', integrationRef(p.ctx.config), next)
    const moved = p.run(['integration', 'adopt', next])
    assert.equal(moved.code, 0, moved.stderr)
    assert.equal(tip(p), next)
    assert.equal(loadState(p.ctx).integration, next)
  })
})

describe('a stall is said (FL-17, F17.4)', () => {
  test('nothing moved for notify.stallMinutes while a task is ready: one run.stalled and one notify a period; status leads with it', async () => {
    const p = await startProject({
      agents: { w: FIX },
      config: (repo) => ({ notify: { cmd: `echo "$RATCHET_EVENT" >> "${join(repo.aux, 'notify.log')}"`, stallMinutes: 20 } }),
    })
    await p.addTask(own('a', { entry: { cmd: 'false', timeoutSec: 10 } }))
    const clock = createManualClock({ now: new Date(Date.now() + 1000) })
    const ctx = createContext({ repo: p.dir, stateDir: join(p.dir, '.ratchet'), config: p.ctx.config, env: cleanEnv(), clock, log: () => {} })
    const tick = () => runTick(ctx, { handleSignals: false })
    await tick()
    assert.equal(p.events('run.stalled').length, 0)
    clock.advance(25 * 60_000)
    await tick()
    clock.advance(60_000)
    await tick()
    assert.equal(p.events('run.stalled').length, 1, 'once a period')
    assert.equal(p.events('run.stalled')[0].ready, 1)
    assert.deepEqual(readFileSync(join(p.aux, 'notify.log'), 'utf8').split('\n').filter(Boolean), ['run.stalled'])
    clock.advance(21 * 60_000)
    await tick()
    assert.equal(p.events('run.stalled').length, 2)
    // status, at the same time, leads with it and says it in JSON too.
    const at = { env: { RATCHET_FAKE_NOW: clock.iso() } }
    const status = p.run(['status'], at)
    assert.match(status.stdout.split('\n')[0], /^STALLED: nothing has moved for \d+ minutes \(since [^)]+\) while 1 task is ready/)
    assert.equal(JSON.parse(p.run(['status', '--json'], at).stdout).stalled.ready, 1)
  })
})
