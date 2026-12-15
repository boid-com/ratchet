import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import { runDoneGate } from '../../src/gate.mjs'
import { FAULT_POINTS, assertRefs, checkInvariant, checkRefs, faultPoint, integrateCandidate, integrationInFlight, reconcileIntegration, syncMain } from '../../src/integrate.mjs'
import { integrationRef, loadTask, newAttemptRecord, taskRef, transitionTask, updateTask, withAttempt } from '../../src/ledger.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { changeState } from '../../src/regression.mjs'
import { loadState } from '../../src/state.mjs'
import { FILES, cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const collected = []
const test = (name, fn) => collected.push([name, fn])

const set = (dir, rel, content) => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), content)
}
const has = (file) => `test -f ${file}`
const events = (project, type, taskId) => project.journal(type).filter((event) => taskId === undefined || event.taskId === taskId)
const tipOf = (project) => project.rev(integrationRef(project.ctx.config))

const violation = (error) => {
  assert.ok(error instanceof RatchetError, String(error))
  assert.equal(error.code, 'E_INTEGRITY_VIOLATION')
  assert.equal(exitCodeFor(error), 1)
  assert.ok(Array.isArray(error.details.paths) && error.details.paths.length > 0, 'the violation names the refs')
  return true
}

/**
 * A running task with a candidate that passed the done gate, built on `base` (default: the integration
 * tip). Returns what `integrateCandidate` takes.
 */
async function gatedCandidate(project, { id, edit, task = {}, base = null }) {
  const { ctx } = project
  const record = project.task({ id, check: { cmd: has(`src/${id}/out.txt`), timeoutSec: 30 }, ...task }, { status: 'running' })
  const builtOn = base ?? tipOf(project)
  const dir = await project.workdir(builtOn, edit ?? ((work) => set(work, `src/${id}/out.txt`, `made by ${id}\n`)), { taskId: id })
  const gate = await runDoneGate(ctx, { task: record, attempt: 1, dir, base: builtOn, contractBase: builtOn })
  assert.equal(gate.result, 'pass', gate.feedback ?? '')
  const attempt = newAttemptRecord({ n: 1, tier: 0, runner: 'local', base: builtOn, contractBase: builtOn, startedAt: record.lease.startedAt, ended: 'normal', claimedDone: true })
  return { taskId: id, attempt: 1, candidate: gate.candidate, base: builtOn, receipt: gate.receiptRel, record: attempt, gate }
}

const integrate = (project, input, extra = {}) => {
  const { gate: _, ...options } = input
  return integrateCandidate(project.ctx, { ...options, ...extra })
}

// ---------------------------------------------------------------------------------------------
// The advance
// ---------------------------------------------------------------------------------------------

test('X == B: integration advances to the candidate by compare-and-swap and the acceptance is recorded in full', async () => {
  const project = await makeProject()
  const { ctx } = project
  changeState(ctx, null, (state) => Object.assign(state, { tick: 7, failedAttemptsSinceProgress: 3, acceptedSinceAudit: 1 }))
  const input = await gatedCandidate(project, { id: 'feat' })
  const mainBefore = project.rev('main')

  const result = await integrate(project, input)
  assert.equal(result.result, 'accepted')
  assert.deepEqual([result.commit, result.from, result.to, result.replayed, result.receipt], [input.candidate, project.head, input.candidate, false, 'evidence/feat/1/gate.json'])
  assert.equal(tipOf(project), input.candidate)
  assert.equal(project.rev(taskRef('feat')), input.candidate, 'ratchet/task/<id> is created at the accepted commit')

  const task = loadTask(ctx, 'feat')
  assert.equal(task.status, 'accepted')
  assert.equal(task.lease, null)
  assert.deepEqual(Object.keys(task.accepted), ['commit', 'tree', 'base', 'at', 'receipt'])
  assert.deepEqual([task.accepted.commit, task.accepted.tree, task.accepted.base, task.accepted.receipt], [input.candidate, project.treeOf(input.candidate), project.head, 'evidence/feat/1/gate.json'])
  assert.equal(task.attempts.length, 1)
  const [attempt] = task.attempts
  assert.deepEqual([attempt.n, attempt.outcome, attempt.cause, attempt.commit, attempt.tree, attempt.runner, attempt.ended, attempt.claimedDone, attempt.base], [1, 'accepted', null, input.candidate, task.accepted.tree, 'local', 'normal', true, project.head])
  assert.equal(attempt.evidence, 'evidence/feat/1')
  assert.equal(typeof attempt.endedAt, 'string')
  assert.deepEqual(project.readState('evidence', 'feat', '1', 'outcome.json'), attempt)

  const state = loadState(ctx)
  assert.deepEqual([state.integration, state.integrating, state.lastAcceptTick, state.failedAttemptsSinceProgress, state.acceptedSinceAudit], [input.candidate, null, 7, 0, 2])
  assert.deepEqual(events(project, 'integrate.result').map((e) => [e.taskId, e.attempt, e.from, e.to, e.replayed]), [['feat', 1, project.head, input.candidate, false]])
  assert.ok(events(project, 'task.status', 'feat').some((e) => e.from === 'running' && e.to === 'accepted'))

  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
  assert.deepEqual(await checkRefs(ctx), { ok: true, violations: [] })
  assert.equal(ctx.integrity.verify().ok, true)
  // The user's branch, HEAD and working tree are as they were.
  assert.equal(project.rev('main'), mainBefore)
  assert.equal(project.git('symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.equal(project.git('status', '--porcelain', '--untracked-files=no'), '')
})

test("the caller's state document is kept in step with state.json", async () => {
  const project = await makeProject()
  const input = await gatedCandidate(project, { id: 'feat' })
  const mine = loadState(project.ctx)
  mine.tick = 3
  await integrate(project, input, { state: mine })
  assert.deepEqual([mine.integration, mine.integrating, mine.lastAcceptTick, mine.acceptedSinceAudit], [input.candidate, null, 3, 1])
  assert.equal(loadState(project.ctx).integration, input.candidate)
})

test('X != B: the change is replayed as one commit on the new tip, gated again there, and the replay receipt is the one accepted names', async () => {
  const project = await makeProject()
  const { ctx } = project
  const left = await gatedCandidate(project, { id: 'left' })
  const right = await gatedCandidate(project, { id: 'right' })
  assert.equal(left.base, right.base, 'both were built on the same tip')

  const first = await integrate(project, left)
  assert.deepEqual([first.result, first.replayed], ['accepted', false])
  const second = await integrate(project, right)
  assert.deepEqual([second.result, second.replayed, second.from], ['accepted', true, first.to])
  assert.notEqual(second.to, right.candidate, 'a new commit, not the original candidate')
  assert.equal(project.git('rev-parse', `${second.to}^`), first.to, 'the replayed change is one commit on the new tip')
  assert.equal(project.git('rev-list', '--count', `${first.to}..${second.to}`), '1')
  assert.equal(tipOf(project), second.to)
  assert.equal(project.show(second.to, 'src/left/out.txt'), 'made by left\n')
  assert.equal(project.show(second.to, 'src/right/out.txt'), 'made by right\n')

  const task = loadTask(ctx, 'right')
  assert.equal(task.accepted.receipt, 'evidence/right/1/gate-replay.json')
  assert.deepEqual([task.accepted.commit, task.accepted.base], [second.to, first.to])
  const replay = project.readState('evidence', 'right', '1', 'gate-replay.json')
  assert.deepEqual([replay.result, replay.check.state, replay.tree, replay.base, replay.candidate], ['pass', 'pass', project.treeOf(second.to), first.to, second.to])
  const original = project.readState('evidence', 'right', '1', 'gate.json')
  assert.equal(original.result, 'pass')
  assert.notEqual(original.tree, replay.tree)
  assert.ok(Date.parse(replay.endedAt) <= Date.parse(task.accepted.at), 'the re-gate finished before acceptance')
  assert.equal(loadTask(ctx, 'left').accepted.receipt, 'evidence/left/1/gate.json', 'the first one needed no replay')
  assert.ok(!existsSync(join(ctx.stateDir, 'evidence', 'left', '1', 'gate-replay.json')))
  assert.deepEqual(events(project, 'integrate.result').map((e) => [e.taskId, e.replayed]), [['left', false], ['right', true]])
  assert.equal(project.rev(taskRef('right')), second.to)
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
})

test('X != B, 9.6: a re-gate that leaves a sealed file changed integrates nothing; the manifest is verified before the re-gate\'s result is used', async () => {
  const project = await makeProject()
  const { ctx } = project
  const flag = join(project.root, 'tamper-now')
  const sealed = ctx.paths.task('left')
  const left = await gatedCandidate(project, { id: 'left' })
  // The check of `right` passes, and once the flag exists it also appends to another task's record.
  const check = { cmd: `test -f src/right/out.txt && { test ! -f "${flag}" || printf '\\n' >> "${sealed}"; }`, timeoutSec: 30 }
  const right = await gatedCandidate(project, { id: 'right', task: { check } })
  assert.equal((await integrate(project, left)).result, 'accepted')
  assert.equal(ctx.integrity.verify().ok, true)
  const tip = tipOf(project)

  writeFileSync(flag, '')
  await assert.rejects(integrate(project, right), (error) => violation(error) && error.details.paths.includes('tasks/left.json'))
  assert.equal(tipOf(project), tip, 'the integration branch did not move')
  assert.equal(project.rev(taskRef('right')), null)
  assert.equal(loadState(ctx).integrating, null)
  assert.equal(JSON.parse(readFileSync(ctx.paths.task('right'), 'utf8')).status, 'running', 'the task was not accepted')
  assert.deepEqual(events(project, 'integrate.result').map((e) => e.taskId), ['left'])
})

test('X != B: a change that does not apply on the new tip is integration-conflict, with the conflicting paths', async () => {
  const project = await makeProject()
  const { ctx } = project
  const one = await gatedCandidate(project, { id: 'one', task: { check: { cmd: 'grep -q one src/value.txt', timeoutSec: 30 } }, edit: (dir) => set(dir, 'src/value.txt', 'one\n') })
  const two = await gatedCandidate(project, { id: 'two', task: { check: { cmd: 'grep -q two src/value.txt', timeoutSec: 30 } }, edit: (dir) => set(dir, 'src/value.txt', 'two\n') })
  const first = await integrate(project, one)
  const second = await integrate(project, two)
  assert.deepEqual([second.result, second.reason, second.paths], ['integration-conflict', 'merge', ['src/value.txt']])
  assert.match(second.feedback, /^integration-conflict/)
  assert.ok(second.feedback.includes('src/value.txt'))
  assert.equal(tipOf(project), first.to, 'nothing moved')
  const state = loadState(ctx)
  assert.deepEqual([state.integration, state.integrating], [first.to, null])
  assert.equal(loadTask(ctx, 'two').status, 'running', 'the outcome is the caller\'s to record')
  assert.equal(project.rev(taskRef('two')), null)
  assert.ok(!existsSync(join(ctx.stateDir, 'evidence', 'two', '1', 'gate-replay.json')))
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
})

test('X != B: two changes that each pass alone but fail together: the second fails the gate on the new tip and is integration-conflict', async () => {
  const pair = 'mine=$(cat "$1" 2>/dev/null); other=$(cat "$2" 2>/dev/null)\nif [ -z "$mine" ]; then echo "mode not set"; exit 1; fi\nif [ "$mine" = fast ] && [ "$other" = fast ]; then echo "both sides are fast"; exit 1; fi\n'
  const project = await makeProject({ files: { ...FILES, 'test/pair.sh': pair } })
  const { ctx } = project
  const side = (id, other) => gatedCandidate(project, { id, task: { check: { cmd: `sh test/pair.sh src/${id}/mode.txt src/${other}/mode.txt`, timeoutSec: 30 } }, edit: (dir) => set(dir, `src/${id}/mode.txt`, 'fast\n') })
  const east = await side('east', 'west')
  const west = await side('west', 'east')
  const first = await integrate(project, east)
  const second = await integrate(project, west)
  assert.deepEqual([second.result, second.reason], ['integration-conflict', 'gate'])
  assert.ok(second.feedback.includes('both sides are fast'), 'the next brief needs to know why')
  const replay = project.readState('evidence', 'west', '1', 'gate-replay.json')
  assert.notEqual(replay.result, 'pass')
  assert.equal(replay.check.state, 'fail')
  assert.equal(project.readState('evidence', 'west', '1', 'gate.json').result, 'pass', 'alone it had passed')
  assert.equal(tipOf(project), first.to)
  assert.equal(project.show('ratchet/integration', 'src/west/mode.txt'), null)
  assert.equal(loadState(ctx).integrating, null)
  assert.deepEqual(events(project, 'integrate.result').map((e) => e.taskId), ['east'])
})

test('X != B, improve task: the metric is measured again on the new tip; no improvement there is integration-conflict', async () => {
  const bench = 'if grep -q turbo src/engine.txt 2>/dev/null; then echo 50; elif grep -q v2 src/algo.txt; then echo 20; else echo 10; fi\n'
  const files = { ...FILES, 'bench.sh': bench, 'src/algo.txt': 'v1\n' }
  const improve = { kind: 'improve', check: { cmd: 'grep -q v2 src/algo.txt', timeoutSec: 30 }, metric: { cmd: 'sh bench.sh', direction: 'max', minPairs: 5, maxPairs: 6, timeoutSec: 20, files: ['bench.sh'] } }
  const faster = (dir) => set(dir, 'src/algo.txt', 'v2\n')

  // Other work that does not touch the metric: the replayed change still improves it.
  const kept = await makeProject({ files })
  const speedA = await gatedCandidate(kept, { id: 'speed', task: improve, edit: faster })
  await integrate(kept, await gatedCandidate(kept, { id: 'other' }))
  const accepted = await integrate(kept, speedA)
  assert.deepEqual([accepted.result, accepted.replayed], ['accepted', true])
  assert.equal(accepted.metric.result, 'improved')
  assert.equal(kept.readState('evidence', 'speed', '1', 'metric-replay.json').result, 'improved')
  assert.ok(events(kept, 'metric.result', 'speed').some((e) => e.replay === true))

  // Other work that makes the metric indifferent to this change.
  const lost = await makeProject({ files })
  const speedB = await gatedCandidate(lost, { id: 'speed', task: improve, edit: faster })
  const turbo = await gatedCandidate(lost, { id: 'turbo', task: { check: { cmd: 'grep -q turbo src/engine.txt', timeoutSec: 30 } }, edit: (dir) => set(dir, 'src/engine.txt', 'turbo\n') })
  const tip = (await integrate(lost, turbo)).to
  const refused = await integrate(lost, speedB)
  assert.deepEqual([refused.result, refused.reason], ['integration-conflict', 'metric'])
  assert.match(refused.feedback, /^integration-conflict/)
  assert.equal(tipOf(lost), tip)
  assert.equal(lost.readState('evidence', 'speed', '1', 'gate-replay.json').result, 'pass', 'the deterministic gate passed; the metric refused it')
  assert.equal(loadState(lost.ctx).integrating, null)
})

test('a late verification rewrites its attempt in place: a gated task with a verify-held attempt becomes accepted without a second record', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  transitionTask(ctx, 'feat', 'gated', {
    reason: 'verify-held',
    change: (task) => Object.assign(task, withAttempt(task, { ...input.record, outcome: 'verify-held', commit: input.candidate, tree: input.gate.tree, endedAt: ctx.clock.iso() })),
  })
  const result = await integrate(project, input, { record: null })
  assert.equal(result.result, 'accepted')
  const task = loadTask(ctx, 'feat')
  assert.deepEqual(task.attempts.map((a) => [a.n, a.outcome, a.runner, a.claimedDone]), [[1, 'accepted', 'local', true]])
  assert.ok(events(project, 'task.status', 'feat').some((e) => e.from === 'gated' && e.to === 'accepted'))
})

test('only a running or gated task is integrated, and only with a passing receipt for exactly the tree to integrate', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  // A receipt for another tree.
  const other = await ctx.git.buildCommit({ base: input.candidate, parents: [project.head], files: { 'src/sneaked.txt': 'x\n' }, message: 'not what was gated' })
  await assert.rejects(integrate(project, input, { candidate: other.commit }), (error) => error.code === 'E_INTEGRATE_RECEIPT' && exitCodeFor(error) === 1)
  // A receipt that did not pass.
  const failing = join(ctx.stateDir, 'evidence', 'feat', '1', 'failed.json')
  ctx.integrity.writeJson(failing, { ...input.gate.receipt, result: 'gate-fail' })
  await assert.rejects(integrate(project, input, { receipt: 'evidence/feat/1/failed.json' }), (error) => error.code === 'E_INTEGRATE_RECEIPT')
  await assert.rejects(integrate(project, input, { receipt: 'evidence/feat/1/missing.json' }), (error) => error.code === 'E_INTEGRATE_RECEIPT')
  // A candidate that is not built on the tip it claims.
  const orphan = await ctx.git.buildCommit({ base: input.candidate, parents: [], message: 'no history' })
  await assert.rejects(integrate(project, input, { candidate: orphan.commit }), (error) => error.code === 'E_INTEGRATE_BASE')
  assert.equal(tipOf(project), project.head, 'nothing moved')
  assert.equal(loadState(ctx).integrating, null)

  project.task({ id: 'idle' })
  await assert.rejects(integrateCandidate(ctx, { ...input, taskId: 'idle', gate: undefined }), (error) => error.code === 'E_TRANSITION' && exitCodeFor(error) === 3)
})

// ---------------------------------------------------------------------------------------------
// Checked-out branch, ref check
// ---------------------------------------------------------------------------------------------

test('integration checked out in a worktree: the branch is not advanced and the candidate is held', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  const worktree = join(project.root, 'integration worktree')
  project.git('worktree', 'add', '-q', worktree, 'ratchet/integration')

  const held = await integrate(project, input)
  assert.deepEqual([held.result, held.hold], ['held', 'integration-checked-out'])
  assert.equal(tipOf(project), project.head)
  assert.deepEqual([loadState(ctx).integration, loadState(ctx).integrating], [project.head, null])
  assert.equal(loadTask(ctx, 'feat').status, 'running')
  assert.equal(project.rev(taskRef('feat')), null)
  assert.deepEqual(events(project, 'integrate.result'), [])
  assert.equal(project.git('-C', worktree, 'status', '--porcelain'), '', 'the worktree that has it checked out is left consistent')

  project.git('worktree', 'remove', '--force', worktree)
  const result = await integrate(project, input)
  assert.equal(result.result, 'accepted')
  assert.equal(tipOf(project), input.candidate)
})

test('ref check: an integration ref that is not state.integration is an integrity violation, never a new base', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  const moved = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/outside.txt': 'x\n' }, message: 'moved outside ratchet' })
  project.git('update-ref', 'refs/heads/ratchet/integration', moved.commit)

  const check = await checkRefs(ctx)
  assert.deepEqual(check, { ok: false, violations: [{ ref: 'refs/heads/ratchet/integration', expected: project.head, actual: moved.commit }] })
  await assert.rejects(assertRefs(ctx), violation)
  await assert.rejects(integrate(project, input), violation)
  assert.equal(tipOf(project), moved.commit, 'ratchet did not touch it')
  assert.equal(loadTask(ctx, 'feat').status, 'running')
  assert.equal(loadState(ctx).integrating, null)

  project.git('update-ref', '-d', 'refs/heads/ratchet/integration')
  assert.equal((await checkRefs(ctx)).violations[0].actual, null, 'a deleted integration branch is a violation too')
})

test('ref check: a ratchet/task ref that differs from accepted.commit, or belongs to no accepted task', async () => {
  const project = await makeProject()
  const { ctx } = project
  await integrate(project, await gatedCandidate(project, { id: 'feat' }))
  assert.equal((await checkRefs(ctx)).ok, true)
  const accepted = loadTask(ctx, 'feat').accepted.commit

  project.git('update-ref', 'refs/heads/ratchet/task/feat', project.head)
  assert.deepEqual((await checkRefs(ctx)).violations, [{ ref: 'refs/heads/ratchet/task/feat', expected: accepted, actual: project.head }])
  await assert.rejects(assertRefs(ctx), violation)
  project.git('update-ref', 'refs/heads/ratchet/task/feat', accepted)

  project.git('update-ref', 'refs/heads/ratchet/task/ghost', project.head)
  assert.deepEqual((await checkRefs(ctx)).violations, [{ ref: 'refs/heads/ratchet/task/ghost', expected: null, actual: project.head }])
  const next = await gatedCandidate(project, { id: 'next' })
  await assert.rejects(integrate(project, next), violation, 'checked immediately before every advance')
  assert.equal(tipOf(project), accepted)
})

// ---------------------------------------------------------------------------------------------
// The durable record and reconciliation
// ---------------------------------------------------------------------------------------------

test('a crash after the ref update: the next tick completes the acceptance and records the attempt as accepted', async () => {
  const project = await makeProject({ env: { RATCHET_TEST: '1', RATCHET_FAULT: 'after-ref-update:throw' } })
  const { ctx } = project
  changeState(ctx, null, (state) => Object.assign(state, { tick: 4, failedAttemptsSinceProgress: 5 }))
  const input = await gatedCandidate(project, { id: 'feat' })
  await assert.rejects(integrate(project, input), /fault injected at after-ref-update/)

  // What the crash left: the ref moved, the durable record is set, the task still looks like a running attempt.
  assert.equal(tipOf(project), input.candidate)
  const left = loadState(ctx)
  assert.equal(left.integration, project.head)
  assert.deepEqual([left.integrating.taskId, left.integrating.attempt, left.integrating.from, left.integrating.to, left.integrating.receipt], ['feat', 1, project.head, input.candidate, 'evidence/feat/1/gate.json'])
  assert.equal(loadTask(ctx, 'feat').status, 'running')
  assert.deepEqual(await checkRefs(ctx), { ok: true, violations: [] }, 'an advance in flight is not a ref violation')

  const repaired = await reconcileIntegration(ctx)
  assert.deepEqual([repaired.action, repaired.taskId, repaired.attempt], ['completed', 'feat', 1])
  const task = loadTask(ctx, 'feat')
  assert.equal(task.status, 'accepted')
  assert.deepEqual(task.attempts.map((a) => [a.n, a.outcome, a.runner, a.ended, a.claimedDone]), [[1, 'accepted', 'local', 'normal', true]], 'recorded as accepted, not crashed')
  assert.deepEqual([task.accepted.commit, task.accepted.base, task.accepted.receipt], [input.candidate, project.head, 'evidence/feat/1/gate.json'])
  assert.equal(project.rev(taskRef('feat')), input.candidate)
  const state = loadState(ctx)
  assert.deepEqual([state.integration, state.integrating, state.lastAcceptTick, state.failedAttemptsSinceProgress], [input.candidate, null, 4, 0])
  assert.deepEqual(events(project, 'integrate.result').map((e) => [e.taskId, e.attempt, e.from, e.to, e.replayed]), [['feat', 1, project.head, input.candidate, false]])
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
  assert.deepEqual(await reconcileIntegration(ctx), { action: 'none', taskId: null, attempt: null })
})

test('a crash between the task record and the state: reconciliation finishes without recording anything twice', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  await integrate(project, input)
  const accepted = loadTask(ctx, 'feat')
  // Put the state back to where a crash right before its last write would have left it.
  changeState(ctx, null, (state) => {
    state.integration = project.head
    state.integrating = { taskId: 'feat', attempt: 1, from: project.head, to: input.candidate, receipt: input.receipt, replayed: false, record: input.record }
  })
  const repaired = await reconcileIntegration(ctx)
  assert.equal(repaired.action, 'completed')
  assert.deepEqual(loadTask(ctx, 'feat').attempts, accepted.attempts)
  assert.equal(events(project, 'integrate.result').length, 1)
  assert.equal(events(project, 'task.status', 'feat').filter((e) => e.to === 'accepted').length, 1)
  assert.deepEqual([loadState(ctx).integration, loadState(ctx).integrating], [input.candidate, null])
})

test('reconciliation of an acceptance the human acknowledged (merged) before the next tick: completed without E_TRANSITION, the acknowledgement stands', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  await integrate(project, input)
  changeState(ctx, null, (state) => {
    state.integration = project.head
    state.integrating = { taskId: 'feat', attempt: 1, from: project.head, to: input.candidate, receipt: input.receipt, replayed: false, record: input.record }
  })
  assert.equal(integrationInFlight(ctx, { taskId: 'feat', attempt: 1 }), true)
  assert.equal(integrationInFlight(ctx, { taskId: 'feat', attempt: 2 }), false)
  transitionTask(ctx, 'feat', 'merged', { reason: 'human-ack', by: 'human' })
  const repaired = await reconcileIntegration(ctx)
  assert.equal(repaired.action, 'completed')
  assert.equal(loadTask(ctx, 'feat').status, 'merged')
  assert.deepEqual([loadState(ctx).integration, loadState(ctx).integrating], [input.candidate, null])
  assert.equal(integrationInFlight(ctx, { taskId: 'feat', attempt: 1 }), false)
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
})

test('9.6: the manifest is verified right before the ref update; a sealed file changed meanwhile integrates nothing', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  writeFileSync(join(ctx.stateDir, 'LESSONS.md'), 'written by candidate code\n')
  await assert.rejects(integrate(project, input), (error) => violation(error) && error.details.paths.includes('LESSONS.md') && /before the integration ref is advanced/.test(error.message))
  assert.equal(tipOf(project), project.head)
  assert.equal(loadState(ctx).integrating, null, 'not even the durable record was written')
  assert.equal(loadTask(ctx, 'feat').status, 'running')
})

test('a git failure of the compare-and-swap itself (the ref is still at its old value) clears the durable record before the error is passed on', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  const lock = join(project.repo, '.git', 'refs', 'heads', 'ratchet', 'integration.lock')
  writeFileSync(lock, '')
  try {
    await assert.rejects(integrate(project, input), (error) => error instanceof RatchetError && error.code.startsWith('E_GIT'))
  } finally {
    rmSync(lock, { force: true })
  }
  assert.equal(tipOf(project), project.head)
  assert.equal(loadState(ctx).integrating, null)
  assert.equal(integrationInFlight(ctx, { taskId: 'feat', attempt: 1 }), false, 'the attempt may be closed as infra (git)')
})

test('7.3 / 7.5: a replayed improve candidate whose metric run is attributed to it (not-improved) is an integration conflict, not infra', async () => {
  // The metric prints 1, except on a tree with both the candidate's change and the other accepted work,
  // where it crashes; the base runs give a value, so the undetermined run is the candidate's.
  const metric = 'if [ -f src/feat/out.txt ] && [ -f src/other.txt ]; then echo crashed >&2; exit 2; fi\necho 1\n'
  const project = await makeProject({ files: { ...FILES, 'test/metric.sh': metric } })
  const { ctx } = project
  const input = await gatedCandidate(project, {
    id: 'feat',
    task: { kind: 'improve', metric: { cmd: 'sh test/metric.sh', direction: 'max', minPairs: 1, maxPairs: 1, alpha: 0.5, timeoutSec: 30, files: ['test/metric.sh'] } },
  })
  const { commit: X } = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/other.txt': 'other\n' }, message: 'other accepted work' })
  assert.equal((await ctx.git.updateRef(integrationRef(ctx.config), X, project.head)).ok, true)
  changeState(ctx, null, (state) => { state.integration = X })
  const result = await integrate(project, input)
  assert.equal(result.metric.outcome, 'not-improved')
  assert.deepEqual([result.result, result.reason], ['integration-conflict', 'metric'])
  assert.equal(tipOf(project), X)
})

test('a crash before the ref update: the record is cleared and nothing is accepted', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  changeState(ctx, null, (state) => {
    state.integrating = { taskId: 'feat', attempt: 1, from: project.head, to: input.candidate, receipt: input.receipt }
  })
  const repaired = await reconcileIntegration(ctx)
  assert.deepEqual(repaired, { action: 'cleared', taskId: 'feat', attempt: 1 })
  assert.equal(loadState(ctx).integrating, null)
  assert.equal(loadTask(ctx, 'feat').status, 'running', 'recovered like any crashed attempt, by the caller')
  assert.equal(tipOf(project), project.head)
  assert.deepEqual(events(project, 'integrate.result'), [])
})

test('an interrupted advance that left the ref at neither value is an integrity violation', async () => {
  const project = await makeProject()
  const { ctx } = project
  const input = await gatedCandidate(project, { id: 'feat' })
  const elsewhere = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'x.txt': 'x\n' }, message: 'elsewhere' })
  changeState(ctx, null, (state) => {
    state.integrating = { taskId: 'feat', attempt: 1, from: project.head, to: input.candidate, receipt: input.receipt }
  })
  project.git('update-ref', 'refs/heads/ratchet/integration', elsewhere.commit)
  await assert.rejects(reconcileIntegration(ctx), violation)
  assert.equal(loadTask(ctx, 'feat').status, 'running')
})

test('fault injection is for tests only', async () => {
  assert.deepEqual(FAULT_POINTS, ['after-lease', 'after-gate', 'before-integrate', 'after-ref-update', 'before-close'])
  assert.doesNotThrow(() => faultPoint({ env: { RATCHET_FAULT: 'before-integrate:throw' } }, 'before-integrate'), 'ignored without RATCHET_TEST=1')
  assert.doesNotThrow(() => faultPoint({ env: { RATCHET_TEST: '1', RATCHET_FAULT: 'after-gate:throw' } }, 'before-integrate'), 'another point')
  assert.throws(() => faultPoint({ env: { RATCHET_TEST: '1', RATCHET_FAULT: 'before-integrate:throw' } }, 'before-integrate'), /fault injected at before-integrate/)

  const project = await makeProject({ env: { RATCHET_TEST: '1', RATCHET_FAULT: 'before-integrate:throw' } })
  const input = await gatedCandidate(project, { id: 'feat' })
  await assert.rejects(integrate(project, input), /fault injected at before-integrate/)
  assert.equal(tipOf(project), project.head)
  assert.equal(loadState(project.ctx).integrating, null, 'nothing was started')
})

test('under the supervisor lock the gate and integration work; once the lock is lost nothing is written', async () => {
  const held = await makeProject()
  assert.equal((await acquireLock(held.ctx)).acquired, true)
  const input = await gatedCandidate(held, { id: 'feat' })
  assert.deepEqual(held.ctx.lock.children(), [], 'every command the gate ran was recorded in the lock and removed again')
  assert.equal((await integrate(held, input)).result, 'accepted')
  held.ctx.lock.release()

  const lost = await makeProject()
  assert.equal((await acquireLock(lost.ctx)).acquired, true)
  const candidate = await gatedCandidate(lost, { id: 'feat' })
  rmSync(lost.ctx.paths.lock())
  await assert.rejects(integrate(lost, candidate), (error) => error.code === 'E_LOCK_LOST' && exitCodeFor(error) === 1)
  assert.equal(tipOf(lost), lost.head, 'the branch did not move')
  assert.equal(lost.readState('state.json').integrating, null, 'not even the durable record was written')
  assert.equal(lost.readState('tasks', 'feat.json').status, 'running')
})

// ---------------------------------------------------------------------------------------------
// The invariant
// ---------------------------------------------------------------------------------------------

test('the invariant: every accepted commit is an ancestor of the tip and its receipt passed for exactly its tree', async () => {
  const project = await makeProject()
  const { ctx } = project
  await integrate(project, await gatedCandidate(project, { id: 'one' }))
  const second = await integrate(project, await gatedCandidate(project, { id: 'two' }))
  transitionTask(ctx, 'one', 'merged', { reason: 'review-ack' })
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
  const problems = async () => (await checkInvariant(ctx)).violations.map((v) => `${v.taskId}: ${v.problem}`)

  // A receipt that no longer says pass, or says it for another tree, or is gone.
  const receiptFile = join(ctx.stateDir, 'evidence', 'two', '1', 'gate.json')
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'))
  writeFileSync(receiptFile, JSON.stringify({ ...receipt, result: 'gate-fail' }))
  assert.match((await problems()).join('\n'), /^two: .*not "pass"/)
  writeFileSync(receiptFile, JSON.stringify({ ...receipt, tree: 'a'.repeat(40) }))
  assert.match((await problems()).join('\n'), /^two: .*is for tree a{40}/)
  writeFileSync(receiptFile, '{ torn')
  assert.match((await problems()).join('\n'), /^two: .*missing or unreadable/)
  writeFileSync(receiptFile, JSON.stringify(receipt))
  assert.deepEqual(await problems(), [])

  // The integration tip no longer contains an accepted commit.
  const first = loadTask(ctx, 'one').accepted.commit
  project.git('update-ref', 'refs/heads/ratchet/integration', first)
  assert.deepEqual(await problems(), [`two: the accepted commit ${second.to} is not an ancestor of the integration tip ${first}`])
  project.git('update-ref', 'refs/heads/ratchet/integration', second.to)

  // A task that says accepted without an accepted record, and one whose commit does not exist.
  updateTask(ctx, 'two', (task) => {
    task.accepted = null
  })
  assert.deepEqual(await problems(), ['two: status accepted without an accepted record'])
  updateTask(ctx, 'two', (task) => {
    task.accepted = { commit: 'b'.repeat(40), tree: 'c'.repeat(40), base: first, at: ctx.clock.iso(), receipt: 'evidence/two/1/gate.json' }
  })
  assert.match((await problems()).join('\n'), /^two: the accepted commit b{40} does not exist/)
})

// ---------------------------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------------------------

const SUITE = { ...FILES, 'suite.sh': 'grep -q "suite ok" suite.txt\n', 'suite.txt': 'suite ok\n' }
const SUITE_CONFIG = { project: { protected: ['test/**', 'suite.sh'], regression: { cmd: 'sh suite.sh', format: 'exit' } } }

test('sync: new commits on main are merged into integration without a checkout when setup and regression pass', async () => {
  const project = await makeProject({ files: SUITE, config: SUITE_CONFIG })
  const { ctx } = project
  const accepted = await integrate(project, await gatedCandidate(project, { id: 'feat' }))
  project.write('test/extra.sh', '# added by the human\n')
  project.write('docs/notes.md', 'human work\n')
  const human = project.commit('human work on main')

  const result = await syncMain(ctx)
  assert.deepEqual([result.result, result.from, result.main, result.fastForward], ['advanced', accepted.to, human, false])
  const tip = tipOf(project)
  assert.equal(result.to, tip)
  assert.deepEqual(project.git('rev-list', '--parents', '-n', '1', tip).split(' '), [tip, accepted.to, human], 'a merge of integration and main')
  assert.equal(project.show(tip, 'docs/notes.md'), 'human work\n')
  assert.equal(project.show(tip, 'test/extra.sh'), '# added by the human\n')
  assert.equal(project.show(tip, 'src/feat/out.txt'), 'made by feat\n')
  const state = loadState(ctx)
  assert.deepEqual([state.integration, state.integrating], [tip, null])
  assert.equal(state.baselines[tip].state, 'pass', 'the gate on the merge is the baseline of the new tip')
  assert.deepEqual(events(project, 'sync.result').map((e) => [e.result, e.from, e.to, e.main]), [['advanced', accepted.to, tip, human]])

  // Without a checkout: main and the working tree are as the human left them.
  assert.equal(project.rev('main'), human)
  assert.equal(project.git('symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.equal(project.git('status', '--porcelain', '--untracked-files=no'), '')
  assert.equal(project.show('main', 'src/feat/out.txt'), null)
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
  assert.deepEqual(await checkRefs(ctx), { ok: true, violations: [] })

  assert.equal((await syncMain(ctx)).result, 'up-to-date', 'nothing new on main')
  assert.equal(tipOf(project), tip)
})

test('sync: when integration has nothing of its own it simply moves to the tip of main', async () => {
  const project = await makeProject()
  project.write('docs/notes.md', 'human work\n')
  const human = project.commit('human work on main')
  const result = await syncMain(project.ctx)
  assert.deepEqual([result.result, result.to, result.fastForward], ['advanced', human, true])
  assert.equal(tipOf(project), human)
  assert.equal(loadState(project.ctx).integration, human)
})

test('sync: a failing regression on the merge leaves integration unchanged and reports what failed', async () => {
  const project = await makeProject({ files: SUITE, config: SUITE_CONFIG })
  const { ctx } = project
  const accepted = await integrate(project, await gatedCandidate(project, { id: 'feat' }))
  project.write('suite.txt', 'broken by the human\n')
  project.write('suite.sh', 'echo SUITE-IS-RED; grep -q "suite ok" suite.txt\n')
  const human = project.commit('human commit that breaks the suite')

  const result = await syncMain(ctx)
  assert.deepEqual([result.result, result.step, result.state], ['failed', 'regression', 'fail'])
  assert.match(result.tail, /SUITE-IS-RED/)
  assert.equal(tipOf(project), accepted.to)
  assert.deepEqual([loadState(ctx).integration, loadState(ctx).integrating], [accepted.to, null])
  assert.equal(project.rev('main'), human)
  assert.deepEqual(events(project, 'sync.result').map((e) => e.result), ['failed'])
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
})

test('sync: setup that does not pass on the merge leaves integration unchanged, with or without a regression command', async () => {
  for (const regression of [{ cmd: 'true' }, { cmd: '' }]) {
    const project = await makeProject({ config: { project: { setup: { cmd: 'test ! -e breaks-setup' }, regression } } })
    project.write('breaks-setup', 'x\n')
    project.commit('human commit that breaks setup')
    const result = await syncMain(project.ctx)
    assert.deepEqual([result.result, result.step], ['failed', 'setup'])
    assert.equal(tipOf(project), project.head)
  }
})

test('sync: a merge conflict leaves integration unchanged and names the conflicting paths', async () => {
  const project = await makeProject()
  const { ctx } = project
  const accepted = await integrate(project, await gatedCandidate(project, { id: 'feat', task: { check: { cmd: 'grep -q worker src/value.txt', timeoutSec: 30 } }, edit: (dir) => set(dir, 'src/value.txt', 'changed by the worker\n') }))
  project.write('src/value.txt', 'changed by the human\n')
  const human = project.commit('human edit of the same line')

  const result = await syncMain(ctx)
  assert.deepEqual([result.result, result.paths], ['conflict', ['src/value.txt']])
  assert.equal(tipOf(project), accepted.to)
  assert.equal(loadState(ctx).integration, accepted.to)
  assert.equal(project.show('ratchet/integration', 'src/value.txt'), 'changed by the worker\n')
  assert.equal(project.rev('main'), human)
  assert.equal(readFileSync(join(project.repo, 'src/value.txt'), 'utf8'), 'changed by the human\n')
  assert.equal(project.git('status', '--porcelain', '--untracked-files=no'), '')
})

test('sync: held while integration is checked out; refused when main does not exist; repaired after a crash', async () => {
  const project = await makeProject()
  const { ctx } = project
  project.write('docs/notes.md', 'human work\n')
  const human = project.commit('human work on main')
  const worktree = join(project.root, 'wt')
  project.git('worktree', 'add', '-q', worktree, 'ratchet/integration')
  assert.deepEqual(await syncMain(ctx).then((r) => [r.result, r.hold]), ['held', 'integration-checked-out'])
  assert.equal(tipOf(project), project.head)
  project.git('worktree', 'remove', '--force', worktree)

  // A sync that crashed after the ref update is completed by reconciliation.
  changeState(ctx, null, (state) => {
    state.integrating = { taskId: null, attempt: null, from: project.head, to: human, receipt: null, replayed: false, sync: true, main: human }
  })
  project.git('update-ref', 'refs/heads/ratchet/integration', human)
  assert.equal((await checkRefs(ctx)).ok, true)
  assert.deepEqual(await reconcileIntegration(ctx), { action: 'completed', taskId: null, attempt: null })
  assert.deepEqual([loadState(ctx).integration, loadState(ctx).integrating], [human, null])

  const missing = await makeProject({ config: { mainBranch: 'trunk' } })
  await assert.rejects(syncMain(missing.ctx), (error) => error.code === 'E_PRECONDITION_NO_MAIN' && exitCodeFor(error) === 3)
})

describe('integrate', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
