/**
 * FLOW.md F6.3 with Q10, on a real project context: follow-ups from observations count against the same
 * maxDeferred as late counterexamples, from whichever side; and the question asked when observations held a
 * task back says what happened.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createTask, loadTask } from '../../src/ledger.mjs'
import { deferredKeys, disputeEscalation } from '../../src/verifier.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(() => cleanup())

test('a follow-up made from an observation counts against maxDeferred for late counterexamples too', async () => {
  const { ctx } = await makeProject()
  const parent = createTask(ctx, { id: 'P', title: 'parent', goal: 'g', check: { cmd: 'sh test/check.sh' } }, { origin: 'human' }).task
  createTask(ctx, { id: 'F1', title: 'from an observation', goal: 'g', check: { cmd: 'sh test/check.sh' }, deps: ['P'], finding: { kind: 'observation', key: 'observation:P:aaaaaaaaaaaa', paths: [] } }, { origin: 'verifier' })
  createTask(ctx, { id: 'F2', title: 'from a counterexample', goal: 'g', check: { cmd: 'sh test/check.sh' }, deps: ['P'], finding: { kind: 'deferred', key: 'deferred:P:bbbbbbbbbbbb', paths: [] } }, { origin: 'verifier' })
  createTask(ctx, { id: 'X', title: 'another parent\'s', goal: 'g', check: { cmd: 'sh test/check.sh' }, finding: { kind: 'observation', key: 'observation:Q:cccccccccccc', paths: [] } }, { origin: 'verifier' })
  assert.deepEqual([...deferredKeys(ctx, loadTask(ctx, parent.id))].sort(), ['deferred:P:bbbbbbbbbbbb', 'observation:P:aaaaaaaaaaaa'])
})

test('the rounds question after observations held a task back says that no check was added', async () => {
  const { ctx } = await makeProject()
  const task = { ...createTask(ctx, { id: 'T', title: 'page', goal: 'g', check: { cmd: 'sh test/check.sh' } }, { origin: 'human' }).task, verifyRounds: 2 }
  const observed = disputeEscalation(ctx, { task, attempt: 2, reason: 'rounds', verification: { decision: 'observation', observations: [{ title: 'cut', statement: 'The total is cut off.' }] } })
  assert.match(observed.question, /a reviewer still observes a problem that the task's check does not cover \(no check was added\)/)
  assert.deepEqual(observed.context.observations.map((o) => o.title), ['cut'])
  const counted = disputeEscalation(ctx, { task, attempt: 2, reason: 'rounds', verification: { decision: 'verify-fail' } })
  assert.match(counted.question, /still violates a check the verifier added/)
  assert.equal(Object.hasOwn(counted.context, 'observations'), false)
})
