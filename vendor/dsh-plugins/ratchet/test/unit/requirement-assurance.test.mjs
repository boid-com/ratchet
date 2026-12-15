/**
 * FL-4 with FL-5 (the joint test, FLOW.md F4.1 and F4.3 against F5.4): a requirement statement's assurance
 * comes from F5's level of the tasks that prove it; a task accepted on a check the worker could change
 * (`self-graded`, F5 `claimed`) proves nothing, so its requirement is never `works` on it alone; and a task
 * accepted by a late review reads `reviewed` in the audit, as F5 says since its late-review fix.
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { ASSURANCE_LEVELS, assuranceOf } from '../../src/assurance.mjs'
import { removeRecursive } from '../../src/fsx.mjs'
import { runDoneGate } from '../../src/gate.mjs'
import { loadTask, newAttemptRecord, transitionTask, withAttempt } from '../../src/ledger.mjs'
import { packageLookups, runRequirementAudit } from '../../src/requirement-audit.mjs'
import { ASSURANCE_ORDER, requirementTable, requirementsOf } from '../../src/requirement-table.mjs'
import { loadState } from '../../src/state.mjs'
import { verifyGated } from '../../src/verifier.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { agentLab, cleanupLabs } from '../helpers/unit-roles.mjs'

after(() => {
  cleanup()
  cleanupLabs()
})

const TIP = 'a'.repeat(40)
const MISSION = { RA: { source: 'A', disposition: 'required', acceptance: ['RA one', 'RA two'], checks: [], terms: [] } }

/** An accepted task with an accepted try whose review decided `decision`, its check passed at acceptance. */
function acceptedTask(id, { flags = [], decision = 'verified' } = {}) {
  return {
    id, status: 'merged', title: id, requirements: ['RA'], acceptance: ['RA one', 'RA two'], flags,
    check: { cmd: 'sh test/check.sh', timeoutSec: 30 }, extraChecks: [], review: null,
    attempts: [{ n: 1, outcome: 'accepted', verification: { decision } }],
    accepted: { commit: TIP, tree: 't', base: 'b', at: '2026-11-19T00:00:00Z', receipt: `evidence/${id}/1/gate.json` },
  }
}
const table = (tasks, assurance) => requirementTable({
  requirements: requirementsOf({ mission: MISSION }),
  tasks,
  receipts: new Map(tasks.map((task) => [task.id, { attempt: 1, check: { state: 'pass' }, extraChecks: [] }])),
  tip: TIP,
  assurance,
})
const level = (task) => assuranceOf(task).level

describe('FL-4 with FL-5', () => {
  test("FL-4's order of levels is F5's", () => {
    assert.deepEqual([...ASSURANCE_ORDER], [...ASSURANCE_LEVELS])
  })

  test('a requirement proven only by a self-graded task (F5 claimed) is not works, with F5 and without it', () => {
    const graded = acceptedTask('S', { flags: ['self-graded'] })
    assert.equal(level(graded), 'claimed')
    for (const assurance of [level, null]) {
      const row = table([graded], assurance).requirements[0]
      assert.equal(row.status, 'partly', assurance === null ? 'without F5' : 'with F5')
      assert.deepEqual(row.statements.map((s) => [s.status, s.proofs[0].assurance, s.assurance]), [['unproven', 'claimed', null], ['unproven', 'claimed', null]])
    }
    // A task above it (reviewed) proves the same statements: works, and the statements read reviewed.
    const row = table([graded, acceptedTask('R')], level).requirements[0]
    assert.equal(row.status, 'works')
    assert.deepEqual(row.statements.map((s) => s.assurance), ['reviewed', 'reviewed'])
  })

  test('a task accepted by a late review reads reviewed in the audit, not the level of its earlier review', async () => {
    // Late-review scenario (verifier.test.mjs, "a task accepted by a late review…"): a gated task whose earlier review was
    // undetermined, accepted by a late review that passes.
    const lab = agentLab()
    const project = await makeProject({
      config: {
        roles: { verifier: 'v' },
        runners: { v: lab.define('v', `out('verdict', ${JSON.stringify({ verdict: 'pass', counterexamples: [], ambiguities: [] })})`) },
        monitor: { pollSeconds: 0.05, killGraceSeconds: 1 },
        verification: { mode: 'required', timeoutSec: 30, canary: { required: false } },
        mission: { enforce: false, minimumHours: 0, requirements: MISSION },
      },
    })
    const { ctx } = project
    const task = project.task({ id: 'A', title: 'make the value new', goal: 'the value file says new', requirements: ['RA'], acceptance: ['RA one', 'RA two'] }, { status: 'running' })
    const state = loadState(ctx)
    const dir = await project.workdir(project.head, (d) => writeFileSync(join(d, 'src', 'value.txt'), 'new\n'), { taskId: 'A', attempt: 1 })
    const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, state })
    removeRecursive(dir)
    assert.equal(gate.result, 'pass', gate.detail ?? '')
    const held = {
      ...newAttemptRecord({
        n: 1, tier: 0, runner: 'w', base: project.head, contractBase: project.head, startedAt: ctx.clock.iso(), endedAt: ctx.clock.iso(), ended: 'normal', claimedDone: true,
        commit: gate.candidate, tree: gate.tree, evidence: 'evidence/A/1',
      }),
      outcome: 'verify-held',
      verification: { candidate: gate.candidate, decision: 'undetermined', undeterminedInARow: 1, at: ctx.clock.iso() },
    }
    transitionTask(ctx, 'A', 'gated', { reason: 'verify-held', change: (stored) => { stored.attempts = withAttempt(stored, held).attempts } })
    assert.equal((await verifyGated(ctx, { taskId: 'A', state })).action, 'accepted')
    assert.equal(level(loadTask(ctx, 'A')), 'reviewed')

    const lookups = await packageLookups(ctx, { state: loadState(ctx), tasks: [loadTask(ctx, 'A')] })
    assert.notEqual(lookups.assurance, null, 'F5 is found')
    const { run } = await runRequirementAudit(ctx, { lookups })
    assert.equal(run.assurance, 'recorded')
    const row = run.requirements[0]
    assert.equal(row.status, 'works')
    assert.deepEqual(row.statements.map((s) => [s.status, s.assurance, s.proofs[0].assurance]), [['proven', 'reviewed', 'reviewed'], ['proven', 'reviewed', 'reviewed']])
  })
})
