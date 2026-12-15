/**
 * Cancelling one try (DESIGN.md section 11.9): `task cancel` stops the worker running one task, through its
 * run monitor, while the other workers of the tick go on; the try is `aborted`, not a failure.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { EXIT } from '../../src/errors.mjs'
import { createTask, transitionTask } from '../../src/ledger.mjs'
import { waitFor } from '../helpers/kit.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

/** `stuck` works without end until it is killed; any other task writes its file after a second. */
const WORKER = `note('started', TASK_ID)
if (TASK_ID === 'stuck') { for (let i = 0; i < 600; i++) { say('working'); await sleep(100) } }
await sleep(1000)
write('src/' + TASK_ID + '/out.txt', 'made by ' + TASK_ID + '\\n')`

async function cli(repo, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', repo.dir], {
    env: cleanEnv(),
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
  return { code, stderr, value }
}

function ready(project, id, priority) {
  createTask(project.ctx, { id, title: id, goal: `make ${id}`, check: { cmd: `test -f src/${id}/out.txt`, timeoutSec: 30 }, scope: [`src/${id}/**`], priority })
  transitionTask(project.ctx, id, 'ready', { reason: 'test' })
}

async function twoRunning() {
  // Two tries per cycle: the cancelled task is ready again, and a third try would start it at once.
  const project = await startProject({
    files: { 'test/keep.txt': 'kept\n' },
    agents: { w: WORKER },
    config: { parallel: { max: 2 }, monitor: { pollSeconds: 0.2 }, tick: { maxAttempts: 2 } },
  })
  ready(project, 'stuck', 10)
  ready(project, 'other', 20)
  const tick = project.tick()
  await waitFor(() => project.notes('w', 'started').length === 2, { timeoutMs: 30_000 })
  return { project, tick }
}

describe('11.9 task cancel', () => {
  test('stops the one worker; its try is aborted, not a failure, and the task is ready; the other task is accepted', async () => {
    const { project, tick } = await twoRunning()
    const started = Date.now()
    const r = await cli(project, ['task', 'cancel', 'stuck', 'it is going the wrong way', '--json', '--by', 'ui:owner', '--request', 'c-1'])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.value, { taskId: 'stuck', attempt: 1, hold: false })
    assert.equal(await tick, EXIT.OK)
    assert.ok(Date.now() - started < 30_000, 'the stuck worker was stopped, not left to run its minute')

    const stuck = project.task('stuck')
    assert.equal(stuck.attempts.length, 1)
    const [record] = stuck.attempts
    assert.deepEqual([record.outcome, record.ended, record.killReason], ['aborted', 'killed', 'cancel'])
    assert.deepEqual([stuck.status, stuck.failedInTier, stuck.lease], ['ready', 0, null])
    assert.equal(record.feedback, null, 'the next brief is not told about it')
    assert.deepEqual(project.events('attempt.kill', 'stuck').map((event) => event.reason), ['cancel'])
    assert.match(project.events('attempt.kill', 'stuck')[0].detail, /it is going the wrong way/)
    assert.deepEqual(project.task('other').attempts.map((attempt) => attempt.outcome), ['accepted'])
    const [action] = project.events('human.action').filter((event) => event.action === 'task.cancel')
    assert.deepEqual([action.taskId, action.attempt, action.hold, action.by, action.request], ['stuck', 1, false, 'ui:owner', 'c-1'])
    assert.equal(existsSync(project.state('cancel', 'stuck.json')), false, 'the request is removed once the run ended')
    assert.deepEqual(project.openEscalations(), [])
  })

  test('with --attempt, only that try is cancelled: a request for another try is refused and changes nothing', async () => {
    const { project, tick } = await twoRunning()
    // The operator saw try 2 running, but try 1 runs now (or the other way round): nothing is cancelled.
    const wrong = await cli(project, ['task', 'cancel', 'stuck', 'stop it', '--attempt', '2', '--json'])
    assert.equal(wrong.code, 3, wrong.stderr)
    assert.equal(wrong.value.error.code, 'E_TRANSITION')
    assert.match(wrong.value.error.message, /try 2 of task stuck is not running now \(try 1 is\); nothing was cancelled/)
    assert.equal(existsSync(project.state('cancel', 'stuck.json')), false, 'no request is written')
    assert.deepEqual(project.events('human.action').filter((event) => event.action === 'task.cancel'), [])
    for (const bad of ['0', '1.5', 'one']) {
      assert.equal((await cli(project, ['task', 'cancel', 'stuck', 'stop it', '--attempt', bad])).code, 3, `--attempt ${bad} is a usage error`)
    }
    // The try that runs is cancelled when named.
    const right = await cli(project, ['task', 'cancel', 'stuck', 'stop it', '--attempt', '1', '--json'])
    assert.equal(right.code, 0, right.stderr)
    assert.deepEqual(right.value, { taskId: 'stuck', attempt: 1, hold: false })
    assert.equal(await tick, EXIT.OK)
    assert.deepEqual(project.task('stuck').attempts.map((attempt) => [attempt.outcome, attempt.killReason]), [['aborted', 'cancel']])
  })

  test('with --hold the task is held after the cancel and asks no question; task retry releases it', async () => {
    const { project, tick } = await twoRunning()
    assert.equal((await cli(project, ['task', 'cancel', 'stuck', 'not now', '--hold'])).code, 0)
    assert.equal(await tick, EXIT.OK)
    const stuck = project.task('stuck')
    assert.deepEqual([stuck.status, stuck.statusReason, stuck.attempts[0].outcome], ['blocked', 'human-hold', 'aborted'])
    // The next tick does not open the question a blocked task would otherwise get.
    await project.tick()
    assert.deepEqual(project.openEscalations(), [])
    assert.equal((await cli(project, ['task', 'retry', 'stuck'])).code, 0)
    assert.equal(project.task('stuck').status, 'ready')
  })

  test('refused when no worker runs the task; a request naming an earlier try is ignored and removed', async () => {
    const project = await startProject({ files: { 'test/keep.txt': 'kept\n' }, agents: { w: WORKER } })
    ready(project, 'other', 10)
    const refused = await cli(project, ['task', 'cancel', 'other', 'stop it', '--json'])
    assert.equal(refused.code, 3)
    assert.equal(refused.value.error.code, 'E_TRANSITION')
    assert.equal(existsSync(project.state('cancel', 'other.json')), false)
    assert.equal((await cli(project, ['task', 'cancel', 'other'])).code, 3, 'a reason is required')

    mkdirSync(project.state('cancel'), { recursive: true })
    writeFileSync(project.state('cancel', 'other.json'), JSON.stringify({ taskId: 'other', attempt: 0, reason: 'old', hold: false }))
    assert.equal(await project.tick(), EXIT.OK)
    assert.deepEqual(project.task('other').attempts.map((attempt) => attempt.outcome), ['accepted'])
    assert.equal(existsSync(project.state('cancel', 'other.json')), false)
  })
})
