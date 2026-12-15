/**
 * RR-30. A question about a task's fate (retry it, withdraw it, drop a check, apply its test fix) is moot once
 * the task reached a status it never leaves. On a running project of 2 Dec 2026, E0320 asked whether T0395's verifier
 * check was right after `task reject` had already withdrawn T0395; the question stayed open, and answering it the
 * documented way, `decide E0320 "..." --supersede`, was refused ("task T0395 is superseded; it cannot be
 * withdrawn"). Now ratchet closes such a question itself when the task becomes final, each tick sweeps for ones
 * left open, and `decide --supersede` on a task already withdrawn closes the question and leaves the task alone.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { after, describe, test as runTest } from 'node:test'
import { EXIT, RatchetError, exitCodeFor } from '../../src/errors.mjs'
import { TASK_FATE_KINDS, decide, loadEscalation, openEscalation, settleMootQuestions, taskEscalation } from '../../src/escalations.mjs'
import { loadTask, transitionTask } from '../../src/ledger.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { FIX, cleanup as cleanupTicks, startProject } from '../helpers/unit-tick.mjs'

after(() => {
  cleanup()
  cleanupTicks()
})

const collected = []
const test = (name, fn) => collected.push([name, fn])

const refused = (code, pattern) => (error) => {
  assert.ok(error instanceof RatchetError, String(error))
  assert.equal(error.code, code)
  assert.equal(exitCodeFor(error), 3)
  if (pattern !== undefined) assert.match(error.message, pattern)
  return true
}

const decisions = (ctx) => (existsSync(ctx.paths.decisions()) ? readFileSync(ctx.paths.decisions(), 'utf8') : null)

/** A question of a kind about a task, as the supervisor asks it. */
const ask = (ctx, kind, taskId, more = {}) => openEscalation(ctx, { kind, taskId, question: `${kind} about ${taskId}?`, recommendation: 'decide it', notify: false, ...more })

/** A task that is blocked as after three disputed verification rounds. */
function disputed(project, id) {
  project.task({ id }, { status: 'running' })
  return transitionTask(project.ctx, id, 'blocked', { reason: 'verify-disputed' })
}

/** A task moved through the statuses section 5.2 allows to `to`. */
function finalTask(project, id, to) {
  const { ctx } = project
  if (to === 'rejected') {
    project.task({ id }, { status: 'proposed' })
    return transitionTask(ctx, id, 'rejected', { reason: 'invalid' })
  }
  project.task({ id }, { status: 'running' })
  if (to === 'satisfied') return transitionTask(ctx, id, 'satisfied', { reason: 'satisfied' })
  if (to === 'merged') {
    transitionTask(ctx, id, 'accepted', { reason: 'accepted' })
    return transitionTask(ctx, id, 'merged', { reason: 'merged' })
  }
  transitionTask(ctx, id, 'blocked', { reason: 'verify-disputed' })
  return transitionTask(ctx, id, 'superseded', { reason: 'human-reject', by: 'human' })
}

// ---------------------------------------------------------------------------------------------
// A: the task becoming final closes the questions about its fate
// ---------------------------------------------------------------------------------------------

test('withdrawing a task closes its open questions about its fate as ratchet, naming what settled them; the others stay', async () => {
  const project = await makeProject()
  const { ctx } = project
  disputed(project, 'A')
  disputed(project, 'B')
  const fate = await ask(ctx, 'verify-disputed', 'A')
  const blocked = await ask(ctx, 'task-blocked', 'A')
  const ambiguity = await ask(ctx, 'ambiguity', 'A')
  const infra = await ask(ctx, 'infra', 'A')
  const flaky = await ask(ctx, 'flaky', 'A')
  const other = await ask(ctx, 'verify-disputed', 'B')
  const runWide = await ask(ctx, 'audit', null)

  transitionTask(ctx, 'A', 'superseded', { reason: 'human-reject', by: 'human' })

  for (const id of [fate.id, blocked.id]) {
    const closed = loadEscalation(ctx, id)
    assert.equal(closed.status, 'resolved')
    assert.equal(closed.resolvedBy, 'ratchet', 'recorded as every question ratchet closes itself')
    assert.equal(closed.answer, 'Settled by ratchet: task A was superseded (human-reject), so nothing is left to decide.')
  }
  for (const id of [ambiguity.id, infra.id, flaky.id, other.id, runWide.id]) assert.equal(loadEscalation(ctx, id).status, 'open', `${id} is not about A's fate`)
  const events = project.journal('escalation.resolved')
  assert.deepEqual(events.map((event) => [event.id, event.kind, event.taskId, event.by, event.reason]), [
    [fate.id, 'verify-disputed', 'A', 'ratchet', 'task-superseded'],
    [blocked.id, 'task-blocked', 'A', 'ratchet', 'task-superseded'],
  ])
  const journal = project.journal().map((event) => event.type)
  assert.ok(journal.lastIndexOf('task.status') < journal.indexOf('escalation.resolved'), 'closed after the status is written')
  assert.equal(decisions(ctx), null, 'nobody ruled: DECISIONS.md is not written')
  assert.equal(ctx.integrity.verify().ok, true)
})

test('every final status settles the questions: rejected, satisfied and merged as well as superseded', async () => {
  for (const to of ['superseded', 'rejected', 'satisfied', 'merged']) {
    const project = await makeProject()
    const { ctx } = project
    const question = await ask(ctx, 'task-failed', 'A')
    finalTask(project, 'A', to)
    const closed = loadEscalation(ctx, question.id)
    assert.equal(closed.status, 'resolved', to)
    assert.match(closed.answer, new RegExp(`^Settled by ratchet: task A was ${to} \\(`), to)
    assert.equal(project.journal('escalation.resolved').at(-1).reason, `task-${to}`)
  }
})

test('a status the task can still leave closes nothing', async () => {
  const project = await makeProject()
  const { ctx } = project
  project.task({ id: 'A' }, { status: 'running' })
  const question = await ask(ctx, 'task-failed', 'A')
  transitionTask(ctx, 'A', 'accepted', { reason: 'accepted' })
  assert.equal(loadEscalation(ctx, question.id).status, 'open', 'accepted work can still go back to ready')
  transitionTask(ctx, 'A', 'ready', { reason: 'regression-batch', by: 'regression-batch' })
  transitionTask(ctx, 'A', 'blocked', { reason: 'verify-disputed' })
  assert.equal(loadEscalation(ctx, question.id).status, 'open')
})

test('the answer names the replacement of a task replaced by another', async () => {
  const project = await makeProject()
  const { ctx } = project
  disputed(project, 'OLD')
  project.task({ id: 'NEW' })
  const question = await ask(ctx, 'verify-disputed', 'OLD')
  transitionTask(ctx, 'OLD', 'superseded', { reason: 'operator-replaced', by: 'human', change: (task) => { task.replacementTaskId = 'NEW' } })
  assert.equal(loadEscalation(ctx, question.id).answer, 'Settled by ratchet: task OLD was superseded (operator-replaced), replaced by NEW, so nothing is left to decide.')
})

test('a test-fix question closed this way declines the test fix that waited on it', async () => {
  const project = await makeProject()
  const { ctx } = project
  project.task({ id: 'B' }, { status: 'running' })
  const fix = {
    n: 1, at: '2026-11-16T00:00:00.000Z', by: 'check-review', signature: 'not ok # - x', status: 'awaiting-approval', summary: 'the helper takes a list',
    problems: [], files: ['tests/_util.mjs'], contractFiles: [], base: null, commit: null, contractCommit: null, receipt: null, review: null, escalation: 'E0001', detail: '', appliedAt: null, appliedTo: null,
  }
  const blocked = transitionTask(ctx, 'B', 'blocked', { reason: 'check-broken', change: (stored) => { stored.testFixes = [fix] } })
  await openEscalation(ctx, { ...taskEscalation({ kind: 'test-fix', task: blocked, testFix: fix }), notify: false })
  transitionTask(ctx, 'B', 'superseded', { reason: 'human-reject', by: 'human' })
  assert.equal(loadEscalation(ctx, 'E0001').status, 'resolved')
  const declined = loadTask(ctx, 'B').testFixes[0]
  assert.equal(declined.status, 'declined')
  assert.match(declined.detail, /task B was superseded/)
})

test('the kinds closed are the questions about a task\'s fate, and no question about the run', () => {
  assert.deepEqual([...TASK_FATE_KINDS].sort(), ['check-missing', 'contract-conflict', 'crash-loop', 'task-blocked', 'task-failed', 'task-too-large', 'test-fix', 'verify-disputed'])
  for (const kind of ['infra', 'integrity', 'audit', 'plan', 'ambiguity', 'flaky']) assert.ok(!TASK_FATE_KINDS.includes(kind), kind)
})

// ---------------------------------------------------------------------------------------------
// C: the sweep, for a question opened after its task was withdrawn or left by an older ratchet
// ---------------------------------------------------------------------------------------------

test('settleMootQuestions closes the open fate questions of final tasks and leaves live and unknown tasks alone', async () => {
  const project = await makeProject()
  const { ctx } = project
  finalTask(project, 'GONE', 'superseded')
  disputed(project, 'LIVE')
  // E0320's order: the question opened, then (in the same second) the task was withdrawn by a command that
  // had waited for the lock. Here the question comes after the status, as an older ratchet left it.
  const orphan = await ask(ctx, 'verify-disputed', 'GONE')
  const live = await ask(ctx, 'verify-disputed', 'LIVE')
  const unknown = await ask(ctx, 'task-blocked', 'T9999')
  assert.equal(loadEscalation(ctx, orphan.id).status, 'open')

  assert.deepEqual(settleMootQuestions(ctx), [orphan.id])
  assert.equal(loadEscalation(ctx, orphan.id).resolvedBy, 'ratchet')
  assert.equal(loadEscalation(ctx, live.id).status, 'open')
  assert.equal(loadEscalation(ctx, unknown.id).status, 'open')
  assert.deepEqual(settleMootQuestions(ctx), [], 'nothing twice')
})

// ---------------------------------------------------------------------------------------------
// B: decide on a question whose task is already final
// ---------------------------------------------------------------------------------------------

test('decide --supersede on a task already withdrawn closes the question with the ruling and leaves the task alone', async () => {
  for (const to of ['superseded', 'rejected']) {
    const project = await makeProject()
    const { ctx } = project
    const before = finalTask(project, 'A', to)
    const question = await ask(ctx, 'verify-disputed', 'A')
    const statuses = project.journal('task.status').length

    const result = decide(ctx, question.id, 'Moot: the work continues elsewhere.', { supersede: true })
    assert.equal(result.action, 'supersede')
    assert.equal(result.unchanged, true)
    assert.equal(result.task.status, to)
    assert.equal(result.escalation.status, 'resolved')
    assert.equal(result.escalation.answer, 'Moot: the work continues elsewhere.')
    assert.deepEqual(loadTask(ctx, 'A'), before, `the ${to} task is not written`)
    assert.equal(project.journal('task.status').length, statuses, 'no status change is journaled')
    assert.match(decisions(ctx), /Moot: the work continues elsewhere\./, 'the ruling is recorded as usual')
  }
})

test('decide --supersede on a live task still withdraws it and reports a change', async () => {
  const project = await makeProject()
  const { ctx } = project
  disputed(project, 'A')
  const question = await ask(ctx, 'verify-disputed', 'A')
  const result = decide(ctx, question.id, 'Withdraw it.', { supersede: true })
  assert.equal(result.unchanged, false)
  assert.equal(loadTask(ctx, 'A').status, 'superseded')
})

test('decide --retry on a final task, and --supersede on done work, are refused with how to close the question', async () => {
  const project = await makeProject()
  const { ctx } = project
  finalTask(project, 'W', 'superseded')
  finalTask(project, 'M', 'merged')
  const withdrawn = await ask(ctx, 'verify-disputed', 'W')
  const merged = await ask(ctx, 'task-failed', 'M')
  const snapshot = () => JSON.stringify([loadEscalation(ctx, withdrawn.id), loadEscalation(ctx, merged.id), loadTask(ctx, 'W'), loadTask(ctx, 'M'), decisions(ctx), project.journal().length])
  const before = snapshot()

  assert.throws(() => decide(ctx, withdrawn.id, 'x', { retry: true }),
    refused('E_TRANSITION', new RegExp(`task W is superseded; only a failed or blocked task can be retried\\. To close ${withdrawn.id} with your ruling, run ratchet decide ${withdrawn.id} "<your ruling>" without --retry`)))
  assert.throws(() => decide(ctx, merged.id, 'x', { supersede: true }),
    refused('E_TRANSITION', new RegExp(`task M is merged; it cannot be withdrawn\\. To close ${merged.id} with your ruling, run ratchet decide ${merged.id} "<your ruling>" without --supersede`)))
  assert.equal(snapshot(), before, 'a refused decide changes nothing')

  const plain = decide(ctx, withdrawn.id, 'Closing: T0399 carries the work.')
  assert.equal(plain.escalation.status, 'resolved')
  assert.equal(loadTask(ctx, 'W').status, 'superseded')
})

test('a live task that cannot make the move gets no hint about closing (it is not final)', async () => {
  const project = await makeProject()
  const { ctx } = project
  project.task({ id: 'R' })
  const question = await ask(ctx, 'task-blocked', 'R')
  assert.throws(() => decide(ctx, question.id, 'x', { retry: true }), (error) => error.code === 'E_TRANSITION' && !/without --retry/.test(error.message))
})

// ---------------------------------------------------------------------------------------------
// Through the CLI and the tick
// ---------------------------------------------------------------------------------------------

test('a tick closes a moot question left open, and repairs nothing for it', async () => {
  const p = await startProject({ agents: { w: FIX } })
  const task = await p.addTask({ id: 'A' })
  transitionTask(p.ctx, task.id, 'blocked', { reason: 'verify-disputed' })
  transitionTask(p.ctx, task.id, 'superseded', { reason: 'human-reject', by: 'human' })
  const orphan = await ask(p.ctx, 'verify-disputed', 'A')

  assert.equal(await p.tick(), EXIT.OK, p.logs.join('\n'))
  const closed = p.escalations().find((entry) => entry.id === orphan.id)
  assert.deepEqual([closed.status, closed.resolvedBy], ['resolved', 'ratchet'])
  assert.match(closed.answer, /task A was superseded \(human-reject\)/)
  const [event] = p.events('escalation.resolved', 'A')
  assert.deepEqual([event.by, event.reason], ['ratchet', 'task-superseded'])
  assert.equal(p.openEscalations().length, 0, 'no question is opened for the withdrawn task')
})

test('task reject closes the questions about the task and says so; decide --supersede on it afterwards succeeds', async () => {
  const p = await startProject()
  const task = await p.addTask({ id: 'A' })
  transitionTask(p.ctx, task.id, 'blocked', { reason: 'verify-disputed' })
  const question = await ask(p.ctx, 'verify-disputed', 'A')

  const rejected = p.run(['task', 'reject', 'A', '--json'])
  assert.equal(rejected.code, 0, rejected.stderr)
  assert.deepEqual(JSON.parse(rejected.stdout).closed, [question.id])
  assert.equal(p.escalations().find((entry) => entry.id === question.id).status, 'resolved')

  // The live refusal: a question opened after the withdrawal, answered as its recommendation says.
  const late = await ask(p.ctx, 'verify-disputed', 'A')
  const decided = p.run(['decide', late.id, 'Moot: superseded already.', '--supersede'])
  assert.equal(decided.code, 0, decided.stderr)
  assert.match(decided.stdout, new RegExp(`${late.id}: resolved`))
  assert.match(decided.stdout, /A: superseded already; left as it was/)
  assert.equal(p.task('A').status, 'superseded')
})

describe('moot questions (RR-30)', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
