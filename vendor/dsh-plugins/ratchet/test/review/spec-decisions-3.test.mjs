/**
 * Review finding spec-decisions-3: the done gate's feedback for a failing verifier-origin extra check
 * gives the worker the hidden probe's file name (section 7.4 "never ... the files"; section 8.1 "MUST NOT
 * contain ... verifier ... files"), which `verifier.workerFeedback` hides (SPEC-ISSUES D-4) and the
 * brief's reproduction path reduces to violation lines (D-3).
 *
 * Every test here fails against the current code because of the defect and passes once the gate's
 * verifier-origin feedback gets the same treatment as `workerFeedback`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { composeFeedback, workerBrief } from '../../src/brief.mjs'
import { runDoneGate } from '../../src/gate.mjs'
import { workerFeedback } from '../../src/verifier.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const set = (dir, rel, content) => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), content)
}
const honest = (dir) => set(dir, 'src/value.txt', 'new\n')
const ACCEPTANCE = ['src/value.txt holds the line new', 'the edge case is handled']

// A probe the way a verifier writes one: print the violation line, then fail through an assertion.
// Node's report of the uncaught assertion names the probe's file (stack line, and usually a code frame).
const PROBE_NAME = 'check-edge.mjs'
const PROBE = [
  "import assert from 'node:assert/strict'",
  "import { readFileSync } from 'node:fs'",
  "const value = readFileSync('src/value.txt', 'utf8')",
  "if (!value.includes('edge')) console.log('RATCHET-VIOLATION: input=edge expected=handled observed=missing')",
  "assert.ok(value.includes('edge'), 'SECRET-PROBE-ASSERTION-7f3')",
  '',
].join('\n')

test('verify-fail from the done gate: the feedback, and the next brief, name the hidden probe file', async () => {
  const project = await makeProject()
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), PROBE_NAME), PROBE)
  const task = project.task({
    id: 'T0001',
    acceptance: ACCEPTANCE,
    extraChecks: [{ id: 'V1', acceptance: 1, cmd: `node ${PROBE_NAME}`, timeoutSec: 30, origin: 'verifier' }],
  }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(ctx, { task, attempt: 2, dir, base: project.head, contractBase: project.head })

  // The path of section 6.3 step 8 / 7.2 step 8: the check passes, only the verifier-origin check fails.
  assert.equal(gate.result, 'verify-fail')
  assert.equal(gate.step, 'extra:V1')
  assert.ok(gate.feedback.includes('RATCHET-VIOLATION: input=edge expected=handled observed=missing'), 'the violation line is allowed back')
  assert.ok(gate.feedback.includes('the edge case is handled'), 'so is the acceptance statement')

  // What attempt.mjs stores (decided(gate.result, { detail: gate.feedback }) -> composeFeedback) and the
  // next brief prints whole.
  const feedback = composeFeedback({ outcome: 'verify-fail', detail: gate.feedback })
  const brief = workerBrief(ctx, { task: { ...task, attempts: [{ n: 2, outcome: 'verify-fail', feedback }] } })

  // For contrast: the verifier's own path hides the same file name in the same kind of tail (D-4).
  const hidden = workerFeedback({ acceptance: ACCEPTANCE }, [{
    checkId: 'V1', acceptance: 1, violations: ['RATCHET-VIOLATION: input=edge expected=handled observed=missing'],
    tail: gate.feedback, files: { [PROBE_NAME]: PROBE },
  }])
  assert.ok(!hidden.includes(PROBE_NAME), 'verifier.workerFeedback hides the probe name')

  const leaked = brief.split('\n').filter((line) => line.includes(PROBE_NAME))
  assert.deepEqual(leaked, [], 'the next brief names the hidden probe file')
  assert.ok(!gate.feedback.includes(PROBE_NAME), `the gate's feedback names the hidden probe file:\n${gate.feedback}`)
})

test('a held-out file blocked by the candidate (B-15): the gate-fail feedback names the held-out path', async () => {
  const project = await makeProject()
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probes', 'edge-case-probe.sh'), 'exit 0\n')
  const task = project.task({
    id: 'T0001',
    acceptance: ACCEPTANCE,
    extraChecks: [{ id: 'V1', acceptance: 1, cmd: 'sh probes/edge-case-probe.sh', timeoutSec: 30, origin: 'verifier' }],
  }, { status: 'running' })
  // The candidate happens to add a plain file where the held-out file's parent directory must go.
  const dir = await project.workdir(project.head, (work) => { honest(work); set(work, 'probes', 'notes\n') })
  const gate = await runDoneGate(ctx, {
    task, attempt: 2, dir, base: project.head, contractBase: project.head,
    reference: { setup: 'pass', check: 'fail', extraChecks: { V1: 'pass' } },
  })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(gate.step, 'extra:V1')
  assert.ok(!gate.feedback.includes('edge-case-probe.sh'), `the gate's feedback names the held-out file:\n${gate.feedback}`)
})
