import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import {
  ESCALATION_KINDS, MAX_NOTIFY_MESSAGE_CHARS, allocateEscalationId, assertSealed, decide, decisionEntry, isEscalationId, listEscalationIds,
  listEscalations, loadEscalation, notify, openEscalation, openEscalations, readEscalation, resolveEscalation, taskEscalation,
} from '../../src/escalations.mjs'
import { loadTask, transitionTask, updateTask } from '../../src/ledger.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { agentLab, cleanupLabs, notified, notifyTo } from '../helpers/unit-roles.mjs'

after(() => {
  cleanup()
  cleanupLabs()
})

const collected = []
const test = (name, fn) => collected.push([name, fn])

const refused = (code) => (error) => {
  assert.ok(error instanceof RatchetError, String(error))
  assert.equal(error.code, code)
  assert.equal(exitCodeFor(error), 3)
  return true
}

/** A project whose notify.cmd records every call. */
async function notifying(config = {}) {
  const lab = agentLab()
  const log = join(lab.dir, 'notify.log')
  const project = await makeProject({ config: { notify: { cmd: notifyTo(log) }, ...config } })
  return { project, ctx: project.ctx, log }
}

const QUESTION = { kind: 'task-blocked', taskId: null, question: 'QUESTION-TOKEN which rounding rule?', recommendation: 'RECOMMENDATION-TOKEN', context: { secret: 'CONTEXT-TOKEN' } }
const decisions = (ctx) => (existsSync(ctx.paths.decisions()) ? readFileSync(ctx.paths.decisions(), 'utf8') : null)
const today = () => new Date().toISOString().slice(0, 10)

/** A task that is blocked, as after a blocked report, with its counters used. */
function blockedTask(project, id = 'A') {
  const task = project.task({ id }, { status: 'running' })
  return transitionTask(project.ctx, task.id, 'blocked', {
    reason: 'blocked-report',
    change: (stored) => Object.assign(stored, { failedInTier: 1, verifyRounds: 2, rebaseRetries: 1, blockedBumped: true, tier: 0 }),
  })
}

// ---------------------------------------------------------------------------------------------
// open, list, resolve
// ---------------------------------------------------------------------------------------------

test('the kinds are exactly those of section 9.7', () => {
  assert.deepEqual([...ESCALATION_KINDS].sort(), [
    'audit', 'canary', 'contract-conflict', 'crash-loop', 'flaky', 'infra', 'integrity', 'no-progress', 'plan', 'sync', 'task-blocked', 'task-failed', 'task-too-large', 'test-fix', 'verify-disputed',
  ])
})

test('openEscalation stores the record of section 9.7, sealed, journals escalation.open and notifies once', async () => {
  const { project, ctx, log } = await notifying()
  const record = await openEscalation(ctx, { ...QUESTION, taskId: 'T0007' })

  assert.equal(record.id, 'E0001')
  assert.deepEqual(Object.keys(record).sort(), ['answer', 'context', 'createdAt', 'id', 'kind', 'question', 'recommendation', 'resolvedAt', 'status', 'taskId'])
  assert.deepEqual(
    [record.kind, record.taskId, record.question, record.recommendation, record.status, record.answer, record.resolvedAt],
    ['task-blocked', 'T0007', QUESTION.question, 'RECOMMENDATION-TOKEN', 'open', null, null],
  )
  assert.deepEqual(record.context, { secret: 'CONTEXT-TOKEN' })
  assert.ok(!Number.isNaN(Date.parse(record.createdAt)))
  assert.deepEqual(project.readState('escalations', 'E0001.json'), record, 'stored as escalations/<id>.json')
  assert.ok(ctx.integrity.covers(ctx.paths.escalation('E0001')), 'the file is covered by the manifest')
  assert.equal(ctx.integrity.verify().ok, true)

  const opened = project.journal('escalation.open')
  assert.equal(opened.length, 1)
  assert.deepEqual([opened[0].id, opened[0].kind, opened[0].taskId], ['E0001', 'task-blocked', 'T0007'])

  const calls = notified(log)
  assert.equal(calls.length, 1, 'opening an escalation runs notify.cmd once')
  assert.equal(calls[0].event, 'escalation.open')
  assert.match(calls[0].message, /E0001/)
  assert.match(calls[0].message, /QUESTION-TOKEN/)
})

test('openEscalation numbers escalations E0001, E0002, ... and a task-less escalation journals taskId null', async () => {
  const { project, ctx } = await notifying()
  const first = await openEscalation(ctx, QUESTION)
  const second = await openEscalation(ctx, { ...QUESTION, kind: 'infra' })
  assert.deepEqual([first.id, second.id], ['E0001', 'E0002'])
  assert.equal(allocateEscalationId(ctx), 'E0003')
  assert.deepEqual(listEscalationIds(ctx), ['E0001', 'E0002'])
  assert.equal(project.journal('escalation.open')[0].taskId, null)
})

test('openEscalation with notify: false stores and journals but does not run notify.cmd', async () => {
  const { project, ctx, log } = await notifying()
  await openEscalation(ctx, { ...QUESTION, notify: false })
  assert.equal(project.journal('escalation.open').length, 1)
  assert.deepEqual(notified(log), [])
})

test('openEscalation refuses an unknown kind and an empty question before writing anything', async () => {
  const project = await makeProject()
  await assert.rejects(openEscalation(project.ctx, { ...QUESTION, kind: 'mystery' }), TypeError)
  await assert.rejects(openEscalation(project.ctx, { ...QUESTION, question: '  ' }), TypeError)
  assert.deepEqual(listEscalationIds(project.ctx), [])
  assert.deepEqual(project.journal('escalation.open'), [])
})

test('listEscalations filters by status, kind and task; openEscalations lists the open ones', async () => {
  const project = await makeProject()
  const { ctx } = project
  await openEscalation(ctx, { ...QUESTION, taskId: 'A' })
  await openEscalation(ctx, { ...QUESTION, kind: 'infra', taskId: 'B' })
  await openEscalation(ctx, { ...QUESTION, kind: 'infra' })
  resolveEscalation(ctx, 'E0002', { answer: 'fixed' })

  assert.deepEqual(listEscalations(ctx).map((e) => e.id), ['E0001', 'E0002', 'E0003'])
  assert.deepEqual(openEscalations(ctx).map((e) => e.id), ['E0001', 'E0003'])
  assert.deepEqual(listEscalations(ctx, { status: 'resolved' }).map((e) => e.id), ['E0002'])
  assert.deepEqual(listEscalations(ctx, { kind: 'infra' }).map((e) => e.id), ['E0002', 'E0003'])
  assert.deepEqual(openEscalations(ctx, { kind: 'infra' }).map((e) => e.id), ['E0003'])
  assert.deepEqual(listEscalations(ctx, { taskId: 'A' }).map((e) => e.id), ['E0001'])
  assert.deepEqual(listEscalations(ctx, { taskId: null }).map((e) => e.id), ['E0003'])
})

test('an unknown id reads as null and loads as E_NOT_FOUND_ESCALATION (exit 3); a corrupt record is an error, not an empty answer', async () => {
  const project = await makeProject()
  const { ctx } = project
  assert.equal(readEscalation(ctx, 'E9999'), null)
  assert.equal(readEscalation(ctx, '../state'), null)
  assert.throws(() => loadEscalation(ctx, 'E9999'), refused('E_NOT_FOUND_ESCALATION'))
  assert.equal(isEscalationId('E0001'), true)
  assert.equal(isEscalationId('E1'), false)

  await openEscalation(ctx, QUESTION)
  writeFileSync(ctx.paths.escalation('E0001'), '{ "id": "E0001", "status": "maybe" }')
  assert.throws(() => loadEscalation(ctx, 'E0001'), (error) => error.code === 'E_ESCALATION_INVALID' && exitCodeFor(error) === 1)
})

test('resolveEscalation records the answer and resolvedAt and journals escalation.resolved with id, kind and taskId', async () => {
  const project = await makeProject()
  const { ctx } = project
  await openEscalation(ctx, { ...QUESTION, taskId: 'A' })
  const resolved = resolveEscalation(ctx, 'E0001', { answer: 'round half up' })

  assert.equal(resolved.status, 'resolved')
  assert.equal(resolved.answer, 'round half up')
  assert.ok(!Number.isNaN(Date.parse(resolved.resolvedAt)))
  assert.deepEqual(project.readState('escalations', 'E0001.json'), resolved)
  const [event] = project.journal('escalation.resolved')
  assert.deepEqual([event.id, event.kind, event.taskId], ['E0001', 'task-blocked', 'A'])
  assert.equal(decisions(ctx), null, 'resolving alone does not write DECISIONS.md')
  assert.equal(ctx.integrity.verify().ok, true)
})

test('resolving twice, or with an empty answer, is refused with exit 3 and changes nothing', async () => {
  const project = await makeProject()
  const { ctx } = project
  await openEscalation(ctx, QUESTION)
  assert.throws(() => resolveEscalation(ctx, 'E0001', { answer: '' }), refused('E_USAGE_ANSWER'))
  assert.equal(loadEscalation(ctx, 'E0001').status, 'open')
  const first = resolveEscalation(ctx, 'E0001', { answer: 'first' })
  assert.throws(() => resolveEscalation(ctx, 'E0001', { answer: 'second' }), refused('E_USAGE_ESCALATION_RESOLVED'))
  assert.throws(() => resolveEscalation(ctx, 'E0002', { answer: 'x' }), refused('E_NOT_FOUND_ESCALATION'))
  assert.deepEqual(loadEscalation(ctx, 'E0001'), first)
  assert.equal(project.journal('escalation.resolved').length, 1)
})

// ---------------------------------------------------------------------------------------------
// decide
// ---------------------------------------------------------------------------------------------

test('decide resolves the escalation and appends a dated entry with the answer to DECISIONS.md', async () => {
  const project = await makeProject()
  const { ctx } = project
  blockedTask(project)
  await openEscalation(ctx, { ...QUESTION, taskId: 'A' })
  const before = today()
  const result = decide(ctx, 'E0001', 'RULING-TOKEN round half away from zero.')
  const afterwards = today()

  assert.equal(result.escalation.status, 'resolved')
  assert.equal(result.escalation.answer, 'RULING-TOKEN round half away from zero.')
  assert.equal(result.action, null)
  assert.equal(result.task, null)
  assert.equal(result.warning, null)
  assert.equal(loadEscalation(ctx, 'E0001').status, 'resolved')
  assert.equal(project.journal('escalation.resolved').length, 1)

  const text = decisions(ctx)
  assert.ok(text.includes('RULING-TOKEN round half away from zero.'))
  assert.ok(text.includes(before) || text.includes(afterwards), 'the entry is dated')
  assert.ok(text.includes('E0001'))
  assert.equal(loadTask(ctx, 'A').status, 'blocked', 'without --retry or --supersede the task stays where it is')
  assert.ok(ctx.integrity.covers(ctx.paths.decisions()), 'DECISIONS.md is written through the sealed-write helper')
  assert.equal(ctx.integrity.verify().ok, true)
})

test('the DECISIONS.md entry holds the human\'s words and nothing of the escalation\'s question, recommendation or context', async () => {
  const project = await makeProject()
  const { ctx } = project
  await openEscalation(ctx, QUESTION)
  decide(ctx, 'E0001', 'my ruling')
  const text = decisions(ctx)
  for (const leak of ['QUESTION-TOKEN', 'RECOMMENDATION-TOKEN', 'CONTEXT-TOKEN']) assert.ok(!text.includes(leak), `DECISIONS.md contains ${leak}`)
  assert.equal(
    decisionEntry({ date: '2026-01-02', escalation: { id: 'E0003', kind: 'infra', taskId: 'T1' }, answer: ' use it \n', action: 'retry' }),
    '\n## 2026-01-02 E0003 (infra, task T1, retry)\n\nuse it\n',
  )
})

test('DECISIONS.md is append-only: a later ruling follows the earlier one, and hand-written content is kept', async () => {
  const project = await makeProject()
  const { ctx } = project
  ctx.integrity.write(ctx.paths.decisions(), '# Decisions\n\n- HAND-WRITTEN integers only.')
  await openEscalation(ctx, QUESTION)
  await openEscalation(ctx, QUESTION)

  decide(ctx, 'E0001', 'FIRST-RULING')
  const first = decisions(ctx)
  assert.ok(first.startsWith('# Decisions\n\n- HAND-WRITTEN integers only.\n'), 'the earlier content is untouched')
  decide(ctx, 'E0002', 'SECOND-RULING')
  const second = decisions(ctx)
  assert.ok(second.startsWith(first))
  assert.ok(second.slice(first.length).includes('SECOND-RULING'))
  assert.ok(second.indexOf('FIRST-RULING') < second.indexOf('SECOND-RULING'))
})

test('decide --retry returns the task to ready with failedInTier, verifyRounds and rebaseRetries 0 and blockedBumped false; tier and attempts stay', async () => {
  const project = await makeProject()
  const { ctx } = project
  blockedTask(project)
  updateTask(ctx, 'A', (stored) => {
    stored.tier = 1
  })
  await openEscalation(ctx, { ...QUESTION, taskId: 'A' })
  const result = decide(ctx, 'E0001', 'try again with integers', { retry: true })

  assert.equal(result.action, 'retry')
  const task = loadTask(ctx, 'A')
  assert.equal(task.status, 'ready')
  assert.deepEqual([task.failedInTier, task.verifyRounds, task.rebaseRetries, task.blockedBumped, task.tier], [0, 0, 0, false, 1])
  assert.equal(loadEscalation(ctx, 'E0001').status, 'resolved')
  assert.match(decisions(ctx), /try again with integers/)
  assert.ok(project.journal('task.status').some((e) => e.taskId === 'A' && e.from === 'blocked' && e.to === 'ready'))
})

test('decide --supersede withdraws the task', async () => {
  const project = await makeProject()
  const { ctx } = project
  blockedTask(project)
  await openEscalation(ctx, { ...QUESTION, taskId: 'A' })
  const result = decide(ctx, 'E0001', 'Not worth doing.', { supersede: true })
  assert.equal(result.action, 'supersede')
  assert.equal(result.task.status, 'superseded')
  assert.equal(loadTask(ctx, 'A').status, 'superseded')
  assert.match(decisions(ctx), /Not worth doing\./)
})

test('decide refuses before writing anything: unknown id, resolved escalation, empty answer, both flags, a flag without a task, an illegal transition', async () => {
  const project = await makeProject()
  const { ctx } = project
  project.task({ id: 'R' }) // ready: retry applies only to failed or blocked tasks
  const accepted = project.task({ id: 'ACC' }, { status: 'running' })
  transitionTask(ctx, accepted.id, 'accepted', { reason: 'test' })
  await openEscalation(ctx, { ...QUESTION, taskId: 'R' })
  await openEscalation(ctx, QUESTION)
  await openEscalation(ctx, { ...QUESTION, taskId: 'ACC' })
  await openEscalation(ctx, { ...QUESTION, taskId: 'GONE' })
  const snapshot = () => JSON.stringify([listEscalations(ctx), loadTask(ctx, 'R'), loadTask(ctx, 'ACC'), decisions(ctx), project.journal().length])
  const before = snapshot()

  assert.throws(() => decide(ctx, 'E9999', 'UNKNOWN-RULING'), refused('E_NOT_FOUND_ESCALATION'))
  assert.throws(() => decide(ctx, 'E0001', '   '), refused('E_USAGE_ANSWER'))
  assert.throws(() => decide(ctx, 'E0001', 'x', { retry: true, supersede: true }), refused('E_USAGE_DECIDE'))
  assert.throws(() => decide(ctx, 'E0002', 'x', { retry: true }), refused('E_USAGE_DECIDE'), 'no task to retry')
  assert.throws(() => decide(ctx, 'E0001', 'x', { retry: true }), refused('E_TRANSITION'), 'a ready task cannot be retried')
  assert.throws(() => decide(ctx, 'E0003', 'x', { supersede: true }), refused('E_TRANSITION'), 'an accepted task cannot be withdrawn')
  assert.throws(() => decide(ctx, 'E0004', 'x', { retry: true }), refused('E_NOT_FOUND_TASK'))
  assert.equal(snapshot(), before, 'a refused decide changes no file and journals nothing')
  assert.equal(decisions(ctx), null)

  decide(ctx, 'E0002', 'done')
  assert.throws(() => decide(ctx, 'E0002', 'again'), refused('E_USAGE_ESCALATION_RESOLVED'))
  assert.equal(decisions(ctx).split('done').length, 2, 'the second decide appended nothing')
})

test('a ruling that takes DECISIONS.md over brief.decisionsMaxChars is still recorded, with a warning', async () => {
  const project = await makeProject({ config: { brief: { decisionsMaxChars: 80 } } })
  const { ctx } = project
  const logs = []
  ctx.log = (level, message) => logs.push([level, message])
  await openEscalation(ctx, QUESTION)
  await openEscalation(ctx, QUESTION)

  const short = decide(ctx, 'E0001', 'ok')
  assert.equal(short.warning, null)
  assert.equal(short.decisions.overLimit, false)
  assert.deepEqual(logs, [])

  const ruling = `LONG-HEAD ${'always prefer exact integer arithmetic; '.repeat(5)}LONG-TAIL`
  const long = decide(ctx, 'E0002', ruling)
  assert.ok(decisions(ctx).includes(ruling), 'the ruling is recorded whole')
  assert.equal(long.decisions.overLimit, true)
  assert.equal(long.decisions.limit, 80)
  assert.equal(long.decisions.chars, decisions(ctx).length)
  assert.match(long.warning, /decisionsMaxChars/)
  assert.match(long.warning, /ratchet decisions set --file/)
  assert.deepEqual(logs.map(([level]) => level), ['warn'])
  assert.equal(loadEscalation(ctx, 'E0002').status, 'resolved')
})

// ---------------------------------------------------------------------------------------------
// notify
// ---------------------------------------------------------------------------------------------

test('notify runs notify.cmd with RATCHET_EVENT and RATCHET_MESSAGE, once per call', async () => {
  const { project, ctx, log } = await notifying()
  const result = await notify(ctx, { event: 'hold', message: 'dispatch hold review-queue: 6 tasks await review' })
  assert.equal(result.configured, true)
  assert.equal(result.state, 'pass')
  assert.deepEqual(notified(log), [{ event: 'hold', message: 'dispatch hold review-queue: 6 tasks await review' }])
  assert.deepEqual(project.journal('notify').map((e) => [e.event, e.state]), [['hold', 'pass']])
})

test('notify does nothing when notify.cmd is empty', async () => {
  const project = await makeProject()
  const result = await notify(project.ctx, { event: 'hold', message: 'x' })
  assert.deepEqual([result.configured, result.state], [false, 'skipped'])
  assert.deepEqual(project.journal('notify'), [])
})

test('notify goes through the command executor: the configured shell, a scrubbed environment, and a message of one bounded line', async () => {
  const lab = agentLab()
  const log = join(lab.dir, 'env.log')
  const project = await makeProject({
    env: { RATCHET_STATE: '/somewhere/secret', RATCHET_EVENT: 'inherited' },
    config: { env: { FROM_CONFIG: 'yes' }, notify: { cmd: `printf '%s|%s|%s|%s' "\${RATCHET_STATE:-unset}" "$FROM_CONFIG" "$RATCHET_EVENT" "$RATCHET_MESSAGE" > '${log}'` } },
  })
  await notify(project.ctx, { event: 'goal.met', message: `line one\n  line two ${'x'.repeat(3000)}` })
  const [stateVar, fromConfig, event, message] = readFileSync(log, 'utf8').split('|')
  assert.equal(stateVar, 'unset', 'the supervisor\'s own RATCHET_STATE does not reach the command')
  assert.equal(fromConfig, 'yes', 'config.env applies')
  assert.equal(event, 'goal.met')
  assert.ok(message.startsWith('line one line two xxx'), 'whitespace is collapsed to one line')
  assert.equal(message.length, MAX_NOTIFY_MESSAGE_CHARS)
})

test('a notifier that fails or cannot run never throws: the result is fail or undetermined and a warning is logged', async () => {
  const project = await makeProject({ config: { notify: { cmd: 'echo NOTIFY-BROKEN; exit 3' } } })
  const logs = []
  project.ctx.log = (level, message) => logs.push([level, message])
  const failed = await notify(project.ctx, { event: 'hold', message: 'x' })
  assert.equal(failed.state, 'fail')
  assert.equal(logs.length, 1)
  assert.equal(logs[0][0], 'warn')
  assert.match(logs[0][1], /NOTIFY-BROKEN/)

  const missing = await makeProject({ config: { notify: { cmd: '/nonexistent/notifier --now' } } })
  const result = await notify(missing.ctx, { event: 'hold', message: 'x' })
  assert.equal(result.state, 'undetermined', 'exit 127 is undetermined, never a pass')

  // An escalation is still opened when its notification fails.
  const record = await openEscalation(project.ctx, QUESTION)
  assert.equal(loadEscalation(project.ctx, record.id).status, 'open')
})

// ---------------------------------------------------------------------------------------------
// helpers for the other role modules
// ---------------------------------------------------------------------------------------------

test('assertSealed passes on an untouched state directory and throws E_INTEGRITY_VIOLATION naming the paths after an outside write', async () => {
  const project = await makeProject()
  const { ctx } = project
  const task = project.task({ id: 'A' })
  assertSealed(ctx, 'nothing happened')
  writeFileSync(ctx.paths.task(task.id), JSON.stringify({ ...task, priority: 1 }))
  assert.throws(() => assertSealed(ctx, 'the verifier ran'), (error) => {
    assert.equal(error.code, 'E_INTEGRITY_VIOLATION')
    assert.deepEqual(error.details.paths, ['tasks/A.json'])
    assert.match(error.message, /the verifier ran/)
    return true
  })
})

test('taskEscalation gives each task-level kind a question about the task; task-blocked carries blocker, request and resumeCondition', async () => {
  const project = await makeProject()
  const task = blockedTask(project)
  const blocked = taskEscalation({ kind: 'task-blocked', task, attempt: 1, report: { blocker: 'ZZ-BLOCKER', request: 'ZZ-REQUEST', resumeCondition: 'ZZ-RESUME' } })
  assert.equal(blocked.kind, 'task-blocked')
  assert.equal(blocked.taskId, 'A')
  const text = JSON.stringify(blocked)
  for (const token of ['ZZ-BLOCKER', 'ZZ-REQUEST', 'ZZ-RESUME']) assert.ok(text.includes(token))
  assert.deepEqual([blocked.context.blocker, blocked.context.request, blocked.context.resumeCondition], ['ZZ-BLOCKER', 'ZZ-REQUEST', 'ZZ-RESUME'])
  assert.doesNotMatch(blocked.recommendation, /hidden check|drop-check/, 'a task without a reviewer-added check gets no word about one')
  assert.equal(blocked.context.checks, undefined)

  // A ruling cannot change a reviewer-added check, so a blocked task that carries one says how to remove it.
  const extraChecks = [
    { id: 'V1', acceptance: 0, cmd: 'node probe-a.mjs', timeoutSec: 30, origin: 'verifier' },
    { id: 'X1', acceptance: null, cmd: 'node lint.mjs', timeoutSec: 30, origin: 'human' },
    { id: 'V2', acceptance: null, cmd: 'node probe-b.mjs', timeoutSec: 30, origin: 'verifier' },
  ]
  const hidden = taskEscalation({ kind: 'task-blocked', task: { ...task, acceptance: ['ZZ-STATEMENT'], extraChecks }, attempt: 2, report: { blocker: 'ZZ-BLOCKER' } })
  assert.match(hidden.recommendation, /carries 2 hidden checks that a reviewer added \(V1, V2\)/)
  assert.match(hidden.recommendation, /"ratchet task drop-check A V1" or "ratchet task drop-check A V2"/)
  assert.match(hidden.recommendation, /ratchet decide <this escalation's id> "<your ruling>" --retry/)
  assert.doesNotMatch(hidden.recommendation, /X1/)
  assert.deepEqual(hidden.context.checks, [
    { id: 'V1', acceptance: 0, statement: 'ZZ-STATEMENT', cmd: 'node probe-a.mjs' },
    { id: 'V2', acceptance: null, statement: null, cmd: 'node probe-b.mjs' },
  ])
  const one = taskEscalation({ kind: 'task-blocked', task: { ...task, extraChecks: extraChecks.slice(0, 1) }, attempt: 2, report: { blocker: 'ZZ-BLOCKER' } })
  assert.match(one.recommendation, /carries a hidden check that a reviewer added \(V1\): the worker cannot see it, and your ruling does not change it\./)

  for (const kind of ['task-failed', 'contract-conflict', 'infra']) {
    const content = taskEscalation({ kind, task, attempt: 2, detail: 'DETAIL-TOKEN', paths: ['test/x.mjs'] })
    assert.equal(content.kind, kind)
    assert.match(content.question, /Task A/)
    assert.match(content.recommendation, /ratchet decide/)
    const stored = await openEscalation(project.ctx, content)
    assert.equal(stored.taskId, 'A')
  }
  assert.throws(() => taskEscalation({ kind: 'audit', task }), TypeError)
})

// ---------------------------------------------------------------------------------------------
// test fixes (section 7.9)
// ---------------------------------------------------------------------------------------------

/** A task blocked as check-broken with one test fix in the given status, asked about by escalation E0001. */
async function brokenCheck(project, status = 'awaiting-approval') {
  const task = project.task({ id: 'B' }, { status: 'running' })
  const fix = {
    n: 1, at: '2026-11-16T00:00:00.000Z', by: 'check-review', signature: 'not ok # - x', status, summary: 'SUMMARY-TOKEN the helper takes a list',
    problems: [{ claim: 'CLAIM-TOKEN waitState never matches a list', files: ['tests/_util.mjs'], evidence: [{ cmd: 'probe', expect: 'fail' }], violations: ['RATCHET-VIOLATION: no match'] }],
    files: ['tests/_util.mjs'], contractFiles: [], base: null, commit: null, contractCommit: null, receipt: null, review: null, escalation: 'E0001', detail: status === 'failed' ? 'DETAIL-TOKEN the check passes' : '', appliedAt: null, appliedTo: null,
  }
  const blocked = transitionTask(project.ctx, task.id, 'blocked', { reason: 'check-broken', change: (stored) => { stored.testFixes = [fix] } })
  const content = taskEscalation({ kind: 'test-fix', task: blocked, testFix: { ...fix, diff: '+DIFF-TOKEN' } })
  await openEscalation(project.ctx, content)
  return { task: blocked, fix, content }
}

test('the test-fix escalation shows the fix and its diff, or what went wrong', async () => {
  const project = await makeProject()
  const { content } = await brokenCheck(project)
  assert.equal(content.kind, 'test-fix')
  assert.match(content.question, /CLAIM-TOKEN[\s\S]*SUMMARY-TOKEN[\s\S]*Should it be applied\?/)
  assert.match(content.recommendation, /--apply/)
  assert.equal(content.context.diff, '+DIFF-TOKEN')
  assert.deepEqual(content.context.files, ['tests/_util.mjs'])
  const failed = taskEscalation({ kind: 'test-fix', task: loadTask(project.ctx, 'B'), detail: 'DETAIL-TOKEN the check passes', testFix: { status: 'failed', problems: [] } })
  assert.match(failed.question, /could not fix the test automatically: DETAIL-TOKEN/)
  assert.equal(failed.context.diff, undefined)
})

test('decide --apply is only for a test-fix escalation, and records the ruling without touching the task', async () => {
  const project = await makeProject()
  const { ctx } = project
  await brokenCheck(project)
  await openEscalation(ctx, QUESTION)
  assert.throws(() => decide(ctx, 'E0002', 'x', { apply: true }), refused('E_USAGE_DECIDE'))
  assert.throws(() => decide(ctx, 'E0001', 'x', { apply: true, retry: true }), refused('E_USAGE_DECIDE'))
  const result = decide(ctx, 'E0001', 'APPLY-RULING', { apply: true })
  assert.equal(result.action, 'apply')
  assert.match(decisions(ctx), /E0001 \(test-fix, task B, apply\)\n\nAPPLY-RULING/)
  assert.deepEqual([loadTask(ctx, 'B').status, loadTask(ctx, 'B').testFixes[0].status], ['blocked', 'awaiting-approval'], 'the caller applied the fix; decide only records it')
})

test('resolving a test-fix escalation without --apply declines its waiting test fix; --retry also returns the task', async () => {
  const project = await makeProject()
  const { ctx } = project
  await brokenCheck(project)
  decide(ctx, 'E0001', 'no, I will fix it by hand', { retry: true })
  const task = loadTask(ctx, 'B')
  assert.deepEqual([task.status, task.testFixes[0].status], ['ready', 'declined'])

  const other = await makeProject()
  await brokenCheck(other, 'failed')
  decide(other.ctx, 'E0001', 'withdraw it', { supersede: true })
  assert.deepEqual([loadTask(other.ctx, 'B').status, loadTask(other.ctx, 'B').testFixes[0].status], ['superseded', 'failed'], 'a failed test fix stays failed')
})

describe('escalations', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
