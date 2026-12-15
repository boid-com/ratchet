/**
 * Review finding orchestration-1: an error after the integration ref has moved closes the attempt as an
 * ordinary failure (`crashed` or `infra`/git), returns the task to `ready` (or `blocked`), and leaves
 * `state.integrating` set with the integration branch already at the candidate. The next tick's
 * reconciliation (tick step 4) then calls `transitionTask(<ready|blocked|accepted> -> accepted)`, which
 * section 5.2 forbids, so every later tick fails at step `recover` until the crash-loop HALT, and
 * `unhalt` does not help.
 *
 * DESIGN.md:
 * - 6.1 Fault injection: `RATCHET_FAULT=<point>:throw` throws an internal error at the point;
 *   `after-ref-update` is one of the points.
 * - 7.5: "Before any ref update the supervisor durably writes `state.integrating` ...; it clears the
 *   field after the task record, the task ref and `state.integration` are written."
 * - 7.5 Reconciliation (tick step 4): "If `state.integrating` is set and the integration ref equals
 *   `to`: complete the acceptance (task ref, status `accepted`, `state.integration`, `lastAcceptTick`,
 *   journal `integrate.result`) and record the attempt as `accepted`, not `crashed`."
 *
 * Black-box: everything goes through the CLI and the files under .ratchet/.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup, initProject, makeRepo, prompts } from '../helpers/kit.mjs'

after(() => cleanup())

const FIX = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"

/** One worker runner `w`, one ready task `fix` whose check passes once src/fix.txt reads `fixed`. */
function setup(body = FIX, runnerOptions = {}) {
  const repo = makeRepo({ files: { 'test/keep.txt': 'kept\n', 'src/fix.txt': 'broken\n' } })
  const lockFile = join(repo.dir, '.git', 'refs', 'heads', 'ratchet', 'task', 'fix.lock')
  const runner = agent(repo, 'w', body, { ...runnerOptions, env: { STALE_LOCK: lockFile } })
  initProject(repo, { config: { project: { protected: ['test/**'] }, roles: { worker: ['w'] }, runners: { w: runner } } })
  const r = repo.run(['task', 'add', '--id', 'fix', '--title', 'fix', '--goal', 'src/fix.txt reads fixed', '--check', 'grep -qx fixed src/fix.txt'])
  assert.equal(r.code, 0, `task add: ${r.stderr}`)
  assert.equal(repo.task('fix').status, 'ready')
  return { repo, lockFile }
}

/** A stale lock on the task ref, as a killed `git update-ref` leaves it: that one ref cannot be written. */
function plantTaskRefLock(lockFile) {
  mkdirSync(join(lockFile, '..'), { recursive: true })
  writeFileSync(lockFile, '')
}

/** What the ledger, state, refs and journal say, for assertion messages. */
function snapshot(repo, codes = []) {
  const task = repo.task('fix')
  const state = repo.readState('state.json')
  return JSON.stringify({
    tickExitCodes: codes,
    status: task.status,
    statusReason: task.statusReason,
    attempts: task.attempts.map((a) => ({ n: a.n, outcome: a.outcome, cause: a.cause })),
    acceptedCommit: task.accepted?.commit ?? null,
    stateIntegration: state.integration,
    stateIntegrating: state.integrating === null ? null : { attempt: state.integrating.attempt, from: state.integrating.from, to: state.integrating.to },
    integrationRef: repo.rev('ratchet/integration'),
    taskRef: repo.rev('ratchet/task/fix'),
    consecutiveCrashes: state.consecutiveCrashes,
    halted: existsSync(repo.state('HALT')),
    workerRuns: prompts(repo, 'w').length,
    tickErrors: repo.journal().filter((e) => e.type === 'tick.error').map((e) => `${e.step}: ${e.message}`),
  }, null, 1)
}

/** The acceptance of `fix` at integration tip `tip` (built on `base`) is complete and the loop is alive. */
function assertCompleted(repo, { tip, base, codes }) {
  const why = snapshot(repo, codes)
  assert.ok(codes.every((code) => code === 0), `every tick after the failure exits 0 (no wedge at step recover)\n${why}`)
  assert.ok(!existsSync(repo.state('HALT')), `the supervisor did not halt itself in a crash loop\n${why}`)
  const task = repo.task('fix')
  assert.equal(task.status, 'accepted', `the acceptance whose ref update already happened is completed\n${why}`)
  assert.equal(task.accepted?.commit, tip, why)
  assert.equal(task.accepted?.base, base, why)
  const first = task.attempts.find((a) => a.n === 1)
  assert.equal(first?.outcome, 'accepted', `attempt 1 is recorded as accepted, not crashed or infra (section 7.5)\n${why}`)
  const state = repo.readState('state.json')
  assert.equal(state.integrating, null, why)
  assert.equal(state.integration, tip, why)
  assert.equal(repo.rev('ratchet/integration'), tip, why)
  assert.equal(repo.rev('ratchet/task/fix'), tip, why)
}

test('orchestration-1 (1): after-ref-update:throw is reconciled on the next tick; the loop does not wedge, even after unhalt', () => {
  const { repo } = setup()
  const base = repo.rev('ratchet/integration')

  const faulted = repo.run(['tick'], { env: { RATCHET_TEST: '1', RATCHET_FAULT: 'after-ref-update:throw' } })
  assert.equal(faulted.code, 1, `the injected fault is an internal error\n${faulted.stderr}`)
  const tip = repo.rev('ratchet/integration')
  assert.notEqual(tip, base, 'the integration ref was swapped before the fault')
  const afterFault = snapshot(repo)

  // Three ordinary ticks, then the human's `unhalt` and one more tick.
  const codes = []
  for (let i = 0; i < 3; i += 1) codes.push(repo.run(['tick']).code)
  repo.run(['unhalt'])
  codes.push(repo.run(['tick']).code)

  assertCompleted(repo, { tip, base, codes })
  assert.equal(prompts(repo, 'w').length, 1, `the work already on the integration branch is not paid for twice\nafter the fault: ${afterFault}`)
})

test('orchestration-1 (2): a git failure after the swap (task ref cannot be written) is completed once git works, without a second worker run', () => {
  const { repo, lockFile } = setup()
  const base = repo.rev('ratchet/integration')
  plantTaskRefLock(lockFile)

  const first = repo.run(['tick'])
  const tip = repo.rev('ratchet/integration')
  assert.notEqual(tip, base, `the integration ref was swapped before the git failure\n${first.stderr}`)
  const afterFailure = snapshot(repo, [first.code])

  // Git works again (the stale lock is gone); the next ticks must finish the acceptance.
  rmSync(lockFile, { force: true })
  const codes = []
  for (let i = 0; i < 3; i += 1) codes.push(repo.run(['tick']).code)

  assertCompleted(repo, { tip, base, codes })
  assert.equal(prompts(repo, 'w').length, 1, `no second worker is run for a task whose change is already on the integration branch\nafter the failing tick: ${afterFailure}`)
})

test('orchestration-1 (3): a transient git failure after the swap does not lead to a re-dispatch that integrates the change a second time', () => {
  // The worker of a second attempt clears the stale lock, i.e. git recovers while that attempt runs.
  const body = `if (ATTEMPT >= 2) { try { fs.rmSync(process.env.STALE_LOCK) } catch {} }\n${FIX}`
  const { repo, lockFile } = setup(body)
  const base = repo.rev('ratchet/integration')
  plantTaskRefLock(lockFile)

  const first = repo.run(['tick'])
  const afterFirst = snapshot(repo, [first.code])
  // The tip as the first acceptance left it: the single commit on top of `base` that carries the fix.
  const commits = repo.git('rev-list', '--reverse', `${base}..ratchet/integration`).split('\n').filter(Boolean)
  rmSync(lockFile, { force: true })
  const codes = []
  for (let i = 0; i < 3; i += 1) codes.push(repo.run(['tick']).code)

  assert.equal(commits.length, 1, `exactly one commit was advanced onto the integration branch for one task (got ${commits.length})\nafter the first tick: ${afterFirst}`)
  assertCompleted(repo, { tip: commits[0], base, codes })
  assert.equal(prompts(repo, 'w').length, 1, `one worker run\nafter the first tick: ${afterFirst}`)
})
