/**
 * NX-6 (FLOW.md F17.5, F19.3; DESIGN.md section 6.1, step 4). A crash loop under `limits.onCrashLoop:
 * "hold-task"` holds the task that was running, with a `crash-loop` question about that task. `unhalt` closes
 * the questions its halt opened and leaves questions about tasks alone, so it never closes a held task's
 * question. And the repair step does not take a question ratchet closed itself as the answer for a task that
 * is still held, so a project where an earlier `unhalt` closed one is asked again instead of stalling silently.
 */
import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { EXIT } from '../../src/errors.mjs'
import { openEscalation, resolveEscalation } from '../../src/escalations.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FIX = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const own = (id) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })

/** A project with `limits.onCrashLoop: "hold-task"` in which task x was running at three crashes in a row and is held. */
async function heldProject() {
  const p = await startProject({ files: { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n' }, agents: { w: FIX }, config: { limits: { onCrashLoop: 'hold-task' }, tick: { maxAttempts: 4 } } })
  await p.addTask({ ...own('x'), priority: 1 })
  for (let n = 0; n < 3; n += 1) {
    const killed = await p.childTick({ RATCHET_TEST: '1', RATCHET_FAULT: 'after-lease' })
    assert.equal(killed.signal, 'SIGKILL', killed.stderr)
  }
  assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
  assert.deepEqual([p.task('x').status, p.task('x').statusReason], ['blocked', 'crash-loop'])
  const [question] = p.openEscalations('crash-loop')
  assert.equal(question.taskId, 'x')
  return { p, question }
}
const questionsAbout = (p, taskId) => p.escalations().filter((entry) => entry.taskId === taskId)

describe('a held task keeps its crash-loop question (NX-6)', () => {
  test('unhalt closes the question of the halt and leaves the held task\'s question open', async () => {
    const { p, question } = await heldProject()
    // A halt's own crash-loop question, as the supervisor opens it when it halts itself: about no task.
    const halt = await openEscalation(p.ctx, { kind: 'crash-loop', question: 'The supervisor died 3 ticks in a row while an attempt was running. It has halted itself. What keeps killing it?', context: { consecutiveCrashes: 3, recovered: [], message: null }, notify: false })

    const result = p.run(['unhalt', '--json'])
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout).closed, [halt.id], 'only the halt\'s question is closed')
    assert.deepEqual(p.openEscalations('crash-loop').map((entry) => entry.id), [question.id], 'the held task is still asked about')

    assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
    assert.equal(p.task('x').status, 'blocked')
    assert.deepEqual(questionsAbout(p, 'x').map((entry) => [entry.id, entry.status]), [[question.id, 'open']], 'one question, still open, not asked twice')
  })

  test('a question ratchet closed itself is no answer for a task it still holds: the next tick asks again', async () => {
    const { p, question } = await heldProject()
    // What `unhalt` did before this fix: it closed the held task's question as the halt's.
    resolveEscalation(p.ctx, question.id, { answer: 'The halt ended: "ratchet unhalt" reset the crash counter. A new question opens if the supervisor fails again.', by: 'ratchet' })

    assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
    assert.equal(p.task('x').status, 'blocked')
    const asked = p.openEscalations().filter((entry) => entry.taskId === 'x')
    assert.equal(asked.length, 1, 'the held task is asked about again')
    assert.equal(asked[0].kind, 'crash-loop', 'the same kind of question as when it was held')
    assert.match(asked[0].recommendation, /ratchet task retry x/)
    assert.match(asked[0].context.repaired, /not opened then|was closed/)

    assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
    assert.equal(p.openEscalations().filter((entry) => entry.taskId === 'x').length, 1, 'and only once')
  })

  test('a person\'s answer that leaves the task held is still an answer: nothing is asked again', async () => {
    const { p, question } = await heldProject()
    const decided = p.run(['decide', question.id, 'leave it held until the machine is fixed'])
    assert.equal(decided.code, 0, decided.stderr)

    assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
    assert.equal(p.task('x').status, 'blocked')
    assert.deepEqual(p.openEscalations().filter((entry) => entry.taskId === 'x'), [])
  })
})
