/**
 * Review finding integration-recovery-1: a failure after the integration compare-and-swap.
 *
 * DESIGN.md section 7.5 (Reconciliation): "If `state.integrating` is set and the integration ref equals
 * `to`: complete the acceptance (task ref, status `accepted`, `state.integration`, `lastAcceptTick`,
 * journal `integrate.result`) and record the attempt as `accepted`, not `crashed`."
 * Section 6.1 names `after-ref-update:throw` as a fault point that throws an internal error there.
 *
 * Only a SIGKILL after the ref update is recovered today. When the supervisor survives the failure
 * (a thrown error, a git failure), the tick closes the attempt and the task leaves `running`
 * (`ready` or `blocked`), while the integration branch already points at the candidate and
 * `state.integrating` is still set. Reconciliation then tries `ready|blocked -> accepted`, which the
 * status table forbids, and every later tick fails at step `recover`.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup as cleanupKit, initProject, makeRepo, prompts } from '../helpers/kit.mjs'
import { runDoneGate } from '../../src/gate.mjs'
import { checkInvariant, integrateCandidate, reconcileIntegration } from '../../src/integrate.mjs'
import { integrationRef, loadTask, newAttemptRecord, taskRef, transitionTask } from '../../src/ledger.mjs'
import { changeState } from '../../src/regression.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup as cleanupUnit, makeProject } from '../helpers/unit-project.mjs'

after(() => {
  cleanupKit()
  cleanupUnit()
})

const FIX = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"

function expectExit(r, code, what) {
  assert.equal(r.code, code, `${what}: expected exit ${code}, got ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`)
}

/** One worker runner `w` that fixes the task, one ready task `fix` (check: src/fix.txt reads fixed). */
function setup() {
  const repo = makeRepo({ files: { 'test/keep.txt': 'kept\n', 'src/fix.txt': 'broken\n' } })
  const runner = agent(repo, 'w', FIX)
  initProject(repo, { config: { project: { protected: ['test/**'] }, roles: { worker: ['w'] }, runners: { w: runner } } })
  const r = repo.run(['task', 'add', '--id', 'fix', '--title', 'fix', '--goal', 'src/fix.txt reads fixed', '--check', 'grep -qx fixed src/fix.txt'])
  expectExit(r, 0, 'task add')
  assert.equal(repo.task('fix').status, 'ready')
  return repo
}

const journalOf = (repo, type) => repo.journal().filter((e) => e.type === type)
const stateOf = (repo) => repo.readState('state.json')

/** What the ledger, the state and the refs say, for failure messages. */
function snapshot(repo) {
  const task = repo.task('fix')
  const state = stateOf(repo)
  return JSON.stringify({
    status: task.status,
    statusReason: task.statusReason,
    attempts: task.attempts.map((a) => [a.n, a.outcome, a.cause]),
    accepted: task.accepted?.commit ?? null,
    integration: state.integration,
    integrating: state.integrating === null ? null : { taskId: state.integrating.taskId, attempt: state.integrating.attempt, to: state.integrating.to },
    ref: repo.rev('ratchet/integration'),
    taskRef: repo.rev('ratchet/task/fix'),
    halted: existsSync(repo.state('HALT')),
    tickErrors: journalOf(repo, 'tick.error').map((e) => `${e.step}: ${e.message}`),
  }, null, 1)
}

/** The acceptance of `fix` is complete and consistent with the integration branch at `tip`. */
function assertAcceptedAt(repo, tip, base) {
  const why = snapshot(repo)
  const task = repo.task('fix')
  assert.equal(task.status, 'accepted', `the acceptance whose ref update already happened is completed\n${why}`)
  assert.equal(task.accepted?.commit, tip, why)
  assert.equal(task.accepted?.base, base, why)
  assert.ok(task.attempts.some((a) => a.n === 1 && a.outcome === 'accepted' && a.commit === tip), `attempt 1 is recorded as accepted, not crashed or infra\n${why}`)
  const state = stateOf(repo)
  assert.equal(state.integrating, null, `state.integrating is cleared\n${why}`)
  assert.equal(state.integration, tip, why)
  assert.equal(repo.rev('ratchet/integration'), tip, why)
  assert.equal(repo.rev('ratchet/task/fix'), tip, why)
  assert.ok(!existsSync(repo.state('HALT')), `the supervisor is not halted\n${why}`)
}

test('section 7.5 / 6.1: after RATCHET_FAULT=after-ref-update:throw the next tick completes the acceptance instead of failing forever', () => {
  const repo = setup()
  const base = repo.rev('ratchet/integration')

  // The faulted tick: the swap happens, then the injected internal error.
  repo.run(['tick'], { env: { RATCHET_TEST: '1', RATCHET_FAULT: 'after-ref-update:throw' } })
  const tip = repo.rev('ratchet/integration')
  assert.notEqual(tip, base, 'the integration ref was advanced before the fault')

  // Section 7.5 Reconciliation, at tick step 4 of the next tick.
  const next = repo.run(['tick'])
  expectExit(next, 0, `the tick after the fault\n${snapshot(repo)}`)
  assertAcceptedAt(repo, tip, base)
  assert.deepEqual(journalOf(repo, 'tick.error').filter((e) => e.step === 'recover'), [], 'reconciliation does not fail')
  assert.equal(prompts(repo, 'w').length, 1, 'the work already on the integration branch is not done again')

  // And the loop is alive afterwards.
  expectExit(repo.run(['tick']), 0, `a later tick\n${snapshot(repo)}`)
  assert.ok(!existsSync(repo.state('HALT')))
})

test('section 7.5 / 2: a git failure after the swap (stale task-ref lock) does not wedge reconciliation once git works again', () => {
  const repo = setup()
  const base = repo.rev('ratchet/integration')

  // A stale lock on the task ref, as a killed `git update-ref` leaves behind: the integration ref can
  // still be swapped, but the task ref cannot be written afterwards.
  const lockDir = join(repo.dir, '.git', 'refs', 'heads', 'ratchet', 'task')
  mkdirSync(lockDir, { recursive: true })
  const lockFile = join(lockDir, 'fix.lock')
  writeFileSync(lockFile, '')
  repo.run(['tick'])
  const tip = repo.rev('ratchet/integration')
  assert.notEqual(tip, base, 'the integration ref was advanced before the git failure')
  const workerRuns = prompts(repo, 'w').length

  // The human (or git) clears the stale lock; the next tick must be able to finish the acceptance.
  rmSync(lockFile)
  const next = repo.run(['tick'])
  expectExit(next, 0, `the tick after the lock was removed\n${snapshot(repo)}`)
  assertAcceptedAt(repo, tip, base)
  assert.equal(workerRuns, 1, `no second worker run is paid for a task whose candidate is already on the integration branch\n${snapshot(repo)}`)
})

test('section 7.5: reconciliation of an acceptance the human already acknowledged (merged) does not throw E_TRANSITION', async () => {
  // A crash between the task write and the state write of completeAcceptance leaves the task `accepted`
  // with `state.integrating` still set. `ratchet review ack` does not reconcile, so the human can move
  // the task to `merged` before the next tick reconciles.
  const project = await makeProject()
  const { ctx } = project
  const record = project.task({ id: 'feat', check: { cmd: 'test -f src/feat/out.txt', timeoutSec: 30 } }, { status: 'running' })
  const dir = await project.workdir(project.head, (work) => {
    mkdirSync(join(work, 'src', 'feat'), { recursive: true })
    writeFileSync(join(work, 'src', 'feat', 'out.txt'), 'made by feat\n')
  }, { taskId: 'feat' })
  const gate = await runDoneGate(ctx, { task: record, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'pass', gate.feedback ?? '')
  const attempt = newAttemptRecord({ n: 1, tier: 0, runner: 'local', base: project.head, contractBase: project.head, startedAt: record.lease.startedAt, ended: 'normal', claimedDone: true })
  const done = await integrateCandidate(ctx, { taskId: 'feat', attempt: 1, candidate: gate.candidate, base: project.head, receipt: gate.receiptRel, record: attempt })
  assert.equal(done.result, 'accepted')

  // The state as a crash right before completeAcceptance's state write leaves it.
  changeState(ctx, null, (state) => {
    state.integration = project.head
    state.integrating = { taskId: 'feat', attempt: 1, from: project.head, to: gate.candidate, receipt: gate.receiptRel, replayed: false, record: attempt }
  })
  // `ratchet review ack feat` before the next tick.
  transitionTask(ctx, 'feat', 'merged', { reason: 'human-ack', by: 'human' })

  const repaired = await reconcileIntegration(ctx)
  assert.equal(repaired.action, 'completed')
  assert.equal(loadTask(ctx, 'feat').status, 'merged', 'the human acknowledgement stands')
  assert.deepEqual([loadState(ctx).integration, loadState(ctx).integrating], [gate.candidate, null])
  assert.equal(project.rev(taskRef('feat')), gate.candidate)
  assert.equal(project.rev(integrationRef(ctx.config)), gate.candidate)
  assert.deepEqual(await checkInvariant(ctx), { ok: true, violations: [] })
})
