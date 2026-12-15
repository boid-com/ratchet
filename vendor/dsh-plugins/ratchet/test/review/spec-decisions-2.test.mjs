/**
 * Review finding spec-decisions-2: late verification treats an `infra` result from integration as
 * `held`, so a gated task whose replay is `infra` every time is re-integrated on every tick, without a
 * counter, a block or an escalation.
 *
 * DESIGN.md section 6.3 (Infra): "`infra` with cause `gate` or `git` twice in a row on the same task sets
 * it `blocked` with an `infra` escalation." Section 7.5: the replayed candidate `C''` is re-gated and,
 * for `kind: "improve"`, the metric is re-run ("`not-improved` gives `integration-conflict`,
 * `undetermined` gives `infra`"). Section 7.3: an undetermined metric is "attributed per section 7.2
 * step 8 (`not-improved` when the base runs were determinate)". Principle 8: stop rules are code.
 *
 * The code path: `verifier.verifyGated` reuses the stored `verified` (`settledVerification`), calls
 * `integrate.integrateCandidate`, and for `integration.result === 'infra'` falls through to the last
 * line, `done('held', ...)`: no `decideOutcome`, no count, no escalation. The first-verification path
 * (`attempt.conclude`) sends the same `infra` through `ledger.decideOutcome`, which blocks on the
 * second gate/git infra in a row.
 *
 * Test 1: a replay whose regression suite is flaky the same way every time (infra / gate).
 * Test 2: the reviewer's macOS trigger, a replay whose tree cannot be materialized on a case-insensitive
 *   filesystem (E_GIT_MATERIALIZE -> infra / git). Skipped where the filesystem is case-sensitive.
 * Test 3: an `improve` task whose metric crashes on `C''` while the base gives a value: attributed to the
 *   candidate (`metric.outcome` is `not-improved`), so section 7.5 makes it `integration-conflict`;
 *   `integrateCandidate` tests only `metric.result === 'undetermined'` and returns `infra` instead.
 *
 * Each test fails against the current code because of the defect and passes once late verification
 * counts gate/git infra like an attempt does and the replayed metric is attributed.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { openEscalations } from '../../src/escalations.mjs'
import { removeRecursive } from '../../src/fsx.mjs'
import { runDoneGate } from '../../src/gate.mjs'
import { integrationRef, loadTask, newAttemptRecord, transitionTask, withAttempt } from '../../src/ledger.mjs'
import { changeState } from '../../src/regression.mjs'
import { loadState } from '../../src/state.mjs'
import { verifyGated } from '../../src/verifier.mjs'
import { FILES, cleanup, makeProject } from '../helpers/unit-project.mjs'
import { agentLab, cleanupLabs } from '../helpers/unit-roles.mjs'

after(() => {
  cleanup()
  cleanupLabs()
})

const PASS = { verdict: 'pass', counterexamples: [], ambiguities: [] }

/** Whether the temporary directory's filesystem treats names that differ only in case as one. */
function caseInsensitiveTmp() {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-case-'))
  try {
    writeFileSync(join(dir, 'CaseProbe'), 'x')
    return existsSync(join(dir, 'caseprobe'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * A project with a verifier that always passes, task A `gated` (verify-held) on a candidate built on the
 * first commit B, and then other work accepted meanwhile: the integration tip moves from B to X.
 * @param {object} options
 * @param {Record<string, string>} options.files the project's first commit
 * @param {object} [options.config]
 * @param {object} [options.taskExtra] fields of task A beyond the defaults
 * @param {Record<string, string>} options.candidate files the worker writes for A
 * @param {Record<string, string>} options.tip files of X (on top of B)
 */
async function gatedWhileTipMoves({ files, config = {}, taskExtra = {}, candidate, tip }) {
  const lab = agentLab()
  const project = await makeProject({
    files,
    config: {
      roles: { verifier: 'v' },
      runners: { v: lab.define('v', `out('verdict', ${JSON.stringify(PASS)})`) },
      monitor: { pollSeconds: 0.05, killGraceSeconds: 1 },
      ...config,
      verification: { mode: 'required', timeoutSec: 30, canary: { required: false } },
    },
  })
  const { ctx } = project
  const B = project.head
  const task = project.task({ id: 'A', title: 'make the value new', goal: 'src/value.txt says new', acceptance: ['src/value.txt holds the line new'], ...taskExtra }, { status: 'running' })
  const state = loadState(ctx)

  // The attempt: the done gate passes on the candidate built on B.
  const dir = await project.workdir(B, (d) => {
    for (const [rel, content] of Object.entries(candidate)) {
      mkdirSync(join(d, rel, '..'), { recursive: true })
      writeFileSync(join(d, rel), content)
    }
  }, { taskId: 'A', attempt: 1 })
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: B, contractBase: B, state })
  removeRecursive(dir)
  assert.equal(gate.result, 'pass', `setup: the candidate passes the done gate on its own (${gate.detail ?? ''})`)

  // Verification was unavailable at the time: outcome verify-held, the task is gated.
  const record = {
    ...newAttemptRecord({
      n: 1, tier: 0, runner: 'w', base: B, contractBase: B, startedAt: ctx.clock.iso(), endedAt: ctx.clock.iso(), ended: 'normal', claimedDone: true,
      commit: gate.candidate, tree: gate.tree, evidence: 'evidence/A/1',
    }),
    outcome: 'verify-held',
  }
  transitionTask(ctx, 'A', 'gated', { reason: 'verify-held', change: (stored) => { stored.attempts = withAttempt(stored, record).attempts } })

  // Meanwhile other work is accepted: the integration tip moves from B to X.
  const { commit: X } = await ctx.git.buildCommit({ base: B, parents: [B], files: tip, message: 'other accepted work' })
  const moved = await ctx.git.updateRef(integrationRef(ctx.config), X, B)
  assert.equal(moved.ok, true)
  changeState(ctx, state, (stored) => { stored.integration = X })

  /**
   * Late verification on successive ticks, as tick step 11 runs it, until the task leaves `gated` or
   * `ticks` have run. Returns what each one did.
   */
  const lateTicks = async (ticks) => {
    const seen = []
    for (let i = 0; i < ticks && loadTask(ctx, 'A').status === 'gated'; i += 1) {
      const done = await verifyGated(ctx, { taskId: 'A', state })
      seen.push({
        action: done.action,
        verifierAsked: done.verification?.reused !== true,
        integration: done.integration === null ? null : `${done.integration.result}/${done.integration.cause ?? '-'}`,
        metricOutcome: done.integration?.metric?.outcome ?? null,
        status: loadTask(ctx, 'A').status,
      })
    }
    return seen
  }
  return { project, ctx, lab, state, B, X, gate, lateTicks }
}

/** The facts every test reports when an assertion fails. */
function why(s, seen) {
  const task = loadTask(s.ctx, 'A')
  return JSON.stringify({
    perLateVerification: seen,
    task: { status: task.status, statusReason: task.statusReason, attempts: task.attempts.map((a) => `${a.n}:${a.outcome}`), rebaseRetries: task.rebaseRetries },
    openEscalations: openEscalations(s.ctx).map((e) => `${e.kind}:${e.taskId}`),
    verifierCalls: s.lab.count('v'),
    replayGates: s.ctx.journal.read().filter((e) => e.type === 'gate.result' && e.replay === true).map((e) => `${e.result}/${e.cause ?? '-'}`),
    integration: s.project.rev(integrationRef(s.ctx.config)) === s.X ? 'X (unchanged)' : 'moved',
  }, null, 1)
}

test('6.3 / 7.4: a late verification whose replay is infra/gate (a flaky suite) every time stops by the second time', async () => {
  // The suite fails on its first run and passes when re-run in the same checkout, but only on a tree that
  // has both A's change and X's: so B, C' and X pass, and every re-gate of C'' is flaky (infra / gate).
  const regress = 'if grep -q "^new$" src/value.txt && [ -f src/other.txt ] && [ ! -f .regress-ran ]; then : > .regress-ran; echo "cold cache"; exit 1; fi\nexit 0\n'
  const s = await gatedWhileTipMoves({
    files: { ...FILES, 'test/regress.sh': regress },
    config: { project: { protected: ['test/**'], regression: { cmd: 'sh test/regress.sh', timeoutSec: 30 } } },
    candidate: { 'src/value.txt': 'new\n' },
    tip: { 'src/other.txt': 'other\n' },
  })
  const seen = await s.lateTicks(4)
  const facts = why(s, seen)

  // What happened, the same on every tick: the stored "verified" is reused, the replay is infra / gate.
  assert.equal(s.lab.count('v'), 1, `the verifier is asked once; later ticks reuse its verdict\n${facts}`)
  assert.ok(seen.length >= 2, facts)
  for (const entry of seen) assert.equal(entry.integration, 'infra/gate', `every replay is infra with cause gate\n${facts}`)
  assert.equal(s.project.rev(integrationRef(s.ctx.config)), s.X, 'nothing is integrated')

  // Section 6.3: the second gate/git infra in a row on the same task blocks it, with an infra escalation.
  bounded(s, seen, facts)
})

/**
 * The task left `gated` by the second infra in a row: `blocked` with one `infra` escalation (section 6.3),
 * or returned to `ready` on the first, where an attempt's own infra counting takes over.
 */
function bounded(s, seen, facts) {
  const task = loadTask(s.ctx, 'A')
  assert.notEqual(task.status, 'gated', `A is still gated after ${seen.length} late verifications whose replay was infra every time, and nothing bounds it\n${facts}`)
  assert.ok(seen.length <= 2, `A left gated by the second infra in a row\n${facts}`)
  if (task.status === 'blocked') assert.deepEqual(openEscalations(s.ctx).filter((e) => e.taskId === 'A').map((e) => e.kind), ['infra'], facts)
  else assert.equal(task.status, 'ready', facts)
}

test('6.3 / 7.4 on a case-insensitive filesystem: a replay that cannot be materialized (infra/git) every time stops by the second time', { skip: caseInsensitiveTmp() ? false : 'the temporary directory is case-sensitive' }, async () => {
  // A adds src/note.txt; the accepted work X adds src/Note.txt. git merges the two different paths
  // cleanly, but a case-insensitive filesystem cannot hold both: materializing C'' fails with
  // E_GIT_MATERIALIZE, which the re-gate reports as infra with cause git, on every replay.
  const s = await gatedWhileTipMoves({
    files: FILES,
    candidate: { 'src/value.txt': 'new\n', 'src/note.txt': 'from A\n' },
    tip: { 'src/Note.txt': 'from X\n' },
  })
  const seen = await s.lateTicks(4)
  const facts = why(s, seen)

  assert.ok(seen.length >= 2, facts)
  for (const entry of seen) assert.equal(entry.integration, 'infra/git', `every replay is infra with cause git\n${facts}`)
  bounded(s, seen, facts)
})

test('7.3 / 7.5: a replayed improve candidate whose metric crashes while the base gives a value is integration-conflict, not infra', async () => {
  // The metric prints 1, except on a tree with both A's change and X's, where it crashes. The base of the
  // re-run (X plus A's contract files) gives a value; only the candidate's run is undetermined.
  const metric = 'if grep -q "^new$" src/value.txt && [ -f src/other.txt ]; then echo "metric crashed" >&2; exit 2; fi\necho 1\n'
  const s = await gatedWhileTipMoves({
    files: { ...FILES, 'test/metric.sh': metric },
    taskExtra: {
      kind: 'improve',
      metric: { cmd: 'sh test/metric.sh', direction: 'max', minPairs: 1, maxPairs: 1, alpha: 0.5, timeoutSec: 30, files: ['test/metric.sh'] },
    },
    candidate: { 'src/value.txt': 'new\n' },
    tip: { 'src/other.txt': 'other\n' },
  })
  const seen = await s.lateTicks(1)
  const facts = why(s, seen)

  assert.equal(seen.length, 1, facts)
  assert.equal(seen[0].metricOutcome, 'not-improved', `the metric gate itself attributes the undetermined run to the candidate\n${facts}`)
  // Section 7.3 attribution makes it not-improved; section 7.5: not-improved on a replay is integration-conflict.
  assert.equal(seen[0].action, 'integration-conflict', `the replayed metric was attributed to the candidate, yet integration reported ${seen[0].integration}\n${facts}`)
  const task = loadTask(s.ctx, 'A')
  assert.deepEqual([task.status, task.rebaseRetries, task.attempts[0].outcome], ['ready', 1, 'integration-conflict'], facts)
})
