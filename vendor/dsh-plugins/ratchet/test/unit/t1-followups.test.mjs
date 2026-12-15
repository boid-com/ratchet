import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { runAttempt } from '../../src/attempt.mjs'
import { runDoctor } from '../../src/doctor.mjs'
import { askToConfirm, commandHash, confirmFlaky, recordFlaky } from '../../src/flaky.mjs'
import { loadTask, loadTasks } from '../../src/ledger.mjs'
import { loadLinks } from '../../src/links.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { runnerSlots } from '../../src/pipeline.mjs'
import { runPlan } from '../../src/planner.mjs'
import { noteUnavailable } from '../../src/providers.mjs'
import { loadState } from '../../src/state.mjs'
import { waitFor } from '../helpers/kit.mjs'
import { cleanup, FIX, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const requirement = { source: 'GOAL', disposition: 'required', acceptance: ['The value is correct.'], checks: [], terms: [] }

test('T1-4: two audit replans with no runnable work are goal claims and retain the audit findings', async () => {
  const p = await startProject({
    agents: { p: "out('plan', { tasks: [] })" },
    config: {
      roles: { planner: 'p' },
      goalClaims: { mode: 'check', handbacks: 1 },
      mission: { requirements: { R1: requirement } },
    },
  })
  const findings = (n) => ({ n, named: [], findings: [{ claim: `Audit ${n}: large integers go missing.`, tasks: [], evidence: [{ violations: ['The end of the range is omitted.'] }] }] })
  for (const n of [1, 2]) {
    const result = await runPlan(p.ctx, { findings: findings(n) })
    assert.equal(result.result, 'goal-claimed')
    assert.equal(loadState(p.ctx).roleFailures.plan, 0)
    const record = JSON.parse(readFileSync(p.ctx.paths.planDir(result.n) + '/result.json', 'utf8'))
    assert.equal(record.audit, n)
  }
  const [question] = p.escalations()
  assert.equal(question.kind, 'goal-claim')
  assert.match(question.question, /Audit 2: large integers go missing/)
  assert.match(question.question, /The end of the range is omitted/)
  assert.doesNotMatch(question.question, /wrong with the planner/)
  assert.doesNotMatch(question.recommendation, /Nothing is broken/)
  assert.match(question.recommendation, /Review the audit findings/)
  assert.match(p.prompts('p')[1].prompt, /## The goal is not met yet/)
  assert.equal(p.tasks().length, 0, 'an empty plan never marks the goal complete or creates work')
  await runPlan(p.ctx)
  const [restated] = p.escalations()
  assert.equal(restated.id, question.id, 'a later empty plan restates the same question')
  assert.match(restated.question, /Audit 2: large integers go missing/)
  assert.match(restated.recommendation, /Review the audit findings/)
})

test('T1-4: an audit replan amends an existing goal question without retaining its all-clear recommendation', async () => {
  const p = await startProject({ agents: { p: "out('plan', { tasks: [] })" }, config: { roles: { planner: 'p' }, goalClaims: { mode: 'check' } } })
  await runPlan(p.ctx)
  const [first] = p.escalations()
  assert.match(first.recommendation, /Nothing is broken/)
  await runPlan(p.ctx, { findings: { n: 1, named: [], findings: [{ claim: 'The accepted range drops an integer.', evidence: [] }] } })
  const [amended] = p.escalations()
  assert.equal(amended.id, first.id)
  assert.match(amended.question, /The accepted range drops an integer/)
  assert.match(amended.recommendation, /Review the audit findings/)
  assert.doesNotMatch(amended.recommendation, /Nothing is broken/)
})

test('T1-4: repeated valid links count as linked without duplicating records or masking bad links', async () => {
  const p = await startProject({
    agents: {
      w: FIX,
      p: "out('plan', { tasks: [], links: [{ task: 'fix', requirement: 'R1', statements: [1], reason: 'Its check proves the value.' }, { task: 'missing', requirement: 'R1', statements: [1], reason: 'No such task.' }] })",
    },
    config: { roles: { planner: 'p' }, requirementLinks: { mode: 'ask' }, mission: { requirements: { R1: requirement } } },
  })
  await p.addTask()
  await p.tick()
  assert.equal(p.task('fix').status, 'accepted')
  for (let i = 0; i < 3; i += 1) {
    const result = await runPlan(p.ctx)
    assert.equal(result.result, 'linked')
    assert.equal(loadState(p.ctx).roleFailures.plan, 0)
    const record = JSON.parse(readFileSync(p.ctx.paths.planDir(result.n) + '/result.json', 'utf8'))
    assert.equal(record.links.refused.length, 1)
    if (i > 0) {
      assert.deepEqual(record.links.made, [])
      assert.equal(record.links.existing.length, 1)
    }
  }
  assert.equal(loadLinks(p.ctx).length, 1)
  assert.equal(p.events('requirement.linked').length, 1)
})

test('T1-6: doctor names every text-format runner whose tool calls cannot be monitored', async () => {
  const p = await startProject({
    agents: { structured: FIX },
    config: { runners: {
      text: { preset: 'command', format: 'text', argv: [process.execPath, '-e', ''] },
      spare: { preset: 'command', format: 'text', argv: ['/missing/unused-runner'] },
    } },
  })
  const report = await runDoctor(p.ctx, { commands: false })
  for (const name of ['text', 'spare']) {
    const check = report.checks.find((entry) => entry.id === `monitor ${name}`)
    assert.equal(check?.status, 'warn')
    assert.match(check.detail, /not watched for trespass or repeated calls/)
    assert.match(check.detail, /repeated errors/)
    assert.match(check.detail, /silence.*time.*halt.*cancel/)
  }
  assert.equal(report.checks.some((entry) => entry.id === 'monitor structured'), false)
})

test('T1-7: a flaky question names a failed task and the exact retry decision after confirmation', async () => {
  const p = await startProject({ agents: { w: "say('no change')" }, config: { flaky: { mode: 'record' }, attempts: { perTier: 1 } } })
  await p.addTask()
  await p.tick()
  assert.equal(p.task('fix').status, 'failed')
  const failed = p.escalations().find((entry) => entry.kind === 'task-failed')
  recordFlaky(p.ctx, { id: 'check:fix:main', taskId: 'fix', attempt: 1, output: 'cold', rerunOutput: 'warm' })
  const [ask] = await askToConfirm(p.ctx, { tasks: loadTasks(p.ctx) })
  const question = p.escalations().find((entry) => entry.id === ask.escalation)
  assert.match(question.question, /Task fix is already failed/)
  assert.ok(question.recommendation.includes(`ratchet decide ${failed.id} "<why retrying is appropriate>" --retry`), question.recommendation)
  assert.match(question.recommendation, /After confirming/)
  confirmFlaky(p.ctx, { id: 'check:fix:main', by: 'owner', reason: 'The race is independent of the worker.', cmdHash: commandHash(p.task('fix').check.cmd) })
  assert.equal(p.task('fix').status, 'failed', 'confirmation alone does not retry a task')
  assert.equal(p.escalations().find((entry) => entry.id === failed.id).status, 'open')
})

test('T1-9: a provider becomes unavailable while a try waits for its slot; every ending record retains why', async () => {
  const p = await startProject({ agents: { w: FIX }, config: { parallel: { max: 1 } } })
  await p.addTask()
  const lock = await acquireLock(p.ctx, { mode: 'tick' })
  assert.equal(lock.acquired, true)
  const slot = runnerSlots(p.ctx, 'w')
  await slot.acquire()
  const abort = new AbortController()
  const state = loadState(p.ctx)
  const pending = runAttempt(p.ctx, { task: loadTask(p.ctx, 'fix'), state, signal: abort.signal })
  let released = false
  try {
    await waitFor(() => slot.waiting === 1, { timeoutMs: 10000 })
    const reset = Date.now() + 3600000
    await noteUnavailable(p.ctx, { runner: 'w', role: 'worker', state, limit: { cause: 'usage', message: 'Usage exhausted.', reset } })
    slot.release()
    released = true
    const result = await pending
    assert.equal(result.outcome, 'aborted')
    assert.equal(result.waiting, true)
    assert.equal(p.task('fix').failedInTier, 0)
    assert.equal(p.task('fix').status, 'ready')
    const record = p.task('fix').attempts[0]
    const evidence = JSON.parse(readFileSync(p.ctx.paths.evidence('fix', 1, 'outcome.json'), 'utf8'))
    const [event] = p.events('attempt.end')
    for (const ended of [record, evidence, event]) {
      assert.match(ended.detail, /the worker's runner w cannot be used until .* \(usage\)/)
      assert.equal(ended.detail, result.detail)
    }
    assert.equal(event.ms, 0)
    assert.equal(p.prompts('w').length, 0, 'the worker never started')
  } finally {
    abort.abort()
    if (!released) slot.release()
    await pending
    p.ctx.lock?.release()
  }
})
