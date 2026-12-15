/**
 * FL-15, parts 3 and 4 (FLOW.md F15.3, F15.4). A task whose check names a protected file that exists nowhere
 * (not on its base, not in its contract) is held before any try is spent, at admission and at re-admission,
 * with an escalation that names the file and the remedy. Live run: T0133 spent 7 attempts on every tier on
 * "check file not found". `ratchet task contract <id> --contract-ref REF` gives such a task its test files
 * through the contract gate; they reach the integration branch only when the task is accepted. A sync that
 * brings the file releases the task too.
 */
import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { integrationRef } from '../../src/ledger.mjs'
import { placement } from '../../src/requests.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FILES = { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n', 'test/present.check.sh': 'grep -qx fixed src/present.txt\n' }
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const named = (id, cmd = `sh test/${id}.check.sh`) => ({ id, check: { cmd, timeoutSec: 30 } })

function project(config = {}) {
  return startProject({ files: FILES, agents: { w: WORKER }, config: { project: { protected: ['test/**'] }, tick: { maxAttempts: 2 }, ...config } })
}

const tip = (p) => p.rev(p.ctx.config.integrationBranch)

/** Add a human task without the helper's insistence on `ready` (a held task is admitted, then blocked). */
async function add(p, input, extra = []) {
  const result = p.run(['task', 'add', '--id', input.id, '--title', `make ${input.id}`, '--goal', `make ${input.id}`, '--check', input.check.cmd, ...extra, '--json'])
  assert.equal(result.code, 0, result.stderr)
  return p.task(input.id)
}

/** A commit that adds files on top of the integration tip, on no branch: what --contract-ref names. */
async function sideCommit(p, files) {
  const base = tip(p)
  return (await p.ctx.git.buildCommit({ base, parents: [base], files, message: 'test files' })).commit
}

describe('a check whose file exists nowhere (FL-15)', () => {
  test('at admission: admitted, then held; no try is spent; the escalation names the file and the remedy', async () => {
    const p = await project()
    const task = await add(p, named('camera'))
    assert.deepEqual([task.status, task.statusReason, task.checkMissing.paths], ['blocked', 'check-missing', ['test/camera.check.sh']])
    const [contract] = p.events('task.contract', 'camera')
    assert.deepEqual([contract.result, contract.missing], ['admitted', ['test/camera.check.sh']])
    const [question] = p.openEscalations('check-missing')
    assert.equal(question.taskId, 'camera')
    assert.match(question.question, /its check names test\/camera\.check\.sh, which exists nowhere/)
    assert.match(question.recommendation, /ratchet task contract camera --contract-ref <that commit>/)
    assert.deepEqual(question.context.paths, ['test/camera.check.sh'])

    await p.tick()
    assert.equal(p.task('camera').attempts.length, 0, 'no try started')
    assert.equal(p.prompts('w').length, 0)
  })

  test('never held: a file setup makes, a glob, a path a worker may write, a test a steward is to add, a file that is there', async () => {
    const p = await project({ project: { protected: ['test/**'], setup: { cmd: "mkdir -p test/gen && printf 'grep -qx fixed src/gen.txt\\n' > test/gen/check.sh" }, regression: { cmd: 'true' } } })
    for (const input of [named('gen', 'sh test/gen/check.sh'), named('glob', 'sh test/glob*.check.sh'), named('free', 'sh scripts/free.sh'), named('present')]) {
      const task = await add(p, input)
      assert.equal(task.status, 'ready', input.id)
    }
    // QUALITY.md Q2: a test steward's new test, in its scope, is the steward's to write.
    assert.equal((await add(p, named('steward', 'node --test test/steward.test.mjs'), ['--profile', 'test-steward', '--scope', 'test/**'])).status, 'ready')
    assert.equal(p.openEscalations('check-missing').length, 0)
  })

  test('at re-admission: the file left the branch after admission; the try is held before the worker runs, uncounted', async () => {
    const p = await project()
    await add(p, named('present'))
    // What run 40's revert did: the check file is taken off the integration branch.
    const state = loadState(p.ctx)
    const { commit } = await p.ctx.git.buildCommit({ base: state.integration, parents: [state.integration], remove: ['test/present.check.sh'], message: 'a revert that took the file' })
    await p.ctx.git.updateRef(integrationRef(p.ctx.config), commit, state.integration)
    saveState(p.ctx, { ...state, integration: commit })

    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    const task = p.task('present')
    assert.deepEqual([task.status, task.statusReason, task.checkMissing.paths], ['blocked', 'check-missing', ['test/present.check.sh']])
    const [attempt] = task.attempts
    assert.equal(attempt.outcome, 'check-missing')
    assert.deepEqual([task.tier, task.failedInTier], [0, 0], 'not a failed attempt, no tier move')
    assert.equal(p.prompts('w').length, 0, 'no worker ran')
    assert.equal(p.openEscalations('check-missing').length, 1)
  })

  test('released by a sync that brings the file; the released task then runs normally', async () => {
    const p = await project()
    await add(p, named('camera'))
    p.write('test/camera.check.sh', 'grep -qx fixed src/camera.txt\n')
    p.commit('the camera test')
    assert.equal(p.run(['sync']).code, 0)
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    const [found] = p.events('check.found')
    assert.deepEqual([found.taskId, found.paths], ['camera', ['test/camera.check.sh']])
    assert.equal(p.task('camera').status, 'accepted', p.logs.join('\n'))
    assert.equal(p.task('camera').checkMissing, undefined)
    assert.deepEqual(p.openEscalations('check-missing'), [])
  })

  test('released by `ratchet task contract`: the files arrive as a contract, on the branch only once the task is accepted', async () => {
    const p = await project()
    await add(p, named('hero'))
    const ref = await sideCommit(p, { 'test/hero.check.sh': 'grep -qx fixed src/hero.txt\n' })
    const given = p.run(['task', 'contract', 'hero', '--contract-ref', ref, '--json'])
    assert.equal(given.code, 0, given.stderr)
    const task = p.task('hero')
    assert.deepEqual([task.status, task.contract.files], ['ready', ['test/hero.check.sh']])
    assert.deepEqual(p.openEscalations('check-missing'), [])
    const [event] = p.events('task.contract.given')
    assert.deepEqual([event.taskId, event.files, event.by], ['hero', ['test/hero.check.sh'], 'human'])
    assert.equal(p.show(tip(p), 'test/hero.check.sh'), null, 'nothing on the integration branch yet')

    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.task('hero').status, 'accepted', p.logs.join('\n'))
    assert.equal(p.show(tip(p), 'test/hero.check.sh'), 'grep -qx fixed src/hero.txt', 'on the branch with the accepted task')
  })

  test('`task contract` refuses a settled task, one with contract files, and files the gate does not admit; nothing changes', async () => {
    const p = await project()
    await add(p, named('hero'))
    const passing = await sideCommit(p, { 'test/hero.check.sh': 'exit 0\n' })
    const refused = p.run(['task', 'contract', 'hero', '--contract-ref', passing])
    assert.notEqual(refused.code, 0)
    assert.match(refused.stderr, /the contract gate refuses task hero .*check-passes-on-baseline/)
    assert.deepEqual([p.task('hero').status, p.task('hero').contract.files], ['blocked', []])

    const good = await sideCommit(p, { 'test/hero.check.sh': 'grep -qx fixed src/hero.txt\n' })
    assert.equal(p.run(['task', 'contract', 'hero', '--contract-ref', good]).code, 0)
    const again = await sideCommit(p, { 'test/hero2.check.sh': 'exit 1\n' })
    const twice = p.run(['task', 'contract', 'hero', '--contract-ref', again])
    assert.notEqual(twice.code, 0)
    assert.match(twice.stderr, /has contract files already/)

    assert.equal(await p.tick(), 0)
    const settled = p.run(['task', 'contract', 'hero', '--contract-ref', again])
    assert.notEqual(settled.code, 0)
    assert.match(settled.stderr, /task hero is accepted/)
  })

  test('through the inbox, `task contract` waits while its task\'s try is in flight', () => {
    const request = { command: 'task contract', args: ['hero'], options: { 'contract-ref': 'abc' } }
    assert.equal(placement(request, { during: 'dispatch', inFlight: new Set(['hero']), touched: ['hero'] }).act, 'defer')
    assert.equal(placement(request, { during: 'dispatch', inFlight: new Set(['other']), touched: ['hero'] }).act, 'apply')
  })
})
