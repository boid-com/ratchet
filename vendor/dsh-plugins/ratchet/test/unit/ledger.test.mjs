import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import {
  DEPENDENCY_DONE, FAILED_OUTCOMES, OUTCOMES, TASK_FLAGS, TASK_STATUSES, TRANSITIONS, addFlags, admissionProblems, allocateTaskId,
  assertTransition, canTransition, contractRef, countOutcome, createTask, decideOutcome, dependencyState, dispatchCandidates,
  effectiveProtected, evidenceRel, indexTasks, integrationRef, isEligible, isTaskId, listTaskIds, loadTask, loadTasks, newAttemptRecord,
  nextAttemptNumber, normalizeTaskInput, orderTasks, protectedMatcher, readTask, repoPathProblem, resetForRetry, retryTask, selectBatch,
  settleDeadDependencies, taskExists, taskRef, tasksOnCycles, transitionTask, updateTask, validateTask, wipRef, withAttempt, withFlags,
} from '../../src/ledger.mjs'
import { CHECK, cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const NOW = '2026-11-14T10:00:00.000Z'
const input = (extra = {}) => ({ title: 'fix the value', goal: 'src/value.txt holds new', check: { cmd: CHECK }, ...extra })
const normalized = (extra, options = {}) => normalizeTaskInput(input(extra), { now: NOW, ...options })
const paths = (problems) => problems.map((problem) => problem.path)

const refused = (code) => (error) => {
  assert.ok(error instanceof RatchetError, String(error))
  assert.equal(error.code, code)
  assert.equal(exitCodeFor(error), 3, `${code} is a refusal: exit 3`)
  return true
}

/** A task record in memory, for the pure functions. */
function record(id, extra = {}) {
  const { record: task } = normalizeTaskInput(input(extra), { id, now: extra.createdAt ?? NOW })
  return { ...task, ...extra }
}

const CONFIG = {
  roles: { worker: ['local', 'frontier'] },
  attempts: { perTier: 2, maxRebaseRetries: 2, blockedEscalatesTierFirst: true },
  verification: { maxRounds: 2 },
}

describe('ledger: the task record (5.1)', () => {
  test('a minimal input becomes a complete record with the defaults of section 5.1', () => {
    const { record: task, problems } = normalized({ id: 'T0007' })
    assert.deepEqual(problems, [])
    assert.deepEqual(task, {
      id: 'T0007',
      title: 'fix the value',
      goal: 'src/value.txt holds new',
      kind: 'change',
      priority: 100,
      acceptance: [],
      check: { cmd: CHECK, timeoutSec: 300 },
      extraChecks: [],
      metric: null,
      protected: [],
      scope: [],
      deps: [],
      entry: null,
      contract: { commit: null, files: [] },
      origin: 'human',
      status: 'proposed',
      statusReason: '',
      tier: 0,
      failedInTier: 0,
      verifyRounds: 0,
      rebaseRetries: 0,
      blockedBumped: false,
      attempts: [],
      flags: [],
      accepted: null,
      review: null,
      lease: null,
      createdAt: NOW,
      updatedAt: NOW,
    })
    assert.deepEqual(validateTask(task), [])
  })

  test('every field a human may set is kept', () => {
    const { record: task, problems } = normalized({
      id: 'speed',
      kind: 'improve',
      priority: 5,
      acceptance: ['faster than before'],
      check: { cmd: 'true', timeoutSec: 45 },
      extraChecks: [{ id: 'V1', acceptance: 0, cmd: 'node probe.mjs', timeoutSec: 60, origin: 'verifier' }],
      metric: { cmd: 'node bench.mjs', direction: 'min', files: ['bench.mjs'] },
      protected: ['bench/**'],
      scope: ['src/**'],
      deps: ['T0001'],
      entry: { cmd: 'test -f ready' },
      contract: { commit: 'abc123', files: ['test/new.test.mjs'] },
      origin: 'planner',
    })
    assert.deepEqual(problems, [])
    assert.equal(task.kind, 'improve')
    assert.equal(task.priority, 5)
    assert.deepEqual(task.check, { cmd: 'true', timeoutSec: 45 })
    assert.deepEqual(task.extraChecks, [{ id: 'V1', acceptance: 0, cmd: 'node probe.mjs', timeoutSec: 60, origin: 'verifier' }])
    assert.deepEqual(task.metric, { cmd: 'node bench.mjs', direction: 'min', minEffect: 0, relative: false, minPairs: 5, maxPairs: 15, alpha: 0.05, timeoutSec: 300, heldout: false, files: ['bench.mjs'] })
    assert.deepEqual(task.entry, { cmd: 'test -f ready', timeoutSec: 300 })
    assert.deepEqual(task.contract, { commit: 'abc123', files: ['test/new.test.mjs'] })
    assert.equal(task.origin, 'planner')
  })

  test('an input that does not validate is repaired to a sound record and every problem is reported', () => {
    const { record: task, problems } = normalized({
      kind: 'sideways',
      priority: 'high',
      acceptance: 'one statement',
      protected: ['/abs/**', 'ok/**'],
      scope: ['src/'],
      deps: ['not a valid id!'],
      colour: 'blue',
      contract: { commit: null, files: ['../escape.txt', '.git/config', 'fine/file.txt'] },
      extraChecks: [{ id: 'bad id', cmd: 'x' }, { id: 'E1', cmd: '' }, { id: 'E2', cmd: 'true', acceptance: 3, title: 'not a field' }],
      check: { cmd: CHECK, retries: 3 },
    })
    assert.equal(task.kind, 'change')
    assert.equal(task.priority, 100)
    assert.deepEqual(task.acceptance, [])
    assert.deepEqual(task.protected, ['ok/**'])
    assert.deepEqual(task.scope, [])
    assert.deepEqual(task.deps, [])
    assert.deepEqual(task.contract.files, ['fine/file.txt'])
    assert.deepEqual(task.extraChecks.map((check) => check.id), ['E2'])
    assert.equal(task.extraChecks[0].acceptance, null)
    assert.equal('colour' in task, false)
    for (const path of ['kind', 'priority', 'acceptance', 'protected[0]', 'scope[0]', 'deps[0]', 'colour', 'contract.files[0]', 'contract.files[1]', 'extraChecks[0].id', 'extraChecks[1].cmd', 'extraChecks[2].acceptance', 'extraChecks[2].title', 'check.retries']) {
      assert.ok(paths(problems).includes(path), `a problem for ${path}; got ${paths(problems).join(', ')}`)
    }
    assert.deepEqual(validateTask({ ...task, id: 'T0001' }), [], 'the repaired record is structurally sound')
  })

  test('an empty check command, an improve task without a metric and a self-dependency are problems that stay in the record', () => {
    const empty = normalized({ id: 'A', check: { cmd: '  ' } })
    assert.equal(empty.record.check.cmd, '  ')
    assert.ok(paths(empty.problems).includes('check.cmd'))
    assert.deepEqual(validateTask(empty.record), [], 'a rejected task may be stored with an empty check')

    const noMetric = normalized({ id: 'B', kind: 'improve' })
    assert.ok(paths(noMetric.problems).includes('metric'))
    const stray = normalized({ id: 'C', metric: { cmd: 'x', direction: 'max' } })
    assert.ok(paths(stray.problems).includes('metric'), 'a metric on a change task is refused')
    const self = normalized({ id: 'D', deps: ['D'] })
    assert.ok(paths(self.problems).includes('deps'))
    const noCheck = normalizeTaskInput({ title: 't', goal: 'g' }, { now: NOW })
    assert.ok(paths(noCheck.problems).includes('check'))
    assert.equal(noCheck.record.check.cmd, '')
  })

  test('metric fields are range-checked', () => {
    const bad = normalized({ kind: 'improve', metric: { cmd: 'm', direction: 'up', minEffect: -1, minPairs: 9, maxPairs: 4, alpha: 1.5, timeoutSec: 0, files: ['/abs'] } })
    for (const path of ['metric.direction', 'metric.minEffect', 'metric.maxPairs', 'metric.alpha', 'metric.timeoutSec', 'metric.files[0]']) {
      assert.ok(paths(bad.problems).includes(path), `a problem for ${path}`)
    }
    assert.ok(paths(normalized({ kind: 'improve', metric: { cmd: 'm', direction: 'max', maxPairs: 41 } }).problems).includes('metric.maxPairs'))
  })

  test('keys the supervisor manages are ignored in input, so an exported record can be imported again', () => {
    const { record: task, problems } = normalized({ status: 'accepted', tier: 3, flags: ['self-graded'], attempts: [{}], accepted: { commit: 'x' }, lease: { lockToken: 't' } })
    assert.deepEqual(problems, [])
    assert.equal(task.status, 'proposed')
    assert.equal(task.tier, 0)
    assert.deepEqual(task.flags, [])
    assert.deepEqual(task.attempts, [])
    assert.equal(task.accepted, null)
    assert.equal(task.lease, null)
  })

  test('the origin and id options override the input', () => {
    const { record: task } = normalizeTaskInput(input({ id: 'mine', origin: 'human' }), { id: 'T0042', origin: 'planner', now: NOW })
    assert.equal(task.id, 'T0042')
    assert.equal(task.origin, 'planner')
  })

  test('task ids and repository paths', () => {
    for (const id of ['T0001', 'feat', 'MIX-GOOD', 'a_b-c', 'x'.repeat(32)]) assert.equal(isTaskId(id), true, id)
    for (const id of ['', 'x'.repeat(33), 'a b', 'a.b', 'a/b', null, 7]) assert.equal(isTaskId(id), false, String(id))
    assert.equal(repoPathProblem('test/new.test.mjs'), null)
    for (const path of ['', '/abs', 'a/../b', './a', 'a//b', 'a/', '.git/hooks/x', 'sub/.GIT/x', 'a\\b', 'a\nb', 5]) {
      assert.notEqual(repoPathProblem(path), null, JSON.stringify(path))
    }
  })

  test('ref names', () => {
    assert.equal(integrationRef({ integrationBranch: 'ratchet/integration' }), 'refs/heads/ratchet/integration')
    assert.equal(taskRef('T0001'), 'refs/heads/ratchet/task/T0001')
    assert.equal(contractRef('T0001'), 'refs/heads/ratchet/contract/T0001')
    assert.equal(wipRef('T0001', 3), 'refs/heads/ratchet/wip/T0001-a3')
  })
})

describe('ledger: storing tasks', () => {
  test('createTask stores a proposed record, journals task.created and assigns T-ids in order', async () => {
    const project = await makeProject()
    const { ctx } = project
    const first = createTask(ctx, input())
    assert.equal(first.task.id, 'T0001')
    assert.equal(first.task.status, 'proposed')
    assert.deepEqual(first.problems, [])
    assert.deepEqual(project.readState('tasks', 'T0001.json'), first.task)
    assert.deepEqual(project.journal('task.created').map((e) => [e.taskId, e.origin]), [['T0001', 'human']])

    const second = createTask(ctx, input(), { origin: 'planner' })
    assert.equal(second.task.id, 'T0002')
    assert.equal(second.task.origin, 'planner')
    const named = createTask(ctx, input({ id: 'feat' }))
    assert.equal(named.task.id, 'feat')
    createTask(ctx, input({ id: 'T0100' }))
    assert.equal(allocateTaskId(ctx), 'T0101', 'one above the highest T-id in use')
    assert.equal(allocateTaskId(ctx, ['T0200']), 'T0201', 'reserved ids count')
    assert.deepEqual(listTaskIds(ctx), ['T0001', 'T0002', 'T0100', 'feat'])
    assert.deepEqual(loadTasks(ctx).map((task) => task.id), ['T0001', 'T0002', 'T0100', 'feat'])
    assert.equal(taskExists(ctx, 'feat'), true)
    assert.equal(taskExists(ctx, 'nope'), false)
    assert.equal(ctx.integrity.verify().ok, true, 'task files are sealed')
  })

  test('a record with problems is still stored, so the rejection can be recorded on it', async () => {
    const { ctx } = await makeProject()
    const { task, problems } = createTask(ctx, input({ id: 'INV3', kind: 'sideways' }))
    assert.equal(task.kind, 'change')
    assert.ok(problems.some((problem) => problem.path === 'kind'))
    assert.equal(loadTask(ctx, 'INV3').status, 'proposed')
  })

  test('an id that is taken or unusable is refused and nothing is written', async () => {
    const project = await makeProject()
    const { ctx } = project
    createTask(ctx, input({ id: 'feat' }))
    const before = readFileSync(ctx.paths.task('feat'), 'utf8')
    assert.throws(() => createTask(ctx, input({ id: 'feat', title: 'another' })), refused('E_USAGE_TASK_EXISTS'))
    assert.equal(readFileSync(ctx.paths.task('feat'), 'utf8'), before)
    assert.throws(() => createTask(ctx, input({ id: 'bad id' })), refused('E_USAGE_TASK_ID'))
    assert.throws(() => createTask(ctx, input(), { id: 'also/bad' }), refused('E_USAGE_TASK_ID'))
    assert.equal(project.journal('task.created').length, 1)
  })

  test('loading: an unknown id is E_NOT_FOUND_TASK (exit 3); a file that is not a task record is E_LEDGER_INVALID', async () => {
    const { ctx } = await makeProject()
    assert.throws(() => loadTask(ctx, 'T0009'), refused('E_NOT_FOUND_TASK'))
    assert.equal(readTask(ctx, 'T0009'), null)
    assert.equal(readTask(ctx, 'not an id'), null)
    createTask(ctx, input({ id: 'ok' }))
    writeFileSync(ctx.paths.task('broken'), '{ not json')
    assert.throws(() => loadTask(ctx, 'broken'), (error) => error.code === 'E_LEDGER_INVALID' && exitCodeFor(error) === 1)
    writeFileSync(ctx.paths.task('shape'), JSON.stringify({ id: 'shape', status: 'flying' }))
    assert.throws(() => loadTask(ctx, 'shape'), (error) => error.code === 'E_LEDGER_INVALID' && /status/.test(error.message))
    assert.throws(() => loadTasks(ctx), (error) => error.code === 'E_LEDGER_INVALID')
  })

  test('updateTask rewrites one record atomically, keeps unknown fields and refuses a status change', async () => {
    const { ctx } = await makeProject()
    const { task } = createTask(ctx, input({ id: 'feat' }))
    const written = updateTask(ctx, 'feat', (stored) => {
      stored.priority = 7
    })
    assert.equal(written.priority, 7)
    assert.equal(loadTask(ctx, 'feat').priority, 7)
    assert.ok(written.updatedAt >= task.updatedAt)
    assert.equal(updateTask(ctx, 'feat', (stored) => ({ ...stored, title: 'renamed', future: { x: 1 }, check: { ...stored.check, note: 'kept' } })).title, 'renamed')
    assert.deepEqual(loadTask(ctx, 'feat').future, { x: 1 }, 'a field this version does not know survives')
    assert.equal(loadTask(ctx, 'feat').check.note, 'kept', 'also inside a nested record')
    assert.throws(() => updateTask(ctx, 'feat', (stored) => { stored.status = 'ready' }), /transitionTask/)
    assert.throws(() => updateTask(ctx, 'feat', (stored) => { stored.tier = -1 }), (error) => error.code === 'E_LEDGER_INVALID')
    assert.equal(loadTask(ctx, 'feat').status, 'proposed')
    assert.equal(loadTask(ctx, 'feat').tier, 0)
    assert.throws(() => updateTask(ctx, 'nope', () => {}), refused('E_NOT_FOUND_TASK'))
  })

  test('a task file changed outside ratchet is not written over', async () => {
    const { ctx } = await makeProject()
    createTask(ctx, input({ id: 'feat' }))
    const file = ctx.paths.task('feat')
    writeFileSync(file, readFileSync(file, 'utf8').replace('"priority": 100', '"priority": 1'))
    assert.throws(() => updateTask(ctx, 'feat', (stored) => { stored.title = 'x' }), (error) => error.code === 'E_INTEGRITY_VIOLATION')
  })

  test('flags: only the flags of section 5.1, without duplicates', async () => {
    const { ctx } = await makeProject()
    createTask(ctx, input({ id: 'feat' }), { flags: ['self-graded'] })
    assert.deepEqual(loadTask(ctx, 'feat').flags, ['self-graded'])
    assert.deepEqual(addFlags(ctx, 'feat', ['tamper', 'self-graded', 'flaky']).flags, ['self-graded', 'tamper', 'flaky'])
    assert.deepEqual(addFlags(ctx, 'feat', []).flags, ['self-graded', 'tamper', 'flaky'])
    assert.throws(() => addFlags(ctx, 'feat', ['shiny']), TypeError)
    assert.deepEqual(withFlags({ flags: ['tamper'] }, ['tamper', 'objection']).flags, ['tamper', 'objection'])
    // `trespass` is the flag of a task whose worker run the trespass monitor killed (docs/review/trespass-notes.md, 5.1 / 9.4).
    // `strays`: limits.onStrayFiles "drop" removed files the attempt added outside the scope (7.2 step 3).
    // `deferred`: the task was accepted while a reviewer's late findings became follow-up tasks (QUALITY.md Q10).
    assert.deepEqual(TASK_FLAGS, ['tamper', 'objection', 'unverified', 'anomalous-end', 'self-graded', 'flaky', 'trespass', 'strays', 'deferred'])
  })
})

describe('ledger: status transitions (5.2)', () => {
  const ALLOWED = {
    proposed: ['ready', 'rejected', 'superseded'],
    ready: ['running', 'blocked', 'superseded'],
    running: ['ready', 'gated', 'accepted', 'satisfied', 'blocked', 'failed'],
    gated: ['accepted', 'ready', 'blocked', 'failed'],
    accepted: ['merged'],
    blocked: ['ready', 'superseded'],
    failed: ['ready', 'superseded'],
    rejected: [],
    merged: [],
    satisfied: [],
    superseded: [],
  }

  test('the table is exactly section 5.2', () => {
    assert.deepEqual(Object.keys(TRANSITIONS).sort(), [...TASK_STATUSES].sort())
    assert.equal(TASK_STATUSES.length, 11)
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        const allowed = ALLOWED[from].includes(to)
        assert.equal(canTransition(from, to, { by: 'human' }), allowed, `${from} -> ${to}`)
        const humanOnly = from === 'blocked' || from === 'failed'
        assert.equal(canTransition(from, to), allowed && !humanOnly, `${from} -> ${to} by the supervisor`)
      }
    }
    assert.equal(canTransition('flying', 'ready'), false)
  })

  test('an illegal transition throws E_TRANSITION (exit 3)', () => {
    assert.throws(() => assertTransition('accepted', 'ready', { taskId: 'T1' }), refused('E_TRANSITION'))
    assert.throws(() => assertTransition('proposed', 'running'), refused('E_TRANSITION'))
    assert.throws(() => assertTransition('blocked', 'ready'), (error) => error.code === 'E_TRANSITION' && /human/.test(error.message))
    assert.doesNotThrow(() => assertTransition('blocked', 'ready', { by: 'human' }))
  })

  test('transitionTask writes the status and its reason and journals task.status', async () => {
    const project = await makeProject()
    const { ctx } = project
    createTask(ctx, input({ id: 'feat' }))
    const ready = transitionTask(ctx, 'feat', 'ready', { reason: 'admitted' })
    assert.equal(ready.status, 'ready')
    assert.equal(ready.statusReason, 'admitted')
    assert.equal(loadTask(ctx, 'feat').status, 'ready')
    assert.deepEqual(project.journal('task.status').map((e) => [e.taskId, e.from, e.to, e.reason]), [['feat', 'proposed', 'ready', 'admitted']])
  })

  test('an illegal transitionTask changes nothing and journals nothing', async () => {
    const project = await makeProject()
    const { ctx } = project
    createTask(ctx, input({ id: 'feat' }))
    const before = readFileSync(ctx.paths.task('feat'), 'utf8')
    assert.throws(() => transitionTask(ctx, 'feat', 'accepted'), refused('E_TRANSITION'))
    assert.throws(() => transitionTask(ctx, 'feat', 'proposed'), refused('E_TRANSITION'))
    assert.throws(() => transitionTask(ctx, 'feat', 'flying'), refused('E_TRANSITION'))
    assert.throws(() => transitionTask(ctx, 'nope', 'ready'), refused('E_NOT_FOUND_TASK'))
    assert.equal(readFileSync(ctx.paths.task('feat'), 'utf8'), before)
    assert.deepEqual(project.journal('task.status'), [])
  })

  test('entering running needs a lease; leaving it clears the lease; other fields change in the same write', async () => {
    const project = await makeProject()
    const { ctx } = project
    project.task({ id: 'feat' })
    assert.throws(() => transitionTask(ctx, 'feat', 'running'), /lease/)
    const lease = { lockToken: 'tok', attempt: 1, startedAt: NOW }
    const running = transitionTask(ctx, 'feat', 'running', { reason: 'attempt 1', lease })
    assert.deepEqual(running.lease, lease)
    const back = transitionTask(ctx, 'feat', 'ready', {
      reason: 'gate-fail',
      change: (stored) => {
        stored.failedInTier = 1
      },
    })
    assert.equal(back.lease, null)
    assert.equal(back.failedInTier, 1)
    assert.throws(() => transitionTask(ctx, 'feat', 'running', { lease, change: (stored) => { stored.status = 'gated' } }), /status/)
    assert.equal(loadTask(ctx, 'feat').status, 'ready')
  })

  test('only a human action takes a task out of blocked or failed; retry resets the counters of 6.3', async () => {
    const project = await makeProject()
    const { ctx } = project
    project.task({ id: 'feat' }, { status: 'running' })
    transitionTask(ctx, 'feat', 'failed', {
      reason: 'attempts-exhausted',
      change: (stored) => Object.assign(stored, { tier: 1, failedInTier: 2, verifyRounds: 1, rebaseRetries: 2, blockedBumped: true, attempts: [{ ...newAttemptRecord({ n: 1, tier: 0, startedAt: NOW }), outcome: 'gate-fail' }] }),
    })
    assert.throws(() => transitionTask(ctx, 'feat', 'ready'), refused('E_TRANSITION'))
    const retried = retryTask(ctx, 'feat')
    assert.equal(retried.status, 'ready')
    assert.deepEqual([retried.failedInTier, retried.verifyRounds, retried.rebaseRetries, retried.blockedBumped], [0, 0, 0, false])
    assert.equal(retried.tier, 1, 'the tier stays')
    assert.equal(retried.attempts.length, 1, 'the attempts stay')
    assert.throws(() => retryTask(ctx, 'feat'), refused('E_TRANSITION'), 'a ready task cannot be retried')
    project.task({ id: 'fresh' }, { status: 'proposed' })
    assert.throws(() => retryTask(ctx, 'fresh'), refused('E_TRANSITION'), 'retry never bypasses the contract gate')
    assert.deepEqual(resetForRetry({ tier: 2, failedInTier: 1, verifyRounds: 2, rebaseRetries: 1, blockedBumped: true, attempts: [1] }), { tier: 2, failedInTier: 0, verifyRounds: 0, rebaseRetries: 0, blockedBumped: false, attempts: [1] })
  })
})

describe('ledger: attempts', () => {
  test('attempt records carry every field of section 5.1', () => {
    const attempt = newAttemptRecord({ n: 1, tier: 0, runner: 'local', base: 'b', contractBase: 'cb', startedAt: NOW })
    assert.deepEqual(Object.keys(attempt), ['n', 'tier', 'runner', 'base', 'contractBase', 'startedAt', 'endedAt', 'ended', 'killReason', 'claimedDone', 'outcome', 'cause', 'commit', 'tree', 'feedback', 'evidence'])
    assert.equal(attempt.claimedDone, false)
    assert.equal(attempt.outcome, null)
  })

  test('an attempt record keeps the attention measures of its run (QUALITY.md Q12), and only counts', () => {
    const task = record('feat')
    const attention = { calls: 8, callsBeforeFirstWrite: null, msToFirstPass: 1200 }
    const measured = { ...newAttemptRecord({ n: 1, tier: 0, startedAt: NOW, attention }), outcome: 'gate-fail' }
    assert.deepEqual(measured.attention, attention)
    assert.deepEqual(newAttemptRecord({ ...measured, n: 1 }).attention, attention, 'a record rebuilt from itself keeps them')
    assert.deepEqual(validateTask(withAttempt(task, measured)), [])
    assert.throws(() => withAttempt(task, { ...measured, attention: { calls: 'many' } }), TypeError)
    assert.throws(() => withAttempt(task, { ...measured, attention: [8] }), TypeError)
  })

  test('attempts are appended, or rewritten in place for the same number', () => {
    const task = record('feat')
    assert.equal(nextAttemptNumber(task), 1)
    const first = { ...newAttemptRecord({ n: 1, tier: 0, startedAt: NOW }), outcome: 'verify-held' }
    const one = withAttempt(task, first)
    assert.equal(one.attempts.length, 1)
    assert.equal(nextAttemptNumber(one), 2)
    const rewritten = withAttempt(one, { ...first, outcome: 'accepted' })
    assert.deepEqual(rewritten.attempts.map((a) => a.outcome), ['accepted'], 'a late verification rewrites its attempt in place')
    const two = withAttempt(rewritten, { ...newAttemptRecord({ n: 2, tier: 0, startedAt: NOW }), outcome: 'gate-fail' })
    assert.deepEqual(two.attempts.map((a) => a.n), [1, 2])
    assert.equal(task.attempts.length, 0, 'the input is not changed')
    assert.throws(() => withAttempt(task, { ...first, outcome: 'won' }), TypeError)
    assert.throws(() => withAttempt(task, { ...first, cause: 'weather' }), TypeError)
    assert.deepEqual(validateTask(two), [])
  })

  test('a gated attempt may carry what its late verification needs, in the sealed record: verification, lateInfra, reference', () => {
    const task = record('feat')
    const held = {
      ...newAttemptRecord({ n: 1, tier: 0, startedAt: NOW }),
      outcome: 'verify-held',
      verification: { candidate: 'c'.repeat(40), decision: 'verified', undeterminedInARow: 0, at: NOW },
      lateInfra: { inARow: 1, cause: 'gate', at: NOW },
      reference: { setup: 'pass', check: 'fail', extraChecks: {} },
    }
    const stored = withAttempt(task, held)
    assert.deepEqual(stored.attempts[0].verification.decision, 'verified')
    assert.deepEqual(validateTask(stored), [])
    for (const bad of [
      { verification: { decision: 'verified' } },
      { verification: { candidate: 'c', decision: 'verified', undeterminedInARow: -1 } },
      { lateInfra: { inARow: 0, cause: 'gate' } },
      { lateInfra: { inARow: 1, cause: 'weather' } },
      { reference: 'pass' },
    ]) {
      assert.throws(() => withAttempt(task, { ...held, ...bad }), TypeError, JSON.stringify(bad))
    }
  })

  test('the evidence path of an attempt is state-relative', async () => {
    const { ctx } = await makeProject()
    assert.equal(evidenceRel(ctx, 'T0001', 2), 'evidence/T0001/2')
  })
})

describe('ledger: dependencies (6.2, 7.1)', () => {
  test('cycle detection names exactly the tasks on a cycle', () => {
    const tasks = [
      record('A', { deps: ['B'] }), record('B', { deps: ['A'] }),
      record('C', { deps: ['A'] }),
      record('D', { deps: ['E'] }), record('E', { deps: ['F'] }), record('F', { deps: ['D'] }),
      record('G', { deps: ['G'] }),
      record('H', { deps: ['MISSING'] }),
      record('I', { deps: ['H'] }),
    ]
    assert.deepEqual([...tasksOnCycles(tasks)].sort(), ['A', 'B', 'D', 'E', 'F', 'G'])
    assert.deepEqual([...tasksOnCycles([record('X'), record('Y', { deps: ['X'] })])], [])
    const chain = Array.from({ length: 3000 }, (_, i) => record(`N${i}`, { deps: i === 0 ? [] : [`N${i - 1}`] }))
    assert.equal(tasksOnCycles(chain).size, 0, 'a long chain is not a cycle and does not overflow the stack')
  })

  test('a wide dependency graph reads each adjacency list once and ignores missing vertices', () => {
    let reads = 0
    const leaves = Array.from({ length: 500 }, (_, index) => record('N' + index))
    const deps = ['absent', ...leaves.map((task) => task.id)]
    const root = { id: 'root', get deps() { reads += 1; return deps } }
    assert.equal(tasksOnCycles([root, ...leaves]).size, 0)
    assert.equal(reads, 1)
  })

  test('admissionProblems: missing dependencies, cycles and an empty check make a record inadmissible', () => {
    const a = record('A', { deps: ['B'] })
    const b = record('B', { deps: ['A'] })
    const lonely = record('L', { deps: ['NO-SUCH-TASK'] })
    const fine = record('OK')
    const byId = indexTasks([a, b, lonely, fine])
    assert.deepEqual(admissionProblems(fine, byId), [])
    assert.ok(admissionProblems(lonely, byId).some((problem) => /NO-SUCH-TASK does not exist/.test(problem)))
    assert.ok(admissionProblems(a, byId).some((problem) => /cycle/.test(problem)))
    assert.ok(admissionProblems(record('E', { check: { cmd: '' } }), byId).some((problem) => /check\.cmd/.test(problem)))
    assert.ok(admissionProblems(record('M', { kind: 'improve' }), byId).some((problem) => /metric/.test(problem)))
  })

  test('dependencyState: met, waiting, or dead with reason dependency-<status>', () => {
    const byId = indexTasks([
      record('acc', { status: 'accepted' }), record('mer', { status: 'merged' }), record('sat', { status: 'satisfied' }),
      record('run', { status: 'running' }), record('rej', { status: 'rejected' }), record('sup', { status: 'superseded' }),
    ])
    assert.deepEqual(DEPENDENCY_DONE, ['accepted', 'merged', 'satisfied'])
    assert.equal(dependencyState(record('t'), byId).state, 'met')
    assert.equal(dependencyState(record('t', { deps: ['acc', 'mer', 'sat'] }), byId).state, 'met')
    assert.deepEqual(dependencyState(record('t', { deps: ['acc', 'run'] }), byId), { state: 'waiting', reason: null, waitingOn: ['run'] })
    assert.deepEqual(dependencyState(record('t', { deps: ['run', 'rej'] }), byId), { state: 'dead', reason: 'dependency-rejected', waitingOn: ['rej'] })
    assert.equal(dependencyState(record('t', { deps: ['sup'] }), byId).reason, 'dependency-superseded')
    assert.equal(dependencyState(record('t', { deps: ['gone'] }), byId).state, 'waiting')
  })

  test('settleDeadDependencies blocks ready tasks and rejects proposed ones, down a chain', async () => {
    const project = await makeProject()
    const { ctx } = project
    project.task({ id: 'root' }, { status: 'proposed' })
    project.task({ id: 'ready1', deps: ['root'] })
    project.task({ id: 'prop1', deps: ['root'] }, { status: 'proposed' })
    project.task({ id: 'prop2', deps: ['prop1'] }, { status: 'proposed' })
    project.task({ id: 'free' })
    assert.deepEqual(settleDeadDependencies(ctx), [], 'nothing is dead yet')
    transitionTask(ctx, 'root', 'superseded', { reason: 'human-reject' })

    const changes = settleDeadDependencies(ctx)
    assert.deepEqual(changes.map((c) => [c.taskId, c.from, c.to, c.reason]).sort(), [
      ['prop1', 'proposed', 'rejected', 'dependency-superseded'],
      ['prop2', 'proposed', 'rejected', 'dependency-rejected'],
      ['ready1', 'ready', 'blocked', 'dependency-superseded'],
    ])
    assert.equal(loadTask(ctx, 'ready1').statusReason, 'dependency-superseded')
    assert.equal(loadTask(ctx, 'free').status, 'ready')
    assert.deepEqual(settleDeadDependencies(ctx), [], 'a second pass changes nothing')
    assert.ok(project.journal('task.status').some((e) => e.taskId === 'prop2' && e.to === 'rejected' && e.reason === 'dependency-rejected'))
  })
})

describe('ledger: eligibility, order and batches (6.2)', () => {
  test('eligible: ready, every dependency done, entry passed', () => {
    const byId = indexTasks([record('done', { status: 'accepted' }), record('open', { status: 'ready' })])
    assert.equal(isEligible(record('t', { status: 'ready' }), byId), true)
    assert.equal(isEligible(record('t', { status: 'proposed' }), byId), false)
    assert.equal(isEligible(record('t', { status: 'gated' }), byId), false)
    assert.equal(isEligible(record('t', { status: 'ready', deps: ['done'] }), byId), true)
    assert.equal(isEligible(record('t', { status: 'ready', deps: ['open'] }), byId), false)
    const gatedByEntry = record('t', { status: 'ready', entry: { cmd: 'test -f flag', timeoutSec: 10 } })
    assert.equal(isEligible(gatedByEntry, byId), false, 'an entry command that was not run does not pass')
    assert.equal(isEligible(gatedByEntry, byId, { entry: 'fail' }), false)
    assert.equal(isEligible(gatedByEntry, byId, { entry: 'undetermined' }), false, 'undetermined is never pass')
    assert.equal(isEligible(gatedByEntry, byId, { entry: 'pass' }), true)
  })

  test('order: priority, then createdAt, then id', () => {
    const tasks = [
      record('c', { priority: 100, createdAt: '2026-01-02T00:00:00.000Z' }),
      record('b', { priority: 100, createdAt: '2026-01-01T00:00:00.000Z' }),
      record('a', { priority: 100, createdAt: '2026-01-02T00:00:00.000Z' }),
      record('z', { priority: 5, createdAt: '2026-06-01T00:00:00.000Z' }),
    ]
    assert.deepEqual(orderTasks(tasks).map((task) => task.id), ['z', 'b', 'a', 'c'])
    assert.deepEqual(tasks.map((task) => task.id), ['c', 'b', 'a', 'z'], 'the input is not reordered')
  })

  test('dispatchCandidates: ready tasks whose dependencies are done, in order', () => {
    const tasks = [
      record('up', { status: 'ready', priority: 10 }),
      record('down', { status: 'ready', priority: 5, deps: ['up'] }),
      record('late', { status: 'ready', priority: 50 }),
      record('held', { status: 'gated', priority: 1 }),
      record('after', { status: 'ready', priority: 20, deps: ['old'] }),
      record('old', { status: 'merged' }),
    ]
    assert.deepEqual(dispatchCandidates(tasks).map((task) => task.id), ['up', 'after', 'late'])
  })

  test('batches: one task with parallel.max 1; several only with disjoint non-empty scopes', () => {
    const scoped = (id, scope, extra = {}) => record(id, { status: 'ready', scope, ...extra })
    const left = scoped('left', ['src/left/**'])
    const right = scoped('right', ['src/right/**'])
    const third = scoped('third', ['docs/**'])
    const ids = (batch) => batch.map((task) => task.id)
    assert.deepEqual(ids(selectBatch([], { max: 3 })), [])
    assert.deepEqual(ids(selectBatch([left, right], { max: 1 })), ['left'])
    assert.deepEqual(ids(selectBatch([left, right, third], { max: 2 })), ['left', 'right'], 'never more than parallel.max')
    assert.deepEqual(ids(selectBatch([left, right, third], { max: 3 })), ['left', 'right', 'third'])
    assert.deepEqual(ids(selectBatch([scoped('wide', ['src/**']), scoped('narrow', ['src/sub/**'])], { max: 2 })), ['wide'], 'overlapping scopes are never batched')
    assert.deepEqual(ids(selectBatch([left, scoped('open', [])], { max: 2 })), ['left'], 'a task without a scope is never batched')
    assert.deepEqual(ids(selectBatch([scoped('open', []), left, right], { max: 3 })), ['open'], 'a first task without a scope runs alone')
    const dependent = scoped('dependent', ['other/**'], { deps: ['mid'] })
    const byId = indexTasks([left, dependent, record('mid', { deps: ['left'] })])
    assert.deepEqual(ids(selectBatch([left, dependent], { max: 2, byId })), ['left'], 'none depends on another in the batch, even indirectly')
  })
})

describe('ledger: the effective protected set (7.1 step 3)', () => {
  test('the union of task and project globs, contract files and metric files', async () => {
    const project = await makeProject({ config: { project: { protected: ['test/**', 'package.json'] } } })
    const task = record('feat', {
      kind: 'improve',
      protected: ['fixtures/**'],
      contract: { commit: project.head, files: ['checks/one.sh'] },
      metric: { cmd: 'm', direction: 'max', minEffect: 0, relative: false, minPairs: 5, maxPairs: 15, alpha: 0.05, timeoutSec: 60, heldout: false, files: ['bench/metric.mjs'] },
    })
    const set = await effectiveProtected(project.ctx, task, { base: project.head, tasks: [] })
    assert.deepEqual(set.globs.sort(), ['fixtures/**', 'package.json', 'test/**'])
    assert.deepEqual(set.paths, ['bench/metric.mjs', 'checks/one.sh'])
    assert.equal(set.empty, false)
    for (const path of ['test/a/b.sh', 'package.json', 'fixtures/x.json', 'checks/one.sh', 'bench/metric.mjs', 'checks/one.sh/inside']) {
      assert.equal(set.matches(path), true, path)
    }
    for (const path of ['src/value.txt', 'checks/two.sh', 'bench/other.mjs', 'packageXjson']) assert.equal(set.matches(path), false, path)
  })

  test('nothing protected anywhere is an empty set; held-out metric files are not repository paths', async () => {
    const project = await makeProject({ config: { project: { protected: [] } } })
    const plain = await effectiveProtected(project.ctx, record('feat'), { base: project.head, tasks: [] })
    assert.equal(plain.empty, true)
    assert.equal(plain.matches('anything'), false)
    const heldout = record('m', { kind: 'improve', metric: { cmd: 'm', direction: 'max', minEffect: 0, relative: false, minPairs: 5, maxPairs: 15, alpha: 0.05, timeoutSec: 60, heldout: true, files: ['bench/hidden.mjs'] } })
    assert.equal((await effectiveProtected(project.ctx, heldout, { base: project.head, tasks: [] })).empty, true)
  })

  test('contract files of tasks accepted before the base are protected; those accepted elsewhere are not', async () => {
    const project = await makeProject({ config: { project: { protected: [] } } })
    const { ctx } = project
    const onBase = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'checks/earlier.sh': 'exit 0\n' }, message: 'accepted earlier' })
    const tip = await ctx.git.buildCommit({ base: onBase.commit, parents: [onBase.commit], files: { 'src/more.txt': 'x\n' }, message: 'later' })
    const side = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'checks/side.sh': 'exit 0\n' }, message: 'not in the base' })
    const accepted = (id, commit, files) => record(id, { status: 'accepted', contract: { commit: commit.commit, files }, accepted: { commit: commit.commit, tree: commit.tree, base: project.head, at: NOW, receipt: `evidence/${id}/1/gate.json` } })
    const tasks = [
      accepted('earlier', onBase, ['checks/earlier.sh']),
      accepted('tipTask', tip, ['checks/tip.sh']),
      accepted('side', side, ['checks/side.sh']),
      record('pending', { status: 'ready', contract: { commit: side.commit, files: ['checks/pending.sh'] } }),
    ]
    const set = await effectiveProtected(ctx, record('feat'), { base: tip.commit, tasks })
    assert.deepEqual(set.paths, ['checks/earlier.sh', 'checks/tip.sh'], 'the base itself and its ancestors count; other commits and unaccepted tasks do not')
    const older = await effectiveProtected(ctx, record('feat'), { base: project.head, tasks })
    assert.equal(older.empty, true, 'on an older base nothing has been accepted yet')
  })

  test('the matcher treats contract and metric files as literal paths, not globs', () => {
    const matches = protectedMatcher({ globs: ['test/*.sh'], paths: ['checks/a*.sh', 'dir'] })
    assert.equal(matches('checks/a*.sh'), true)
    assert.equal(matches('checks/abc.sh'), false, 'a literal path is not expanded as a glob')
    assert.equal(matches('dir/below/file'), true, 'a literal path covers what is below it')
    assert.equal(matches('directory'), false)
    assert.equal(matches('test/x.sh'), true)
    assert.equal(matches('test/sub/x.sh'), false)
  })
})

describe('ledger: counting (6.3)', () => {
  const decide = (task, outcome, cause = null, config = CONFIG) => decideOutcome({ task: record('feat', task), outcome, cause, config })

  test('failed attempts are exactly the seven failed outcomes; each adds to failedInTier', () => {
    // `trespass` (a worker run killed by the trespass monitor) is a failed attempt counted like the others
    // (docs/review/trespass-notes.md, section 6.3 table and Counting).
    assert.deepEqual(FAILED_OUTCOMES, ['no-change', 'gate-fail', 'tamper-reject', 'scope-violation', 'too-large', 'not-improved', 'trespass'])
    // FLOW.md F15.3 added `check-missing`, which is not a failed attempt (below).
    assert.equal(OUTCOMES.length, 18)
    for (const outcome of FAILED_OUTCOMES) {
      const d = decide({}, outcome)
      assert.equal(d.failedAttempt, true, outcome)
      assert.equal(d.status, 'ready', outcome)
      assert.equal(d.counters.failedInTier, 1, outcome)
      assert.equal(d.counters.tier, 0, outcome)
      assert.equal(d.progress, 'failed', outcome)
      assert.equal(d.escalation, null, outcome)
    }
    for (const outcome of ['accepted', 'satisfied', 'verify-fail', 'verify-held', 'blocked-report', 'aborted', 'crashed', 'contract-conflict', 'check-missing']) {
      const d = decide({}, outcome)
      assert.equal(d.failedAttempt, false, outcome)
      assert.equal(d.counters.failedInTier, 0, outcome)
      assert.notEqual(d.progress, 'failed', outcome)
    }
    assert.throws(() => decide({}, 'won'), TypeError)
    assert.throws(() => decide({}, 'infra'), /cause/)
  })

  test('reaching attempts.perTier moves the task to the next tier, or fails it when there is none', () => {
    const moved = decide({ failedInTier: 1 }, 'gate-fail')
    assert.deepEqual([moved.status, moved.counters.tier, moved.counters.failedInTier, moved.tierMoved, moved.escalation], ['ready', 1, 0, true, null])
    const exhausted = decide({ tier: 1, failedInTier: 1 }, 'no-change')
    assert.equal(exhausted.status, 'failed')
    assert.equal(exhausted.escalation, 'task-failed')
    assert.equal(exhausted.counters.tier, 1)
    assert.equal(exhausted.failedAttempt, true)
    const single = decide({ failedInTier: 1 }, 'too-large', null, { ...CONFIG, roles: { worker: ['only'] } })
    assert.equal(single.status, 'failed')
    assert.equal(single.escalation, 'task-failed')
  })

  test('terminal and neutral outcomes', () => {
    assert.deepEqual([decide({}, 'accepted').status, decide({}, 'accepted').progress], ['accepted', 'reset'])
    assert.equal(decide({}, 'satisfied').status, 'satisfied')
    assert.deepEqual([decide({}, 'verify-held').status, decide({}, 'verify-held').progress], ['gated', 'reset'], 'reaching gated resets the no-progress counter')
    const conflict = decide({}, 'contract-conflict')
    assert.deepEqual([conflict.status, conflict.escalation], ['blocked', 'contract-conflict'])
    // FLOW.md F15.3: held for a check file that exists nowhere, with its own question.
    const missing = decide({}, 'check-missing')
    assert.deepEqual([missing.status, missing.escalation, missing.failedAttempt, missing.counters.tier], ['blocked', 'check-missing', false, 0])
    for (const outcome of ['aborted', 'crashed']) {
      const d = decide({ failedInTier: 1 }, outcome)
      assert.deepEqual([d.status, d.counters.failedInTier, d.escalation, d.progress], ['ready', 1, null, 'none'], `${outcome} is not charged`)
    }
  })

  test('integration-conflict uses a rebase retry; with none left it is a failed attempt and the retries reset', () => {
    const first = decide({ rebaseRetries: 0 }, 'integration-conflict')
    assert.deepEqual([first.status, first.counters.rebaseRetries, first.failedAttempt, first.counters.failedInTier], ['ready', 1, false, 0])
    const second = decide({ rebaseRetries: 1 }, 'integration-conflict')
    assert.deepEqual([second.counters.rebaseRetries, second.failedAttempt], [2, false])
    const third = decide({ rebaseRetries: 2 }, 'integration-conflict')
    assert.deepEqual([third.counters.rebaseRetries, third.failedAttempt, third.counters.failedInTier, third.progress], [0, true, 1, 'failed'])
    const zero = decide({}, 'integration-conflict', null, { ...CONFIG, attempts: { ...CONFIG.attempts, maxRebaseRetries: 0 } })
    assert.equal(zero.failedAttempt, true, 'with maxRebaseRetries 0 the first conflict is already a failed attempt')
  })

  test('verify-fail is not charged to the tier; past verification.maxRounds the task is blocked as verify-disputed', () => {
    const first = decide({ verifyRounds: 0 }, 'verify-fail')
    assert.deepEqual([first.status, first.counters.verifyRounds, first.counters.failedInTier, first.failedAttempt, first.escalation], ['ready', 1, 0, false, null])
    assert.equal(decide({ verifyRounds: 1 }, 'verify-fail').status, 'ready')
    const disputed = decide({ verifyRounds: 2 }, 'verify-fail')
    assert.deepEqual([disputed.status, disputed.escalation, disputed.reason], ['blocked', 'verify-disputed', 'verify-disputed'])
  })

  test('a verify-fail whose check was split off does not block: the task stays ready and its round count stays (QUALITY.md Q10)', () => {
    const split = decideOutcome({ task: record('feat', { verifyRounds: 2 }), outcome: 'verify-fail', config: CONFIG, split: true })
    assert.deepEqual([split.status, split.escalation, split.counters.verifyRounds, split.failedAttempt], ['ready', null, 2, false])
    const other = decideOutcome({ task: record('feat', { failedInTier: 0 }), outcome: 'gate-fail', config: CONFIG, split: true })
    assert.equal(other.counters.failedInTier, 1, 'the option means nothing for another outcome')
  })

  test('a blocked report moves the task up one tier once, then blocks it', () => {
    const bumped = decide({ failedInTier: 1 }, 'blocked-report')
    assert.deepEqual([bumped.status, bumped.counters.tier, bumped.counters.blockedBumped, bumped.counters.failedInTier, bumped.failedAttempt, bumped.escalation], ['ready', 1, true, 0, false, null])
    const again = decide({ tier: 1, blockedBumped: true }, 'blocked-report', null, { ...CONFIG, roles: { worker: ['a', 'b', 'c'] } })
    assert.deepEqual([again.status, again.escalation, again.counters.tier], ['blocked', 'task-blocked', 1], 'only once')
    const top = decide({ tier: 1 }, 'blocked-report')
    assert.deepEqual([top.status, top.escalation], ['blocked', 'task-blocked'], 'no higher tier')
    const direct = decide({}, 'blocked-report', null, { ...CONFIG, attempts: { ...CONFIG.attempts, blockedEscalatesTierFirst: false } })
    assert.deepEqual([direct.status, direct.escalation], ['blocked', 'task-blocked'])
  })

  test('a blocked report whose hidden checks were split off does not block: the task stays ready and no counter moves (QUALITY.md Q10)', () => {
    const task = record('feat', { tier: 1, verifyRounds: 1, failedInTier: 2 })
    assert.equal(decideOutcome({ task, outcome: 'blocked-report', config: CONFIG }).status, 'blocked', 'without the split it would block')
    const split = decideOutcome({ task, outcome: 'blocked-report', config: CONFIG, split: true })
    assert.deepEqual([split.status, split.escalation, split.failedAttempt, split.tierMoved, split.progress], ['ready', null, false, false, 'none'])
    assert.deepEqual(split.counters, { tier: 1, failedInTier: 2, verifyRounds: 1, rebaseRetries: 0, blockedBumped: false })
  })

  test('infra: runner and setup count towards the hold; gate or git twice in a row blocks the task', () => {
    const infraAttempt = (cause) => ({ ...newAttemptRecord({ n: 1, tier: 0, startedAt: NOW }), outcome: 'infra', cause })
    for (const cause of ['runner', 'setup']) {
      const d = decide({ attempts: [infraAttempt(cause)] }, 'infra', cause)
      assert.deepEqual([d.status, d.infra, d.failedAttempt, d.escalation, d.counters.failedInTier], ['ready', 'count', false, null, 0], cause)
    }
    for (const cause of ['gate', 'git']) {
      const first = decide({}, 'infra', cause)
      assert.deepEqual([first.status, first.infra, first.escalation], ['ready', 'reset', null], cause)
      const afterRunner = decide({ attempts: [infraAttempt('runner')] }, 'infra', cause)
      assert.equal(afterRunner.status, 'ready', 'a runner fault before it is not "twice in a row"')
      const second = decide({ attempts: [infraAttempt('git')] }, 'infra', cause)
      assert.deepEqual([second.status, second.escalation], ['blocked', 'infra'], cause)
    }
    const interrupted = decide({ attempts: [infraAttempt('gate'), { ...infraAttempt('gate'), n: 2, outcome: 'gate-fail', cause: null }] }, 'infra', 'gate')
    assert.equal(interrupted.status, 'ready', 'another outcome in between breaks the row')
  })

  test('countOutcome: failedAttemptsSinceProgress, consecutiveInfra and the infra hold at two', () => {
    let state = { failedAttemptsSinceProgress: 3, consecutiveInfra: 0 }
    state = countOutcome(state, decide({}, 'gate-fail'))
    assert.deepEqual(state, { failedAttemptsSinceProgress: 4, failedTasksSinceProgress: [], consecutiveInfra: 0, infraHold: false })
    state = countOutcome(state, decide({}, 'infra', 'runner'))
    assert.deepEqual(state, { failedAttemptsSinceProgress: 4, failedTasksSinceProgress: [], consecutiveInfra: 1, infraHold: false })
    state = countOutcome(state, decide({}, 'infra', 'setup'))
    assert.deepEqual(state, { failedAttemptsSinceProgress: 4, failedTasksSinceProgress: [], consecutiveInfra: 2, infraHold: true })
    state = countOutcome(state, decide({}, 'infra', 'gate'))
    assert.equal(state.consecutiveInfra, 0, 'any other outcome resets the run of infra outcomes')
    state = countOutcome({ failedAttemptsSinceProgress: 7, consecutiveInfra: 1 }, decide({}, 'accepted'))
    assert.deepEqual(state, { failedAttemptsSinceProgress: 0, failedTasksSinceProgress: [], consecutiveInfra: 0, infraHold: false })
    assert.equal(countOutcome({ failedAttemptsSinceProgress: 7, consecutiveInfra: 0 }, decide({}, 'verify-held')).failedAttemptsSinceProgress, 0)
    assert.equal(countOutcome({ failedAttemptsSinceProgress: 7, consecutiveInfra: 0 }, decide({}, 'verify-fail')).failedAttemptsSinceProgress, 7)
  })

  test('countOutcome keeps the distinct tasks that failed since the last progress (section 7.8)', () => {
    let state = { failedAttemptsSinceProgress: 0, consecutiveInfra: 0 }
    state = countOutcome(state, decide({}, 'gate-fail'), { taskId: 'T0001' })
    state = countOutcome(state, decide({}, 'gate-fail'), { taskId: 'T0001' })
    assert.deepEqual(state.failedTasksSinceProgress, ['T0001'], 'one task failing twice is one task')
    state = countOutcome(state, decide({}, 'scope-violation'), { taskId: 'T0002' })
    assert.deepEqual(state.failedTasksSinceProgress, ['T0001', 'T0002'])
    assert.deepEqual(countOutcome(state, decide({}, 'infra', 'runner'), { taskId: 'T0003' }).failedTasksSinceProgress, ['T0001', 'T0002'], 'not a failed attempt')
    assert.deepEqual(countOutcome(state, decide({}, 'accepted'), { taskId: 'T0003' }).failedTasksSinceProgress, [], 'progress clears it')
  })
})

describe('broken checks (section 7.9)', () => {
  test('the supervisor transitions reserved for test fixes: blocked -> ready by "testfix", failed -> blocked by "check-review", nothing else', () => {
    assert.equal(canTransition('blocked', 'ready', { by: 'testfix' }), true)
    assert.equal(canTransition('failed', 'blocked', { by: 'check-review' }), true)
    assert.equal(canTransition('failed', 'blocked'), false, 'not for the supervisor in general')
    assert.equal(canTransition('failed', 'blocked', { by: 'human' }), false)
    for (const [from, to] of [['failed', 'ready'], ['blocked', 'superseded'], ['ready', 'blocked'], ['failed', 'superseded']]) {
      assert.equal(canTransition(from, to, { by: 'testfix' }), false, `${from} -> ${to} by testfix`)
    }
    for (const [from, to] of [['blocked', 'ready'], ['failed', 'ready'], ['ready', 'blocked']]) {
      assert.equal(canTransition(from, to, { by: 'check-review' }), false, `${from} -> ${to} by check-review`)
    }
  })

  test('a stored task may carry testFixes; a malformed one is not a task record', async () => {
    const project = await makeProject()
    const { ctx } = project
    createTask(ctx, input({ id: 'fixed' }))
    const fix = { n: 1, status: 'due', problems: [] }
    assert.deepEqual(updateTask(ctx, 'fixed', (task) => { task.testFixes = [fix] }).testFixes, [fix])
    assert.deepEqual(validateTask({ ...loadTask(ctx, 'fixed'), testFixes: [{ n: 0, status: 'due', problems: [] }] }).length, 1)
    assert.match(validateTask({ ...loadTask(ctx, 'fixed'), testFixes: [{ n: 1, status: 'maybe', problems: [] }] })[0], /status/)
    assert.match(validateTask({ ...loadTask(ctx, 'fixed'), testFixes: {} })[0], /testFixes must be an array/)
    assert.deepEqual(normalizeTaskInput({ ...input({ id: 'again' }), testFixes: [fix] }, { now: '2026-01-01T00:00:00.000Z' }).problems, [], 'an exported record imports again')
  })
})
