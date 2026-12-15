/**
 * Review finding integration-recovery-4: a frontier worker run the supervisor did not survive stays
 * charged at `assumeUsdPerCall`.
 *
 * DESIGN.md section 9.5: "Every invocation of a runner with `frontier: true` ... is charged before it
 * starts: one call and `assumeUsdPerCall` dollars. ... A frontier invocation that ends without a readable
 * cost (killed, abnormal, or a stream format with no cost field) is charged the larger of
 * `assumeUsdPerCall` and its run time in minutes multiplied by `assumeUsdPerMinute`. When the day's calls
 * or dollars would exceed a limit the invocation does not start". Section 6.1 step 4 / 9.1: the next tick
 * kills the dead supervisor's recorded children and records the attempt `crashed`.
 *
 * The pre-charge is written to state.json, but the receipt that replaces it by the run-time charge lives
 * only in the dead supervisor's memory (attempt.mjs `finally { settleBudget(...) }`). Recovery
 * (tick.mjs `recover` -> attempt.mjs `recordLostAttempt`) never touches `state.budget`, so a long,
 * killed, unmetered frontier run stays booked at $0.50 and the dollar limit does not stop the next run.
 *
 * Black-box: a `frontier: true` worker in the `dsh-json` format (no cost field) hangs silently on its
 * first attempt; the test SIGKILLs the supervisor a few seconds into the run, then runs one more tick.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { agent, cleanup, initProject, makeRepo, notes, prompts, ratchetAsync, waitFor } from '../helpers/kit.mjs'

const LONG = { timeout: 180_000 }
const supervisors = []
const workers = []

after(() => {
  for (const child of supervisors) child.kill('SIGKILL')
  for (const pid of workers) killQuietly(pid)
  cleanup()
})

/** Attempt 1 records its pid and hangs without output (so only a kill ends it); later attempts fix. */
const HANGS_ON_FIRST_ATTEMPT = `
if (ATTEMPT === 1) {
  note('started', String(process.pid))
  const giveUp = Date.now() + 100000
  while (Date.now() < giveUp) await sleep(100)
}
write('src/' + TASK_ID + '.txt', 'fixed\\n')
`

/** Seconds the worker's first run lasts, at least, before its supervisor is killed. */
const RUN_SECONDS = 4

function killQuietly(pid) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already gone
  }
}

function expectExit(r, code, what) {
  assert.equal(r.code, code, `${what}: expected exit ${code}, got ${r.code} (signal ${r.signal})\nstdout: ${r.stdout}\nstderr: ${r.stderr}`)
}

const journalOf = (repo, type) => repo.journal().filter((e) => e.type === type)
const stateOf = (repo) => repo.readState('state.json')

/** One frontier worker runner `w` (dsh-json: no readable cost) and one ready task `fix`. */
function setup(frontierBudget) {
  const repo = makeRepo({ files: { 'test/keep.txt': 'kept\n', 'src/fix.txt': 'broken\n' } })
  const runner = agent(repo, 'w', HANGS_ON_FIRST_ATTEMPT, { frontier: true })
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'] },
      runners: { w: runner },
      budget: { frontier: frontierBudget },
    },
  })
  const r = repo.run(['task', 'add', '--id', 'fix', '--title', 'fix', '--goal', 'src/fix.txt reads fixed', '--check', 'grep -qx fixed src/fix.txt'])
  expectExit(r, 0, 'task add')
  assert.equal(repo.task('fix').status, 'ready')
  return repo
}

/**
 * Start a tick, wait until the frontier worker has run for RUN_SECONDS, then SIGKILL the supervisor
 * (the worker, in its own process group, keeps running until the next tick kills it).
 * @returns {Promise<{ workerPid: number, ranMs: number }>}
 */
async function killSupervisorMidRun(repo) {
  const tick = ratchetAsync(repo, ['tick'])
  supervisors.push(tick.child)
  let exited = null
  tick.done.then((r) => {
    exited = r
  })
  await waitFor(() => exited !== null || notes(repo, 'w', 'started').length > 0, { timeoutMs: 60_000 })
  if (exited !== null) assert.fail(`the tick exited (${exited.code}) before the worker started\n${exited.stderr}`)
  const workerPid = Number(notes(repo, 'w', 'started').at(-1))
  workers.push(workerPid)
  const startedAt = Date.now()
  // The charge is on disk before the runner starts (section 5.3).
  const charged = stateOf(repo).budget
  assert.equal(charged.frontierCalls, 1, 'the frontier call is pre-charged')
  await new Promise((resolve) => setTimeout(resolve, RUN_SECONDS * 1000))
  assert.equal(exited, null, 'the supervisor is still running the worker')
  tick.child.kill('SIGKILL')
  await tick.done
  const ranMs = Date.now() - startedAt
  const lock = JSON.parse(readFileSync(repo.state('lock'), 'utf8'))
  assert.ok(lock.children.length > 0, 'the dead supervisor left its lock with the worker recorded as a child')
  return { workerPid, ranMs }
}

test('9.5 + 6.1 step 4: a killed frontier run whose supervisor died is charged by run time, not assumeUsdPerCall', LONG, async () => {
  // maxCallsPerDay 1 keeps the recovering tick from starting a second worker, so the day's dollars are
  // exactly what attempt 1 is charged. $1 per minute of run time... scaled to $60/min = $1/s.
  const limits = { maxCallsPerDay: 1, maxUsdPerDay: 1000, assumeUsdPerCall: 0.5, assumeUsdPerMinute: 60 }
  const repo = setup(limits)
  const { workerPid, ranMs } = await killSupervisorMidRun(repo)
  try {
    const r = repo.run(['tick'])
    expectExit(r, 0, 'the recovering tick')
    const recovered = journalOf(repo, 'recover.crash')
    assert.deepEqual(recovered.map((e) => [e.taskId, e.attempt]), [['fix', 1]], 'the attempt of the dead supervisor is recovered')
    assert.deepEqual(repo.task('fix').attempts.map((a) => a.outcome), ['crashed'])
    assert.equal(prompts(repo, 'w').length, 1, 'no second worker run (the call limit is reached)')

    const budget = stateOf(repo).budget
    assert.equal(budget.frontierCalls, 1, 'one frontier call was made')
    // The run lasted at least RUN_SECONDS before its supervisor died (and more until the next tick
    // killed it). Section 9.5: max(assumeUsdPerCall, minutes x assumeUsdPerMinute) >= RUN_SECONDS dollars.
    const atLeast = Math.max(limits.assumeUsdPerCall, ((RUN_SECONDS - 0.5) / 60) * limits.assumeUsdPerMinute)
    assert.ok(
      budget.frontierUsd >= atLeast,
      `a frontier run of ${(ranMs / 1000).toFixed(1)} s with no readable cost must be charged at least $${atLeast} `
        + `(run time x assumeUsdPerMinute), but the day's dollars are $${budget.frontierUsd} `
        + `(the $${limits.assumeUsdPerCall} pre-charge was never replaced)`,
    )
  } finally {
    killQuietly(workerPid)
  }
})

test('9.5: after a long killed frontier run of a dead supervisor, the dollar limit stops the next frontier call', LONG, async () => {
  // $10 per second of run time: a run of RUN_SECONDS (>= 4 s) is charged >= $40, above maxUsdPerDay 20.
  const limits = { maxCallsPerDay: 40, maxUsdPerDay: 20, assumeUsdPerCall: 0.5, assumeUsdPerMinute: 600 }
  const repo = setup(limits)
  const { workerPid, ranMs } = await killSupervisorMidRun(repo)
  try {
    const r = repo.run(['tick'])
    expectExit(r, 0, 'the recovering tick')
    assert.deepEqual(journalOf(repo, 'recover.crash').map((e) => [e.taskId, e.attempt]), [['fix', 1]])
    const budget = stateOf(repo).budget
    const why = `first run lasted ${(ranMs / 1000).toFixed(1)} s (>= $${((RUN_SECONDS / 60) * limits.assumeUsdPerMinute).toFixed(2)} by section 9.5); `
      + `budget after recovery: ${JSON.stringify(budget)}; attempts: ${JSON.stringify(repo.task('fix').attempts.map((a) => a.outcome))}`
    assert.equal(prompts(repo, 'w').length, 1, `no second frontier worker run may start once the day's dollars exceed maxUsdPerDay\n${why}`)
    assert.ok(journalOf(repo, 'budget.block').length >= 1, `budget.block is journaled\n${why}`)
  } finally {
    killQuietly(workerPid)
  }
})
