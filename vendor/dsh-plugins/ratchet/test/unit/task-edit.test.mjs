/**
 * Changing a task that waits (DESIGN.md section 11.4): `task priority`, `task edit`, `task hold`, and the
 * claim of docs/SPEC-ISSUES.md O-1 that a field edit made while a tick runs is tolerated at every point where
 * the tick holds a snapshot of a waiting task. Those edits are made from inside the tick (a regression
 * command, a worker, a check, the manager), through the real command line, at exactly that point.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { editTask, transitionTask, updateTask } from '../../src/ledger.mjs'
import { runManager } from '../../src/manager.mjs'
import { loadState } from '../../src/state.mjs'
import { RATCHET_BIN, agent } from '../helpers/kit.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const FILES = { 'src/lib.txt': 'lib\n', 'test/keep.txt': 'kept\n' }
/** A worker that makes the check `test -f src/<id>.done` pass. */
const SOLVE = "write('src/' + TASK_ID + '.done', 'ok')"

async function cli(args, { repo, env = {} }) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', repo.dir], {
    env: cleanEnv(env),
    cwd: repo.dir,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    value = undefined
  }
  return { code, stdout, stderr, value }
}

/** A project with ready tasks `ids`, each checked by `test -f src/<id>.done`. */
async function project(ids = ['A'], { agents = { w: SOLVE }, config = {} } = {}) {
  const repo = await startProject({ files: FILES, agents, config })
  for (const id of ids) await repo.addTask({ id, check: { cmd: `test -f src/${id}.done`, timeoutSec: 30 } })
  return repo
}

const sealed = (repo, id) => readFileSync(repo.state('tasks', `${id}.json`), 'utf8')
const edits = (repo, id) => readdirSync(repo.state('evidence', id, '0')).filter((name) => name.startsWith('edit-')).sort()
/** The command line that edits a task of `repo`, for a shell command or a fake agent run inside a tick. */
const editLine = (repo, args) => [process.execPath, RATCHET_BIN, ...args, '--repo', repo.dir].map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(' ')

describe('11.4 task priority and task edit', () => {
  test('priority changes a waiting task in one sealed write, journals it and keeps the old value as evidence', async () => {
    const repo = await project(['A'])
    const r = await cli(['task', 'priority', 'A', '5', '--json', '--by', 'ui:owner'], { repo })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(repo.task('A').priority, 5)
    assert.deepEqual(r.value.fields, ['priority'])
    const action = repo.events('human.action').at(-1)
    assert.deepEqual({ action: action.action, taskId: action.taskId, before: action.before, after: action.after, by: action.by }, { action: 'task.priority', taskId: 'A', before: 100, after: 5, by: 'ui:owner' })
    assert.deepEqual(repo.events('task.edited', 'A').map((e) => e.fields), [['priority']])
    const [edited] = repo.events('task.edited', 'A')
    const kept = JSON.parse(readFileSync(repo.state('evidence', 'A', '0', `edit-${edited.seq}.json`), 'utf8'))
    assert.deepEqual([kept.before, kept.seq], [{ priority: 100 }, edited.seq], 'named by its journal event')
    assert.ok(repo.ctx.integrity.verify().ok)

    // The same value again writes nothing.
    const before = sealed(repo, 'A')
    const again = await cli(['task', 'priority', 'A', '5', '--json'], { repo })
    assert.equal(again.code, 0)
    assert.deepEqual(again.value.fields, [])
    assert.equal(sealed(repo, 'A'), before)
    assert.equal(repo.events('task.edited', 'A').length, 1)
    for (const bad of ['1.5', 'x', '']) assert.equal((await cli(['task', 'priority', 'A', bad], { repo })).code, 3, bad)
  })

  test('edit replaces each field it names; lists replace the whole list; --no-deps empties the dependencies', async () => {
    const repo = await project(['A', 'B'])
    let r = await cli(['task', 'edit', 'B', '--dep', 'A', '--json'], { repo })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(repo.task('B').deps, ['A'])
    r = await cli(['task', 'edit', 'B', '--title', 'New title', '--goal', 'New goal', '--accept', 'one', '--accept', 'two', '--scope', 'src/**', '--protect', 'docs/**', '--priority', '7', '--json'], { repo })
    assert.equal(r.code, 0, r.stderr)
    const task = repo.task('B')
    assert.deepEqual([task.title, task.goal, task.acceptance, task.scope, task.protected, task.priority], ['New title', 'New goal', ['one', 'two'], ['src/**'], ['docs/**'], 7])
    assert.deepEqual(r.value.fields.sort(), ['acceptance', 'goal', 'priority', 'protected', 'scope', 'title'])
    assert.equal(task.check.cmd, 'test -f src/B.done', 'the check is not editable')
    r = await cli(['task', 'edit', 'B', '--no-deps', '--json'], { repo })
    assert.deepEqual(repo.task('B').deps, [])
    assert.deepEqual(edits(repo, 'B'), repo.events('task.edited', 'B').map((e) => `edit-${e.seq}.json`).sort())
    assert.deepEqual(repo.events('human.action').filter((e) => e.action === 'task.edit').map((e) => e.fields.length), [1, 6, 1])
  })

  test('edits are refused outside proposed, ready, blocked and failed, with nothing written', async () => {
    const repo = await project(['READY', 'BLOCKED', 'FAILED', 'RUNNING', 'GATED', 'GONE'])
    const lease = { lockToken: 'test-token', attempt: 1, startedAt: new Date().toISOString() }
    transitionTask(repo.ctx, 'BLOCKED', 'blocked', { reason: 'test' })
    transitionTask(repo.ctx, 'FAILED', 'running', { reason: 'attempt', lease })
    transitionTask(repo.ctx, 'FAILED', 'failed', { reason: 'test' })
    transitionTask(repo.ctx, 'RUNNING', 'running', { reason: 'attempt', lease })
    transitionTask(repo.ctx, 'GATED', 'running', { reason: 'attempt', lease })
    transitionTask(repo.ctx, 'GATED', 'gated', { reason: 'test' })
    transitionTask(repo.ctx, 'GONE', 'superseded', { reason: 'human-reject', by: 'human' })
    for (const id of ['READY', 'BLOCKED', 'FAILED']) {
      assert.equal((await cli(['task', 'priority', id, '1'], { repo })).code, 0, id)
      assert.equal((await cli(['task', 'edit', id, '--title', `edited ${id}`], { repo })).code, 0, id)
    }
    for (const id of ['RUNNING', 'GATED', 'GONE']) {
      const before = sealed(repo, id)
      const r = await cli(['task', 'edit', id, '--title', 'nope', '--json'], { repo })
      assert.equal(r.code, 3, id)
      assert.equal(r.value.error.code, 'E_TRANSITION')
      assert.equal((await cli(['task', 'priority', id, '1'], { repo })).code, 3, id)
      assert.equal(sealed(repo, id), before, `${id} is unchanged`)
    }
    assert.equal((await cli(['task', 'edit', 'NOPE', '--title', 'x'], { repo })).code, 3)
  })

  test('an edit must pass the checks of creation: dependencies exist, no cycle, valid globs, non-empty text', async () => {
    const repo = await project(['A', 'B'])
    await cli(['task', 'edit', 'B', '--dep', 'A'], { repo })
    const refused = async (args, pattern) => {
      const before = sealed(repo, args[2])
      const r = await cli([...args, '--json'], { repo })
      assert.equal(r.code, 3, `${args.join(' ')}: ${r.stderr}`)
      assert.match(r.value.error.message, pattern)
      assert.equal(sealed(repo, args[2]), before)
    }
    await refused(['task', 'edit', 'A', '--dep', 'NOPE'], /task NOPE does not exist/)
    await refused(['task', 'edit', 'A', '--dep', 'A'], /cannot depend on itself/)
    await refused(['task', 'edit', 'A', '--dep', 'B'], /cycle/)
    await refused(['task', 'edit', 'A', '--scope', '../outside'], /scope/)
    await refused(['task', 'edit', 'A', '--title', '  '], /title/)
    assert.equal((await cli(['task', 'edit', 'A'], { repo })).code, 3, 'no field named')
    assert.equal((await cli(['task', 'edit', 'A', '--dep', 'B', '--no-deps'], { repo })).code, 3)
    assert.equal((await cli(['task', 'edit', 'A', '--check', 'true'], { repo })).code, 3, 'the check is not an option of edit')
  })

  test('acceptance statements a reviewer-added check refers to cannot be dropped', async () => {
    const repo = await project(['A'])
    updateTask(repo.ctx, 'A', (task) => {
      task.acceptance = ['first', 'second']
      task.extraChecks = [{ id: 'V1', acceptance: 1, cmd: 'true', timeoutSec: 10, origin: 'verifier' }]
    })
    const r = await cli(['task', 'edit', 'A', '--accept', 'only one', '--json'], { repo })
    assert.equal(r.code, 3)
    assert.match(r.value.error.message, /extra check V1 refers to statement 1/)
    assert.equal((await cli(['task', 'edit', 'A', '--accept', 'first, reworded', '--accept', 'second', '--accept', 'third'], { repo })).code, 0)
    assert.deepEqual(repo.task('A').acceptance, ['first, reworded', 'second', 'third'])
  })

  test('an edit that would leave nothing protecting the check is refused, unless the task is self-graded', async () => {
    const repo = await startProject({ files: FILES, agents: { w: SOLVE }, config: { project: { protected: [] } } })
    await repo.addTask({ id: 'A', protected: ['test/**'], check: { cmd: 'test -f src/A.done', timeoutSec: 30 } })
    assert.throws(() => editTask(repo.ctx, 'A', { protected: [] }), (error) => error.code === 'E_USAGE_TASK_EDIT' && /nothing would protect/.test(error.message))
    updateTask(repo.ctx, 'A', (task) => {
      task.flags = ['self-graded']
    })
    assert.deepEqual(editTask(repo.ctx, 'A', { protected: [] }).fields, ['protected'])
  })

  test('priority and edit take no lock; hold waits for it', async () => {
    const repo = await project(['A'])
    const other = await repo.holdLock({ mode: 'tick' })
    try {
      assert.equal((await cli(['task', 'priority', 'A', '3', '--wait', '0'], { repo })).code, 0)
      assert.equal((await cli(['task', 'edit', 'A', '--goal', 'while a tick runs', '--wait', '0'], { repo })).code, 0)
      const held = await cli(['task', 'hold', 'A', 'not now', '--wait', '0', '--json'], { repo })
      assert.equal(held.value.error.code, 'E_LOCK_BUSY')
    } finally {
      other.lock.release()
    }
    assert.equal(repo.task('A').goal, 'while a tick runs')
  })
})

describe('11.4 task hold', () => {
  test('hold blocks a ready task without a question; the tick does not open one; retry releases it', async () => {
    const repo = await project(['A', 'B'])
    let r = await cli(['task', 'hold', 'A', 'wait for the art pass', '--json', '--by', 'ui:owner'], { repo })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual([repo.task('A').status, repo.task('A').statusReason], ['blocked', 'human-hold'])
    assert.deepEqual(repo.events('human.action').filter((e) => e.action === 'task.hold').map(({ taskId, why, by }) => ({ taskId, why, by })), [{ taskId: 'A', why: 'wait for the art pass', by: 'ui:owner' }])
    assert.equal((await repo.tick()), 0)
    assert.deepEqual(repo.escalations().filter((e) => e.taskId === 'A'), [], 'no question for a held task')
    assert.equal(repo.task('B').status, 'accepted', 'other work went on')
    assert.equal(repo.task('A').attempts.length, 0, 'the held task did not run')
    r = await cli(['task', 'retry', 'A'], { repo })
    assert.equal(r.code, 0)
    assert.equal(repo.task('A').status, 'ready')
  })

  test('only a ready task can be held, and only with a reason', async () => {
    const repo = await project(['A'])
    assert.equal((await cli(['task', 'hold', 'A'], { repo })).code, 3)
    transitionTask(repo.ctx, 'A', 'superseded', { reason: 'human-reject', by: 'human' })
    const r = await cli(['task', 'hold', 'A', 'x', '--json'], { repo })
    assert.equal(r.code, 3)
    assert.equal(r.value.error.code, 'E_TRANSITION')
  })
})

describe('SPEC-ISSUES O-1: a field edit made while a tick runs is tolerated where the tick holds a snapshot', () => {
  test('during the baseline measured before a dispatch choice: the attempt chosen after it sees the edit', async () => {
    const repo = await startProject({
      files: FILES,
      agents: { w: SOLVE },
      config: (r) => ({ project: { regression: { cmd: `${editLine(r, ['task', 'edit', 'B', '--title', 'edited during the baseline'])} >/dev/null 2>&1; true`, timeoutSec: 60 } } }),
    })
    await repo.addTask({ id: 'A', priority: 1, check: { cmd: 'test -f src/A.done', timeoutSec: 30 } })
    await repo.addTask({ id: 'B', priority: 2, check: { cmd: 'test -f src/B.done', timeoutSec: 30 } })
    assert.equal(await repo.tick(), 0)
    const edited = repo.events('task.edited', 'B')
    assert.equal(edited.length, 1)
    const firstStart = repo.events('attempt.start')[0]
    assert.ok(edited[0].seq < firstStart.seq, 'the edit landed while the tick measured the baseline, before its first lease')
    assert.equal(repo.task('B').title, 'edited during the baseline')
    assert.match(readFileSync(repo.state('evidence', 'B', '1', 'brief.md'), 'utf8'), /edited during the baseline/)
    assert.deepEqual(['A', 'B'].map((id) => repo.task(id).status), ['accepted', 'accepted'])
    assert.ok(repo.ctx.integrity.verify().ok)
    assert.equal(repo.exists('.ratchet/HALT'), false)
  })

  test("during another task's worker run: the next dispatch choice uses the new priority; the running task refuses edits", async () => {
    const worker = (r) => agent(r, 'w', `
      const { spawnSync } = await import('node:child_process')
      if (TASK_ID === 'A') {
        const run = (line) => spawnSync('/bin/sh', ['-c', line], { stdio: 'ignore' }).status
        note('codes', String(run(${JSON.stringify(editLine(r, ['task', 'priority', 'C', '1']))})))
        note('codes', String(run(${JSON.stringify(editLine(r, ['task', 'edit', 'A', '--title', 'mine']))})))
      }
      ${SOLVE}`)
    const repo = await startProject({ files: FILES, agents: { w: worker }, config: { tick: { maxAttempts: 5 } } })
    for (const [id, priority] of [['A', 1], ['B', 50], ['C', 100]]) await repo.addTask({ id, priority, check: { cmd: `test -f src/${id}.done`, timeoutSec: 30 } })
    assert.equal(await repo.tick(), 0)
    assert.deepEqual(repo.notes('w', 'codes'), ['0', '3'], 'the waiting task took the edit; the running one refused it')
    assert.deepEqual(repo.events('attempt.start').map((e) => e.taskId), ['A', 'C', 'B'])
    assert.equal(repo.task('A').title, 'fix A', 'the running task kept its text')
    assert.ok(repo.ctx.integrity.verify().ok)
  })

  test('during the contract gate of the edited task itself: the admission is recorded and the edit is kept', async () => {
    const repo = await startProject({ files: FILES, agents: { w: SOLVE } })
    const check = `${editLine(repo, ['task', 'edit', 'P', '--goal', 'edited during admission'])} >/dev/null 2>&1; test -f src/P.done`
    await repo.addTask({ id: 'P', check: { cmd: check, timeoutSec: 60 } })
    const task = repo.task('P')
    assert.deepEqual([task.status, task.goal], ['ready', 'edited during admission'])
    assert.deepEqual(repo.events('task.contract', 'P').map((e) => e.result), ['admitted'])
    assert.ok(repo.events('task.edited', 'P').length >= 1)
    assert.ok(repo.ctx.integrity.verify().ok)
  })

  test("during the manager's review: its later write keeps the human's edit, and both take effect", async () => {
    const prioritize = { kind: 'prioritize', taskId: 'fix', priority: 1, observation: 'It blocks the route.', reason: 'Do it first.' }
    const manager = (r) => agent(r, 'm', `
      const { spawnSync } = await import('node:child_process')
      spawnSync('/bin/sh', ['-c', ${JSON.stringify(editLine(r, ['task', 'edit', 'fix', '--title', 'edited during the review']))}], { stdio: 'ignore' })
      out('manager', ${JSON.stringify({ summary: 'One task matters now.', actions: [prioritize] })})`, { frontier: true })
    const repo = await startProject({ files: FILES, agents: { m: manager }, config: { roles: { worker: [], manager: 'm' } } })
    await repo.addTask({ check: { cmd: 'test -f src/fix.done', timeoutSec: 30 } })
    const result = await runManager(repo.ctx, { state: loadState(repo.ctx) })
    assert.equal(result.state, 'ok', JSON.stringify(result))
    assert.deepEqual([repo.task('fix').title, repo.task('fix').priority], ['edited during the review', 1])
    assert.ok(repo.ctx.integrity.verify().ok)
  })

  test("a priority the human set while the manager's review ran is kept; the review's prioritize is not applied", async () => {
    const prioritize = { kind: 'prioritize', taskId: 'fix', priority: 1, observation: 'It blocks the route.', reason: 'Do it first.' }
    const manager = (r) => agent(r, 'm', `
      const { spawnSync } = await import('node:child_process')
      spawnSync('/bin/sh', ['-c', ${JSON.stringify(editLine(r, ['task', 'priority', 'fix', '40']))}], { stdio: 'ignore' })
      out('manager', ${JSON.stringify({ summary: 'One task matters now.', actions: [prioritize] })})`, { frontier: true })
    const repo = await startProject({ files: FILES, agents: { m: manager }, config: { roles: { worker: [], manager: 'm' } } })
    await repo.addTask({ check: { cmd: 'test -f src/fix.done', timeoutSec: 30 } })
    const result = await runManager(repo.ctx, { state: loadState(repo.ctx) })
    assert.equal(result.state, 'ok', JSON.stringify(result))
    assert.equal(repo.task('fix').priority, 40, 'the human’s priority stands')
    const [action] = repo.events('manager.action')
    assert.deepEqual([action.action, action.applied, action.reason], ['prioritize', false, 'a human set this task’s priority while the review ran'])
  })
})
