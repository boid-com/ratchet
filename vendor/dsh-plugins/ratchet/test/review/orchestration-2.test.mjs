/**
 * Review finding orchestration-2: late verification never counts or escalates an `infra` integration
 * result, so a gated task is replayed and re-gated on every tick, without end and without an escalation.
 *
 * DESIGN.md section 6.3 (Infra): "`infra` with cause `gate` or `git` twice in a row on the same task sets
 * it `blocked` with an `infra` escalation."
 * Section 7.5: a replayed candidate is re-gated (steps 4 to 9 of the done gate); section 7.2 step 7: a
 * regression suite that fails once and passes when re-run is `infra` (cause `gate`) with flag `flaky`.
 * Section 9.3 (Role retry cap): an undetermined verification of the same candidate is retried at most
 * `limits.roleRetries` times in a row, then the gated task becomes `blocked` with one escalation.
 * Principle 8: "Stop rules are code."
 *
 * The scenario: two tasks, `a` and `b`. In tick 1 the verifier gives no verdict for `a` (verify-held, so
 * `a` is `gated`, built on tip B), and `b` is accepted, which moves the tip to X. From tick 2 on, late
 * verification of `a` passes, the change is replayed onto X and re-gated; the regression suite on the
 * replayed candidate fails once and passes on the re-run (flaky), so the re-gate is `infra` / `gate` every
 * time. `verifier.verifyGated` (src/verifier.mjs, the `held`/`infra`/`aborted` branch at the end) returns
 * `held` without recording anything, so the task stays `gated` and the same work runs again next tick.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup, initProject, makeRepo } from '../helpers/kit.mjs'

after(() => cleanup())

const FIX = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const PASS = JSON.stringify({ verdict: 'pass', counterexamples: [], ambiguities: [] })
// Task a's first verification gives no verdict (undetermined: verify-held); every later one passes.
const VERIFIER = `const n = bump('verify-' + TASK_ID)
if (!(TASK_ID === 'a' && n === 1)) out('verdict', ${PASS})`

function expectExit(r, code, what) {
  assert.equal(r.code, code, `${what}: expected exit ${code}, got ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`)
}

function project() {
  const repo = makeRepo({ files: { 'test/keep.txt': 'kept\n', 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n' } })
  const runs = join(repo.aux, 'flaky-regression.count')
  // Passes everywhere except on a tree holding both fixes (the replayed candidate of a): there it fails
  // on odd-numbered runs and passes on even-numbered ones, so every re-gate sees fail, then pass (flaky).
  const regression = `if grep -qx fixed src/a.txt && grep -qx fixed src/b.txt; then n=$(cat "${runs}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${runs}"; test $((n % 2)) -eq 0; fi`
  initProject(repo, {
    config: {
      project: { protected: ['test/**'], regression: { cmd: regression } },
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: agent(repo, 'w', FIX), v: agent(repo, 'v', VERIFIER) },
      verification: { mode: 'required' },
    },
  })
  for (const id of ['a', 'b']) {
    expectExit(repo.run(['task', 'add', '--id', id, '--title', id, '--goal', `src/${id}.txt reads fixed`, '--check', `grep -qx fixed src/${id}.txt`]), 0, `task add ${id}`)
  }
  const regressionRuns = () => (existsSync(runs) ? Number(readFileSync(runs, 'utf8')) : 0)
  return { repo, regressionRuns }
}

const replayGates = (repo) => repo.journal().filter((e) => e.type === 'gate.result' && e.taskId === 'a' && e.replay === true)

test('6.3 / 9.3: a gated task whose replayed re-gate is infra every time is not re-gated on every tick forever', async () => {
  const { repo, regressionRuns } = project()

  // Tick 1: a is gated (no verdict), b is accepted and moves the integration tip.
  expectExit(repo.run(['tick']), 0, 'tick 1')
  assert.equal(repo.task('a').status, 'gated', 'a waits for verification')
  assert.equal(repo.task('a').attempts.at(-1).outcome, 'verify-held')
  assert.equal(repo.task('b').status, 'accepted', 'b is accepted, so a must be replayed onto the new tip')
  assert.notEqual(repo.rev('ratchet/integration'), repo.task('a').attempts.at(-1).base, 'the tip moved away from the base of a')

  const TICKS = 5
  const seen = []
  for (let i = 0; i < TICKS; i++) {
    expectExit(repo.run(['tick']), 0, `tick ${i + 2}`)
    const a = repo.task('a')
    seen.push({
      tick: i + 2,
      status: a.status,
      outcome: a.attempts.at(-1).outcome,
      replayGates: replayGates(repo).map((e) => `${e.result}/${e.cause ?? '-'}`).length,
      regressionRuns: regressionRuns(),
      openEscalations: repo.escalations().filter((e) => e.status === 'open').map((e) => `${e.kind}:${e.taskId}`),
    })
    if (a.status !== 'gated') break
  }
  const why = JSON.stringify({
    perTick: seen,
    replayGates: replayGates(repo).map((e) => ({ result: e.result, cause: e.cause ?? null })),
    flaky: repo.journal().filter((e) => e.type === 'gate.flaky').length,
    idleTicks: repo.journal().filter((e) => e.type === 'tick.idle').length,
    verifierCalls: repo.journal().filter((e) => e.type === 'verify.result' && e.taskId === 'a').length,
    activeTicksSinceAudit: repo.readState('state.json').activeTicksSinceAudit,
  }, null, 1)

  // Every re-gate was infra with cause gate (flaky regression), never the candidate's fault.
  assert.ok(replayGates(repo).length >= 1, `late verification passed and the candidate was replayed and re-gated\n${why}`)
  for (const e of replayGates(repo)) assert.deepEqual([e.result, e.cause], ['infra', 'gate'], `each re-gate is infra/gate\n${why}`)

  // Section 6.3: the second infra/gate in a row on the same task blocks it with an escalation (section
  // 9.3's role retry cap would equally end it at limits.roleRetries = 2). Either way it is bounded and the
  // human is told; a fix may also send the task back to ready first, whose next attempt is infra/gate too.
  const a = repo.task('a')
  assert.notEqual(a.status, 'gated', `a must not stay gated while every re-gate is infra; it was re-gated ${replayGates(repo).length} times in ${seen.length} ticks\n${why}`)
  assert.equal(a.status, 'blocked', `a is blocked after repeated infra re-gates\n${why}`)
  const open = repo.escalations().filter((e) => e.status === 'open' && e.taskId === 'a')
  assert.equal(open.length, 1, `one escalation is open for a, so the human is told\n${why}`)
  assert.ok(replayGates(repo).length <= 2, `no more than two infra re-gates in a row\n${why}`)
})
