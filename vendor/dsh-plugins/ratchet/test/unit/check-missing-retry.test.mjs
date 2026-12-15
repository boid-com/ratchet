/**
 * RR-3 (FLOW.md F25.3). On a running project of 28 Nov a model operator answered three `check-missing` questions with
 * `ratchet decide E0245 "check now runs test/contracts/hero-rig-skeleton.test.mjs. Retry." --retry`. A task's
 * check cannot be edited: it still named the missing `hero-skeleton.test.mjs`, so the task went back to ready
 * only to be held again. Such a retry is now refused, with what does work; `--supersede`, a plain answer, and a
 * retry once the file has arrived still pass.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FILES = { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n' }
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"

/** Run the CLI in this process; `--json` output parsed into `value`. */
async function cli(p, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', p.dir], {
    env: cleanEnv(),
    cwd: p.dir,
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

/** A project with task `hero`, held because its check names test/hero-skeleton.test.sh, which exists nowhere. */
async function held() {
  const p = await startProject({ files: FILES, agents: { w: WORKER }, config: { project: { protected: ['test/**'] } } })
  const added = await cli(p, ['task', 'add', '--id', 'hero', '--title', 'hero rig', '--goal', 'make the hero rig', '--check', 'sh test/hero-skeleton.test.sh'])
  assert.equal(added.code, 0, added.stderr)
  assert.deepEqual([p.task('hero').status, p.task('hero').statusReason], ['blocked', 'check-missing'])
  const [question] = p.openEscalations('check-missing')
  return { p, id: question.id }
}

/** What a refused command must leave as it was. */
function snapshot(p, id) {
  const { updatedAt, status, statusReason, checkMissing } = p.task('hero')
  const question = p.escalations().find((entry) => entry.id === id)
  return { task: { updatedAt, status, statusReason, checkMissing }, question: [question.status, question.answer], decisions: existsSync(p.ctx.paths.decisions()) ? readFileSync(p.ctx.paths.decisions(), 'utf8') : null, decided: p.events('human.action').filter((event) => event.action === 'decide' || event.action === 'task.retry').length }
}

describe('a retry that cannot change what a held check reads is refused (RR-3)', () => {
  test('decide --retry and task retry refuse, exit 3, change nothing, and say what works', async () => {
    const { p, id } = await held()
    const before = snapshot(p, id)
    const refused = await cli(p, ['decide', id, 'check now runs test/hero-rig-skeleton.test.sh. Retry.', '--retry', '--json'])
    assert.equal(refused.code, 3)
    const { code, message, details } = refused.value.error
    assert.equal(code, 'E_PRECONDITION_CHECK_MISSING')
    assert.deepEqual(details.paths, ['test/hero-skeleton.test.sh'])
    assert.match(message, /^decide E\d+ --retry would return task hero to ready with its check unchanged: the check \(sh test\/hero-skeleton\.test\.sh\) still names test\/hero-skeleton\.test\.sh/)
    assert.match(message, /Nothing was changed/)
    assert.match(message, /ratchet task contract hero --contract-ref <commit>/)
    assert.match(message, /run "ratchet sync"/)
    assert.match(message, /ratchet task reject hero, or ratchet decide E\d+ "<why>" --supersede/)
    assert.deepEqual(snapshot(p, id), before)

    const retry = await cli(p, ['task', 'retry', 'hero', '--json'])
    assert.equal(retry.code, 3)
    assert.equal(retry.value.error.code, 'E_PRECONDITION_CHECK_MISSING')
    assert.match(retry.value.error.message, /^task retry hero would return task hero to ready/)
    assert.deepEqual(snapshot(p, id), before)
    assert.match(p.escalations().find((entry) => entry.id === id).recommendation, /"--retry" changes nothing it reads and is refused while the file is missing/)
  })

  test('--supersede and a plain answer pass', async () => {
    const one = await held()
    assert.equal((await cli(one.p, ['decide', one.id, 'the check should run another file', '--supersede'])).code, 0)
    assert.equal(one.p.task('hero').status, 'superseded')

    const two = await held()
    assert.equal((await cli(two.p, ['decide', two.id, 'the file is coming from the art team'])).code, 0)
    assert.deepEqual([two.p.task('hero').status, two.p.task('hero').statusReason], ['blocked', 'check-missing'], 'the task waits for its file, as before')
  })

  test('once the file is on the integration branch, decide --retry passes and the task runs', async () => {
    const { p, id } = await held()
    p.write('test/hero-skeleton.test.sh', 'grep -qx fixed src/hero.txt\n')
    p.commit('the hero test')
    assert.equal((await cli(p, ['sync'])).code, 0)
    const retried = await cli(p, ['decide', id, 'the test is on main now', '--retry'])
    assert.equal(retried.code, 0, retried.stderr)
    assert.equal(p.task('hero').status, 'ready')
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.equal(p.task('hero').status, 'accepted')
  })
})
